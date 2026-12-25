//! Public MAS OAuth endpoints backed by `matrix-sdk`'s native `Client::oauth()`.
//! Authority is discovered, origin-checked, persisted, and verified on refresh;
//! passwords never enter Matrix login or a proprietary authentication endpoint.
use crate::{
    output::{Context, Error, Result},
    profile::{Profile, private_dir},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use matrix_sdk::{
    Client, SessionMeta, SessionTokens,
    authentication::oauth::{
        ClientId, ClientRegistrationData, DeviceCodeLoginError, OAuthSession, UserSession,
        registration::{ApplicationType, ClientMetadata, Localized, OAuthGrantType},
    },
    config::RequestConfig,
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    ruma::{
        ServerName,
        api::client::discovery::get_authorization_server_metadata::v1::AuthorizationServerMetadata,
        serde::Raw,
    },
    utils::UrlOrQuery,
};
use reqwest::{Method, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    future::Future,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use url::Url;

const CLIENT_URI: &str = "https://telecrypt.io/";
const DEVICE_REDIRECT: &str = "https://telecrypt.io/";

pub fn http() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .user_agent("telecrypt-io/".to_owned() + env!("CARGO_PKG_VERSION"))
        .build()
        .context("cannot initialize HTTPS client")
}

/// Media transfer client: bounded connect and read-idle timeouts without a 30s total ceiling
/// so 128 MiB uploads and downloads succeed on modest links while stalled connections fail.
pub fn media_http() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .user_agent("telecrypt-io/".to_owned() + env!("CARGO_PKG_VERSION"))
        .build()
        .context("cannot initialize media HTTPS client")
}

pub fn endpoint(value: &str) -> Result<Url> {
    let url = Url::parse(value).context("invalid discovered service URL")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || local && url.scheme() == "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(Error::new(
            "service URLs require HTTPS (HTTP is allowed only on loopback), without credentials or fragments",
        ));
    }
    Ok(url)
}

pub fn random_id(bytes: usize) -> Result<String> {
    let mut buffer = vec![0; bytes];
    getrandom::fill(&mut buffer).context("OS random source failed")?;
    Ok(URL_SAFE_NO_PAD.encode(buffer))
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Authority {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    #[serde(default)]
    pub registration_endpoint: Option<String>,
    pub revocation_endpoint: Option<String>,
    pub device_authorization_endpoint: Option<String>,
}

impl Authority {
    fn from_metadata(meta: &AuthorizationServerMetadata) -> Result<Self> {
        let issuer_url = endpoint(meta.issuer.as_str())?;
        if issuer_url.query().is_some() {
            return Err(Error::new("invalid OIDC issuer"));
        }
        for url in [
            &meta.authorization_endpoint,
            &meta.token_endpoint,
            &meta.revocation_endpoint,
        ]
        .into_iter()
        .chain(meta.registration_endpoint.as_ref())
        .chain(meta.device_authorization_endpoint.as_ref())
        {
            let ep = endpoint(url.as_str())?;
            if ep.origin() != issuer_url.origin() {
                return Err(Error::new(
                    "OIDC discovered endpoint origin does not match issuer origin",
                ));
            }
        }
        Ok(Self {
            issuer: meta.issuer.to_string(),
            authorization_endpoint: meta.authorization_endpoint.to_string(),
            token_endpoint: meta.token_endpoint.to_string(),
            registration_endpoint: meta.registration_endpoint.as_ref().map(ToString::to_string),
            revocation_endpoint: Some(meta.revocation_endpoint.to_string()),
            device_authorization_endpoint: meta
                .device_authorization_endpoint
                .as_ref()
                .map(ToString::to_string),
        })
    }

    fn matches_discovered(&self, discovered: &Self) -> bool {
        self.issuer == discovered.issuer
            && self.authorization_endpoint == discovered.authorization_endpoint
            && self.token_endpoint == discovered.token_endpoint
            && self.registration_endpoint == discovered.registration_endpoint
            && (self.revocation_endpoint.is_none()
                || self.revocation_endpoint == discovered.revocation_endpoint)
            && self.device_authorization_endpoint == discovered.device_authorization_endpoint
    }
}

pub async fn build_client(
    http: &reqwest::Client,
    homeserver: &str,
    db: Option<&Path>,
) -> Result<Client> {
    let base = endpoint(homeserver)?;
    if base.path() != "/" || base.query().is_some() {
        return Err(Error::new("homeserver must be an origin URL"));
    }
    let mut builder = Client::builder()
        .homeserver_url(homeserver)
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
        );
    if let Some(db) = db {
        private_dir(db)?;
        builder = builder.sqlite_store(db, None);
    }
    builder
        .build()
        .await
        .context("cannot initialize Matrix SDK client")
}

