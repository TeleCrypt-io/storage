use super::*;
mod regressions;
use crate::{
    files::{Event, UploadReceipt},
    keysafe::{LocalSafe, PendingKey},
    oidc::{Authority, Session},
};
use serde_json::json;
use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt, symlink},
    process::Command as Process,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Instant,
};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{any, body_string_contains, method, path, path_regex},
};

fn profile() -> (tempfile::TempDir, Profile) {
    let tmp = tempfile::tempdir().unwrap();
    let profile = Profile::open(tmp.path().join("profile")).unwrap();
    (tmp, profile)
}

fn session(server: &MockServer) -> Session {
    let base = server.uri();
    Session {
        homeserver: base.clone(),
        server_name: "example.test".into(),
        authority: Authority {
            issuer: format!("{base}/"),
            authorization_endpoint: format!("{base}/authorize"),
            token_endpoint: format!("{base}/token"),
            registration_endpoint: Some(format!("{base}/register-client")),
            revocation_endpoint: Some(format!("{base}/revoke")),
            device_authorization_endpoint: Some(format!("{base}/device")),
        },
        client_id: "client".into(),
        device_id: "DEVICE".into(),
        user_id: Some("@alice:example.test".into()),
        access_token: "private-access".into(),
        refresh_token: Some("private-refresh".into()),
        expires_at: oidc::now() + 300,
    }
}

async fn discovery(server: &MockServer, s: &Session) {
    let rev = s
        .authority
        .revocation_endpoint
        .clone()
        .unwrap_or_else(|| format!("{}/revoke", server.uri()));
    Mock::given(method("GET"))
        .and(path("/_matrix/client/versions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"versions":["v1.15"]})))
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v1/auth_metadata"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "issuer": s.authority.issuer,
            "authorization_endpoint": s.authority.authorization_endpoint,
            "token_endpoint": s.authority.token_endpoint,
            "registration_endpoint": s.authority.registration_endpoint,
            "revocation_endpoint": rev,
            "device_authorization_endpoint": s.authority.device_authorization_endpoint,
            "response_types_supported": ["code"],
            "response_modes_supported": ["query", "fragment"],
            "grant_types_supported": [
                "authorization_code",
                "refresh_token",
                "urn:ietf:params:oauth:grant-type:device_code"
            ],
            "code_challenge_methods_supported": ["S256"]
        })))
        .mount(server)
        .await;
}

