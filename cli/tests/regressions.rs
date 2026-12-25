use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{body_string_contains, method, path},
};

fn private_json(root: &Path, name: &str, data: &Value) {
    let profile = root.join("profile");
    fs::create_dir_all(&profile).unwrap();
    fs::set_permissions(&profile, fs::Permissions::from_mode(0o700)).unwrap();
    let file = profile.join(name);
    fs::write(&file, serde_json::to_vec(data).unwrap()).unwrap();
    fs::set_permissions(file, fs::Permissions::from_mode(0o600)).unwrap();
}

fn authority(base: &str) -> Value {
    json!({"issuer":format!("{base}/"),"authorization_endpoint":format!("{base}/authorize"),"token_endpoint":format!("{base}/token"),"registration_endpoint":format!("{base}/register-client"),"revocation_endpoint":format!("{base}/revoke"),"device_authorization_endpoint":null})
}

async fn discovery(server: &MockServer) {
    let base = server.uri();
    Mock::given(method("GET"))
        .and(path("/_matrix/client/versions"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"versions":["v1.15"]})))
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v1/auth_metadata"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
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
        .mount(server)
        .await;
}

async fn wait_for_request(server: &MockServer, expected: &str, child: &mut Child) {
    let reached = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            if server
                .received_requests()
                .await
                .unwrap()
                .iter()
                .any(|r| r.url.path() == expected)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    if reached.is_err() {
        let _ = child.kill();
        let _ = child.wait();
        panic!("command did not reach {expected}");
    }
}

async fn wait_for_exit(child: &mut Child) {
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
        let _ = child.kill();
        let _ = child.wait();
        panic!("command did not handle cancellation");
    }
}

#[tokio::test]
async fn email_code_prompt_is_flushed_before_stdin_is_supplied() {
    let root = tempfile::tempdir().unwrap();
    let server = MockServer::start().await;
    discovery(&server).await;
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
    Mock::given(method("POST"))
        .and(path("/register/steps/id/verify-email"))
        .and(body_string_contains("code=123456"))
        .respond_with(ResponseTemplate::new(400))
        .expect(1)
        .mount(&server)
        .await;
    let credentials = root.path().join("credentials.json");
    let mut child = Command::new(env!("CARGO_BIN_EXE_telecrypt-io"))
        .args([
            "register",
            "--homeserver",
            &server.uri(),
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
        .env("HOME", root.path())
        .env("TELECRYPT_IO_STORAGE_HOME", root.path().join("profile"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let expected = b"Email verification code: ";
    let mut reading = tokio::task::spawn_blocking(move || {
        let mut bytes = vec![0; expected.len()];
        let result = stderr.read_exact(&mut bytes);
        (stderr, bytes, result)
    });
    let prompt = tokio::time::timeout(Duration::from_secs(8), &mut reading).await;
    let (mut stderr, bytes, result) = match prompt {
        Ok(result) => result.unwrap(),
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = reading.await;
            panic!("stdin prompt was not flushed before input");
        }
    };
    if result.is_err() || bytes != expected {
        let _ = child.kill();
        let _ = child.wait();
        panic!("unexpected stdin verification prompt");
    }
    assert!(
        !server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .any(|r| r.method == "POST" && r.url.path().ends_with("/verify-email"))
    );
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(b"123456\n").unwrap();
    stdin.flush().unwrap();
    drop(stdin);
    wait_for_exit(&mut child).await;
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success()); // The mock deliberately rejects the supplied code.
    assert!(output.stdout.is_empty());
    let mut diagnostics = Vec::new();
    stderr.read_to_end(&mut diagnostics).unwrap();
    let error: Value = serde_json::from_slice(&diagnostics).unwrap();
    assert!(error["error"].as_str().unwrap().contains("HTTP 400"));
    assert!(credentials.exists());
}

#[tokio::test]
async fn logout_preparation_and_revocation_handle_sigint_and_sigterm() {
    for phase in ["prepare", "revoke"] {
        for (signal, error_word) in [(libc::SIGINT, "interrupted"), (libc::SIGTERM, "terminated")] {
            let root = tempfile::tempdir().unwrap();
            let server = MockServer::start().await;
            let base = server.uri();
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs();
            private_json(
                root.path(),
                "session.json",
                &json!({"homeserver":base,"serverName":"example.test","authority":authority(&base),"clientId":"client","deviceId":"DEVICE","userId":"@alice:example.test","accessToken":"private-access","refreshToken":"private-refresh","expiresAt":now+3600}),
            );
            discovery(&server).await;
            Mock::given(method("POST"))
                .and(path("/token"))
                .respond_with(ResponseTemplate::new(200).set_body_json(
                    json!({"access_token":"unexpected-refresh","token_type":"Bearer"}),
                ))
                .expect(0)
                .mount(&server)
                .await;
            let waiting_path = if phase == "prepare" {
                private_json(
                    root.path(),
                    "backup-pending.json",
                    &json!({"pending": true}),
                );
                Mock::given(method("GET"))
                    .and(path("/_matrix/client/versions"))
                    .respond_with(
                        ResponseTemplate::new(200)
                            .set_body_json(json!({"versions":["v1.15"]}))
                            .set_delay(Duration::from_secs(30)),
                    )
                    .with_priority(1)
                    .mount(&server)
                    .await;
                "/_matrix/client/versions"
            } else {
                private_json(
                    root.path(),
                    "logout.json",
                    &json!({"accessRevoked":true,"refreshRevoked":false,"remoteDone":false}),
                );
                private_json(
                    root.path(),
                    "key-safe.json",
                    &json!({"ready":false,"pending":{"key":"unconfirmed-private-key","key_id":"key","content":{}}}),
                );
                Mock::given(method("POST"))
                    .and(path("/revoke"))
                    .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(30)))
                    .expect(1)
                    .mount(&server)
                    .await;
                "/revoke"
            };
            let mut child = Command::new(env!("CARGO_BIN_EXE_telecrypt-io"))
                .args(["storage", "logout", "--json"])
                .env("HOME", root.path())
                .env("TELECRYPT_IO_STORAGE_HOME", root.path().join("profile"))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            wait_for_request(&server, waiting_path, &mut child).await;
            assert_eq!(unsafe { libc::kill(child.id() as i32, signal) }, 0);
            wait_for_exit(&mut child).await;
            let output = child.wait_with_output().unwrap();
            assert!(!output.status.success());
            assert!(output.stdout.is_empty());
            let error: Value = serde_json::from_slice(&output.stderr).unwrap();
            assert!(
                error["error"].as_str().unwrap().contains(error_word),
                "{phase}: {error}"
            );
            assert!(root.path().join("profile/session.json").exists());
            assert_eq!(
                root.path().join("profile/logout.json").exists(),
                phase == "revoke"
            );
        }
    }
}

