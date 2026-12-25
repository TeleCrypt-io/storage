//! Public MAS registration and device-linking client built on open-source MAS
//! HTML form endpoints. Cookies stay in memory and redirects stay on MAS.
//!
//! Maintainer / MAS upgrade note:
//! MAS does not expose a public JSON registration API for end users. This module
//! relies on open-source Matrix Authentication Service's public endpoints
//! (verified against MAS 1.24.0):
//!   - GET/POST /register -> /register/password (fields: csrf, username, password,
//!     password_confirm, email, accept_terms)
//!   - POST /register/steps/*/verify-email (fields: csrf, code)
//!   - POST /register/steps/*/display-name (fields: csrf, action=skip)
//!   - GET/POST /link -> /device/* (fields: csrf, code; then csrf, confirm_device=on, action=consent)
//!
//! Whenever upgrading MAS in infra-salt, re-verify these routes and form fields
//! against the new MAS release and update this module if MAS changed them.
use crate::{
    oidc::{self, Session},
    output::{Context, Error, Result},
    profile::{Profile, new_private_file},
};
use reqwest::{Client, Method};
use scraper::{Html, Selector};
use serde_json::{Value, json};
use std::{
    io::{self, IsTerminal, Read, Write},
    path::PathBuf,
    time::Duration,
};
use url::Url;

pub struct Browser {
    client: Client,
    origin: Url,
}
pub struct Page {
    pub url: Url,
    pub html: String,
}

pub fn csrf(html: &str) -> Result<String> {
    Html::parse_document(html)
        .select(&Selector::parse("input[name=csrf]").expect("constant selector"))
        .next()
        .and_then(|e| e.value().attr("value"))
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| Error::new("MAS form has no CSRF token"))
}

