use crate::{
    files, keysafe,
    oidc::{self, Session},
    output::{Context, Error, Result},
    profile::{Profile, private_dir},
};
use matrix_sdk::{
    Client, SessionMeta, SessionTokens,
    authentication::matrix::MatrixSession,
    config::{RequestConfig, SyncSettings},
    encryption::{BackupDownloadStrategy, EncryptionSettings},
};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

pub struct Opened {
    pub(crate) client: Option<Client>,
    pub http: reqwest::Client,
    pub media_http: reqwest::Client,
    pub session: Session,
    pub profile: Profile,
}

impl Opened {
    pub fn client(&self) -> &Client {
        self.client
            .as_ref()
            .expect("opened Matrix client is initialized")
    }
    async fn build_client(
        http: &reqwest::Client,
        profile: &Profile,
        session: &Session,
    ) -> Result<Client> {
        let db = profile.path("db");
        private_dir(&db)?;
        let client = Client::builder()
            .homeserver_url(&session.homeserver)
            .sqlite_store(db, None)
            .http_client(http.clone())
            .request_config(
                RequestConfig::default()
                    .timeout(Duration::from_secs(30))
                    .retry_limit(2),
            )
            .with_encryption_settings(EncryptionSettings {
                auto_enable_cross_signing: false,
                auto_enable_backups: false,
                backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
            })
            .with_room_key_recipient_strategy(
                matrix_sdk_crypto::CollectStrategy::IdentityBasedStrategy,
            )
            .build()
            .await
            .context("cannot open native Matrix SQLite stores")?;
        // Refresh is explicitly performed against the persisted OIDC authority.
        // Do not hand MAS refresh tokens to the Matrix /refresh endpoint.
        client
            .matrix_auth()
            .restore_session(
                MatrixSession {
                    meta: SessionMeta {
                        user_id: session
                            .user_id
                            .as_ref()
                            .unwrap()
                            .parse()
                            .context("invalid saved Matrix user ID")?,
                        device_id: session.device_id.as_str().into(),
                    },
                    tokens: SessionTokens {
                        access_token: session.access_token.clone(),
                        refresh_token: None,
                    },
                },
                Default::default(),
            )
            .await
            .context("cannot restore Matrix device from SQLite")?;
        client
            .encryption()
            .wait_for_e2ee_initialization_tasks()
            .await;
        Ok(client)
    }

    pub async fn open(profile: &Profile) -> Result<Self> {
        Self::open_with_sync(profile, true).await
    }

    pub async fn open_with_sync(profile: &Profile, initial_sync: bool) -> Result<Self> {
        if profile.read::<Value>("logout.json")?.is_some() {
            return Err(Error::new("logout is incomplete; retry storage logout"));
        }
        let http = oidc::http()?;
        let media_http = oidc::media_http()?;
        let mut session = Session::load(profile)?;
        if session.user_id.is_none() {
            return Err(Error::new(
                "login identity is unconfirmed; run logout to revoke the pending session",
            ));
        }
        session.refresh(&http, profile, false).await?;
        let client = Self::build_client(&http, profile, &session).await?;
        let opened = Self {
            client: Some(client),
            http,
            media_http,
            session,
            profile: profile.clone(),
        };
        if initial_sync {
            opened.sync().await?;
        }
        Ok(opened)
    }

    pub async fn refresh_for_retry(&mut self) -> Result<()> {
        self.session
            .refresh(&self.http, &self.profile, true)
            .await?;
        // Drop the previous Client before reopening the same SQLite store directory.
        self.client.take();
        self.client = Some(Self::build_client(&self.http, &self.profile, &self.session).await?);
        self.sync().await?;
        Ok(())
    }

    pub async fn refresh_if_needed(&mut self) -> Result<bool> {
        if self.session.expires_at > oidc::now().saturating_add(120) {
            return Ok(false);
        }
        self.session
            .refresh(&self.http, &self.profile, false)
            .await?;
        // Drop the previous Client before reopening the same SQLite store directory.
        self.client.take();
        self.client = Some(Self::build_client(&self.http, &self.profile, &self.session).await?);
        self.sync().await?;
        Ok(true)
    }

    pub async fn sync(&self) -> Result<()> {
        self.client()
            .sync_once(SyncSettings::default().timeout(Duration::from_secs(0)))
            .await
            .context("Matrix synchronization failed")?;
        Ok(())
    }

    pub async fn settle(&self) -> Result<()> {
        let backups = self.client().encryption().backups();
        tokio::time::timeout(
            Duration::from_secs(60),
            std::future::IntoFuture::into_future(backups.wait_for_steady_state()),
        )
        .await
        .context("room-key backup timed out; retain this profile and retry key-safe setup")?
        .context("room-key backup failed; retain this profile and retry key-safe setup")?;
        self.profile.remove("backup-pending.json")?;
        files::settled_receipts(&self.profile)
    }

