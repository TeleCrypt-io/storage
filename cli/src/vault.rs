use crate::{
    files,
    output::{Context, Error, Result},
    session::Opened,
};
use matrix_sdk::{
    Room, RoomMemberships, RoomState,
    ruma::{RoomId, UserId, events::StateEventType},
};
use reqwest::Method;
use serde_json::{Value, json};

pub const PURPOSE: &str = "org.matrix.msc3088.purpose";
pub const PURPOSE_KEY: &str = "org.matrix.msc3089.data_tree";

pub fn create_content(name: &str) -> Result<Value> {
    validate_name(name)?;
    Ok(
        json!({"name":name,"visibility":"private","preset":"private_chat","creation_content":{"type":PURPOSE_KEY},"initial_state":[
            {"type":"m.room.encryption","state_key":"","content":{"algorithm":"m.megolm.v1.aes-sha2"}},
            {"type":PURPOSE,"state_key":PURPOSE_KEY,"content":{"org.matrix.msc3088.enabled":true}}],
            "power_level_content_override":{"users_default":0,"events_default":50,"state_default":100,"invite":100,"kick":100,"ban":100,"redact":50,"events":{"m.room.message":50,"m.room.encrypted":50,"m.room.redaction":50}}
        }),
    )
}

pub fn validate_name(name: &str) -> Result<()> {
    if name.trim().is_empty() || name.chars().any(files::is_forbidden_char) {
        return Err(Error::new(
            "name must be nonempty and contain no control characters",
        ));
    }
    Ok(())
}

pub async fn is_vault(room: &Room) -> Result<bool> {
    let purpose = room
        .get_state_event(StateEventType::from(PURPOSE), PURPOSE_KEY)
        .await
        .context("cannot inspect vault purpose")?;
    let encrypted = room
        .get_state_event(StateEventType::RoomEncryption, "")
        .await
        .context("cannot inspect room encryption")?;
    let parse = |raw| -> Result<Value> { serde_json::to_value(raw).context("invalid room state") };
    let Some(encrypted) = encrypted else {
        return Ok(false);
    };
    if parse(encrypted)?["content"]["algorithm"] != "m.megolm.v1.aes-sha2" {
        return Ok(false);
    }
    if let Some(purpose) = purpose {
        return Ok(parse(purpose)?["content"]["org.matrix.msc3088.enabled"] == true);
    }
    // Stock Synapse includes m.room.create in stripped invite state, but
    // custom purpose state is not necessarily included until the room is joined.
    if room.state() == RoomState::Invited
        && let Some(create) = room
            .get_state_event(StateEventType::RoomCreate, "")
            .await
            .context("cannot inspect vault invitation")?
    {
        return Ok(parse(create)?["content"]["type"] == PURPOSE_KEY);
    }
    Ok(false)
}

pub async fn room(opened: &Opened, vault_id: &str, invited: bool) -> Result<Room> {
    let id = RoomId::parse(vault_id).context("invalid vault room ID")?;
    let room = opened
        .client
        .get_room(&id)
        .ok_or_else(|| Error::new("vault room is not visible on this device"))?;
    if room.state() != RoomState::Joined && !(invited && room.state() == RoomState::Invited) {
        return Err(Error::new("join the vault before using its contents"));
    }
    if !is_vault(&room).await? {
        return Err(Error::new("room is not an encrypted TeleCrypt vault"));
    }
    Ok(room)
}

pub async fn create(opened: &Opened, name: &str) -> Result<Value> {
    opened.mark_backup()?;
    let data = opened
        .session
        .request(
            &opened.http,
            Method::POST,
            "/_matrix/client/v3/createRoom",
            Some(&create_content(name)?),
        )
        .await?;
    let id = data["room_id"]
        .as_str()
        .ok_or_else(|| Error::new("vault creation returned no room ID"))?;
    let id = RoomId::parse(id).context("vault creation returned an invalid room ID")?;
    opened
        .settle()
        .await
        .map_err(|e| Error::partial(&e.to_string(), json!({"code":"MUTATION_PARTIAL","id":id})))?;
    Ok(json!({"id":id,"name":name}))
}

pub async fn list(opened: &Opened) -> Result<Value> {
    let mut vaults = Vec::new();
    for room in opened.client.rooms() {
        if matches!(room.state(), RoomState::Joined | RoomState::Invited) && is_vault(&room).await?
        {
            vaults.push(json!({"id":room.room_id(),"name":room.name(),"membership":if room.state() == RoomState::Invited { "invite" } else { "join" }}));
        }
    }
    vaults.sort_by_key(|v| v["id"].as_str().unwrap_or_default().to_owned());
    Ok(json!({"vaults":vaults}))
}

pub async fn rename(opened: &Opened, id: &str, name: &str) -> Result<Value> {
    validate_name(name)?;
    opened.mark_backup()?;
    room(opened, id, false)
        .await?
        .set_name(name.to_owned())
        .await
        .context("cannot rename vault")?;
    opened
        .settle()
        .await
        .map_err(|e| Error::partial(&e.to_string(), json!({"code":"MUTATION_PARTIAL","id":id})))?;
    Ok(json!({"id":id,"name":name}))
}

