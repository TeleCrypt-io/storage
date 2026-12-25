use serde_json::Value;
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    process::{Command, Output},
};

fn run(root: &std::path::Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_telecrypt-io"))
        .args(args)
        .env("HOME", root)
        .env("TELECRYPT_IO_STORAGE_HOME", root.join("profile"))
        .output()
        .unwrap()
}

#[test]
fn global_json_errors_help_version_and_private_profile() {
    let tmp = tempfile::tempdir().unwrap();
    for args in [
        ["--json", "storage", "whoami"],
        ["storage", "--json", "whoami"],
        ["storage", "whoami", "--json"],
    ] {
        let output = run(tmp.path(), &args);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert_eq!(stderr.lines().count(), 1);
        let error: Value = serde_json::from_str(&stderr).unwrap();
        assert!(error["error"].as_str().unwrap().contains("not logged in"));
    }
    let output = run(
        tmp.path(),
        &["storage", "file", "pending-uploads", "--json"],
    );
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["uploads"],
        serde_json::json!([])
    );
    assert_eq!(
        fs::metadata(tmp.path().join("profile"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert_eq!(
        fs::metadata(tmp.path().join("profile/.lock"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    let output = run(tmp.path(), &["--help"]);
    assert!(output.status.success());
    assert!(
        String::from_utf8(output.stdout)
            .unwrap()
            .contains("Encrypted Matrix vaults")
    );
    let output = run(tmp.path(), &["--version"]);
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        format!("telecrypt-io {}", env!("CARGO_PKG_VERSION"))
    );
    let output = run(tmp.path(), &["--json", "invalid-secret-argument"]);
    assert!(!output.status.success());
    assert!(
        !String::from_utf8(output.stderr)
            .unwrap()
            .contains("invalid-secret-argument")
    );
    assert!(!tmp.path().join(".config").exists());
    assert!(!tmp.path().join(".telecrypt-io").exists());
}

#[test]
fn override_must_be_absolute_and_unsafe_private_files_are_refused() {
    let tmp = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_telecrypt-io"))
        .args(["storage", "whoami", "--json"])
        .env("HOME", tmp.path())
        .env("TELECRYPT_IO_STORAGE_HOME", "relative")
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(
        String::from_utf8(output.stderr)
            .unwrap()
            .contains("absolute")
    );
    assert!(
        run(tmp.path(), &["storage", "file", "pending-uploads"])
            .status
            .success()
    );
    let state = tmp.path().join("profile/session.json");
    fs::write(&state, "do-not-print-private-state").unwrap();
    fs::set_permissions(&state, fs::Permissions::from_mode(0o644)).unwrap();
    let output = run(tmp.path(), &["storage", "whoami", "--json"]);
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(!output.status.success());
    assert!(stderr.contains("unsafe private state"));
    assert!(!stderr.contains("do-not-print-private-state"));
}

#[tokio::test]
async fn explicit_abandon_flag_is_required_before_revocation() {
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };
    let tmp = tempfile::tempdir().unwrap();
    assert!(
        run(tmp.path(), &["storage", "file", "pending-uploads"])
            .status
            .success()
    );
    let server = MockServer::start().await;
    let base = server.uri();
    let session = serde_json::json!({"homeserver":base,"serverName":"example.test","authority":{"issuer":base,"authorization_endpoint":format!("{base}/authorize"),"token_endpoint":format!("{base}/token"),"registration_endpoint":format!("{base}/register"),"revocation_endpoint":format!("{base}/revoke"),"device_authorization_endpoint":null},"clientId":"client","deviceId":"DEVICE","userId":null,"accessToken":"private-access","refreshToken":"private-refresh","expiresAt":0});
    for (name, data) in [
        ("session.json", session),
        (
            "key-safe.json",
            serde_json::json!({"ready":false,"pending":{"key":"never-print-recovery-key","key_id":"key","content":{}}}),
        ),
    ] {
        let file = tmp.path().join("profile").join(name);
        fs::write(&file, serde_json::to_vec(&data).unwrap()).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    }
    Mock::given(method("POST"))
        .and(path("/revoke"))
        .respond_with(ResponseTemplate::new(200))
        .expect(2)
        .mount(&server)
        .await;
    let refused = run(tmp.path(), &["storage", "logout", "--json"]);
    assert!(!refused.status.success());
    let stderr = String::from_utf8(refused.stderr).unwrap();
    assert!(stderr.contains("Recovery Key is unconfirmed"));
    assert!(!stderr.contains("never-print-recovery-key"));
    assert!(server.received_requests().await.unwrap().is_empty());
    let root = tmp.path().to_owned();
    let output = tokio::task::spawn_blocking(move || {
        run(
            &root,
            &[
                "storage",
                "logout",
                "--abandon-unconfirmed-recovery-key",
                "--json",
            ],
        )
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["loggedOut"],
        true
    );
    assert!(!tmp.path().join("profile/session.json").exists());
    assert!(!tmp.path().join("profile/key-safe.json").exists());
}

#[tokio::test]
async fn registration_secret_pipe_can_be_cancelled_without_losing_credentials() {
    use std::{process::Stdio, time::Duration};
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };
    let tmp = tempfile::tempdir().unwrap();
    let server = MockServer::start().await;
    let base = server.uri();
    Mock::given(method("GET"))
        .and(path("/_matrix/client/versions"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(serde_json::json!({"versions":["v1.15"]})),
        )
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v1/auth_metadata"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "issuer": format!("{base}/"),
            "authorization_endpoint": format!("{base}/authorize"),
            "token_endpoint": format!("{base}/token"),
            "registration_endpoint": format!("{base}/register-client"),
            "revocation_endpoint": format!("{base}/revoke"),
            "response_types_supported": ["code"],
            "response_modes_supported": ["query", "fragment"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"]
        })))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/register"))
        .respond_with(ResponseTemplate::new(302).insert_header("Location", "/register/password"))
        .mount(&server)
        .await;
    let form = "<input name='csrf' value='token'>";
    Mock::given(method("GET"))
        .and(path("/register/password"))
        .respond_with(ResponseTemplate::new(200).set_body_string(form))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/register/password"))
        .respond_with(
            ResponseTemplate::new(303).insert_header("Location", "/register/steps/id/verify-email"),
        )
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/register/steps/id/verify-email"))
        .respond_with(ResponseTemplate::new(200).set_body_string(form))
        .mount(&server)
        .await;
    let credentials = tmp.path().join("credentials.json");
    let mut child = Command::new(env!("CARGO_BIN_EXE_telecrypt-io"))
        .args([
            "register",
            "--homeserver",
            &base,
            "--server-name",
            "example.test",
            "--email",
            "alice@example.test",
            "--username",
            "alice",
            "--credentials-file",
        ])
        .arg(&credentials)
        .args(["--email-code", "-", "--json"])
        .env("HOME", tmp.path())
        .env("TELECRYPT_IO_STORAGE_HOME", tmp.path().join("profile"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let reached_input = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|r| r.url.path().ends_with("/verify-email"))
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    if reached_input.is_err() {
        child.kill().unwrap();
        child.wait().unwrap();
        panic!("registration did not reach email input");
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(unsafe { libc::kill(child.id() as i32, libc::SIGTERM) }, 0);
    let ended = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if child.try_wait().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    if ended.is_err() {
        child.kill().unwrap();
        child.wait().unwrap();
        panic!("secret input blocked cancellation");
    }
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let stderr = output
        .stderr
        .strip_prefix(b"Email verification code: ")
        .unwrap_or(&output.stderr);
    let error: Value = serde_json::from_slice(stderr).unwrap();
    assert!(error["error"].as_str().unwrap().contains("terminated"));
    assert!(credentials.exists());
    assert_eq!(
        fs::metadata(&credentials).unwrap().permissions().mode() & 0o777,
        0o600
    );
}