impl Browser {
    pub fn new(issuer: &str) -> Result<Self> {
        let origin = oidc::endpoint(issuer)?
            .join("/")
            .context("invalid MAS origin")?;
        let client = Client::builder()
            .cookie_store(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .context("cannot create MAS browser session")?;
        Ok(Self { client, origin })
    }

    pub async fn request(
        &self,
        target: &str,
        fields: Option<&[(&str, &str)]>,
        completion: bool,
    ) -> Result<Page> {
        let mut url = self.origin.join(target).context("invalid MAS form URL")?;
        let mut post = fields;
        for _ in 0..10 {
            if url.origin() != self.origin.origin()
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Err(Error::new("MAS redirected outside its origin"));
            }
            if completion && post.is_none() && matches!(url.path(), "/" | "/welcome") {
                return Ok(Page {
                    url,
                    html: String::new(),
                });
            }
            let mut request = self.client.request(
                if post.is_some() {
                    Method::POST
                } else {
                    Method::GET
                },
                url.clone(),
            );
            if let Some(fields) = post {
                request = request.form(fields);
            }
            let response = request.send().await.context("MAS form request failed")?;
            if matches!(response.status().as_u16(), 302 | 303) {
                let location = response
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| Error::new("MAS redirect has no destination"))?;
                url = url.join(location).context("invalid MAS redirect")?;
                post = None;
                continue;
            }
            if !response.status().is_success() {
                return Err(Error::new(format!(
                    "MAS form returned HTTP {}",
                    response.status().as_u16()
                )));
            }
            return Ok(Page {
                url,
                html: response.text().await.context("cannot read MAS form")?,
            });
        }
        Err(Error::new("MAS exceeded its redirect limit"))
    }

    async fn register_from_page(
        &self,
        page: Page,
        username: &str,
        password: &str,
        email: &str,
        email_code: Option<&str>,
    ) -> std::result::Result<(), (Error, bool)> {
        let token = csrf(&page.html).map_err(|e| (e, true))?;
        let fields = [
            ("csrf", token.as_str()),
            ("username", username),
            ("password", password),
            ("password_confirm", password),
            ("email", email),
            ("accept_terms", "on"),
        ];
        let mut step = self
            .request(page.url.as_str(), Some(&fields), true)
            .await
            .map_err(|e| (e, false))?;
        // If MAS immediately returned the initial password form (e.g. validation
        // rejection such as taken username or invalid email), no account was created.
        if step.url.path() == "/register/password" {
            return Err((
                Error::new(
                    "MAS rejected registration or requires an unsupported registration step",
                ),
                true,
            ));
        }
        for _ in 0..3 {
            if matches!(step.url.path(), "/" | "/welcome") {
                return Ok(());
            }
            let token = csrf(&step.html).map_err(|e| (e, false))?;
            if step.url.path().starts_with("/register/steps/")
                && step.url.path().ends_with("/verify-email")
            {
                let code = match email_code {
                    Some("-") => {
                        let mut stderr = io::stderr().lock();
                        stderr
                            .write_all(b"Email verification code: ")
                            .and_then(|()| stderr.flush())
                            .context("cannot write email verification prompt")
                            .map_err(|e| (e, false))?;
                        drop(stderr);
                        secret_input(true, "MAS email verification code")
                            .await
                            .map_err(|e| (e, false))?
                    }
                    Some(code) => code.into(),
                    None => secret_input(false, "MAS email verification code")
                        .await
                        .map_err(|e| (e, false))?,
                };
                let code = code.trim();
                if code.len() != 6 || !code.bytes().all(|c| c.is_ascii_digit()) {
                    return Err((
                        Error::new("MAS email verification code must be six digits"),
                        false,
                    ));
                }
                let verified = self
                    .request(
                        step.url.as_str(),
                        Some(&[("csrf", &token), ("code", code)]),
                        true,
                    )
                    .await
                    .map_err(|e| (e, false))?;
                if verified.url.path() == step.url.path() {
                    return Err((
                        Error::new("MAS rejected the email verification code"),
                        false,
                    ));
                }
                step = verified;
            } else if step.url.path().starts_with("/register/steps/")
                && step.url.path().ends_with("/display-name")
            {
                step = self
                    .request(
                        step.url.as_str(),
                        Some(&[("csrf", &token), ("action", "skip")]),
                        true,
                    )
                    .await
                    .map_err(|e| (e, false))?;
            } else {
                return Err((
                    Error::new(
                        "MAS rejected registration or requires an unsupported registration step",
                    ),
                    false,
                ));
            }
        }
        if matches!(step.url.path(), "/" | "/welcome") {
            Ok(())
        } else {
            Err((Error::new("MAS registration did not complete"), false))
        }
    }

    pub async fn approve(&self, code: &str) -> Result<()> {
        let page = self.request("/link", None, false).await?;
        if page.url.path() != "/link" {
            return Err(Error::new("MAS did not offer device linking"));
        }
        let token = csrf(&page.html)?;
        let consent = self
            .request(
                page.url.as_str(),
                Some(&[("csrf", &token), ("code", code)]),
                false,
            )
            .await?;
        if !consent.url.path().starts_with("/device/") {
            return Err(Error::new("MAS did not offer device consent"));
        }
        let token = csrf(&consent.html)?;
        let result = self
            .request(
                consent.url.as_str(),
                Some(&[
                    ("csrf", &token),
                    ("confirm_device", "on"),
                    ("action", "consent"),
                ]),
                false,
            )
            .await?;
        if result.url != consent.url {
            return Err(Error::new("MAS device consent did not complete"));
        }
        Ok(())
    }
}

pub async fn secret_input(stdin: bool, label: &'static str) -> Result<String> {
    // Keep cancellation responsive while a terminal or pipe waits for input.
    tokio::task::spawn_blocking(move || {
        if stdin {
            read_stdin(label)
        } else {
            rpassword::prompt_password(format!("{label}: "))
                .context("secret input requires a controlling TTY or the stdin option")
        }
    })
    .await
    .context("secret input task failed")?
}

fn read_stdin(label: &str) -> Result<String> {
    if io::stdin().is_terminal() {
        return Err(Error::new(format!("pipe the {label} on stdin")));
    }
    let mut value = String::new();
    io::stdin()
        .take(16385)
        .read_to_string(&mut value)
        .context("cannot read secret from stdin")?;
    if value.len() > 16384 || value.trim().is_empty() {
        return Err(Error::new("invalid secret input"));
    }
    Ok(value.trim().into())
}

pub struct Options {
    pub homeserver: String,
    pub server_name: String,
    pub email: String,
    pub credentials_file: PathBuf,
    pub username: Option<String>,
    pub email_code: Option<String>,
}