pub async fn delete(opened: &Opened, id: &str) -> Result<Value> {
    let parsed = RoomId::parse(id).context("invalid vault room ID")?;
    if files::receipts(&opened.profile)?
        .iter()
        .any(|r| r.vault_id == id)
    {
        return Err(Error::new(
            "pending upload receipts remain for this vault; settle or clean up uploads before deleting it",
        ));
    }
    let room = opened
        .client
        .get_room(&parsed)
        .ok_or_else(|| Error::new("vault room is not visible on this device"))?;
    if !matches!(room.state(), RoomState::Joined | RoomState::Left) || !is_vault(&room).await? {
        return Err(Error::new(
            "room is not a joined or previously left encrypted TeleCrypt vault",
        ));
    }
    if files::contains_active_files(&files::history(&room).await?)? {
        return Err(Error::new(
            "vault is not empty; delete all active files before deleting the vault",
        ));
    }
    if room.state() == RoomState::Joined {
        let own_user_id = opened.session.user_id.as_deref();
        let active_members = room
            .members(RoomMemberships::ACTIVE)
            .await
            .context("cannot inspect vault members before deleting vault")?;
        for member in active_members {
            if Some(member.user_id().as_str()) != own_user_id {
                room.kick_user(member.user_id(), None)
                    .await
                    .context("cannot remove shared participant before deleting vault")?;
            }
        }
        room.leave().await.context("cannot leave empty vault")?;
    }
    room.forget()
        .await
        .context("vault was left but could not be forgotten; retry vault delete")?;
    Ok(json!({"id":id,"deleted":true}))
}

async fn verify_reader_key_safe(opened: &Opened, user_id: &str) -> Result<()> {
    let keys = opened
        .session
        .request(
            &opened.http,
            Method::POST,
            "/_matrix/client/v3/keys/query",
            Some(&json!({"device_keys": { user_id: [] }})),
        )
        .await?;
    let has_master = keys["master_keys"][user_id].is_object();
    let self_signing_key_ids: Vec<&str> = keys["self_signing_keys"][user_id]["keys"]
        .as_object()
        .map(|map| {
            map.keys()
                .map(String::as_str)
                .filter(|k| k.starts_with("ed25519:"))
                .collect()
        })
        .unwrap_or_default();
    let has_signed_device = keys["device_keys"][user_id]
        .as_object()
        .is_some_and(|devices| {
            devices.values().any(|device| {
                device["signatures"][user_id]
                    .as_object()
                    .is_some_and(|sigs| {
                        self_signing_key_ids.iter().any(|key_id| {
                            sigs.get(*key_id)
                                .and_then(Value::as_str)
                                .is_some_and(|sig| !sig.is_empty())
                        })
                    })
            })
        });
    if !has_master || self_signing_key_ids.is_empty() || !has_signed_device {
        return Err(Error::new(
            "The reader must set up or unlock their Decryption Key Safe before sharing",
        ));
    }
    Ok(())
}

pub async fn share(opened: &Opened, id: &str, user_id: &str, role: &str) -> Result<Value> {
    let room = room(opened, id, false).await?;
    let user = UserId::parse(user_id).context("invalid Matrix user ID")?;
    let level = match role {
        "viewer" => 0,
        "editor" => 50,
        "owner" => 100,
        _ => return Err(Error::new("role must be viewer, editor, or owner")),
    };
    let membership = room
        .get_member(&user)
        .await
        .context("cannot inspect vault member")?;
    let needs_invite = !membership
        .as_ref()
        .is_some_and(|m| matches!(m.membership().as_str(), "join" | "invite"));
    if needs_invite {
        verify_reader_key_safe(opened, user_id).await?;
    }
    if membership
        .as_ref()
        .is_some_and(|m| m.membership().as_str() == "ban")
    {
        // Unban before promotion: promoting a banned viewer to owner first
        // would prevent another owner at the same level from unbanning them.
        room.unban_user(&user, None)
            .await
            .context("cannot unban vault participant")?;
    }
    room.update_power_levels(vec![(&user, level.into())])
        .await
        .context("cannot update vault participant power level")?;
    if needs_invite {
        room.invite_user_by_id(&user).await.map_err(|_| Error::partial(
            "participant role was updated but invitation failed; retry vault share",
            json!({"code":"MUTATION_PARTIAL","outcome":"role-updated-invitation-pending","vaultId":id,"userId":user_id,"role":role})
        ))?;
    }
    Ok(json!({"vaultId":id,"userId":user_id,"role":role}))
}

pub async fn join(opened: &Opened, id: &str) -> Result<Value> {
    room(opened, id, true)
        .await?
        .join()
        .await
        .context("cannot accept vault invitation")?;
    Ok(json!({"vaultId":id,"joined":true}))
}

pub async fn members(opened: &Opened, id: &str) -> Result<Value> {
    let room = room(opened, id, false).await?;
    let members = room
        .members(RoomMemberships::ACTIVE)
        .await
        .context("cannot list vault members")?;
    let members: Vec<_> = members.into_iter().map(|m| {
        let level = match m.power_level() { matrix_sdk::ruma::events::room::power_levels::UserPowerLevel::Infinite => 100, matrix_sdk::ruma::events::room::power_levels::UserPowerLevel::Int(level) => i64::from(level), _ => 0 };
        json!({"userId":m.user_id(),"membership":m.membership(),"powerLevel":level,"role":if level >= 100 { "owner" } else if level >= 50 { "editor" } else { "viewer" }})
    }).collect();
    Ok(json!({"members":members}))
}

pub async fn unshare(opened: &Opened, id: &str, user_id: &str) -> Result<Value> {
    let user = UserId::parse(user_id).context("invalid Matrix user ID")?;
    room(opened, id, false)
        .await?
        .ban_user(&user, None)
        .await
        .context("cannot remove participant from vault")?;
    Ok(json!({"vaultId":id,"userId":user_id,"removed":true}))
}