pub async fn discover_on(
    client: &Client,
    homeserver: &str,
    server_name: &str,
) -> Result<Authority> {
    let base = endpoint(homeserver)?;
    if base.path() != "/" || base.query().is_some() {
        return Err(Error::new("homeserver must be an origin URL"));
    }
    ServerName::parse(server_name).context("invalid Matrix server name")?;
    let meta = client
        .oauth()
        .server_metadata()
        .await
        .context("OIDC discovery failed")?;
    Authority::from_metadata(&meta)
}

pub async fn discover(
    http: &reqwest::Client,
    homeserver: &str,
    server_name: &str,
) -> Result<Authority> {
    let client = build_client(http, homeserver, None).await?;
    discover_on(&client, homeserver, server_name).await
}

fn client_metadata(redirect_uri: &str) -> Result<Raw<ClientMetadata>> {
    let mut meta = ClientMetadata::new(
        ApplicationType::Native,
        vec![
            OAuthGrantType::AuthorizationCode {
                redirect_uris: vec![
                    Url::parse(redirect_uri).context("invalid OAuth redirect URI")?,
                ],
            },
            OAuthGrantType::DeviceCode,
        ],
        Localized::new(Url::parse(CLIENT_URI).expect("constant client URI"), []),
    );
    meta.client_name = Some(Localized::new("TeleCrypt.io CLI".to_owned(), []));
    Raw::new(&meta).context("cannot encode OAuth client metadata")
}

pub async fn response_json(response: Response, operation: &str) -> Result<Value> {
    let status = response.status();
    if !status.is_success() {
        let data: Value = response.json().await.unwrap_or_default();
        let code = data["errcode"]
            .as_str()
            .or_else(|| data["error"].as_str())
            .unwrap_or("HTTP_ERROR");
        // Never echo server-controlled descriptions or arbitrary codes (which may contain secrets).
        let safe_code = match code {
            "M_UNKNOWN_TOKEN"
            | "M_NOT_FOUND"
            | "M_INVALID_PARAM"
            | "M_FORBIDDEN"
            | "authorization_pending"
            | "slow_down"
            | "expired_token"
            | "access_denied"
            | "invalid_grant"
            | "invalid_client"
            | "unauthorized_client" => code,
            _ => "HTTP_ERROR",
        };
        return Err(Error::code(
            format!("{operation} failed (HTTP {}, {safe_code})", status.as_u16()),
            safe_code,
        ));
    }
    response
        .json()
        .await
        .context("service returned invalid JSON")
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub homeserver: String,
    pub server_name: String,
    pub authority: Authority,
    pub client_id: String,
    pub device_id: String,
    pub user_id: Option<String>,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: u64,
}

impl Session {
    pub fn load(profile: &Profile) -> Result<Self> {
        let s: Self = profile
            .read("session.json")?
            .ok_or_else(|| Error::new("not logged in; run storage login"))?;
        endpoint(&s.homeserver)?;
        if s.device_id.is_empty() || s.client_id.is_empty() || s.authority.issuer.is_empty() {
            return Err(Error::new(
                "session lacks device or OIDC authority binding; log in again",
            ));
        }
        Ok(s)
    }

    pub fn oauth_session(&self) -> Result<OAuthSession> {
        let user_id = self
            .user_id
            .as_ref()
            .ok_or_else(|| Error::new("session lacks confirmed Matrix user ID"))?
            .parse()
            .context("invalid saved Matrix user ID")?;
        Ok(OAuthSession {
            client_id: ClientId::new(self.client_id.clone()),
            user: UserSession {
                meta: SessionMeta {
                    user_id,
                    device_id: self.device_id.as_str().into(),
                },
                tokens: SessionTokens {
                    access_token: self.access_token.clone(),
                    refresh_token: self.refresh_token.clone(),
                },
            },
        })
    }