pub async fn run(profile: &Profile, options: Options) -> Result<Value> {
    profile.reject_managed_output_path(&options.credentials_file)?;
    if profile.read::<Value>("session.json")?.is_some()
        || profile.read::<Value>("logout.json")?.is_some()
    {
        return Err(Error::new(
            "profile already has session/logout state; run logout first",
        ));
    }
    let username = options.username.unwrap_or(format!(
        "agent-{}",
        oidc::random_id(12)?.to_ascii_lowercase()
    ));
    if username.is_empty()
        || 1 + username.len() + 1 + options.server_name.len() > 255
        || !username.as_bytes()[0].is_ascii_alphanumeric()
        || !username
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._=-".contains(&b))
    {
        return Err(Error::new(
            "username must be a valid lowercase Matrix localpart within the 255-byte MXID limit",
        ));
    }
    let password = zeroize::Zeroizing::new(oidc::random_id(32)?);
    // Durable, exclusive file creation must precede every network request so an
    // interrupted registration never loses the generated password. If discovery
    // or the initial form rejects registration before any account is created,
    // remove the freshly created file so the user can retry cleanly.
    let credentials = zeroize::Zeroizing::new(serde_json::to_vec(&json!({"username":username,"password":password.as_str(),"email":options.email,"homeserver":options.homeserver,"serverName":options.server_name})).context("cannot encode registration credentials")?);
    new_private_file(&options.credentials_file, &credentials)?;
    let cleanup_pre_create = || {
        let _ = std::fs::remove_file(&options.credentials_file);
    };
    let client = match oidc::http() {
        Ok(c) => c,
        Err(err) => {
            cleanup_pre_create();
            return Err(err);
        }
    };
    let authority = match oidc::discover(&client, &options.homeserver, &options.server_name).await {
        Ok(a) => a,
        Err(err) => {
            cleanup_pre_create();
            return Err(err);
        }
    };
    let browser = match Browser::new(&authority.issuer) {
        Ok(b) => b,
        Err(err) => {
            cleanup_pre_create();
            return Err(err);
        }
    };
    let reg_page = match browser.request("/register", None, false).await {
        Ok(p) if p.url.path() == "/register/password" => p,
        Ok(_) => {
            cleanup_pre_create();
            return Err(Error::new("MAS did not offer password registration"));
        }
        Err(err) => {
            cleanup_pre_create();
            return Err(err);
        }
    };
    if let Err((err, rejected_before_create)) = browser
        .register_from_page(
            reg_page,
            &username,
            &password,
            &options.email,
            options.email_code.as_deref(),
        )
        .await
    {
        if rejected_before_create {
            cleanup_pre_create();
        }
        return Err(err);
    }
    const DEVICE_REDIRECT: &str = "https://telecrypt.io/";
    let client_id =
        oidc::get_or_register_client(&client, profile, &authority, DEVICE_REDIRECT).await?;
    let mut session = Session {
        homeserver: options.homeserver,
        server_name: options.server_name,
        authority,
        client_id,
        device_id: oidc::random_id(16)?,
        user_id: None,
        access_token: String::new(),
        refresh_token: None,
        expires_at: 0,
    };
    let grant = match oidc::device_grant(&client, &session).await {
        Ok(grant) => grant,
        Err(err)
            if matches!(
                err.details["code"].as_str(),
                Some("invalid_client" | "unauthorized_client")
            ) =>
        {
            oidc::evict_cached_client(profile, &session.authority.issuer, DEVICE_REDIRECT)?;
            session.client_id =
                oidc::get_or_register_client(&client, profile, &session.authority, DEVICE_REDIRECT)
                    .await?;
            oidc::device_grant(&client, &session).await?
        }
        Err(err) => return Err(err),
    };
    browser.approve(&grant.user_code).await?;
    oidc::finish_device(&client, &mut session, &grant, profile).await?;
    let expected = format!("@{username}:{}", session.server_name);
    oidc::verify_identity(&client, &mut session, profile, Some(&expected)).await?;
    Ok(
        json!({"userId":session.user_id,"deviceId":session.device_id,"homeserver":session.homeserver,"credentialsFile":options.credentials_file,"keySafe":{"state":"setup-or-restore-required"}}),
    )
}