fn executable(path: &Path, source: &str) {
    fs::write(path, source).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

#[test]
fn release_version_mismatch_fails_before_validation_or_build() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("scripts")).unwrap();
    let script = root.path().join("scripts/release.sh");
    fs::copy(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("scripts/release.sh"),
        &script,
    )
    .unwrap();
    let bin = root.path().join("bin");
    fs::create_dir(&bin).unwrap();
    let cargo_bin = root.path().join(".cargo/bin");
    fs::create_dir_all(&cargo_bin).unwrap();
    executable(
        &bin.join("git"),
        "#!/bin/sh\ncase \"$1\" in status) ;; cat-file) echo tag ;; rev-parse) echo test-commit ;; *) exit 99 ;; esac\n",
    );
    executable(
        &bin.join("uname"),
        "#!/bin/sh\ncase \"$1\" in -m) echo x86_64 ;; -s) echo Linux ;; *) exit 99 ;; esac\n",
    );
    executable(
        &cargo_bin.join("cargo"),
        "#!/bin/sh\nprintf '%s\\n' \"$1\" >> \"$CARGO_CALLS\"\nif [ \"$1\" = pkgid ]; then echo 'path+file:///fixture/cli#telecrypt-io@0.4.41'; else exit 90; fi\n",
    );
    let calls = root.path().join("cargo-calls");
    for (tag, expected_calls, expected_status) in [
        ("storage-cli-v9.9.9", "pkgid\n", 1),
        ("storage-cli-v0.4.41", "pkgid\nfmt\n", 90),
    ] {
        fs::write(&calls, "").unwrap();
        let result = Command::new("/bin/bash")
            .arg(&script)
            .args(["prepare", tag])
            .env("HOME", root.path())
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("CARGO_CALLS", &calls)
            .output()
            .unwrap();
        assert_eq!(result.status.code(), Some(expected_status));
        assert_eq!(fs::read_to_string(&calls).unwrap(), expected_calls);
        if expected_status == 1 {
            assert!(String::from_utf8_lossy(&result.stderr).contains("version does not match"));
        }
    }
}