#[test]
fn profile_modes_symlinks_and_atomic_writes() {
    let (tmp, profile) = profile();
    profile.write("session.json", &json!({"n":1})).unwrap();
    profile.write("session.json", &json!({"n":2})).unwrap();
    assert_eq!(
        profile.read::<Value>("session.json").unwrap().unwrap()["n"],
        2
    );
    assert_eq!(
        fs::metadata(profile.path("session.json")).unwrap().mode() & 0o777,
        0o600
    );
    assert_eq!(fs::read_dir(&profile.dir).unwrap().count(), 1);
    fs::set_permissions(
        profile.path("session.json"),
        fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    assert!(profile.read::<Value>("session.json").is_err());
    assert!(profile.write("session.json", &json!({})).is_err());
    fs::remove_file(profile.path("session.json")).unwrap();
    let outside = tmp.path().join("outside");
    fs::write(&outside, "untouched").unwrap();
    symlink(&outside, profile.path("session.json")).unwrap();
    assert!(profile.read::<Value>("session.json").is_err());
    assert!(profile.write("session.json", &json!({})).is_err());
    assert_eq!(fs::read_to_string(outside).unwrap(), "untouched");
    fs::remove_file(profile.path("session.json")).unwrap();
    fs::set_permissions(&profile.dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(Profile::open(profile.dir.clone()).is_err());
    fs::set_permissions(&profile.dir, fs::Permissions::from_mode(0o700)).unwrap();
    symlink(&profile.dir, tmp.path().join("link")).unwrap();
    assert!(Profile::open(tmp.path().join("link")).is_err());
    assert!(Profile::open(tmp.path().join("link/new-profile")).is_err());
    assert!(!profile.path("new-profile").exists());
    assert!(Profile::open(PathBuf::from("relative")).is_err());
}

#[test]
fn ownership_refusal() {
    let (_tmp, profile) = profile();
    profile.write("session.json", &json!({})).unwrap();
    // /root has exact private directory mode but belongs to another UID on
    // an unprivileged Linux runner, exercising ownership independently of mode.
    let uid = unsafe { libc::geteuid() };
    if uid == 0 {
        use std::ffi::CString;
        let path =
            CString::new(profile.path("session.json").as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::chown(path.as_ptr(), 1, 1) }, 0);
        assert!(profile.validate_tree().is_err());
        assert_eq!(unsafe { libc::chown(path.as_ptr(), 0, 0) }, 0);
    } else {
        let root = std::path::Path::new("/root");
        let metadata = fs::symlink_metadata(root).unwrap();
        assert_ne!(metadata.uid(), uid);
        assert_eq!(metadata.mode() & 0o777, 0o700);
        assert!(crate::profile::private_metadata(root, true).is_err());
    }
}

#[test]
fn clear_after_logout_preserves_unrelated_user_files() {
    let (_tmp, profile) = profile();
    profile.write("session.json", &json!({"a":1})).unwrap();
    profile
        .write("key-safe.json", &json!({"ready":true}))
        .unwrap();
    profile
        .write("backup-pending.json", &json!({"pending":true}))
        .unwrap();
    profile
        .write("upload-123.json", &json!({"name":"upload-123.json"}))
        .unwrap();
    profile::private_dir(&profile.path("db")).unwrap();
    let recovery = profile.path("recovery-key.txt");
    profile::new_private_file(&recovery, b"EsTT user recovery key\n").unwrap();
    let notes = profile.path("my-notes.txt");
    fs::write(&notes, b"keep me").unwrap();

    profile.clear_after_logout().unwrap();

    assert!(!profile.path("session.json").exists());
    assert!(!profile.path("key-safe.json").exists());
    assert!(!profile.path("backup-pending.json").exists());
    assert!(!profile.path("upload-123.json").exists());
    assert!(!profile.path("db").exists());
    assert_eq!(fs::read(&recovery).unwrap(), b"EsTT user recovery key\n");
    assert_eq!(fs::read(&notes).unwrap(), b"keep me");
}

#[test]
fn flock_exclusion_and_busy_timeout() {
    let (_tmp, profile) = profile();
    let lock = lock::ProfileLock::acquire(&profile, Duration::from_secs(1)).unwrap();
    let start = Instant::now();
    let result = Process::new(std::env::current_exe().unwrap())
        .args(["--exact", "tests::flock_child", "--ignored", "--nocapture"])
        .env("TELECRYPT_TEST_PROFILE", &profile.dir)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    assert!(start.elapsed() >= Duration::from_millis(100));
    drop(lock);
    lock::ProfileLock::acquire(&profile, Duration::ZERO).unwrap();
}

#[test]
#[ignore = "subprocess helper used by flock_exclusion_and_busy_timeout"]
fn flock_child() {
    let profile = Profile::open(PathBuf::from(
        std::env::var_os("TELECRYPT_TEST_PROFILE").unwrap(),
    ))
    .unwrap();
    let start = Instant::now();
    let error = lock::ProfileLock::acquire(&profile, Duration::from_millis(120))
        .err()
        .unwrap();
    assert_eq!(error.details["code"], "PROFILE_BUSY");
    assert!(start.elapsed() >= Duration::from_millis(120));
    assert!(start.elapsed() < Duration::from_secs(2));
}

#[test]
fn atomic_download_no_overwrite_and_upload_limit() {
    let (tmp, _) = profile();
    let dest = tmp.path().join("file");
    profile::install_download(&dest, b"original").unwrap();
    assert!(profile::install_download(&dest, b"overwrite").is_err());
    assert_eq!(fs::read(&dest).unwrap(), b"original");
    let link = tmp.path().join("symlink");
    symlink(&dest, &link).unwrap();
    assert!(profile::install_download(&link, b"overwrite").is_err());
    let huge = tmp.path().join("large");
    fs::File::create(&huge)
        .unwrap()
        .set_len(files::MAX_UPLOAD + 1)
        .unwrap();
    assert!(files::read_upload(&huge).is_err());
    assert!(files::read_upload(tmp.path()).is_err());
    assert_eq!(files::read_upload(&dest).unwrap(), b"original");
}

#[test]
fn recovery_logout_guard_and_receipt_lifecycle() {
    let (_tmp, profile) = profile();
    profile
        .write(
            "key-safe.json",
            &LocalSafe {
                ready: false,
                pending: Some(PendingKey {
                    key: "never-print-me".into(),
                    key_id: "key".into(),
                    content: json!({}),
                }),
            },
        )
        .unwrap();
    let e = session::logout_guard(&profile, false, false).unwrap_err();
    assert!(!e.to_string().contains("never-print-me"));
    assert!(session::logout_guard(&profile, true, false).is_ok());
    let mut receipt = UploadReceipt {
        name: "upload-test.json".into(),
        vault_id: "!vault:example.test".into(),
        media_id: "mxc://example.test/media".into(),
        event_id: Some("$file".into()),
        transaction_id: "test".into(),
        outcome: "media-uploaded".into(),
    };
    profile.write(&receipt.name, &receipt).unwrap();
    assert!(session::logout_guard(&profile, true, false).is_err());
    // Explicit --abandon-inaccessible-uploads allows logout without deleting remote media.
    assert!(session::logout_guard(&profile, true, true).is_ok());
    files::settled_receipts(&profile).unwrap();
    assert_eq!(files::receipts(&profile).unwrap().len(), 1);
    receipt.outcome = "event-acknowledged-backup-pending".into();
    profile.write(&receipt.name, &receipt).unwrap();
    // Backup-pending receipts must not deadlock logout_guard (prepare_logout settles them).
    assert!(session::logout_guard(&profile, true, false).is_ok());
    files::settled_receipts(&profile).unwrap();
    assert!(files::receipts(&profile).unwrap().is_empty());
}

#[tokio::test]
async fn media_owner_endpoint_statuses() {
    for (status, code, okay) in [
        (200, "", true),
        (404, "M_NOT_FOUND", true),
        (404, "M_OTHER", false),
        (400, "M_INVALID_PARAM", false),
        (403, "M_FORBIDDEN", false),
        (503, "M_UNAVAILABLE", false),
    ] {
        let server = MockServer::start().await;
        let session = session(&server);
        Mock::given(method("DELETE"))
            .and(path("/_matrix/client/unstable/io.telecrypt/media/abc"))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({"errcode":code})))
            .expect(1)
            .mount(&server)
            .await;
        let result =
            media::delete(&oidc::http().unwrap(), &session, "mxc://example.test/abc").await;
        assert_eq!(result.is_ok(), okay, "HTTP {status}");
        if status == 503 {
            assert_eq!(result.unwrap_err().details["code"], "RETRYABLE");
        }
        assert!(
            media::delete(&oidc::http().unwrap(), &session, "../escape")
                .await
                .is_err()
        );
        assert!(
            media::delete(&oidc::http().unwrap(), &session, "mxc://other.test/abc")
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn rotated_token_revocation_is_independent_and_retryable() {
    let (_tmp, profile) = profile();
    let server = MockServer::start().await;
    let mut s = session(&server);
    s.expires_at = oidc::now();
    discovery(&server, &s).await;
    profile.write("session.json", &s).unwrap();
    Mock::given(method("POST")).and(path("/token")).and(body_string_contains("private-refresh"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"access_token":"rotated-access","refresh_token":"rotated-refresh","token_type":"Bearer","expires_in":300}))).expect(1).mount(&server).await;
    s.refresh(&oidc::http().unwrap(), &profile, false)
        .await
        .unwrap();
    // Simulate shutdown persisting a newer generation than the caller's copy.
    let mut latest = Session::load(&profile).unwrap();
    latest.access_token = "shutdown-access".into();
    latest.refresh_token = Some("shutdown-refresh".into());
    profile.write("session.json", &latest).unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    Mock::given(method("POST"))
        .and(path("/revoke"))
        .and(body_string_contains("token=shutdown-access"))
        .respond_with(move |_: &wiremock::Request| {
            let n = counter.fetch_add(1, Ordering::SeqCst);
            ResponseTemplate::new(if n == 0 { 503 } else { 200 })
        })
        .expect(2)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/revoke"))
        .and(body_string_contains("token=shutdown-refresh"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&server)
        .await;
    assert!(
        session::revoke(&profile, &oidc::http().unwrap())
            .await
            .is_err()
    );
    let progress: session::LogoutProgress = profile.read("logout.json").unwrap().unwrap();
    assert!(!progress.access_revoked && progress.refresh_revoked && !progress.remote_done);
    assert!(Session::load(&profile).is_ok());
    session::revoke(&profile, &oidc::http().unwrap())
        .await
        .unwrap();
    assert!(profile.read::<Value>("session.json").unwrap().is_none());
    assert!(profile.read::<Value>("logout.json").unwrap().is_none());
}

#[tokio::test]
async fn logout_fallback_refresh_and_cleanup_marker() {
    let (_tmp, profile) = profile();
    let server = MockServer::start().await;
    let mut s = session(&server);
    s.authority.revocation_endpoint = None;
    discovery(&server, &s).await;
    profile.write("session.json", &s).unwrap();
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .and(wiremock::matchers::header(
            "authorization",
            "Bearer private-access",
        ))
        .respond_with(
            ResponseTemplate::new(401).set_body_json(json!({"errcode":"M_UNKNOWN_TOKEN"})),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST")).and(path("/token")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"access_token":"new-access","refresh_token":"new-refresh","token_type":"Bearer"}))).mount(&server).await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/logout"))
        .and(wiremock::matchers::header(
            "authorization",
            "Bearer new-access",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    session::revoke(&profile, &oidc::http().unwrap())
        .await
        .unwrap();
    profile
        .write(
            "logout.json",
            &session::LogoutProgress {
                remote_done: true,
                ..Default::default()
            },
        )
        .unwrap();
    profile.write("session.json", &s).unwrap();
    profile
        .write(
            "key-safe.json",
            &json!({"ready":false,"pending":{"key":"secret","key_id":"key","content":{}}}),
        )
        .unwrap();
    session::prepare_logout(&profile, false, false, false)
        .await
        .unwrap();
    assert!(profile.read::<Value>("session.json").unwrap().is_none());
}

#[tokio::test]
async fn registration_forms_email_and_credentials_before_network() {
    let (tmp, profile) = profile();
    let server = MockServer::start().await;
    let s = session(&server);
    discovery(&server, &s).await;
    let credentials = tmp.path().join("credentials.json");
    let observed = credentials.clone();
    Mock::given(method("GET"))
        .and(path("/register"))
        .respond_with(move |_: &wiremock::Request| {
            let m = fs::metadata(&observed)
                .expect("credentials must exist before registration network request");
            assert_eq!(m.mode() & 0o777, 0o600);
            let data: Value = serde_json::from_slice(&fs::read(&observed).unwrap()).unwrap();
            assert!(data["password"].as_str().unwrap().len() >= 40);
            ResponseTemplate::new(302)
                .insert_header("Location", "/register/password")
                .insert_header("Set-Cookie", "mas=session; HttpOnly; Path=/")
        })
        .expect(1)
        .mount(&server)
        .await;
    let form = "<input name='csrf' value='encoded&amp;csrf'><input name='email' required>";
    Mock::given(method("GET"))
        .and(path("/register/password"))
        .respond_with(ResponseTemplate::new(200).set_body_string(form))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/register/password"))
        .and(body_string_contains("csrf=encoded%26csrf"))
        .and(body_string_contains("password_confirm="))
        .and(body_string_contains("accept_terms=on"))
        .and(body_string_contains("email=alice%40example.test"))
        .and(wiremock::matchers::header("cookie", "mas=session"))
        .respond_with(
            ResponseTemplate::new(303)
                .insert_header("Location", "/register/steps/one/verify-email"),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/register/steps/one/verify-email"))
        .respond_with(ResponseTemplate::new(200).set_body_string(form))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/register/steps/one/verify-email"))
        .and(body_string_contains("code=123456"))
        .respond_with(
            ResponseTemplate::new(303)
                .insert_header("Location", "/register/steps/two/display-name"),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/register/steps/two/display-name"))
        .respond_with(ResponseTemplate::new(200).set_body_string(form))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/register/steps/two/display-name"))
        .and(body_string_contains("action=skip"))
        .respond_with(ResponseTemplate::new(303).insert_header("Location", "/welcome"))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/register-client"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({"client_id":"new-client"})))
        .mount(&server)
        .await;
    Mock::given(method("POST")).and(path("/device")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"device_code":"private-device","user_code":"ABCD-EFGH","verification_uri":format!("{}/link",server.uri()),"expires_in":300,"interval":1}))).mount(&server).await;
    Mock::given(method("GET"))
        .and(path("/link"))
        .respond_with(ResponseTemplate::new(200).set_body_string(form))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/link"))
        .and(body_string_contains("code=ABCD-EFGH"))
        .respond_with(ResponseTemplate::new(303).insert_header("Location", "/device/consent"))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/device/consent"))
        .respond_with(ResponseTemplate::new(200).set_body_string(form))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/device/consent"))
        .and(body_string_contains("confirm_device=on"))
        .and(body_string_contains("action=consent"))
        .respond_with(ResponseTemplate::new(200).set_body_string("approved"))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST")).and(path("/token")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"access_token":"never-output-access","refresh_token":"never-output-refresh","token_type":"Bearer"}))).mount(&server).await;
    // Bind whoami's device ID to the requested OAuth scope, just as MAS does.
    let captured_device = Arc::new(std::sync::Mutex::new(String::new()));
    let capture = captured_device.clone();
    let server_uri = server.uri();
    Mock::given(method("POST")).and(path("/device")).respond_with(move |r: &wiremock::Request| {
        let body = String::from_utf8_lossy(&r.body);
        let fields: std::collections::HashMap<_,_> = url::form_urlencoded::parse(body.as_bytes()).into_owned().collect();
        let scope = fields.get("scope").unwrap();
        *capture.lock().unwrap() = scope.split("urn:matrix:client:device:").nth(1).unwrap().split_whitespace().next().unwrap().into();
        ResponseTemplate::new(200).set_body_json(json!({"device_code":"private-device","user_code":"ABCD-EFGH","verification_uri":format!("{server_uri}/link"),"expires_in":300,"interval":1}))
    }).with_priority(1).mount(&server).await;
    let capture = captured_device.clone();
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .respond_with(move |_: &wiremock::Request| {
            ResponseTemplate::new(200).set_body_json(
                json!({"user_id":"@alice:example.test","device_id":*capture.lock().unwrap()}),
            )
        })
        .mount(&server)
        .await;
    let result = register::run(
        &profile,
        register::Options {
            homeserver: server.uri(),
            server_name: "example.test".into(),
            email: "alice@example.test".into(),
            credentials_file: credentials.clone(),
            username: Some("alice".into()),
            email_code: Some("123456".into()),
        },
    )
    .await
    .unwrap();
    let output = result.to_string();
    assert!(!output.contains("never-output"));
    assert!(!output.contains("password"));
    assert_eq!(result["userId"], "@alice:example.test");
    assert!(Session::load(&profile).is_ok());
    let original = fs::read(&credentials).unwrap();
    assert!(
        register::run(
            &profile,
            register::Options {
                homeserver: server.uri(),
                server_name: "example.test".into(),
                email: "alice@example.test".into(),
                credentials_file: credentials.clone(),
                username: Some("alice".into()),
                email_code: None
            }
        )
        .await
        .is_err()
    );
    assert_eq!(fs::read(&credentials).unwrap(), original);
}

#[tokio::test]
async fn mas_refuses_cross_origin_redirect_and_bad_csrf() {
    let server = MockServer::start().await;
    Mock::given(any())
        .respond_with(
            ResponseTemplate::new(302).insert_header("Location", "https://elsewhere.test/register"),
        )
        .mount(&server)
        .await;
    let browser = register::Browser::new(&server.uri()).unwrap();
    assert!(browser.request("/register", None, false).await.is_err());
    assert!(register::csrf("<form/>").is_err());
}

#[test]
fn upstream_attachment_roundtrip_hash_and_metadata_replacements() {
    let (encrypted, mut info) = files::encrypt(b"secret file content").unwrap();
    assert_ne!(encrypted, b"secret file content");
    assert_eq!(
        files::decrypt(&encrypted, &info).unwrap(),
        b"secret file content"
    );
    let mut corrupt = encrypted.clone();
    corrupt[0] ^= 1;
    assert!(files::decrypt(&corrupt, &info).is_err());
    info["url"] = json!("mxc://example.test/media");
    let content = files::attachment("docs/2026/report.pdf", "application/pdf", 19, info).unwrap();
    let original = Event {
        encrypted: true,
        raw: json!({"event_id":"$one","sender":"@alice:example.test","type":"m.room.message","content":content}),
    };
    let entry = files::fold_events(std::slice::from_ref(&original))
        .unwrap()
        .remove(0);
    let edit = Event {
        encrypted: true,
        raw: json!({"event_id":"$two","sender":"@alice:example.test","type":"m.room.message","content":files::replacement(&entry,"renamed/report.pdf").unwrap()}),
    };
    let mut attack = edit.clone();
    attack.raw["sender"] = json!("@mallory:example.test");
    attack.raw["content"]["m.new_content"]["body"] = json!("attack");
    let folded = files::fold_events(&[original.clone(), edit.clone(), attack]).unwrap();
    assert_eq!(folded.len(), 1);
    assert_eq!(folded[0].name, "renamed/report.pdf");
    let redaction = Event {
        encrypted: false,
        raw: json!({"event_id":"$redaction","type":"m.room.redaction","redacts":"$one","content":{}}),
    };
    assert!(
        files::fold_events(&[original.clone(), edit, redaction])
            .unwrap()
            .is_empty()
    );
    let plaintext = Event {
        encrypted: false,
        ..original.clone()
    };
    assert!(files::contains_active_files(std::slice::from_ref(&plaintext)).unwrap());
    assert!(files::fold_events(&[plaintext]).unwrap().is_empty());
    let unknown = Event {
        encrypted: false,
        raw: json!({"event_id":"$encrypted","type":"m.room.encrypted","content":{"ciphertext":"unreadable"}}),
    };
    let bad_path = Event {
        encrypted: true,
        raw: json!({"event_id":"$bad","sender":"@alice:example.test","type":"m.room.message","content":{"msgtype":"m.file","body":"../escape.txt","io.telecrypt.path":"../escape.txt","file":{"url":"mxc://example.test/media"}}}),
    };
    // Listing skips individual undecryptable/malformed events instead of DoSing valid files,
    // while vault emptiness check fails closed on undecryptable events.
    assert!(
        files::fold_events(std::slice::from_ref(&unknown))
            .unwrap()
            .is_empty()
    );
    assert!(files::contains_active_files(std::slice::from_ref(&unknown)).is_err());
    let mixed = files::fold_events(&[unknown, bad_path, original.clone()]).unwrap();
    assert_eq!(mixed.len(), 1);
    assert_eq!(mixed[0].name, "docs/2026/report.pdf");
    // m.replace must preserve original info (size/mimetype) and file list sorts by path.
    let mut tamper_edit = files::replacement(&entry, "a/first.pdf").unwrap();
    tamper_edit["m.new_content"]["info"] = json!({"mimetype":"text/evil","size":999999});
    let edit_tampered = Event {
        encrypted: true,
        raw: json!({"event_id":"$tamper","sender":"@alice:example.test","type":"m.room.message","content":tamper_edit}),
    };
    let mut second_orig = original.clone();
    second_orig.raw["event_id"] = json!("$000_early_id");
    second_orig.raw["content"]["io.telecrypt.path"] = json!("z/last.pdf");
    second_orig.raw["content"]["body"] = json!("z/last.pdf");
    second_orig.raw["content"]["filename"] = json!("z/last.pdf");
    let sorted = files::fold_events(&[second_orig, original.clone(), edit_tampered]).unwrap();
    assert_eq!(
        sorted.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(),
        ["a/first.pdf", "z/last.pdf"]
    );
    assert_eq!(sorted[0].content["info"]["size"], 19);
    assert_eq!(sorted[0].content["info"]["mimetype"], "application/pdf");
    let content = vault::create_content("vault").unwrap();
    assert_eq!(
        content["initial_state"][0]["content"]["algorithm"],
        "m.megolm.v1.aes-sha2"
    );
    assert_eq!(content["initial_state"][1]["state_key"], vault::PURPOSE_KEY);
}

fn state_event(kind: &str, key: &str, content: Value, id: &str) -> Value {
    json!({"type":kind,"state_key":key,"content":content,"sender":"@alice:example.test","event_id":id,"origin_server_ts":1})
}

async fn restored_client(profile: &Profile, session: &Session) -> matrix_sdk::Client {
    crate::profile::private_dir(&profile.path("db")).unwrap();
    let client = matrix_sdk::Client::builder()
        .homeserver_url(&session.homeserver)
        .sqlite_store(profile.path("db"), None)
        .http_client(oidc::http().unwrap())
        .request_config(matrix_sdk::config::RequestConfig::default().retry_limit(0))
        .build()
        .await
        .unwrap();
    client
        .oauth()
        .restore_session(session.oauth_session().unwrap(), Default::default())
        .await
        .unwrap();
    client
        .encryption()
        .wait_for_e2ee_initialization_tasks()
        .await;
    client
}

async fn sdk_fixture() -> (tempfile::TempDir, MockServer, Opened) {
    // Production sets this before starting its runtime. All test files live in
    // temporary directories; mirror that creation mask for native SQLite.
    static MASK: std::sync::Once = std::sync::Once::new();
    MASK.call_once(|| unsafe {
        libc::umask(0o077);
    });
    let (tmp, profile) = profile();
    let server = MockServer::start().await;
    Mock::given(any())
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_json(json!({"errcode":"M_NOT_FOUND","error":"not found"})),
        )
        .with_priority(100)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/versions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"versions":["v1.11","v1.12","v1.13","v1.15"],"unstable_features":{}}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/upload"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"one_time_key_counts":{"signed_curve25519":50}})),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST")).and(path("/_matrix/client/v3/keys/query")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"device_keys":{},"master_keys":{},"self_signing_keys":{},"user_signing_keys":{},"failures":{}}))).mount(&server).await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/claim"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"one_time_keys":{},"failures":{}})),
        )
        .mount(&server)
        .await;
    let member = state_event(
        "m.room.member",
        "@alice:example.test",
        json!({"membership":"join"}),
        "$member",
    );
    let state = vec![
        state_event(
            "m.room.create",
            "",
            json!({"creator":"@alice:example.test","room_version":"10"}),
            "$create",
        ),
        member.clone(),
        state_event("m.room.name", "", json!({"name":"Vault"}), "$name"),
        state_event(
            "m.room.encryption",
            "",
            json!({"algorithm":"m.megolm.v1.aes-sha2"}),
            "$encryption",
        ),
        state_event(
            vault::PURPOSE,
            vault::PURPOSE_KEY,
            json!({"org.matrix.msc3088.enabled":true}),
            "$purpose",
        ),
        state_event(
            "m.room.power_levels",
            "",
            json!({"users":{"@alice:example.test":100},"users_default":0,"events_default":50}),
            "$power",
        ),
        state_event(
            "m.room.history_visibility",
            "",
            json!({"history_visibility":"shared"}),
            "$history",
        ),
        state_event(
            "m.room.join_rules",
            "",
            json!({"join_rule":"invite"}),
            "$rules",
        ),
    ];
    Mock::given(method("GET")).and(path("/_matrix/client/v3/sync")).respond_with(ResponseTemplate::new(200).set_body_json(json!({
        "next_batch":"sync-token","rooms":{"join":{"!vault:example.test":{"state":{"events":state},"timeline":{"events":[],"prev_batch":"back","limited":false},"ephemeral":{"events":[]},"account_data":{"events":[]},"unread_notifications":{}}},"invite":{"!invited:example.test":{"invite_state":{"events":[
            {"type":"m.room.create","state_key":"","sender":"@bob:example.test","content":{"creator":"@bob:example.test","room_version":"10","type":vault::PURPOSE_KEY}},
            {"type":"m.room.encryption","state_key":"","sender":"@bob:example.test","content":{"algorithm":"m.megolm.v1.aes-sha2"}},
            {"type":"m.room.member","state_key":"@alice:example.test","sender":"@bob:example.test","content":{"membership":"invite"}},
            {"type":"m.room.name","state_key":"","sender":"@bob:example.test","content":{"name":"Invited vault"}}
        ]}}}},
        "device_lists":{"changed":[],"left":[]},"device_one_time_keys_count":{"signed_curve25519":50},"account_data":{"events":[]},"to_device":{"events":[]}
    }))).mount(&server).await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/rooms/!vault:example.test/members"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"chunk":[member]})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/media/v1/create"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"content_uri":"mxc://example.test/media"})),
        )
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path("/_matrix/media/v3/upload/example.test/media"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/room_keys/version"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"version":"1"})))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path("/_matrix/client/v3/room_keys/keys"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"etag":"key-etag","count":1})),
        )
        .mount(&server)
        .await;
    let seq = Arc::new(AtomicUsize::new(0));
    Mock::given(method("PUT"))
        .and(path_regex(
            r"/_matrix/client/v3/rooms/.+/send/m.room.encrypted/.+",
        ))
        .respond_with(move |_: &wiremock::Request| {
            ResponseTemplate::new(200).set_body_json(
                json!({"event_id":format!("$sent{}",seq.fetch_add(1,Ordering::SeqCst))}),
            )
        })
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/redact/.+"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id":"$redacted"})))
        .mount(&server)
        .await;
    let s = session(&server);
    profile.write("session.json", &s).unwrap();
    let client = restored_client(&profile, &s).await;
    let opened = Opened {
        client: Some(client),
        http: oidc::http().unwrap(),
        media_http: oidc::media_http().unwrap(),
        session: s,
        profile,
    };
    opened.sync().await.unwrap();
    opened
        .client()
        .encryption()
        .backups()
        .create()
        .await
        .unwrap();
    (tmp, server, opened)
}

