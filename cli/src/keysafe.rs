use crate::{
    output::{Context, Error, Result},
    profile::{Profile, new_private_file, private_metadata},
    register,
    session::Opened,
};
use matrix_sdk_crypto::secret_storage::SecretStorageKey;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{io::Write, path::Path};

#[derive(Default, Serialize, Deserialize)]
pub struct LocalSafe {
    pub ready: bool,
    pub pending: Option<PendingKey>,
}
#[derive(Serialize, Deserialize)]
pub struct PendingKey {
    pub key: String,
    pub key_id: String,
    pub content: Value,
}

pub fn local(profile: &Profile) -> Result<LocalSafe> {
    Ok(profile.read("key-safe.json")?.unwrap_or_default())
}

async fn native_ready(opened: &Opened) -> Result<bool> {
    let own_device_signed = match (opened.client().user_id(), opened.client().device_id()) {
        (Some(user_id), Some(device_id)) => {
            let enc = opened.client().encryption();
            let signed = enc
                .get_device(user_id, device_id)
                .await
                .context("cannot inspect current device signature")?
                .is_some_and(|d| d.is_cross_signed_by_owner());
            if signed {
                true
            } else {
                let _ = enc.request_user_identity(user_id).await;
                enc.get_device(user_id, device_id)
                    .await
                    .context("cannot inspect current device signature")?
                    .is_some_and(|d| d.is_cross_signed_by_owner())
            }
        }
        _ => false,
    };
    Ok(own_device_signed
        && opened
            .client()
            .encryption()
            .cross_signing_status()
            .await
            .is_some_and(|s| s.is_complete())
        && opened.client().encryption().backups().are_enabled().await
        && opened
            .client()
            .encryption()
            .secret_storage()
            .is_enabled()
            .await
            .context("cannot inspect Secret Storage")?)
}

pub async fn status(opened: &Opened) -> Result<Value> {
    let local = local(&opened.profile)?;
    let state = if local.pending.is_some() {
        "confirmation-required"
    } else if local.ready && native_ready(opened).await? {
        "ready"
    } else if opened
        .client()
        .encryption()
        .secret_storage()
        .is_enabled()
        .await
        .context("cannot inspect Secret Storage")?
    {
        "restore-required"
    } else {
        "setup-required"
    };
    Ok(json!({"state":state}))
}

pub async fn require_ready(opened: &Opened) -> Result<()> {
    if status(opened).await?["state"] != "ready" {
        return Err(Error::new(
            "a ready Decryption Key Safe is required; run key-safe setup, confirm-saved, or restore",
        ));
    }
    Ok(())
}

pub async fn setup(opened: &Opened, output: Option<&Path>) -> Result<Value> {
    let mut state = local(&opened.profile)?;
    if state.ready {
        require_ready(opened).await?;
        opened.settle().await?;
        return Ok(json!({"state":"ready"}));
    }
    // Recovery Keys use a private file or the controlling terminal, never
    // stdout (which may be the JSON channel or redirected to a log).
    let mut tty = if output.is_none() {
        Some(
            std::fs::OpenOptions::new()
                .write(true)
                .open("/dev/tty")
                .context(
                    "Recovery Key output requires a controlling TTY or --output <new-private-file>",
                )?,
        )
    } else {
        None
    };
    let resuming_pending = state.pending.is_some();
    if !resuming_pending {
        if opened
            .client()
            .encryption()
            .secret_storage()
            .is_enabled()
            .await
            .context("cannot inspect Secret Storage")?
        {
            return Err(Error::new(
                "this account already has a Key Safe; run key-safe restore",
            ));
        }
        let key = SecretStorageKey::new();
        state.pending = Some(PendingKey {
            key: key.to_base58(),
            key_id: key.key_id().into(),
            content: serde_json::to_value(key.event_content())
                .context("cannot encode recovery metadata")?,
        });
        opened.profile.write("key-safe.json", &state)?;
    }
    let pending = state.pending.as_ref().unwrap();
    if let Some(output) = output {
        opened.profile.reject_managed_output_path(output)?;
        let expected = format!("{}\n", pending.key);
        if resuming_pending && std::fs::symlink_metadata(output).is_ok() {
            private_metadata(output, false)?;
            let existing = std::fs::read(output)
                .context("cannot inspect existing Recovery Key output file")?;
            if existing != expected.as_bytes() {
                return Err(Error::new(
                    "existing output file does not match the pending Recovery Key; refusing to overwrite",
                ));
            }
        } else {
            new_private_file(output, expected.as_bytes())?;
        }
    }
    use matrix_sdk::ruma::events::{
        EventContentFromType, secret_storage::key::SecretStorageKeyEventContent,
    };
    let content = serde_json::value::to_raw_value(&pending.content)
        .context("invalid pending recovery metadata")?;
    let content = SecretStorageKeyEventContent::from_parts(
        &format!("m.secret_storage.key.{}", pending.key_id),
        &content,
    )
    .context("invalid pending recovery metadata")?;
    let key = SecretStorageKey::from_account_data(&pending.key, content)
        .context("invalid pending Recovery Key")?;
    let secret_storage = opened.client().encryption().secret_storage();
    if let Some(default) = secret_storage
        .fetch_default_key_id()
        .await
        .context("cannot inspect default Secret Storage key")?
    {
        if default
            .deserialize()
            .context("invalid Secret Storage default key")?
            .key_id
            != key.key_id()
        {
            return Err(Error::new(
                "account uses another Secret Storage key; pending key retained; restore the account's existing key",
            ));
        }
        opened.mark_backup()?;
        opened
            .client()
            .encryption()
            .recovery()
            .recover(&pending.key)
            .await
            .context("cannot resume Key Safe recovery")?;
    } else {
        opened.mark_backup()?;
        opened
            .client()
            .encryption()
            .bootstrap_cross_signing_if_needed(None)
            .await
            .context("cannot bootstrap upstream cross-signing")?;
        opened
            .client()
            .encryption()
            .recovery()
            .enable()
            .with_key(&key)
            .await
            .context("cannot enable Key Safe; pending key retained; retry setup")?;
    }
    opened.settle().await?;
    if let Some(tty) = tty.as_mut() {
        writeln!(
            tty,
            "Recovery Key (save outside this profile):\n{}",
            pending.key
        )
        .context("cannot display Recovery Key")?;
    }
    Ok(json!({"state":"confirmation-required","confirmationRequired":true,"savedTo":output}))
}

