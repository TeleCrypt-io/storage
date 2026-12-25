use crate::{
    media, oidc,
    output::{Context, Error, Result},
    profile::{Profile, install_download},
    session::Opened,
    vault,
};
use matrix_sdk::{
    Room,
    deserialized_responses::{TimelineEventKind, VerificationLevel, VerificationState},
    room::MessagesOptions,
    ruma::EventId,
};
use matrix_sdk_crypto::{AttachmentDecryptor, AttachmentEncryptor, MediaEncryptionInfo};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::Read,
    path::Path,
};

pub const MAX_UPLOAD: u64 = 128 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadReceipt {
    pub name: String,
    pub vault_id: String,
    pub media_id: String,
    pub event_id: Option<String>,
    pub transaction_id: String,
    pub outcome: String,
}

pub fn receipts(profile: &Profile) -> Result<Vec<UploadReceipt>> {
    let mut result = Vec::new();
    for entry in fs::read_dir(&profile.dir).context("cannot list upload receipts")? {
        let entry = entry.context("cannot inspect upload receipt")?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("upload-") && name.ends_with(".json") {
            let receipt: UploadReceipt = profile
                .read(&name)?
                .ok_or_else(|| Error::new("upload receipt disappeared"))?;
            if receipt.name != name {
                return Err(Error::new(
                    "upload receipt filename does not match its saved name",
                ));
            }
            result.push(receipt);
        }
    }
    result.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(result)
}

pub fn settled_receipts(profile: &Profile) -> Result<()> {
    for receipt in receipts(profile)? {
        if receipt.outcome == "event-acknowledged-backup-pending" {
            profile.remove(&receipt.name)?;
        }
    }
    Ok(())
}

fn receipt_error(error: Error, receipt: &UploadReceipt) -> Error {
    Error::partial(
        &error.to_string(),
        json!({"code":"UPLOAD_PARTIAL","outcome":receipt.outcome,"uploadReceipt":receipt}),
    )
}

pub fn read_upload(path: &Path) -> Result<Vec<u8>> {
    let selected = fs::metadata(path).context("cannot inspect upload source")?;
    if !selected.is_file() || selected.len() > MAX_UPLOAD {
        return Err(Error::new(
            "upload must be a regular file no larger than 128 MiB",
        ));
    }
    let file = File::open(path).context("cannot open upload source")?;
    let metadata = file.metadata().context("cannot inspect upload source")?;
    if !metadata.is_file() || metadata.len() > MAX_UPLOAD {
        return Err(Error::new(
            "upload must be a regular file no larger than 128 MiB",
        ));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_UPLOAD + 1)
        .read_to_end(&mut bytes)
        .context("cannot read upload source")?;
    if bytes.len() as u64 > MAX_UPLOAD {
        return Err(Error::new("upload source grew beyond 128 MiB"));
    }
    Ok(bytes)
}

pub fn encrypt(bytes: &[u8]) -> Result<(Vec<u8>, Value)> {
    let mut cursor = std::io::Cursor::new(bytes);
    let mut encryptor = AttachmentEncryptor::new(&mut cursor);
    let mut encrypted = Vec::new();
    encryptor
        .read_to_end(&mut encrypted)
        .context("upstream attachment encryption failed")?;
    let info =
        serde_json::to_value(encryptor.finish()).context("cannot encode encrypted attachment")?;
    Ok((encrypted, info))
}

pub fn decrypt(bytes: &[u8], info: &Value) -> Result<Vec<u8>> {
    let info: MediaEncryptionInfo =
        serde_json::from_value(info.clone()).context("invalid encrypted attachment metadata")?;
    let mut cursor = std::io::Cursor::new(bytes);
    let mut decryptor = AttachmentDecryptor::new(&mut cursor, info)
        .context("invalid encrypted attachment key, version, or SHA-256 hash")?;
    let mut plaintext = Vec::new();
    decryptor
        .read_to_end(&mut plaintext)
        .context("attachment SHA-256 verification or decryption failed")?;
    Ok(plaintext)
}