async fn serve_sent_history(server: &MockServer) -> Vec<Value> {
    let requests = server.received_requests().await.unwrap();
    let mut chunk = Vec::new();
    for r in requests
        .iter()
        .filter(|r| r.url.path().contains("/send/m.room.encrypted/"))
    {
        let event: Value = serde_json::from_slice(&r.body).unwrap();
        let n = chunk.len();
        chunk.push(json!({"type":"m.room.encrypted","sender":"@alice:example.test","event_id":format!("$sent{n}"),"origin_server_ts":n+10,"room_id":"!vault:example.test","content":event}));
    }
    let mut backwards = chunk.clone();
    backwards.reverse();
    Mock::given(method("GET"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/messages"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"start":"back","end":null,"chunk":backwards,"state":[]})),
        )
        .with_priority(50 - chunk.len() as u8)
        .mount(server)
        .await;
    chunk
}

#[tokio::test]
async fn native_sqlite_encrypted_room_file_lifecycle() {
    let (tmp, server, mut opened) = sdk_fixture().await;
    let vault = vault::room(&opened, "!vault:example.test", false)
        .await
        .unwrap();
    assert!(vault::is_vault(&vault).await.unwrap());
    let source = tmp.path().join("source.txt");
    fs::write(&source, b"native upstream encrypted data").unwrap();
    let result = files::upload(
        &mut opened,
        "!vault:example.test",
        &source,
        Some("docs/2026/report.txt"),
    )
    .await;
    if let Err(e) = &result {
        let requests = server.received_requests().await.unwrap();
        panic!(
            "{e}; paths: {:?}",
            requests
                .iter()
                .map(|r| (r.method.as_str(), r.url.path()))
                .collect::<Vec<_>>()
        );
    }
    let result = result.unwrap();
    assert_eq!(result["id"], "$sent0");
    assert!(files::receipts(&opened.profile).unwrap().is_empty());
    let events = serve_sent_history(&server).await;
    assert_eq!(events[0]["content"]["algorithm"], "m.megolm.v1.aes-sha2");
    assert!(!events[0].to_string().contains("report.txt"));
    let listed = files::list(&opened, "!vault:example.test").await.unwrap();
    assert_eq!(listed["files"][0]["name"], "docs/2026/report.txt");
    let requests = server.received_requests().await.unwrap();
    let ciphertext = requests
        .iter()
        .find(|r| r.url.path() == "/_matrix/media/v3/upload/example.test/media")
        .unwrap()
        .body
        .clone();
    assert_ne!(ciphertext, b"native upstream encrypted data");
    Mock::given(method("GET"))
        .and(path_regex(
            r"/_matrix/client/v1/media/download/example.test/media",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(ciphertext))
        .mount(&server)
        .await;
    let dest = tmp.path().join("download.txt");
    files::download(&mut opened, "!vault:example.test", "$sent0", &dest)
        .await
        .unwrap();
    assert_eq!(fs::read(&dest).unwrap(), b"native upstream encrypted data");
    assert!(
        files::download(&mut opened, "!vault:example.test", "$sent0", &dest)
            .await
            .is_err()
    );
    files::rename(&opened, "!vault:example.test", "$sent0", "renamed/note.txt")
        .await
        .unwrap();
    serve_sent_history(&server).await;
    let listed = files::list(&opened, "!vault:example.test").await.unwrap();
    assert_eq!(listed["files"].as_array().unwrap().len(), 1);
    assert_eq!(listed["files"][0]["name"], "renamed/note.txt");
    let saved_profile = opened.profile.clone();
    let saved_session = opened.session.clone();
    opened.close().await.unwrap();
    let client = restored_client(&saved_profile, &saved_session).await;
    let mut opened = Opened {
        client: Some(client),
        http: oidc::http().unwrap(),
        media_http: oidc::media_http().unwrap(),
        session: saved_session,
        profile: saved_profile,
    };
    opened.sync().await.unwrap();
    assert_eq!(
        files::list(&opened, "!vault:example.test").await.unwrap()["files"][0]["name"],
        "renamed/note.txt"
    );
    assert!(vault::delete(&opened, "!vault:example.test").await.is_err());
    Mock::given(method("DELETE"))
        .and(path("/_matrix/client/unstable/io.telecrypt/media/media"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({"errcode":"M_UNAVAILABLE"})))
        .mount(&server)
        .await;
    assert!(
        files::delete(&mut opened, "!vault:example.test", "$sent0")
            .await
            .is_err()
    );
    assert!(
        !server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .any(|r| r.url.path().contains("/redact/"))
    );
    Mock::given(method("DELETE"))
        .and(path("/_matrix/client/unstable/io.telecrypt/media/media"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .with_priority(1)
        .mount(&server)
        .await;
    files::delete(&mut opened, "!vault:example.test", "$sent0")
        .await
        .unwrap();
    let requests = server.received_requests().await.unwrap();
    let last_delete = requests.iter().rposition(|r| r.method == "DELETE").unwrap();
    let first_redact = requests
        .iter()
        .position(|r| r.url.path().contains("/redact/"))
        .unwrap();
    assert!(last_delete < first_redact);
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.url.path().contains("/redact/"))
            .count(),
        2
    );
    opened.profile.validate_tree().unwrap();
    assert!(opened.profile.path("db/matrix-sdk-crypto.sqlite3").exists());
    opened.close().await.unwrap();
}

#[tokio::test]
async fn failed_upload_receipt_cleanup_retained_until_confirmed() {
    let (tmp, server, mut opened) = sdk_fixture().await;
    let source = tmp.path().join("file");
    fs::write(&source, b"data").unwrap();
    Mock::given(method("PUT"))
        .and(path("/_matrix/media/v3/upload/example.test/media"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({"errcode":"M_UNAVAILABLE"})))
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/_matrix/client/unstable/io.telecrypt/media/media"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({"errcode":"M_FORBIDDEN"})))
        .mount(&server)
        .await;
    let error = files::upload(&mut opened, "!vault:example.test", &source, None)
        .await
        .unwrap_err();
    assert_eq!(error.details["code"], "UPLOAD_PARTIAL");
    assert_eq!(files::receipts(&opened.profile).unwrap().len(), 1);
    Mock::given(method("GET"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/messages"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"start":"back","chunk":[],"state":[]})),
        )
        .mount(&server)
        .await;
    assert!(
        files::cleanup(&mut opened, "!vault:example.test", "media", None)
            .await
            .is_err()
    );
    assert_eq!(files::receipts(&opened.profile).unwrap().len(), 1);
    Mock::given(method("DELETE"))
        .and(path("/_matrix/client/unstable/io.telecrypt/media/media"))
        .respond_with(
            ResponseTemplate::new(404)
                .set_body_json(json!({"errcode":"M_NOT_FOUND","error":"not found"})),
        )
        .with_priority(1)
        .mount(&server)
        .await;
    files::cleanup(&mut opened, "!vault:example.test", "media", None)
        .await
        .unwrap();
    assert!(files::receipts(&opened.profile).unwrap().is_empty());
    opened.close().await.unwrap();
}

#[tokio::test]
async fn native_key_safe_setup_resume_confirm_and_restore() {
    let (tmp, server, opened) = sdk_fixture().await;
    let account_data = Arc::new(std::sync::Mutex::new(std::collections::HashMap::<
        String,
        Value,
    >::new()));
    let data = account_data.clone();
    Mock::given(method("PUT"))
        .and(path_regex(r"/_matrix/client/v3/user/.+/account_data/.+"))
        .respond_with(move |r: &wiremock::Request| {
            let kind = r
                .url
                .path()
                .split("/account_data/")
                .nth(1)
                .unwrap()
                .to_owned();
            data.lock()
                .unwrap()
                .insert(kind, serde_json::from_slice(&r.body).unwrap());
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .mount(&server)
        .await;
    let data = account_data.clone();
    Mock::given(method("GET"))
        .and(path_regex(r"/_matrix/client/v3/user/.+/account_data/.+"))
        .respond_with(move |r: &wiremock::Request| {
            let kind = r
                .url
                .path()
                .split("/account_data/")
                .nth(1)
                .unwrap()
                .to_owned();
            match data.lock().unwrap().get(&kind) {
                Some(value) => ResponseTemplate::new(200).set_body_json(value),
                None => ResponseTemplate::new(404)
                    .set_body_json(json!({"errcode":"M_NOT_FOUND","error":"not found"})),
            }
        })
        .mount(&server)
        .await;
    // Stateful key store mock for /keys/upload, /keys/device_signing/upload,
    // /keys/signatures/upload, and /keys/query so matrix-sdk-crypto verifies
    // real Ed25519 cross-signing signatures on both the initial and restored devices.
    let key_store = Arc::new(std::sync::Mutex::new(json!({
        "device_keys": {},
        "master_keys": {},
        "self_signing_keys": {},
        "user_signing_keys": {}
    })));
    let ks_upload = key_store.clone();
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/upload"))
        .respond_with(move |r: &wiremock::Request| {
            if let Ok(body) = serde_json::from_slice::<Value>(&r.body)
                && let Some(dk) = body.get("device_keys").filter(|v| v.is_object())
                && let (Some(uid), Some(did)) = (dk["user_id"].as_str(), dk["device_id"].as_str())
            {
                let mut store = ks_upload.lock().unwrap();
                let existing_sigs = store["device_keys"][uid][did].get("signatures").cloned();
                let mut next = dk.clone();
                if let (Some(old_sigs), Some(new_sigs)) = (
                    existing_sigs.as_ref().and_then(Value::as_object),
                    next.get_mut("signatures").and_then(Value::as_object_mut),
                ) {
                    for (signer, sig_map) in old_sigs {
                        if let Some(sm) = sig_map.as_object() {
                            let entry = new_sigs
                                .entry(signer.clone())
                                .or_insert_with(|| json!({}))
                                .as_object_mut()
                                .unwrap();
                            for (k, v) in sm {
                                entry.entry(k.clone()).or_insert_with(|| v.clone());
                            }
                        }
                    }
                }
                store["device_keys"][uid][did] = next;
            }
            ResponseTemplate::new(200)
                .set_body_json(json!({"one_time_key_counts":{"signed_curve25519":50}}))
        })
        .with_priority(1)
        .mount(&server)
        .await;
    // Seed the initial device's already-uploaded device_keys from earlier in sdk_fixture().
    for req in server.received_requests().await.unwrap() {
        if req.url.path().ends_with("/keys/upload")
            && let Ok(body) = serde_json::from_slice::<Value>(&req.body)
            && let Some(dk) = body.get("device_keys").filter(|v| v.is_object())
            && let (Some(uid), Some(did)) = (dk["user_id"].as_str(), dk["device_id"].as_str())
        {
            key_store.lock().unwrap()["device_keys"][uid][did] = dk.clone();
        }
    }
    let ks_sigs = key_store.clone();
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/signatures/upload"))
        .respond_with(move |r: &wiremock::Request| {
            if let Ok(body) = serde_json::from_slice::<Value>(&r.body)
                && let Some(users) = body.as_object()
            {
                let mut store = ks_sigs.lock().unwrap();
                for (uid, items) in users {
                    if let Some(items) = items.as_object() {
                        for (item_id, signed_obj) in items {
                            if signed_obj.get("device_id").is_some() {
                                if store["device_keys"][uid][item_id].is_null() {
                                    store["device_keys"][uid][item_id] = signed_obj.clone();
                                } else if let (Some(sigs), Some(target_obj)) = (
                                    signed_obj.get("signatures").and_then(Value::as_object),
                                    store["device_keys"][uid][item_id].as_object_mut(),
                                ) {
                                    let dest_sigs = target_obj
                                        .entry("signatures")
                                        .or_insert_with(|| json!({}))
                                        .as_object_mut()
                                        .unwrap();
                                    for (signer, sig_map) in sigs {
                                        if let Some(sm) = sig_map.as_object() {
                                            let entry = dest_sigs
                                                .entry(signer.clone())
                                                .or_insert_with(|| json!({}))
                                                .as_object_mut()
                                                .unwrap();
                                            for (k, v) in sm {
                                                entry.insert(k.clone(), v.clone());
                                            }
                                        }
                                    }
                                }
                                continue;
                            }
                            if let Some(sigs) =
                                signed_obj.get("signatures").and_then(Value::as_object)
                            {
                                let key_key = format!("ed25519:{item_id}");
                                for section in
                                    ["master_keys", "self_signing_keys", "user_signing_keys"]
                                {
                                    let matches_key = store[section][uid]["keys"]
                                        .as_object()
                                        .is_some_and(|keys| keys.contains_key(&key_key));
                                    if !matches_key {
                                        continue;
                                    }
                                    if let Some(target_obj) = store[section][uid].as_object_mut() {
                                        let dest_sigs = target_obj
                                            .entry("signatures")
                                            .or_insert_with(|| json!({}))
                                            .as_object_mut()
                                            .unwrap();
                                        for (signer, sig_map) in sigs {
                                            if let Some(sm) = sig_map.as_object() {
                                                let entry = dest_sigs
                                                    .entry(signer.clone())
                                                    .or_insert_with(|| json!({}))
                                                    .as_object_mut()
                                                    .unwrap();
                                                for (k, v) in sm {
                                                    entry.insert(k.clone(), v.clone());
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            ResponseTemplate::new(200).set_body_json(json!({"failures":{}}))
        })
        .with_priority(1)
        .mount(&server)
        .await;
    let ks_query = key_store.clone();
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/query"))
        .respond_with(move |_: &wiremock::Request| {
            let store = ks_query.lock().unwrap();
            ResponseTemplate::new(200).set_body_json(json!({
                "device_keys": store["device_keys"],
                "master_keys": store["master_keys"],
                "self_signing_keys": store["self_signing_keys"],
                "user_signing_keys": store["user_signing_keys"],
                "failures": {}
            }))
        })
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/device_signing/upload"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({"errcode":"M_UNAVAILABLE"})))
        .mount(&server)
        .await;
    let first = tmp.path().join("recovery-first");
    let first_error = keysafe::setup(&opened, Some(&first)).await.unwrap_err();
    assert!(
        keysafe::local(&opened.profile).unwrap().pending.is_some(),
        "{first_error}"
    );
    let pending = keysafe::local(&opened.profile).unwrap().pending.unwrap();
    assert_eq!(fs::read_to_string(&first).unwrap().trim(), pending.key);
    assert!(!pending.key_id.is_empty());
    assert!(session::logout_guard(&opened.profile, false, false).is_err());
    let ks_signing = key_store.clone();
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/device_signing/upload"))
        .respond_with(move |r: &wiremock::Request| {
            if let Ok(body) = serde_json::from_slice::<Value>(&r.body) {
                let mut store = ks_signing.lock().unwrap();
                if body["master_key"].is_object() {
                    store["master_keys"]["@alice:example.test"] = body["master_key"].clone();
                }
                if body["self_signing_key"].is_object() {
                    store["self_signing_keys"]["@alice:example.test"] =
                        body["self_signing_key"].clone();
                }
                if body["user_signing_key"].is_object() {
                    store["user_signing_keys"]["@alice:example.test"] =
                        body["user_signing_key"].clone();
                }
            }
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .with_priority(1)
        .mount(&server)
        .await;
    let second = tmp.path().join("recovery-second");
    let setup = keysafe::setup(&opened, Some(&second)).await.unwrap();
    assert_eq!(setup["state"], "confirmation-required");
    assert_eq!(fs::read(&first).unwrap(), fs::read(&second).unwrap());
    assert!(!setup.to_string().contains(&pending.key));
    // Retrying setup with the same pending Recovery Key output file succeeds cleanly,
    // while pointing --output at an unrelated existing file is rejected without overwriting.
    let retried = keysafe::setup(&opened, Some(&second)).await.unwrap();
    assert_eq!(retried["state"], "confirmation-required");
    let unrelated = tmp.path().join("unrelated-file");
    crate::profile::new_private_file(&unrelated, b"other-secret\n").unwrap();
    assert!(keysafe::setup(&opened, Some(&unrelated)).await.is_err());
    assert_eq!(fs::read_to_string(&unrelated).unwrap(), "other-secret\n");
    let confirmed = keysafe::confirm(&opened).await.unwrap();
    assert_eq!(confirmed["state"], "ready");
    assert!(keysafe::local(&opened.profile).unwrap().pending.is_none());
    keysafe::require_ready(&opened).await.unwrap();
    let requests = server.received_requests().await.unwrap();
    let signing: Value = serde_json::from_slice(
        &requests
            .iter()
            .rev()
            .find(|r| r.url.path().ends_with("/keys/device_signing/upload"))
            .unwrap()
            .body,
    )
    .unwrap();
    let backup: Value = serde_json::from_slice(
        &requests
            .iter()
            .find(|r| r.method == "POST" && r.url.path().ends_with("/room_keys/version"))
            .unwrap()
            .body,
    )
    .unwrap();
    let mut backup_info = backup;
    backup_info["version"] = json!("1");
    backup_info["count"] = json!(0);
    backup_info["etag"] = json!("backup-etag");
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/room_keys/version"))
        .respond_with(ResponseTemplate::new(200).set_body_json(backup_info))
        .mount(&server)
        .await;
    {
        let mut store = key_store.lock().unwrap();
        if signing["master_key"].is_object() {
            store["master_keys"]["@alice:example.test"] = signing["master_key"].clone();
        }
        if signing["self_signing_key"].is_object() {
            store["self_signing_keys"]["@alice:example.test"] = signing["self_signing_key"].clone();
        }
        if signing["user_signing_key"].is_object() {
            store["user_signing_keys"]["@alice:example.test"] = signing["user_signing_key"].clone();
        }
    }
    let fresh_profile = Profile::open(tmp.path().join("fresh-device")).unwrap();
    crate::profile::private_dir(&fresh_profile.path("db")).unwrap();
    let mut new_session = opened.session.clone();
    new_session.device_id = "NEWDEVICE".into();
    fresh_profile.write("session.json", &new_session).unwrap();
    let client = restored_client(&fresh_profile, &new_session).await;
    let fresh = Opened {
        client: Some(client),
        http: oidc::http().unwrap(),
        media_http: oidc::media_http().unwrap(),
        session: new_session,
        profile: fresh_profile,
    };
    fresh.sync().await.unwrap();
    assert!(
        !fresh
            .client()
            .encryption()
            .cross_signing_status()
            .await
            .unwrap()
            .is_complete()
    );
    assert!(
        keysafe::restore_with_key(&fresh, "invalid key")
            .await
            .is_err()
    );
    let restored = keysafe::restore_with_key(&fresh, &pending.key)
        .await
        .unwrap();
    assert_eq!(restored["state"], "ready");
    keysafe::require_ready(&fresh).await.unwrap();
    fresh.close().await.unwrap();
    opened.close().await.unwrap();
}

#[tokio::test]
async fn cleanup_failure_retains_remote_logout_marker_without_reusing_tokens() {
    let (_tmp, profile) = profile();
    profile
        .write(
            "logout.json",
            &session::LogoutProgress {
                remote_done: true,
                ..Default::default()
            },
        )
        .unwrap();
    profile
        .write("session.json", &json!({"token":"do-not-output"}))
        .unwrap();
    fs::set_permissions(
        profile.path("session.json"),
        fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    assert!(
        session::prepare_logout(&profile, false, false, false)
            .await
            .is_err()
    );
    assert!(
        profile.read::<Value>("logout.json").unwrap().unwrap()["remoteDone"]
            .as_bool()
            .unwrap()
    );
    fs::set_permissions(
        profile.path("session.json"),
        fs::Permissions::from_mode(0o600),
    )
    .unwrap();
    assert!(
        !session::prepare_logout(&profile, false, false, false)
            .await
            .unwrap()
    );
    assert!(profile.read::<Value>("logout.json").unwrap().is_none());
}

#[tokio::test]
async fn pkce_browser_login_checks_state_and_exchanges_verifier() {
    let (_tmp, profile) = profile();
    let server = MockServer::start().await;
    discovery(&server, &session(&server)).await;
    Mock::given(method("POST"))
        .and(path("/register-client"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"client_id":"browser-client"})),
        )
        .mount(&server)
        .await;
    let auth_fields = Arc::new(std::sync::Mutex::new(std::collections::HashMap::<
        String,
        String,
    >::new()));
    let auth = auth_fields.clone();
    Mock::given(method("POST")).and(path("/token")).respond_with(move |r: &wiremock::Request| {
        let fields: std::collections::HashMap<_,_> = url::form_urlencoded::parse(&r.body).into_owned().collect();
        assert_eq!(fields["grant_type"],"authorization_code");
        assert_eq!(fields["code"],"authorization-code");
        assert_eq!(fields["client_id"],"browser-client");
        use base64::Engine as _;
        use sha2::Digest as _;
        let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(sha2::Sha256::digest(fields["code_verifier"].as_bytes()));
        assert_eq!(challenge.as_str(),auth.lock().unwrap()["code_challenge"]);
        assert_eq!(fields["redirect_uri"],auth.lock().unwrap()["redirect_uri"]);
        ResponseTemplate::new(200).set_body_json(json!({"access_token":"browser-access","refresh_token":"browser-refresh","token_type":"Bearer"}))
    }).expect(1).mount(&server).await;
    let auth = auth_fields.clone();
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/account/whoami"))
        .respond_with(move |_: &wiremock::Request| {
            let fields = auth.lock().unwrap();
            let device = fields["scope"]
                .split("urn:matrix:client:device:")
                .nth(1)
                .unwrap();
            ResponseTemplate::new(200)
                .set_body_json(json!({"user_id":"@alice:example.test","device_id":device}))
        })
        .mount(&server)
        .await;
    let capture = auth_fields.clone();
    let s = oidc::login_with_opener(
        &profile,
        server.uri(),
        "example.test".into(),
        false,
        move |url| {
            let fields: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
            assert_eq!(fields["code_challenge_method"], "S256");
            assert_eq!(fields["response_type"], "code");
            *capture.lock().unwrap() = fields.clone();
            tokio::spawn(async move {
                let mut callback = url::Url::parse(&fields["redirect_uri"]).unwrap();
                callback
                    .query_pairs_mut()
                    .extend_pairs([("state", "wrong"), ("code", "authorization-code")]);
                let client = oidc::http().unwrap();
                assert_eq!(
                    client.get(callback.clone()).send().await.unwrap().status(),
                    400
                );
                callback.set_query(None);
                callback.query_pairs_mut().extend_pairs([
                    ("state", fields["state"].as_str()),
                    ("code", "authorization-code"),
                ]);
                assert_eq!(client.get(callback).send().await.unwrap().status(), 200);
            });
        },
    )
    .await
    .unwrap();
    assert_eq!(s.user_id.as_deref(), Some("@alice:example.test"));
    assert_eq!(
        Session::load(&profile).unwrap().refresh_token.as_deref(),
        Some("browser-refresh")
    );
}

#[tokio::test]
async fn missing_or_changed_oidc_authority_fails_closed() {
    let (_tmp, profile) = profile();
    let server = MockServer::start().await;
    let mut s = session(&server);
    s.expires_at = oidc::now();
    discovery(&server, &s).await;
    s.authority.token_endpoint = format!("{}/different-token", server.uri());
    profile.write("session.json", &s).unwrap();
    assert!(
        s.refresh(&oidc::http().unwrap(), &profile, false)
            .await
            .is_err()
    );
    assert!(
        !server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .any(|r| r.method == "POST")
    );
    assert!(oidc::endpoint("http://example.test/token").is_err());
    assert!(oidc::endpoint("https://user:secret@example.test/token").is_err());
}

#[tokio::test]
async fn single_room_vault_creation_invites_roles_and_empty_deletion() {
    let (_tmp, server, opened) = sdk_fixture().await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/createRoom"))
        .respond_with(|r: &wiremock::Request| {
            let data: Value = serde_json::from_slice(&r.body).unwrap();
            assert_eq!(data["preset"], "private_chat");
            assert_eq!(data["creation_content"]["type"], vault::PURPOSE_KEY);
            assert_eq!(data["initial_state"].as_array().unwrap().len(), 2);
            assert_eq!(
                data["initial_state"][1]["content"]["org.matrix.msc3088.enabled"],
                true
            );
            ResponseTemplate::new(200).set_body_json(json!({"room_id":"!created:example.test"}))
        })
        .expect(1)
        .mount(&server)
        .await;
    assert_eq!(
        vault::create(&opened, "Created vault").await.unwrap()["id"],
        "!created:example.test"
    );
    let listed = vault::list(&opened).await.unwrap();
    assert_eq!(listed["vaults"].as_array().unwrap().len(), 2);
    assert!(
        listed["vaults"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["membership"] == "invite")
    );
    Mock::given(method("POST"))
        .and(path_regex(
            r"/_matrix/client/v3/(rooms/!invited:example.test/join|join/!invited:example.test)",
        ))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"room_id":"!invited:example.test"})),
        )
        .expect(1)
        .mount(&server)
        .await;
    vault::join(&opened, "!invited:example.test").await.unwrap();
    Mock::given(method("GET"))
        .and(path_regex(
            r"/_matrix/client/v3/rooms/.+/state/m.room.power_levels/",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"users":{"@alice:example.test":100},"events_default":50,"invite":100}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(
            r"/_matrix/client/v3/rooms/.+/state/m.room.power_levels/",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id":"$power-update"})))
        .expect(3)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/invite"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(3)
        .mount(&server)
        .await;
    // Sharing must fail BEFORE inviting or changing power levels if the reader has no signed devices.
    assert!(
        vault::share(
            &opened,
            "!vault:example.test",
            "@bob:example.test",
            "viewer"
        )
        .await
        .is_err()
    );
    // Forged non-cryptographic signature string MUST be rejected by native verification.
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/query"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "master_keys": {"@bob:example.test": {"keys": {"ed25519:MASTER": "m"}}},
            "self_signing_keys": {"@bob:example.test": {"keys": {"ed25519:SSK": "s"}}},
            "device_keys": {"@bob:example.test": {"BOBDEV": {"signatures": {"@bob:example.test": {"ed25519:SSK": "sig"}}}}},
            "user_signing_keys": {},
            "failures": {}
        })))
        .with_priority(2)
        .mount(&server)
        .await;
    assert!(
        vault::share(
            &opened,
            "!vault:example.test",
            "@bob:example.test",
            "viewer"
        )
        .await
        .is_err()
    );

    // Build a real cryptographically cross-signed Bob identity and device using matrix-sdk-crypto.
    let bob_uid = matrix_sdk::ruma::UserId::parse("@bob:example.test").unwrap();
    let bob_machine = matrix_sdk_crypto::OlmMachine::new(&bob_uid, "BOBDEV".into()).await;
    let mut bob_device_keys = Value::Null;
    for req in bob_machine.outgoing_requests().await.unwrap() {
        if let matrix_sdk_crypto::types::requests::AnyOutgoingRequest::KeysUpload(upload) =
            req.request()
            && let Some(dk) = &upload.device_keys
        {
            bob_device_keys = serde_json::to_value(dk).unwrap();
        }
    }
    let bootstrap = bob_machine.bootstrap_cross_signing(true).await.unwrap();
    let signing_req = &bootstrap.upload_signing_keys_req;
    let sig_req = &bootstrap.upload_signatures_req;
    let master_key = serde_json::to_value(&signing_req.master_key).unwrap();
    let self_signing_key = serde_json::to_value(&signing_req.self_signing_key).unwrap();
    let user_signing_key = serde_json::to_value(&signing_req.user_signing_key).unwrap();
    let sig_body: Value = serde_json::to_value(&sig_req.signed_keys).unwrap();
    if let (Some(sigs), Some(dk_obj)) = (
        sig_body["@bob:example.test"]["BOBDEV"]["signatures"].as_object(),
        bob_device_keys.as_object_mut(),
    ) {
        let dest = dk_obj
            .entry("signatures")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .unwrap();
        for (signer, map) in sigs {
            let target = dest
                .entry(signer.clone())
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .unwrap();
            if let Some(map_obj) = map.as_object() {
                for (k, v) in map_obj {
                    target.insert(k.clone(), v.clone());
                }
            }
        }
    }
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/keys/query"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "master_keys": {"@bob:example.test": master_key},
            "self_signing_keys": {"@bob:example.test": self_signing_key},
            "user_signing_keys": {"@bob:example.test": user_signing_key},
            "device_keys": {"@bob:example.test": {"BOBDEV": bob_device_keys}},
            "failures": {}
        })))
        .with_priority(1)
        .mount(&server)
        .await;
    for role in ["viewer", "editor", "owner"] {
        assert_eq!(
            vault::share(&opened, "!vault:example.test", "@bob:example.test", role)
                .await
                .unwrap()["role"],
            role
        );
    }
    let levels: Vec<Value> = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.method == "PUT" && r.url.path().contains("/state/m.room.power_levels"))
        .map(|r| serde_json::from_slice(&r.body).unwrap())
        .collect();
    assert_eq!(
        levels
            .iter()
            .map(|l| l["users"]["@bob:example.test"].as_i64().unwrap_or(0))
            .collect::<Vec<_>>(),
        [0, 50, 100]
    );
    assert!(
        levels
            .iter()
            .all(|l| l["users"]["@alice:example.test"] == 100)
    );
    assert_eq!(
        vault::members(&opened, "!vault:example.test")
            .await
            .unwrap()["members"][0]["role"],
        "owner"
    );
    Mock::given(method("POST"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/ban"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    vault::unshare(&opened, "!vault:example.test", "@bob:example.test")
        .await
        .unwrap();
    Mock::given(method("PUT"))
        .and(path_regex(
            r"/_matrix/client/v3/rooms/.+/state/m.room.name/",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"event_id":"$name"})))
        .mount(&server)
        .await;
    vault::rename(&opened, "!vault:example.test", "New vault name")
        .await
        .unwrap();
    Mock::given(method("GET"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/messages"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"start":"back","chunk":[],"state":[]})),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/leave"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/forget"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(1)
        .mount(&server)
        .await;
    vault::delete(&opened, "!vault:example.test").await.unwrap();
    opened.close().await.unwrap();
}

#[tokio::test]
async fn committed_upload_retains_receipt_until_key_backup_recovers() {
    let (tmp, server, mut opened) = sdk_fixture().await;
    let source = tmp.path().join("file");
    fs::write(&source, b"private data").unwrap();
    Mock::given(method("PUT"))
        .and(path("/_matrix/client/v3/room_keys/keys"))
        .respond_with(
            ResponseTemplate::new(503)
                .set_body_json(json!({"errcode":"M_UNAVAILABLE","error":"storage unavailable"})),
        )
        .with_priority(2)
        .mount(&server)
        .await;
    let error = files::upload(&mut opened, "!vault:example.test", &source, None)
        .await
        .unwrap_err();
    assert_eq!(
        error.details["outcome"],
        "event-acknowledged-backup-pending"
    );
    assert_eq!(error.details["uploadReceipt"]["eventId"], "$sent0");
    // Backup-pending receipts must not deadlock logout_guard; settlement retries backup and fails while backup is down.
    assert!(session::logout_guard(&opened.profile, true, false).is_ok());
    assert!(opened.settle().await.is_err());
    assert_eq!(files::receipts(&opened.profile).unwrap().len(), 1);
    assert!(
        opened
            .profile
            .read::<Value>("backup-pending.json")
            .unwrap()
            .is_some()
    );
    Mock::given(method("PUT"))
        .and(path("/_matrix/client/v3/room_keys/keys"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"etag":"recovered","count":1})),
        )
        .with_priority(1)
        .mount(&server)
        .await;
    opened.settle().await.unwrap();
    assert!(files::receipts(&opened.profile).unwrap().is_empty());
    assert!(
        opened
            .profile
            .read::<Value>("backup-pending.json")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path().contains("/send/m.room.encrypted/"))
            .count(),
        1
    );
    opened.close().await.unwrap();
}

#[test]
fn cross_client_conformance_vectors_match_storage_sdk() {
    let raw = include_str!("../conformance-vectors.json");
    let vectors: Value = serde_json::from_str(raw).unwrap();
    for name in vectors["validVaultNames"].as_array().unwrap() {
        let s = name.as_str().unwrap();
        assert!(
            vault::validate_name(s).is_ok(),
            "expected valid vault name: {s:?}"
        );
    }
    for name in vectors["invalidVaultNames"].as_array().unwrap() {
        let s = name.as_str().unwrap();
        assert!(
            vault::validate_name(s).is_err(),
            "expected invalid vault name: {s:?}"
        );
    }
    for path in vectors["validPaths"].as_array().unwrap() {
        let s = path.as_str().unwrap();
        assert!(
            files::validate_path(s).is_ok(),
            "expected valid path: {s:?}"
        );
    }
    for path in vectors["invalidPaths"].as_array().unwrap() {
        let s = path.as_str().unwrap();
        assert!(
            files::validate_path(s).is_err(),
            "expected invalid path: {s:?}"
        );
    }
}

#[tokio::test]
async fn bounded_media_download_rejects_oversized_payloads() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path(
            "/_matrix/client/v1/media/download/example.test/bigmedia",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![b'x'; 64]))
        .mount(&server)
        .await;
    let client = reqwest::Client::new();
    let session = session(&server);
    let err = media::download(&client, &session, "mxc://example.test/bigmedia", 32)
        .await
        .unwrap_err();
    assert_eq!(err.details["code"], "FILE_TOO_LARGE");
    let ok = media::download(&client, &session, "mxc://example.test/bigmedia", 64)
        .await
        .unwrap();
    assert_eq!(ok.len(), 64);
}

#[tokio::test]
async fn oidc_discover_rejects_cross_origin_endpoints() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/versions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"versions":["v1.15"]})))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v1/auth_metadata"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "issuer": format!("{}/", server.uri()),
            "authorization_endpoint": "https://evil.example/authorize",
            "token_endpoint": format!("{}/token", server.uri()),
            "registration_endpoint": format!("{}/register", server.uri()),
            "revocation_endpoint": format!("{}/revoke", server.uri()),
            "response_types_supported": ["code"],
            "response_modes_supported": ["query", "fragment"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"]
        })))
        .mount(&server)
        .await;
    let err = oidc::discover(&oidc::http().unwrap(), &server.uri(), "example.test")
        .await
        .unwrap_err();
    assert!(err.to_string().contains("origin"), "{err}");
}