    pub async fn refresh_on(
        &mut self,
        client: &Client,
        profile: &Profile,
        force: bool,
    ) -> Result<bool> {
        if !force && self.expires_at > now().saturating_add(120) {
            return Ok(false);
        }
        if self.refresh_token.is_none() {
            return Err(Error::new("access token cannot be refreshed; log in again"));
        }
        let discovered = discover_on(client, &self.homeserver, &self.server_name).await?;
        if !self.authority.matches_discovered(&discovered) {
            return Err(Error::new(
                "OIDC authority or endpoints changed; session retained for inspection",
            ));
        }
        client
            .oauth()
            .refresh_access_token()
            .await
            .context("OIDC token refresh failed")?;
        let tokens = client
            .session_tokens()
            .ok_or_else(|| Error::new("OIDC response lacks access token"))?;
        if tokens.access_token.is_empty() {
            return Err(Error::new("OIDC response lacks access token"));
        }
        self.access_token = tokens.access_token;
        self.refresh_token = tokens.refresh_token;
        self.expires_at = now().saturating_add(300);
        profile.write("session.json", self)?;
        Ok(true)
    }

    pub async fn refresh(
        &mut self,
        http: &reqwest::Client,
        profile: &Profile,
        force: bool,
    ) -> Result<()> {
        if !force && self.expires_at > now().saturating_add(120) {
            return Ok(());
        }
        if self.refresh_token.is_none() {
            return Err(Error::new("access token cannot be refreshed; log in again"));
        }
        let client = build_client(http, &self.homeserver, None).await?;
        client
            .oauth()
            .restore_session(self.oauth_session()?, Default::default())
            .await
            .context("cannot restore OAuth session for refresh")?;
        self.refresh_on(&client, profile, force).await?;
        Ok(())
    }