pub fn is_forbidden_char(c: char) -> bool {
    c.is_control() || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

pub fn validate_path(name: &str) -> Result<()> {
    if name.contains('\\')
        || name.chars().any(is_forbidden_char)
        || name
            .split('/')
            .any(|part| part.trim().is_empty() || matches!(part, "." | ".."))
    {
        return Err(Error::new(
            "file path must be a clean relative POSIX path without empty, whitespace-only, dot, or parent segments, backslashes, or control characters",
        ));
    }
    Ok(())
}

fn path_name(content: &Value) -> Option<&str> {
    content["io.telecrypt.path"]
        .as_str()
        .or_else(|| content["filename"].as_str())
        .or_else(|| content["body"].as_str())
}

pub fn attachment(name: &str, mimetype: &str, size: usize, file: Value) -> Result<Value> {
    validate_path(name)?;
    Ok(
        json!({"msgtype":"m.file","body":name,"filename":name,"io.telecrypt.path":name,"info":{"mimetype":mimetype,"size":size},"file":file}),
    )
}

async fn delete_media_with_refresh(opened: &mut Opened, media: &str) -> Result<()> {
    match media::delete(&opened.http, &opened.session, media).await {
        Err(err) if err.details["code"] == "M_UNKNOWN_TOKEN" => {
            opened.refresh_for_retry().await?;
            media::delete(&opened.http, &opened.session, media).await
        }
        other => other,
    }
}

async fn upload_media_with_refresh(
    opened: &mut Opened,
    mxc_uri: &str,
    ciphertext: Vec<u8>,
) -> Result<()> {
    match media::upload(
        &opened.media_http,
        &opened.session,
        mxc_uri,
        ciphertext.clone(),
    )
    .await
    {
        Err(err) if err.details["code"] == "M_UNKNOWN_TOKEN" => {
            opened.refresh_for_retry().await?;
            media::upload(&opened.media_http, &opened.session, mxc_uri, ciphertext).await
        }
        other => other,
    }
}

async fn download_media_with_refresh(
    opened: &mut Opened,
    mxc_uri: &str,
    max_bytes: u64,
) -> Result<Vec<u8>> {
    match media::download(&opened.media_http, &opened.session, mxc_uri, max_bytes).await {
        Err(err) if err.details["code"] == "M_UNKNOWN_TOKEN" => {
            opened.refresh_for_retry().await?;
            media::download(&opened.media_http, &opened.session, mxc_uri, max_bytes).await
        }
        other => other,
    }
}

pub async fn upload(
    opened: &mut Opened,
    id: &str,
    path: &Path,
    name: Option<&str>,
) -> Result<Value> {
    let existing = receipts(&opened.profile)?;
    if existing
        .iter()
        .any(|r| r.outcome != "event-acknowledged-backup-pending")
    {
        return Err(Error::new(
            "pending upload receipts remain; settle or clean up uploads before another upload",
        ));
    }
    if !existing.is_empty() {
        opened.settle().await?;
    }
    let data = read_upload(path)?;
    let name = name
        .map(str::to_owned)
        .or_else(|| path.file_name().and_then(|s| s.to_str()).map(str::to_owned))
        .ok_or_else(|| Error::new("upload filename is not valid UTF-8; use --name"))?;
    validate_path(&name)?;
    let mut room = vault::room(opened, id, false).await?;
    let (ciphertext, mut info) = encrypt(&data)?;
    let transaction_id = oidc::random_id(24)?;
    let preallocated = opened
        .client()
        .media()
        .create_content_uri()
        .await
        .context("cannot allocate media URI")?;
    let mut receipt = UploadReceipt {
        name: format!("upload-{transaction_id}.json"),
        vault_id: id.into(),
        media_id: preallocated.uri.to_string(),
        event_id: None,
        transaction_id,
        outcome: "media-allocated".into(),
    };
    opened
        .profile
        .write(&receipt.name, &receipt)
        .map_err(|e| receipt_error(e, &receipt))?;
    // Persist the URI before sending any bytes so an interrupted PUT can be cleaned.
    if let Err(error) = upload_media_with_refresh(opened, &receipt.media_id, ciphertext).await {
        if delete_media_with_refresh(opened, &receipt.media_id)
            .await
            .is_ok()
        {
            opened
                .profile
                .remove(&receipt.name)
                .map_err(|e| receipt_error(e, &receipt))?;
            return Err(error);
        }
        return Err(receipt_error(error, &receipt));
    }
    let result = async {
        receipt.outcome = "media-uploaded".into();
        opened.profile.write(&receipt.name, &receipt)?;
        // Refresh session before sending metadata if a long upload approached token expiry.
        if opened.refresh_if_needed().await? {
            room = vault::room(opened, id, false).await?;
        }
        info["url"] = json!(receipt.media_id);
        let mimetype = mime_guess::from_path(&name)
            .first()
            .or_else(|| mime_guess::from_path(path).first())
            .unwrap_or(mime::APPLICATION_OCTET_STREAM)
            .to_string();
        let content = attachment(&name, &mimetype, data.len(), info)?;
        // Refresh room membership immediately before encrypting so any removed reader
        // triggers outbound Megolm session rotation.
        room.sync_members()
            .await
            .context("cannot refresh vault membership before upload")?;
        opened.mark_backup()?;
        receipt.outcome = "event-send-unconfirmed".into();
        opened.profile.write(&receipt.name, &receipt)?;
        let event = room.send_raw("m.room.message", content).with_transaction_id(receipt.transaction_id.as_str().into()).await.context("attachment event was not confirmed; reconcile the saved transaction before retrying")?;
        receipt.event_id = Some(event.response.event_id.to_string());
        receipt.outcome = "event-acknowledged-backup-pending".into();
        opened.profile.write(&receipt.name, &receipt)?;
        opened.settle().await?;
        Ok(json!({"id":event.response.event_id,"vaultId":id,"name":name,"mimetype":mimetype,"size":data.len()}))
    }.await;
    result.map_err(|e| receipt_error(e, &receipt))
}

#[derive(Clone, Debug)]
pub struct FileEntry {
    pub id: String,
    pub sender: String,
    pub name: String,
    pub content: Value,
    pub replacements: Vec<String>,
}

impl FileEntry {
    pub fn summary(&self) -> Value {
        json!({"id":self.id,"name":self.name,"sender":self.sender,"mimetype":self.content["info"]["mimetype"],"size":self.content["info"]["size"]})
    }
    pub fn media(&self) -> Result<&str> {
        self.content["file"]["url"]
            .as_str()
            .ok_or_else(|| Error::new("encrypted file has no media URI"))
    }
}

#[derive(Clone)]
pub struct Event {
    pub raw: Value,
    pub encrypted: bool,
}

/// Fold oldest-to-newest Matrix history. Only authenticated encrypted m.file
/// originals and same-sender replacements with the identical attachment count.
fn redacted_ids(events: &[Event]) -> HashSet<String> {
    let mut redacted = HashSet::new();
    for e in events {
        if e.raw["unsigned"]["redacted_because"].is_object()
            && let Some(id) = e.raw["event_id"].as_str()
        {
            redacted.insert(id.to_owned());
        }
        if e.raw["type"] == "m.room.redaction"
            && let Some(id) = e.raw["redacts"]
                .as_str()
                .or_else(|| e.raw["content"]["redacts"].as_str())
        {
            redacted.insert(id.to_owned());
        }
    }
    redacted
}

pub fn contains_active_files(events: &[Event]) -> Result<bool> {
    let redacted = redacted_ids(events);
    for e in events {
        let Some(id) = e.raw["event_id"].as_str() else {
            return Err(Error::new("room history contains an event with no ID"));
        };
        if redacted.contains(id) {
            continue;
        }
        if e.raw["type"] == "m.room.encrypted" && e.raw["content"]["ciphertext"].is_string() {
            return Err(Error::new(
                "room history contains undecryptable events; restore room keys before deleting vault",
            ));
        }
    }
    if !fold_events(events)?.is_empty() {
        return Ok(true);
    }
    // A plaintext or malformed file still makes a vault nonempty. Such events
    // must not disappear merely because they are excluded from encrypted listing.
    Ok(events.iter().any(|e| {
        e.raw["type"] == "m.room.message"
            && e.raw["content"]["msgtype"] == "m.file"
            && e.raw["content"]["m.relates_to"]["rel_type"] != "m.replace"
            && !e.raw["event_id"]
                .as_str()
                .is_some_and(|id| redacted.contains(id))
    }))
}

pub fn fold_events(events: &[Event]) -> Result<Vec<FileEntry>> {
    let redacted = redacted_ids(events);
    let mut files: BTreeMap<String, FileEntry> = BTreeMap::new();
    for e in events {
        let Some(id) = e.raw["event_id"].as_str() else {
            continue;
        };
        if redacted.contains(id) {
            continue;
        }
        let content = &e.raw["content"];
        if e.raw["type"] == "m.room.encrypted" && content["ciphertext"].is_string() {
            continue;
        }
        if !e.encrypted || e.raw["type"] != "m.room.message" {
            continue;
        }
        let Some(sender) = e.raw["sender"].as_str() else {
            continue;
        };
        if content["m.relates_to"]["rel_type"] == "m.replace" {
            let Some(target) = content["m.relates_to"]["event_id"].as_str() else {
                continue;
            };
            let Some(original) = files.get_mut(target) else {
                continue;
            };
            let replacement = &content["m.new_content"];
            if sender == original.sender
                && replacement["msgtype"] == "m.file"
                && replacement["file"] == original.content["file"]
                && let Some(name) = path_name(replacement)
                && validate_path(name).is_ok()
            {
                original.name = name.into();
                original.content["body"] = json!(name);
                original.content["filename"] = json!(name);
                original.content["io.telecrypt.path"] = json!(name);
                original.replacements.push(id.into());
            }
        } else if content["msgtype"] == "m.file" && content["file"].is_object() {
            let Some(name) = path_name(content) else {
                continue;
            };
            if validate_path(name).is_err() {
                continue;
            }
            files.insert(
                id.into(),
                FileEntry {
                    id: id.into(),
                    sender: sender.into(),
                    name: name.into(),
                    content: content.clone(),
                    replacements: Vec::new(),
                },
            );
        }
    }
    let mut result: Vec<FileEntry> = files.into_values().collect();
    result.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    Ok(result)
}

pub async fn history(room: &Room) -> Result<Vec<Event>> {
    let mut from = None;
    let mut seen = HashSet::new();
    let mut events = Vec::new();
    loop {
        let options = || {
            let mut options = MessagesOptions::backward().from(from.as_deref());
            options.limit = 100u32.into();
            options
        };
        let mut page = room
            .messages(options())
            .await
            .context("cannot read encrypted room history")?;
        let undecrypted = |page: &matrix_sdk::room::Messages| {
            page.chunk
                .iter()
                .any(|e| matches!(e.kind, TimelineEventKind::UnableToDecrypt { .. }))
        };
        if undecrypted(&page) {
            room.client()
                .encryption()
                .backups()
                .download_room_keys_for_room(room.room_id())
                .await
                .context("cannot restore missing room keys from backup")?;
            page = room
                .messages(options())
                .await
                .context("cannot retry encrypted room history")?;
        }
        for event in page.chunk {
            let (encrypted, mismatched_sender) = match &event.kind {
                TimelineEventKind::Decrypted(decrypted) => (
                    true,
                    matches!(
                        decrypted.encryption_info.verification_state,
                        VerificationState::Unverified(VerificationLevel::MismatchedSender)
                    ),
                ),
                _ => (false, false),
            };
            if mismatched_sender {
                continue;
            }
            events.push(Event {
                raw: serde_json::from_str(event.raw().json().get())
                    .context("invalid Matrix event JSON")?,
                encrypted,
            });
        }
        match page.end {
            Some(end) if Some(&end) != from.as_ref() => {
                if !seen.insert(end.clone()) {
                    return Err(Error::new(
                        "Matrix pagination repeated a token; complete history cannot be established",
                    ));
                }
                from = Some(end);
            }
            Some(_) => return Err(Error::new("Matrix pagination did not advance")),
            None => break,
        }
    }
    events.reverse();
    Ok(events)
}

pub async fn active_files(room: &Room) -> Result<Vec<FileEntry>> {
    fold_events(&history(room).await?)
}

async fn find(room: &Room, id: &str) -> Result<FileEntry> {
    EventId::parse(id).context("invalid file event ID")?;
    active_files(room)
        .await?
        .into_iter()
        .find(|f| f.id == id)
        .ok_or_else(|| Error::new("active encrypted file not found in this vault"))
}

pub fn count_undecryptable_events(events: &[Event]) -> usize {
    let redacted = redacted_ids(events);
    events
        .iter()
        .filter(|e| {
            e.raw["event_id"]
                .as_str()
                .is_none_or(|id| !redacted.contains(id))
                && e.raw["type"] == "m.room.encrypted"
                && e.raw["content"]["ciphertext"].is_string()
        })
        .count()
}

pub async fn list(opened: &Opened, id: &str) -> Result<Value> {
    let events = history(&vault::room(opened, id, false).await?).await?;
    let undecryptable = count_undecryptable_events(&events);
    let files: Vec<_> = fold_events(&events)?
        .iter()
        .map(FileEntry::summary)
        .collect();
    if undecryptable > 0 {
        Ok(json!({"files": files, "undecryptableCount": undecryptable}))
    } else {
        Ok(json!({"files": files}))
    }
}

pub async fn download(opened: &mut Opened, id: &str, file_id: &str, dest: &Path) -> Result<Value> {
    if fs::symlink_metadata(dest).is_ok() {
        return Err(Error::new("download destination already exists"));
    }
    let file = find(&vault::room(opened, id, false).await?, file_id).await?;
    let media_uri = file.media()?.to_owned();
    let encrypted = download_media_with_refresh(opened, &media_uri, MAX_UPLOAD).await?;
    let bytes = decrypt(&encrypted, &file.content["file"])?;
    if bytes.len() as u64 > MAX_UPLOAD {
        return Err(Error::code(
            "decrypted file exceeds the 128 MiB limit",
            "FILE_TOO_LARGE",
        ));
    }
    if let Some(size_val) = file.content.get("info").and_then(|i| i.get("size"))
        && !size_val.is_null()
    {
        let expected = size_val
            .as_u64()
            .filter(|&n| n <= MAX_UPLOAD)
            .ok_or_else(|| Error::new("encrypted file metadata has an invalid size"))?;
        if bytes.len() as u64 != expected {
            return Err(Error::new(
                "decrypted file size does not match encrypted metadata",
            ));
        }
    }
    install_download(dest, &bytes)?;
    Ok(json!({"path":dest,"bytes":bytes.len()}))
}

pub fn replacement(file: &FileEntry, name: &str) -> Result<Value> {
    validate_path(name)?;
    let mut updated = file.content.clone();
    updated["body"] = json!(name);
    updated["filename"] = json!(name);
    updated["io.telecrypt.path"] = json!(name);
    let mut content = updated.clone();
    content["m.new_content"] = updated;
    content["m.relates_to"] = json!({"rel_type":"m.replace","event_id":file.id});
    Ok(content)
}

pub async fn rename(opened: &Opened, id: &str, file_id: &str, name: &str) -> Result<Value> {
    let room = vault::room(opened, id, false).await?;
    let file = find(&room, file_id).await?;
    if Some(&file.sender) != opened.session.user_id.as_ref() {
        return Err(Error::new(
            "Matrix replacements require the original file sender",
        ));
    }
    let content = replacement(&file, name)?;
    room.sync_members()
        .await
        .context("cannot refresh vault membership before rename")?;
    opened.mark_backup()?;
    let event = room
        .send_raw("m.room.message", content)
        .await
        .context("cannot publish encrypted file rename")?;
    opened.settle().await.map_err(|e| {
        Error::partial(
            &e.to_string(),
            json!({"code":"MUTATION_PARTIAL","eventId":event.response.event_id,"fileId":file_id}),
        )
    })?;
    Ok(json!({"id":file_id,"name":name,"replacementId":event.response.event_id}))
}

async fn redact(room: &Room, event_id: &str) -> Result<()> {
    let event_id = EventId::parse(event_id).context("invalid attachment event ID")?;
    room.redact(&event_id, None, None)
        .await
        .context("media is absent but attachment redaction failed; retry cleanup")?;
    Ok(())
}

async fn require_own_redaction_permission(opened: &Opened, room: &Room) -> Result<()> {
    let self_user = opened
        .client()
        .user_id()
        .ok_or_else(|| Error::new("Matrix user identity is unavailable"))?;
    let power_levels = room
        .power_levels()
        .await
        .context("cannot inspect vault power levels before deleting file")?;
    if !power_levels.user_can_redact_own_event(self_user) {
        return Err(Error::code(
            "redaction permission is required to delete this file",
            "M_FORBIDDEN",
        ));
    }
    Ok(())
}

pub async fn delete(opened: &mut Opened, id: &str, file_id: &str) -> Result<Value> {
    let room = vault::room(opened, id, false).await?;
    let file = find(&room, file_id).await?;
    if Some(&file.sender) != opened.session.user_id.as_ref() {
        return Err(Error::code(
            "only the original uploader can delete this file",
            "M_FORBIDDEN",
        ));
    }
    require_own_redaction_permission(opened, &room).await?;
    let media_uri = file.media()?.to_owned();
    delete_media_with_refresh(opened, &media_uri).await?;
    let room = vault::room(opened, id, false).await?;
    // Redact rename replacements BEFORE the authoritative original event so any
    // transient failure remains cleanly retryable via `file delete`.
    let result: Result<()> = async {
        for event in &file.replacements {
            redact(&room, event).await?;
        }
        redact(&room, file_id).await?;
        Ok(())
    }
    .await;
    result.map_err(|e| Error::partial(&e.to_string(), json!({"code":"MUTATION_PARTIAL","outcome":"media-deleted-redaction-pending","vaultId":id,"mediaId":media_uri,"eventId":file_id})))?;
    Ok(json!({"id":file_id,"deleted":true}))
}

pub async fn cleanup(
    opened: &mut Opened,
    id: &str,
    media_id: &str,
    event_id: Option<&str>,
) -> Result<Value> {
    let room = vault::room(opened, id, false).await?;
    let media_id_normalized = media::media_id(&opened.session, media_id)?;
    let saved: Vec<_> = receipts(&opened.profile)?
        .into_iter()
        .filter(|r| {
            r.vault_id == id
                && media::media_id(&opened.session, &r.media_id)
                    .ok()
                    .as_deref()
                    == Some(&media_id_normalized)
        })
        .collect();
    let events = history(&room).await?;
    let redacted = redacted_ids(&events);
    if count_undecryptable_events(&events) > 0 {
        return Err(Error::new(
            "room history contains undecryptable events; restore room keys before cleaning up upload",
        ));
    }
    let mut redact_ids: HashSet<String> = HashSet::new();
    for receipt in &saved {
        if let Some(event) = &receipt.event_id {
            redact_ids.insert(event.clone());
        }
        for event in &events {
            if event.raw["unsigned"]["transaction_id"] == receipt.transaction_id
                && event.raw["sender"].as_str() == opened.session.user_id.as_deref()
                && let Some(id) = event.raw["event_id"].as_str()
            {
                redact_ids.insert(id.into());
            }
        }
    }
    if let Some(event) = event_id {
        EventId::parse(event).context("invalid cleanup attachment event ID")?;
        redact_ids.insert(event.into());
    }
    // Historical /messages responses may omit transaction IDs. The encrypted
    // attachment's uploader and media URI identify every surviving publication.
    for event in &events {
        if event.encrypted
            && event.raw["type"] == "m.room.message"
            && event.raw["content"]["msgtype"] == "m.file"
            && event.raw["sender"].as_str() == opened.session.user_id.as_deref()
            && let Some(event_id) = event.raw["event_id"].as_str()
            && !redacted.contains(event_id)
            && let Some(uri) = event.raw["content"]["file"]["url"].as_str()
            && media::media_id(&opened.session, uri).ok().as_deref() == Some(&media_id_normalized)
        {
            redact_ids.insert(event_id.into());
        }
    }
    let mut to_redact = Vec::new();
    for event_id in &redact_ids {
        let event = events
            .iter()
            .find(|e| e.raw["event_id"] == *event_id)
            .ok_or_else(|| Error::new("cleanup event was not found in complete room history"))?;
        if redacted.contains(event_id) {
            continue;
        }
        let event_media = event.raw["content"]["file"]["url"]
            .as_str()
            .ok_or_else(|| Error::new("cleanup event is not an encrypted attachment"))?;
        if !event.encrypted
            || event.raw["type"] != "m.room.message"
            || event.raw["content"]["msgtype"] != "m.file"
            || event.raw["sender"].as_str() != opened.session.user_id.as_deref()
            || media::media_id(&opened.session, event_media)? != media_id_normalized
        {
            return Err(Error::new(
                "cleanup event does not match this uploader and media",
            ));
        }
        to_redact.push(event_id);
    }
    if !to_redact.is_empty() {
        require_own_redaction_permission(opened, &room).await?;
    }
    delete_media_with_refresh(opened, media_id).await?;
    let room = vault::room(opened, id, false).await?;
    for event in to_redact {
        redact(&room, event).await.map_err(|e| {
            Error::partial(
                &e.to_string(),
                json!({
                    "code":"MUTATION_PARTIAL","outcome":"media-deleted-redaction-pending",
                    "vaultId":id,"mediaId":media_id,"eventId":event,"uploadReceipt":saved.first()
                }),
            )
        })?;
    }
    for receipt in saved {
        opened.profile.remove(&receipt.name)?;
    }
    Ok(json!({"cleanedUp":true,"vaultId":id,"mediaId":media_id}))
}