#[tokio::test]
async fn register_rejects_full_mxid_over_255_bytes() {
    let (_tmp, profile) = profile();
    let creds = _tmp.path().join("creds.json");
    let err = register::run(
        &profile,
        register::Options {
            homeserver: "https://backend.stage.telecrypt.io".into(),
            server_name: "stage.telecrypt.io".into(),
            email: "a@example.test".into(),
            credentials_file: creds.clone(),
            // 1 ("@") + 240 + 1 (":") + 18 ("stage.telecrypt.io") = 260 > 255
            username: Some("a".repeat(240)),
            email_code: None,
        },
    )
    .await
    .unwrap_err();
    assert!(err.to_string().contains("255"), "{err}");
    assert!(!creds.exists());
}

#[tokio::test]
async fn delete_rejects_demoted_viewer_before_touching_physical_media() {
    let (tmp, server, mut opened) = sdk_fixture().await;
    let source = tmp.path().join("blob");
    fs::write(&source, b"secret").unwrap();
    let uploaded = files::upload(
        &mut opened,
        "!vault:example.test",
        &source,
        Some("report.pdf"),
    )
    .await
    .unwrap();
    assert_eq!(uploaded["mimetype"], "application/pdf");
    let event_id = uploaded["id"].as_str().unwrap().to_owned();
    let chunk = serve_sent_history(&server).await;
    Mock::given(method("GET"))
        .and(path(
            "/_matrix/client/v3/rooms/!vault:example.test/messages",
        ))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"start":"back","chunk":chunk,"state":[]})),
        )
        .mount(&server)
        .await;
    // Demote @alice:example.test to Viewer (PL 0 < m.room.redaction 50) via sync state update.
    let demote = state_event(
        "m.room.power_levels",
        "",
        json!({"users": {}, "users_default": 0, "events_default": 50, "events": {"m.room.redaction": 50}}),
        "$demote",
    );
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/sync"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "next_batch": "sync-token-2",
            "rooms": {"join": {"!vault:example.test": {
                "state": {"events": [demote]},
                "timeline": {"events": [], "prev_batch": "back", "limited": false},
                "ephemeral": {"events": []},
                "account_data": {"events": []},
                "unread_notifications": {}
            }}},
            "device_lists": {"changed": [], "left": []},
            "device_one_time_keys_count": {"signed_curve25519": 50},
            "account_data": {"events": []},
            "to_device": {"events": []}
        })))
        .with_priority(1)
        .mount(&server)
        .await;
    opened.sync().await.unwrap();
    Mock::given(method("DELETE"))
        .and(path_regex(
            r"/_matrix/client/unstable/io\.telecrypt/media/.*",
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(0)
        .mount(&server)
        .await;
    let err = files::delete(&mut opened, "!vault:example.test", &event_id)
        .await
        .unwrap_err();
    assert_eq!(err.details["code"], "M_FORBIDDEN");
    opened.close().await.unwrap();
}

#[test]
fn context_preserves_sanitized_underlying_cause_without_leaking_secrets() {
    let raw: std::result::Result<(), &str> =
        Err("request to https://user:pw@example.test/api?token=secret123 failed: Bearer tok_abc");
    let err = raw.context("operation failed").unwrap_err();
    assert_eq!(err.to_string(), "operation failed");
    let cause = err.details["cause"].as_str().unwrap();
    assert!(cause.contains("https://example.test/api"), "{cause}");
    assert!(!cause.contains("pw"), "{cause}");
    assert!(!cause.contains("secret123"), "{cause}");
    assert!(!cause.contains("tok_abc"), "{cause}");
}