    pub async fn request(
        &self,
        client: &reqwest::Client,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value> {
        let url = endpoint(&self.homeserver)?
            .join(path)
            .context("invalid Matrix API path")?;
        let mut req = client.request(method, url).bearer_auth(&self.access_token);
        if let Some(body) = body {
            req = req.json(body);
        }
        response_json(
            req.send().await.context("Matrix request failed")?,
            "Matrix request",
        )
        .await
    }
}

fn cached_client_id(profile: &Profile, issuer: &str, redirect_uri: &str) -> Result<Option<String>> {
    let key = format!("{issuer}\n{redirect_uri}");
    let cache: std::collections::BTreeMap<String, String> =
        profile.read("oidc-clients.json")?.unwrap_or_default();
    Ok(cache.get(&key).filter(|s| !s.is_empty()).cloned())
}

fn save_cached_client_id(
    profile: &Profile,
    issuer: &str,
    redirect_uri: &str,
    client_id: &str,
) -> Result<()> {
    let key = format!("{issuer}\n{redirect_uri}");
    let mut cache: std::collections::BTreeMap<String, String> =
        profile.read("oidc-clients.json")?.unwrap_or_default();
    if cache.get(&key).map(String::as_str) != Some(client_id) {
        cache.insert(key, client_id.to_owned());
        profile.write("oidc-clients.json", &cache)?;
    }
    Ok(())
}

fn evict_cached_client(profile: &Profile, issuer: &str, redirect_uri: &str) -> Result<()> {
    let key = format!("{issuer}\n{redirect_uri}");
    let mut cache: std::collections::BTreeMap<String, String> =
        profile.read("oidc-clients.json")?.unwrap_or_default();
    if cache.remove(&key).is_some() {
        profile.write("oidc-clients.json", &cache)?;
    }
    Ok(())
}

fn persist_pending_tokens(
    client: &Client,
    profile: &Profile,
    homeserver: &str,
    server_name: &str,
    authority: &Authority,
    device_id: &str,
) {
    if let (Some(tokens), Some(client_id)) = (client.session_tokens(), client.oauth().client_id()) {
        let pending = Session {
            homeserver: homeserver.to_owned(),
            server_name: server_name.to_owned(),
            authority: authority.clone(),
            client_id: client_id.as_str().to_owned(),
            device_id: device_id.to_owned(),
            user_id: None,
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            expires_at: now().saturating_add(300),
        };
        let _ = profile.write("session.json", &pending);
    }
}

async fn finalize_oauth_session(
    client: &Client,
    profile: &Profile,
    homeserver: String,
    server_name: String,
    authority: Authority,
    device_id: String,
    expected_user: Option<&str>,
) -> Result<Session> {
    let full = client
        .oauth()
        .full_session()
        .ok_or_else(|| Error::new("OAuth login did not produce a Matrix session"))?;
    let mut session = Session {
        homeserver,
        server_name,
        authority,
        client_id: full.client_id.as_str().to_owned(),
        device_id,
        user_id: None,
        access_token: full.user.tokens.access_token,
        refresh_token: full.user.tokens.refresh_token,
        expires_at: now().saturating_add(300),
    };
    profile.write("session.json", &session)?;
    let whoami = client
        .whoami()
        .await
        .context("Matrix did not confirm user identity")?;
    let user = whoami.user_id.as_str();
    if whoami.user_id.server_name().as_str() != session.server_name
        || expected_user.is_some_and(|e| e != user)
        || whoami.device_id.as_deref().map(AsRef::as_ref) != Some(session.device_id.as_str())
    {
        return Err(Error::new(
            "Matrix identity does not match the requested account/device; run logout to revoke this pending session",
        ));
    }
    session.user_id = Some(user.to_owned());
    profile.write("session.json", &session)?;
    client
        .encryption()
        .wait_for_e2ee_initialization_tasks()
        .await;
    Ok(session)
}

fn is_invalid_client_error(err: &DeviceCodeLoginError) -> bool {
    matches!(err, DeviceCodeLoginError::DeviceAuthorization(inner) if {
        let msg = inner.to_string();
        msg.contains("invalid_client") || msg.contains("unauthorized_client")
    })
}

pub async fn device_login<F, Fut>(
    profile: &Profile,
    http: &reqwest::Client,
    homeserver: String,
    server_name: String,
    expected_user: Option<&str>,
    on_code: F,
) -> Result<Session>
where
    F: FnOnce(Url, String) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let db = profile.path("db");
    let device_id = random_id(16)?;
    let mut client = build_client(http, &homeserver, Some(&db)).await?;
    let authority = discover_on(&client, &homeserver, &server_name).await?;
    if authority.device_authorization_endpoint.is_none() {
        return Err(Error::new(
            "OIDC issuer does not offer device authorization",
        ));
    }
    let reg_data = ClientRegistrationData::new(client_metadata(DEVICE_REDIRECT)?);
    let cached = cached_client_id(profile, &authority.issuer, DEVICE_REDIRECT)?;
    let login = if let Some(cached_id) = cached {
        client
            .oauth()
            .restore_registered_client(ClientId::new(cached_id));
        match client
            .oauth()
            .login_with_device_code(Some(device_id.as_str().into()), None, None)
            .await
        {
            Ok(login) => login,
            Err(err) if is_invalid_client_error(&err) => {
                evict_cached_client(profile, &authority.issuer, DEVICE_REDIRECT)?;
                drop(client);
                client = build_client(http, &homeserver, Some(&db)).await?;
                discover_on(&client, &homeserver, &server_name).await?;
                client
                    .oauth()
                    .login_with_device_code(Some(device_id.as_str().into()), Some(reg_data), None)
                    .await
                    .context("OIDC device authorization failed")?
            }
            Err(err) => return Err(err).context("OIDC device authorization failed"),
        }
    } else {
        client
            .oauth()
            .login_with_device_code(Some(device_id.as_str().into()), Some(reg_data), None)
            .await
            .context("OIDC device authorization failed")?
    };
    if let Some(client_id) = client.oauth().client_id() {
        save_cached_client_id(
            profile,
            &authority.issuer,
            DEVICE_REDIRECT,
            client_id.as_str(),
        )?;
    }
    let verify_url = endpoint(
        login
            .verification_uri_complete()
            .unwrap_or_else(|| login.verification_uri())
            .as_str(),
    )?;
    if verify_url.origin() != endpoint(&authority.issuer)?.origin() {
        return Err(Error::new(
            "OIDC verification URL origin does not match issuer origin",
        ));
    }
    let user_code = login.user_code().to_owned();
    on_code(verify_url, user_code).await?;
    if let Err(err) = login.finish().await {
        persist_pending_tokens(
            &client,
            profile,
            &homeserver,
            &server_name,
            &authority,
            &device_id,
        );
        return Err(err).context("OIDC device authorization failed");
    }
    finalize_oauth_session(
        &client,
        profile,
        homeserver,
        server_name,
        authority,
        device_id,
        expected_user,
    )
    .await
}

