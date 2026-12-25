//! Public MAS OAuth endpoints. Authority is discovered, persisted, and checked;
//! passwords never enter Matrix login or a proprietary authentication endpoint.
use crate::{
    output::{Context, Error, Result},
    profile::Profile,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Method, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Digest;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use url::Url;

pub fn http() -> Result<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .user_agent("telecrypt-io/".to_owned() + env!("CARGO_PKG_VERSION"))
        .build()
        .context("cannot initialize HTTPS client")
}

/// Media transfer client: bounded connect and read-idle timeouts without a 30s total ceiling
/// so 128 MiB uploads and downloads succeed on modest links while stalled connections fail.
pub fn media_http() -> Result<Client> {
    Client::builder()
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
    pub registration_endpoint: String,
    pub revocation_endpoint: Option<String>,
    pub device_authorization_endpoint: Option<String>,
}

pub async fn discover(client: &Client, homeserver: &str, server_name: &str) -> Result<Authority> {
    let base = endpoint(homeserver)?;
    if base.path() != "/" || base.query().is_some() {
        return Err(Error::new("homeserver must be an origin URL"));
    }
    let mut issuer = None;
    for path in [
        "/_matrix/client/v1/auth_metadata",
        "/_matrix/client/unstable/org.matrix.msc2965/auth_metadata",
        "/.well-known/matrix/client",
    ] {
        let response = client
            .get(base.join(path).context("invalid discovery path")?)
            .send()
            .await
            .context("Matrix auth discovery request failed")?;
        if response.status().as_u16() == 404 {
            continue;
        }
        let data = response_json(response, "Matrix auth discovery").await?;
        issuer = data["issuer"]
            .as_str()
            .or_else(|| data["m.authentication"]["issuer"].as_str())
            .or_else(|| data["org.matrix.msc2965.authentication"]["issuer"].as_str())
            .map(str::to_owned);
        if issuer.is_some() {
            break;
        }
    }
    if issuer.is_none() {
        matrix_sdk::ruma::ServerName::parse(server_name).context("invalid Matrix server name")?;
        let url = endpoint(&format!("https://{server_name}/.well-known/matrix/client"))?;
        let response = client
            .get(url)
            .send()
            .await
            .context("Matrix server discovery failed")?;
        let data = response_json(response, "Matrix server discovery").await?;
        issuer = data["m.authentication"]["issuer"]
            .as_str()
            .or_else(|| data["org.matrix.msc2965.authentication"]["issuer"].as_str())
            .map(str::to_owned);
    }
    let issuer = issuer.ok_or_else(|| {
        Error::new("homeserver did not advertise an OIDC issuer; no authority will be guessed")
    })?;
    let issuer_url = endpoint(&issuer)?;
    if issuer_url.query().is_some() {
        return Err(Error::new("invalid OIDC issuer"));
    }
    let discovery = format!(
        "{}/.well-known/openid-configuration",
        issuer.trim_end_matches('/')
    );
    let data = response_json(
        client
            .get(endpoint(&discovery)?)
            .send()
            .await
            .context("OIDC discovery failed")?,
        "OIDC discovery",
    )
    .await?;
    if data["issuer"].as_str() != Some(&issuer) {
        return Err(Error::new("OIDC issuer does not match Matrix discovery"));
    }
    let authority: Authority =
        serde_json::from_value(data).context("OIDC metadata lacks required endpoints")?;
    for value in [
        &authority.authorization_endpoint,
        &authority.token_endpoint,
        &authority.registration_endpoint,
    ]
    .into_iter()
    .chain(authority.revocation_endpoint.as_ref())
    .chain(authority.device_authorization_endpoint.as_ref())
    {
        let ep = endpoint(value)?;
        if ep.origin() != issuer_url.origin() {
            return Err(Error::new(
                "OIDC discovered endpoint origin does not match issuer origin",
            ));
        }
    }
    Ok(authority)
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

    pub async fn refresh(&mut self, client: &Client, profile: &Profile, force: bool) -> Result<()> {
        if !force && self.expires_at > now().saturating_add(120) {
            return Ok(());
        }
        if self.refresh_token.is_none() {
            return Err(Error::new("access token cannot be refreshed; log in again"));
        }
        let discovered = discover(client, &self.homeserver, &self.server_name).await?;
        if discovered != self.authority {
            return Err(Error::new(
                "OIDC authority or endpoints changed; session retained for inspection",
            ));
        }
        let scope = format!(
            "urn:matrix:client:api:* urn:matrix:client:device:{}",
            self.device_id
        );
        let fields = [
            ("scope", scope.as_str()),
            ("grant_type", "refresh_token"),
            ("refresh_token", self.refresh_token.as_deref().unwrap()),
            ("client_id", &self.client_id),
        ];
        let data = response_json(
            client
                .post(endpoint(&self.authority.token_endpoint)?)
                .form(&fields)
                .send()
                .await
                .context("OIDC token refresh request failed")?,
            "OIDC token refresh",
        )
        .await?;
        self.apply_tokens(&data)?;
        profile.write("session.json", self)
    }

    fn apply_tokens(&mut self, data: &Value) -> Result<()> {
        if !data["token_type"]
            .as_str()
            .is_some_and(|s| s.eq_ignore_ascii_case("bearer"))
        {
            return Err(Error::new("OIDC response is not a bearer token"));
        }
        self.access_token = data["access_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| Error::new("OIDC response lacks access token"))?
            .into();
        if let Some(refresh) = data["refresh_token"].as_str() {
            self.refresh_token = Some(refresh.into());
        }
        self.expires_at = now().saturating_add(data["expires_in"].as_u64().unwrap_or(300));
        Ok(())
    }

    pub async fn request(
        &self,
        client: &Client,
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

pub async fn get_or_register_client(
    client: &Client,
    profile: &Profile,
    authority: &Authority,
    redirect_uri: &str,
) -> Result<String> {
    let key = format!("{}\n{redirect_uri}", authority.issuer);
    let mut cache: std::collections::BTreeMap<String, String> =
        profile.read("oidc-clients.json")?.unwrap_or_default();
    if let Some(id) = cache.get(&key).filter(|s| !s.is_empty()) {
        return Ok(id.clone());
    }
    let id = register_client(client, authority, redirect_uri).await?;
    cache.insert(key, id.clone());
    profile.write("oidc-clients.json", &cache)?;
    Ok(id)
}

pub fn evict_cached_client(profile: &Profile, issuer: &str, redirect_uri: &str) -> Result<()> {
    let key = format!("{issuer}\n{redirect_uri}");
    let mut cache: std::collections::BTreeMap<String, String> =
        profile.read("oidc-clients.json")?.unwrap_or_default();
    if cache.remove(&key).is_some() {
        profile.write("oidc-clients.json", &cache)?;
    }
    Ok(())
}

pub async fn register_client(
    client: &Client,
    authority: &Authority,
    redirect_uri: &str,
) -> Result<String> {
    let data = json!({"application_type":"native", "client_name":"TeleCrypt.io CLI", "client_uri":"https://telecrypt.io/", "redirect_uris":[redirect_uri], "grant_types":["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:device_code"], "response_types":["code"], "token_endpoint_auth_method":"none"});
    let result = response_json(
        client
            .post(endpoint(&authority.registration_endpoint)?)
            .json(&data)
            .send()
            .await
            .context("OIDC client registration failed")?,
        "OIDC client registration",
    )
    .await?;
    result["client_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| Error::new("OIDC client registration returned no client ID"))
}

pub struct DeviceGrant {
    pub device_code: String,
    pub user_code: String,
    pub uri: String,
    pub interval: u64,
    pub expires: u64,
}

pub async fn device_grant(client: &Client, s: &Session) -> Result<DeviceGrant> {
    let url = s
        .authority
        .device_authorization_endpoint
        .as_ref()
        .ok_or_else(|| Error::new("OIDC issuer does not offer device authorization"))?;
    let scope = format!(
        "urn:matrix:client:api:* urn:matrix:client:device:{}",
        s.device_id
    );
    let data = response_json(
        client
            .post(endpoint(url)?)
            .form(&[("client_id", &s.client_id), ("scope", &scope)])
            .send()
            .await
            .context("OIDC device authorization failed")?,
        "OIDC device authorization",
    )
    .await?;
    let field = |key: &str| {
        data[key]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Error::new("OIDC device authorization is incomplete"))
    };
    let uri = data["verification_uri_complete"]
        .as_str()
        .or_else(|| data["verification_uri"].as_str())
        .ok_or_else(|| Error::new("OIDC device authorization lacks verification URL"))?;
    let verify_url = endpoint(uri)?;
    if verify_url.origin() != endpoint(&s.authority.issuer)?.origin() {
        return Err(Error::new(
            "OIDC verification URL origin does not match issuer origin",
        ));
    }
    Ok(DeviceGrant {
        device_code: field("device_code")?,
        user_code: field("user_code")?,
        uri: uri.into(),
        interval: data["interval"].as_u64().unwrap_or(5).max(1),
        expires: now() + data["expires_in"].as_u64().unwrap_or(300).min(600),
    })
}

pub async fn finish_device(
    client: &Client,
    s: &mut Session,
    grant: &DeviceGrant,
    profile: &Profile,
) -> Result<()> {
    let mut interval = grant.interval;
    while now() < grant.expires {
        let response = client
            .post(endpoint(&s.authority.token_endpoint)?)
            .form(&[
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("device_code", &grant.device_code),
                ("client_id", &s.client_id),
            ])
            .send()
            .await
            .context("OIDC device token request failed")?;
        match response_json(response, "OIDC device authorization").await {
            Ok(data) => {
                s.apply_tokens(&data)?;
                profile.write("session.json", s)?;
                return Ok(());
            }
            Err(e) if e.details["code"] == "authorization_pending" => {}
            Err(e) if e.details["code"] == "slow_down" => interval += 5,
            Err(e) => return Err(e),
        }
        tokio::time::sleep(Duration::from_secs(interval.min(60))).await;
    }
    Err(Error::new("OIDC device authorization expired"))
}

pub async fn verify_identity(
    client: &Client,
    s: &mut Session,
    profile: &Profile,
    expected: Option<&str>,
) -> Result<()> {
    let data = s
        .request(
            client,
            Method::GET,
            "/_matrix/client/v3/account/whoami",
            None,
        )
        .await?;
    let user = data["user_id"]
        .as_str()
        .ok_or_else(|| Error::new("Matrix did not confirm user identity"))?;
    let parsed =
        matrix_sdk::ruma::UserId::parse(user).context("Matrix returned invalid user identity")?;
    if parsed.server_name().as_str() != s.server_name
        || expected.is_some_and(|e| e != user)
        || data["device_id"].as_str() != Some(&s.device_id)
    {
        return Err(Error::new(
            "Matrix identity does not match the requested account/device; run logout to revoke this pending session",
        ));
    }
    s.user_id = Some(user.into());
    profile.write("session.json", s)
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
    let client = http()?;
    let authority = discover(&client, &homeserver, &server_name).await?;
    let mut session = Session {
        homeserver,
        server_name,
        authority,
        client_id: String::new(),
        device_id: random_id(16)?,
        user_id: None,
        access_token: String::new(),
        refresh_token: None,
        expires_at: 0,
    };
    if no_browser {
        const DEVICE_REDIRECT: &str = "https://telecrypt.io/";
        session.client_id =
            get_or_register_client(&client, profile, &session.authority, DEVICE_REDIRECT).await?;
        let grant = match device_grant(&client, &session).await {
            Ok(grant) => grant,
            Err(err)
                if matches!(
                    err.details["code"].as_str(),
                    Some("invalid_client" | "unauthorized_client")
                ) =>
            {
                evict_cached_client(profile, &session.authority.issuer, DEVICE_REDIRECT)?;
                session.client_id =
                    get_or_register_client(&client, profile, &session.authority, DEVICE_REDIRECT)
                        .await?;
                device_grant(&client, &session).await?
            }
            Err(err) => return Err(err),
        };
        eprintln!("Open {} and enter code {}", grant.uri, grant.user_code);
        finish_device(&client, &mut session, &grant, profile).await?;
    } else {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .context("cannot bind OAuth loopback callback")?;
        let redirect = format!(
            "http://{}/callback",
            listener
                .local_addr()
                .context("cannot inspect OAuth callback")?
        );
        session.client_id = register_client(&client, &session.authority, &redirect).await?;
        let verifier = random_id(32)?;
        let challenge = URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(verifier.as_bytes()));
        let state = random_id(32)?;
        let mut auth = endpoint(&session.authority.authorization_endpoint)?;
        let scope = format!(
            "urn:matrix:client:api:* urn:matrix:client:device:{}",
            session.device_id
        );
        auth.query_pairs_mut().extend_pairs([
            ("response_type", "code"),
            ("client_id", &session.client_id),
            ("redirect_uri", &redirect),
            ("scope", &scope),
            ("state", &state),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
        ]);
        eprintln!("Open {auth}");
        opener(&auth);
        let code = tokio::time::timeout(Duration::from_secs(300), async {
            loop {
                let (mut stream, _) = listener.accept().await.context("OAuth callback failed")?;
                let mut bytes = Vec::new();
                let mut reader = BufReader::new((&mut stream).take(16384));
                let read = tokio::time::timeout(Duration::from_secs(5), reader.read_until(b'\n', &mut bytes)).await;
                drop(reader);
                let Ok(Ok(n)) = read else {
                    let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    continue;
                };
                if n == 0 {
                    continue;
                }
                let Ok(request_text) = std::str::from_utf8(&bytes) else {
                    let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    continue;
                };
                let line = request_text.lines().next().unwrap_or("");
                let Some(target) = line.strip_prefix("GET ").and_then(|s| s.split_once(' ')).map(|(s, _)| s) else {
                    let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    continue;
                };
                let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else {
                    let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    continue;
                };
                let fields: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
                if url.path() != "/callback" || fields.get("state") != Some(&state) { let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await; continue; }
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 33\r\nConnection: close\r\n\r\nYou can close this browser window.").await;
                if fields.get("iss").is_some_and(|iss| iss != &session.authority.issuer) { return Err(Error::new("OAuth callback issuer mismatch")); }
                return fields.get("code").cloned().ok_or_else(|| Error::new("OAuth authorization was rejected"));
            }
        }).await.context("OAuth browser approval timed out")??;
        let data = response_json(
            client
                .post(endpoint(&session.authority.token_endpoint)?)
                .form(&[
                    ("grant_type", "authorization_code"),
                    ("client_id", &session.client_id),
                    ("redirect_uri", &redirect),
                    ("code", &code),
                    ("code_verifier", verifier.as_str()),
                ])
                .send()
                .await
                .context("OAuth code exchange failed")?,
            "OAuth code exchange",
        )
        .await?;
        session.apply_tokens(&data)?;
        profile.write("session.json", &session)?;
    }
    verify_identity(&client, &mut session, profile, None).await?;
    Ok(session)
}