    pub fn mark_backup(&self) -> Result<()> {
        self.profile
            .write("backup-pending.json", &json!({"pending":true}))
    }

    pub async fn close(self) -> Result<()> {
        // No sync loop or automatic token-refresh task is started. SDK SQLite writes
        // are awaited by each operation; dropping this client releases its stores.
        let profile = self.profile.clone();
        drop(self);
        profile.validate_tree()
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogoutProgress {
    pub access_revoked: bool,
    pub refresh_revoked: bool,
    pub remote_done: bool,
}

pub fn logout_guard(
    profile: &Profile,
    abandon_recovery_key: bool,
    abandon_inaccessible_uploads: bool,
) -> Result<()> {
    if !abandon_inaccessible_uploads
        && files::receipts(profile)?
            .iter()
            .any(|r| r.outcome != "event-acknowledged-backup-pending")
    {
        return Err(Error::new(
            "pending upload receipts remain; settle or clean up uploads before logout (or use --abandon-inaccessible-uploads if vault access was lost)",
        ));
    }
    if keysafe::local(profile)?.pending.is_some() && !abandon_recovery_key {
        return Err(Error::new(
            "Recovery Key is unconfirmed; save it and run key-safe confirm-saved, or explicitly use logout --abandon-unconfirmed-recovery-key",
        ));
    }
    Ok(())
}

pub async fn revoke(profile: &Profile, http: &reqwest::Client) -> Result<()> {
    let mut progress: LogoutProgress = profile.read("logout.json")?.unwrap_or_default();
    if progress.remote_done {
        return profile.clear_after_logout();
    }
    let mut session = Session::load(profile)?;
    // From here, retries must go directly to revocation, never reopen the SDK
    // with an access token that may already have been revoked.
    profile.write("logout.json", &progress)?;
    if let Some(url) = &session.authority.revocation_endpoint {
        let mut failure = false;
        // Attempt both independently, even if the first request fails.
        for (hint, token, done) in [
            (
                "access_token",
                Some(session.access_token.as_str()),
                &mut progress.access_revoked,
            ),
            (
                "refresh_token",
                session.refresh_token.as_deref(),
                &mut progress.refresh_revoked,
            ),
        ] {
            if *done {
                continue;
            }
            if let Some(token) = token {
                let result = http
                    .post(oidc::endpoint(url)?)
                    .form(&[
                        ("token", token),
                        ("token_type_hint", hint),
                        ("client_id", &session.client_id),
                    ])
                    .send()
                    .await;
                match result {
                    Ok(response) if response.status().is_success() => *done = true,
                    _ => failure = true,
                }
            } else {
                *done = true;
            }
        }
        progress.remote_done = progress.access_revoked && progress.refresh_revoked;
        profile.write("logout.json", &progress)?;
        if failure {
            return Err(Error::new(
                "MAS token revocation is incomplete; profile retained; retry logout",
            ));
        }
    } else {
        let result = session
            .request(
                http,
                Method::POST,
                "/_matrix/client/v3/logout",
                Some(&json!({})),
            )
            .await;
        if let Err(e) = result {
            if e.details["code"] != "M_UNKNOWN_TOKEN" {
                profile.write("logout.json", &progress)?;
                return Err(e);
            }
            session.refresh(http, profile, true).await?;
            session
                .request(
                    http,
                    Method::POST,
                    "/_matrix/client/v3/logout",
                    Some(&json!({})),
                )
                .await?;
        }
        progress.remote_done = true;
        profile.write("logout.json", &progress)?;
    }
    profile.clear_after_logout()
}

pub async fn prepare_logout(
    profile: &Profile,
    abandon_recovery_key: bool,
    abandon_inaccessible_uploads: bool,
    local_only: bool,
) -> Result<bool> {
    let progress: Option<LogoutProgress> = profile.read("logout.json")?;
    if progress.as_ref().is_some_and(|p| p.remote_done) {
        profile.clear_after_logout()?;
        return Ok(false);
    }
    if progress.is_none() {
        logout_guard(profile, abandon_recovery_key, abandon_inaccessible_uploads)?;
    }
    if local_only {
        profile.clear_after_logout()?;
        return Ok(false);
    }
    let session: Option<Session> = profile.read("session.json")?;
    if session.is_none() {
        profile.clear_after_logout()?;
        return Ok(false);
    }
    if progress.is_none() && session.as_ref().unwrap().user_id.is_some() {
        let has_backup_pending_receipts = files::receipts(profile)?
            .iter()
            .any(|r| r.outcome == "event-acknowledged-backup-pending");
        let must_settle = keysafe::local(profile)?.ready
            || profile.read::<Value>("backup-pending.json")?.is_some()
            || has_backup_pending_receipts;
        if must_settle {
            let opened = Opened::open(profile).await?;
            let result = opened.settle().await;
            opened.close().await?;
            result?;
        }
    }
    Ok(true)
}