pub fn open_browser(uri: &str) {
    let _ = std::process::Command::new("xdg-open")
        .arg(uri)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

pub async fn login(
    profile: &Profile,
    homeserver: String,
    server_name: String,
    no_browser: bool,
) -> Result<Session> {
    login_with_opener(profile, homeserver, server_name, no_browser, |url| {
        open_browser(url.as_str());
    })
    .await
}

pub(super) async fn login_with_opener(
    profile: &Profile,
    homeserver: String,
    server_name: String,
    no_browser: bool,
    opener: impl FnOnce(&Url),
) -> Result<Session> {
    if profile.read::<Value>("session.json")?.is_some()
        || profile.read::<Value>("logout.json")?.is_some()
    {
        return Err(Error::new(
            "profile already has session/logout state; run logout first",
        ));
    }
    let http = http()?;
    if no_browser {
        return device_login(
            profile,
            &http,
            homeserver,
            server_name,
            None,
            |uri, code| async move {
                eprintln!("Open {uri} and enter code {code}");
                Ok(())
            },
        )
        .await;
    }

    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let db = profile.path("db");
    let client = build_client(&http, &homeserver, Some(&db)).await?;
    let authority = discover_on(&client, &homeserver, &server_name).await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .context("cannot bind OAuth loopback callback")?;
    let redirect = format!(
        "http://{}/callback",
        listener
            .local_addr()
            .context("cannot inspect OAuth callback")?
    );
    let device_id = random_id(16)?;
    let reg_data = ClientRegistrationData::new(client_metadata(&redirect)?);
    let auth = client
        .oauth()
        .login(
            Url::parse(&redirect).context("invalid OAuth redirect URI")?,
            Some(device_id.as_str().into()),
            Some(reg_data),
            None,
        )
        .build()
        .await
        .context("OAuth authorization setup failed")?;
    eprintln!("Open {}", auth.url);
    opener(&auth.url);
    let expected_state = auth.state.secret().to_owned();
    let expected_issuer = Url::parse(&authority.issuer).ok();
    let callback_url = tokio::time::timeout(Duration::from_secs(300), async {
        loop {
            let (mut stream, _) = listener.accept().await.context("OAuth callback failed")?;
            let mut bytes = Vec::new();
            let mut reader = BufReader::new((&mut stream).take(16384));
            let read = tokio::time::timeout(
                Duration::from_secs(5),
                reader.read_until(b'\n', &mut bytes),
            )
            .await;
            drop(reader);
            let Ok(Ok(n)) = read else {
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                continue;
            };
            if n == 0 {
                continue;
            }
            let Ok(request_text) = std::str::from_utf8(&bytes) else {
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                continue;
            };
            let line = request_text.lines().next().unwrap_or("");
            let Some(target) = line
                .strip_prefix("GET ")
                .and_then(|s| s.split_once(' '))
                .map(|(s, _)| s)
            else {
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                continue;
            };
            let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else {
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                continue;
            };
            let fields: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
            if url.path() != "/callback" || fields.get("state") != Some(&expected_state) {
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                continue;
            }
            let _ = stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 34\r\nConnection: close\r\n\r\nYou can close this browser window.",
                )
                .await;
            if let Some(iss) = fields.get("iss")
                && Url::parse(iss).ok() != expected_issuer
            {
                return Err(Error::new("OAuth callback issuer mismatch"));
            }
            return Ok(url);
        }
    })
    .await
    .context("OAuth browser approval timed out")??;

    if let Err(err) = client
        .oauth()
        .finish_login(UrlOrQuery::Url(callback_url))
        .await
    {
        persist_pending_tokens(
            &client,
            profile,
            &homeserver,
            &server_name,
            &authority,
            &device_id,
        );
        return Err(err).context("OAuth code exchange failed");
    }
    finalize_oauth_session(
        &client,
        profile,
        homeserver,
        server_name,
        authority,
        device_id,
        None,
    )
    .await
}