pub async fn confirm(opened: &Opened) -> Result<Value> {
    let state = local(&opened.profile)?;
    if state.pending.is_none() {
        require_ready(opened).await?;
        return Ok(json!({"state":"ready"}));
    }
    // Recover verifies that the exact pending key unlocks all native secrets.
    opened
        .client()
        .encryption()
        .recovery()
        .recover(&state.pending.as_ref().unwrap().key)
        .await
        .context("pending Recovery Key has not been published completely; retry setup")?;
    opened.settle().await?;
    if !native_ready(opened).await? {
        return Err(Error::new(
            "Key Safe signing secrets, Secret Storage, or room-key backup are incomplete",
        ));
    }
    opened.profile.write(
        "key-safe.json",
        &LocalSafe {
            ready: true,
            pending: None,
        },
    )?;
    Ok(json!({"state":"ready"}))
}

pub async fn restore(opened: &Opened, key_stdin: bool) -> Result<Value> {
    let state = local(&opened.profile)?;
    if let Some(pending) = &state.pending {
        // Allow restore to supersede an unconfirmed local pending key when the
        // account already has a DIFFERENT Secret Storage key on the server.
        let remote_differs = opened
            .client()
            .encryption()
            .secret_storage()
            .fetch_default_key_id()
            .await
            .context("cannot inspect default Secret Storage key")?
            .and_then(|ev| ev.deserialize().ok())
            .is_some_and(|default| default.key_id != pending.key_id);
        if !remote_differs {
            return Err(Error::new(
                "a new Recovery Key is awaiting confirmation; resume setup or confirm-saved",
            ));
        }
    }
    if state.ready && native_ready(opened).await? {
        return Err(Error::new("Key Safe is already ready on this device"));
    }
    let key = zeroize::Zeroizing::new(register::secret_input(key_stdin, "Recovery Key").await?);
    restore_with_key(opened, key.trim()).await
}

pub async fn restore_with_key(opened: &Opened, key: &str) -> Result<Value> {
    opened
        .client()
        .encryption()
        .recovery()
        .recover(key)
        .await
        .context("cannot unlock Secret Storage or restore signing/backup secrets")?;
    opened.sync().await?;
    opened.settle().await?;
    if !opened.client().encryption().backups().are_enabled().await {
        return Err(Error::new("room-key backup was not restored"));
    }
    if !native_ready(opened).await? {
        return Err(Error::new(
            "Key Safe signing secrets, Secret Storage, or room-key backup are incomplete",
        ));
    }
    opened.profile.write(
        "key-safe.json",
        &LocalSafe {
            ready: true,
            pending: None,
        },
    )?;
    Ok(json!({"state":"ready"}))
}
