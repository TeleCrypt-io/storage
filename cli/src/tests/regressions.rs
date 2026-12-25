use super::*;

fn receipt(vault_id: &str, outcome: &str) -> UploadReceipt {
    UploadReceipt {
        name: "upload-regression.json".into(),
        vault_id: vault_id.into(),
        media_id: "mxc://example.test/media".into(),
        event_id: None,
        transaction_id: "unknown-transaction".into(),
        outcome: outcome.into(),
    }
}

fn redactions(requests: &[wiremock::Request]) -> Vec<String> {
    requests
        .iter()
        .filter_map(|r| {
            let (_, tail) = r.url.path().split_once("/redact/")?;
            let encoded = format!("id={}", tail.split('/').next()?);
            Some(
                url::form_urlencoded::parse(encoded.as_bytes())
                    .next()?
                    .1
                    .into_owned(),
            )
        })
        .collect()
}

#[tokio::test]
async fn fresh_session_open_preserves_tokens_without_discovery_or_refresh() {
    let (_tmp, server, opened) = sdk_fixture().await;
    let profile = opened.profile.clone();
    let mut saved = opened.session.clone();
    saved.expires_at = oidc::now() + 3600;
    profile.write("session.json", &saved).unwrap();
    let before = fs::read(profile.path("session.json")).unwrap();
    discovery(&server, &saved).await;
    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token":"unexpected-rotation","token_type":"Bearer"})),
        )
        .expect(0)
        .mount(&server)
        .await;
    opened.close().await.unwrap();
    let reopened = Opened::open(&profile).await.unwrap();
    assert_eq!(reopened.session.access_token, saved.access_token);
    assert_eq!(fs::read(profile.path("session.json")).unwrap(), before);
    let requests = server.received_requests().await.unwrap();
    assert!(
        !requests
            .iter()
            .any(|r| r.url.path().contains("auth_metadata")
                || r.url.path().contains(".well-known")
                || r.url.path() == "/token")
    );
    reopened.close().await.unwrap();
}

#[tokio::test]
async fn near_expiry_refresh_still_discovers_and_persists_rotation() {
    let (_tmp, profile) = profile();
    let server = MockServer::start().await;
    let mut session = session(&server);
    session.expires_at = oidc::now() + 119;
    discovery(&server, &session).await;
    Mock::given(method("POST")).and(path("/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"access_token":"new-access","refresh_token":"new-refresh","token_type":"Bearer","expires_in":3600})))
        .expect(1).mount(&server).await;
    session
        .refresh(&oidc::http().unwrap(), &profile, false)
        .await
        .unwrap();
    let saved = Session::load(&profile).unwrap();
    assert_eq!(saved.access_token, "new-access");
    assert_eq!(saved.refresh_token.as_deref(), Some("new-refresh"));
}

#[tokio::test]
async fn non_json_http_errors_preserve_status_without_exposing_bodies() {
    let server = MockServer::start().await;
    let http = oidc::http().unwrap();
    for status in [413, 429, 502, 503, 504] {
        Mock::given(method("GET"))
            .and(path(format!("/{status}")))
            .respond_with(
                ResponseTemplate::new(status)
                    .set_body_string("<html>private-token-from-proxy</html>"),
            )
            .mount(&server)
            .await;
        let response = http
            .get(format!("{}/{status}", server.uri()))
            .send()
            .await
            .unwrap();
        let error = oidc::response_json(response, "Matrix request")
            .await
            .unwrap_err();
        assert_eq!(
            error.to_string(),
            format!("Matrix request failed (HTTP {status}, HTTP_ERROR)")
        );
        assert_eq!(error.details["code"], "HTTP_ERROR");
        assert!(!error.json().to_string().contains("private-token"));
    }
    Mock::given(method("GET"))
        .and(path("/malformed-success"))
        .respond_with(ResponseTemplate::new(200).set_body_string("private-invalid-json"))
        .mount(&server)
        .await;
    let response = http
        .get(format!("{}/malformed-success", server.uri()))
        .send()
        .await
        .unwrap();
    assert_eq!(
        oidc::response_json(response, "Matrix request")
            .await
            .unwrap_err()
            .to_string(),
        "service returned invalid JSON"
    );
}

#[tokio::test]
async fn close_failure_preserves_committed_mutation_identifiers() {
    let (_tmp, server, opened) = sdk_fixture().await;
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/createRoom"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"room_id":"!created:example.test"})),
        )
        .expect(1)
        .mount(&server)
        .await;
    let committed = vault::create(&opened, "Committed vault").await.unwrap();
    opened
        .profile
        .write("backup-pending.json", &json!({}))
        .unwrap();
    fs::set_permissions(
        opened.profile.path("backup-pending.json"),
        fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    let close = opened.close().await;
    assert!(close.is_err());
    let error = crate::finish_command(Ok(committed.clone()), close).unwrap_err();
    assert_eq!(error.details["code"], "CLOSE_AFTER_COMMIT");
    assert_eq!(error.details["committed"], committed);
    assert_eq!(error.details["committed"]["id"], "!created:example.test");
    let ids =
        json!({"id":"$original","vaultId":"!vault:example.test","replacementId":"$replacement"});
    let error =
        crate::finish_command(Ok(ids.clone()), Err(Error::new("close failed"))).unwrap_err();
    assert_eq!(error.details["committed"], ids);
    let original = Error::partial(
        "upload failed",
        json!({"uploadReceipt":{"mediaId":"media"}}),
    );
    let error = crate::finish_command(Err(original), Err(Error::new("close failed"))).unwrap_err();
    assert_eq!(error.details["uploadReceipt"]["mediaId"], "media");
}

#[tokio::test]
async fn vault_delete_refuses_its_receipts_and_allows_unrelated_receipts() {
    let (_tmp, server, opened) = sdk_fixture().await;
    for outcome in [
        "media-allocated",
        "event-send-unconfirmed",
        "event-acknowledged-backup-pending",
    ] {
        let saved = receipt("!vault:example.test", outcome);
        opened.profile.write(&saved.name, &saved).unwrap();
        let error = vault::delete(&opened, "!vault:example.test")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("pending upload receipts"));
    }
    assert!(!server.received_requests().await.unwrap().iter().any(|r| {
        r.url.path().ends_with("/messages")
            || r.url.path().ends_with("/leave")
            || r.url.path().ends_with("/forget")
    }));
    let saved = receipt("!other:example.test", "media-allocated");
    opened.profile.write(&saved.name, &saved).unwrap();
    Mock::given(method("GET"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/messages"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({"start":"back","chunk":[],"state":[]})),
        )
        .mount(&server)
        .await;
    for action in ["leave", "forget"] {
        Mock::given(method("POST"))
            .and(path_regex(format!(r"/_matrix/client/v3/rooms/.+/{action}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
            .expect(1)
            .mount(&server)
            .await;
    }
    vault::delete(&opened, "!vault:example.test").await.unwrap();
    assert_eq!(files::receipts(&opened.profile).unwrap().len(), 1);
    opened.close().await.unwrap();
}

#[test]
fn virtual_paths_are_validated_and_metadata_path_takes_precedence() {
    for name in ["report.pdf", "docs/2026/report.pdf", "a b/ résumé .txt"] {
        files::validate_path(name).unwrap();
    }
    let invalid = [
        "",
        "../evil",
        "/etc/passwd",
        "a//b",
        ".",
        "a\\b",
        "a/",
        "a/./b",
        "a/../b",
        "a/   /b",
        "a/\u{2003}/b",
        "\nfile",
        "a/\u{7f}/b",
    ];
    let content = files::attachment(
        "docs/original.txt",
        "text/plain",
        1,
        json!({"url":"mxc://example.test/media"}),
    )
    .unwrap();
    let original = Event {
        encrypted: true,
        raw: json!({"type":"m.room.message","event_id":"$original","sender":"@alice:example.test","content":content}),
    };
    let entry = files::fold_events(std::slice::from_ref(&original))
        .unwrap()
        .remove(0);
    for name in invalid {
        assert!(files::validate_path(name).is_err(), "accepted {name:?}");
        assert!(files::attachment(name, "text/plain", 1, json!({})).is_err());
        assert!(files::replacement(&entry, name).is_err());
    }
    for (field, expected) in [
        ("io.telecrypt.path", "docs/path.txt"),
        ("filename", "filename.txt"),
        ("body", "body.txt"),
    ] {
        let mut event = original.clone();
        event.raw["content"]
            .as_object_mut()
            .unwrap()
            .remove("io.telecrypt.path");
        event.raw["content"]
            .as_object_mut()
            .unwrap()
            .remove("filename");
        event.raw["content"]["body"] = json!("body.txt");
        if field != "body" {
            event.raw["content"]["filename"] = json!("filename.txt");
        }
        event.raw["content"][field] = json!(expected);
        assert_eq!(files::fold_events(&[event]).unwrap()[0].name, expected);
        let mut edit = files::replacement(&entry, "fallback.txt").unwrap();
        edit["m.new_content"] = original.raw["content"].clone();
        edit["m.new_content"]
            .as_object_mut()
            .unwrap()
            .remove("io.telecrypt.path");
        edit["m.new_content"]
            .as_object_mut()
            .unwrap()
            .remove("filename");
        edit["m.new_content"]["body"] = json!("body.txt");
        if field != "body" {
            edit["m.new_content"]["filename"] = json!("filename.txt");
        }
        edit["m.new_content"][field] = json!(expected);
        let edit = Event {
            encrypted: true,
            raw: json!({"type":"m.room.message","event_id":"$edit","sender":"@alice:example.test","content":edit}),
        };
        assert_eq!(
            files::fold_events(&[original.clone(), edit]).unwrap()[0].name,
            expected
        );
    }
}

#[tokio::test]
async fn cleanup_finds_committed_encrypted_file_without_transaction_id() {
    let (tmp, server, mut opened) = sdk_fixture().await;
    let source = tmp.path().join("file");
    fs::write(&source, b"data").unwrap();
    files::upload(&mut opened, "!vault:example.test", &source, None)
        .await
        .unwrap();
    let history = serve_sent_history(&server).await;
    assert!(history[0]["unsigned"]["transaction_id"].is_null());
    let saved = receipt("!vault:example.test", "event-send-unconfirmed");
    opened.profile.write(&saved.name, &saved).unwrap();
    Mock::given(method("DELETE"))
        .and(path("/_matrix/client/unstable/io.telecrypt/media/media"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&server)
        .await;
    files::cleanup(&mut opened, "!vault:example.test", "media", None)
        .await
        .unwrap();
    assert_eq!(
        redactions(&server.received_requests().await.unwrap()),
        ["$sent0"]
    );
    assert!(files::receipts(&opened.profile).unwrap().is_empty());
    opened.close().await.unwrap();
}

#[tokio::test]
async fn cleanup_skips_already_redacted_events_and_remains_idempotent() {
    let (_tmp, server, mut opened) = sdk_fixture().await;
    let mut saved = receipt("!vault:example.test", "event-send-unconfirmed");
    saved.event_id = Some("$redacted-original".into());
    opened.profile.write(&saved.name, &saved).unwrap();
    let event = json!({"type":"m.room.encrypted","event_id":"$redacted-original","sender":"@alice:example.test","room_id":"!vault:example.test","origin_server_ts":1,"content":{},"unsigned":{"redacted_because":{"type":"m.room.redaction","event_id":"$redaction","sender":"@alice:example.test","origin_server_ts":2,"content":{}}}});
    Mock::given(method("GET"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/messages"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"start":"back","chunk":[event],"state":[]})),
        )
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/_matrix/client/unstable/io.telecrypt/media/media"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({"errcode":"M_NOT_FOUND"})))
        .expect(2)
        .mount(&server)
        .await;
    for event_id in [None, Some("$redacted-original")] {
        files::cleanup(&mut opened, "!vault:example.test", "media", event_id)
            .await
            .unwrap();
    }
    assert!(redactions(&server.received_requests().await.unwrap()).is_empty());
    assert!(files::receipts(&opened.profile).unwrap().is_empty());
    opened.close().await.unwrap();
}

#[tokio::test]
async fn failed_media_put_cleans_allocation_when_owner_endpoint_confirms_absence() {
    for status in [200, 404] {
        let (tmp, server, mut opened) = sdk_fixture().await;
        let source = tmp.path().join("file");
        fs::write(&source, b"data").unwrap();
        Mock::given(method("PUT"))
            .and(path("/_matrix/media/v3/upload/example.test/media"))
            .respond_with(
                ResponseTemplate::new(403)
                    .set_body_json(json!({"errcode":"M_FORBIDDEN","error":"quota exceeded"})),
            )
            .with_priority(1)
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/_matrix/client/unstable/io.telecrypt/media/media"))
            .respond_with(
                ResponseTemplate::new(status).set_body_json(json!({"errcode":"M_NOT_FOUND"})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let error = files::upload(&mut opened, "!vault:example.test", &source, None)
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "media upload failed (HTTP 403)");
        assert!(error.details["uploadReceipt"].is_null());
        assert!(files::receipts(&opened.profile).unwrap().is_empty());
        session::logout_guard(&opened.profile, false, false).unwrap();
        let requests = server.received_requests().await.unwrap();
        let upload = requests
            .iter()
            .position(|r| r.method == "PUT" && r.url.path().contains("/upload/"))
            .unwrap();
        let cleanup = requests.iter().position(|r| r.method == "DELETE").unwrap();
        assert!(upload < cleanup);
        assert!(!requests.iter().any(|r| r.url.path().contains("/send/")));
        opened.close().await.unwrap();
    }
}

#[tokio::test]
async fn delete_redacts_replacements_before_original_so_retry_succeeds() {
    let (tmp, server, mut opened) = sdk_fixture().await;
    let source = tmp.path().join("file");
    fs::write(&source, b"data").unwrap();
    files::upload(&mut opened, "!vault:example.test", &source, None)
        .await
        .unwrap();
    serve_sent_history(&server).await;
    files::rename(&opened, "!vault:example.test", "$sent0", "renamed/file.txt")
        .await
        .unwrap();
    serve_sent_history(&server).await;
    Mock::given(method("DELETE"))
        .and(path("/_matrix/client/unstable/io.telecrypt/media/media"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&server)
        .await;
    Mock::given(method("PUT"))
        .and(path_regex(r"/redact/(\$|%24)sent1/"))
        .respond_with(
            ResponseTemplate::new(503)
                .set_body_json(json!({"errcode":"M_UNAVAILABLE","error":"temporary error"})),
        )
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    let error = files::delete(&mut opened, "!vault:example.test", "$sent0")
        .await
        .unwrap_err();
    assert_eq!(error.details["outcome"], "media-deleted-redaction-pending");
    let requests = server.received_requests().await.unwrap();
    // Replacement ($sent1) was attempted FIRST, leaving $sent0 intact so retry can succeed.
    assert_eq!(redactions(&requests), ["$sent1"]);
    assert!(
        requests.iter().position(|r| r.method == "DELETE").unwrap()
            < requests
                .iter()
                .position(|r| r.url.path().contains("/redact/"))
                .unwrap()
    );
    // Retrying delete now succeeds cleanly and redacts $sent1 then $sent0.
    files::delete(&mut opened, "!vault:example.test", "$sent0")
        .await
        .unwrap();
    let all_redactions = redactions(&server.received_requests().await.unwrap());
    assert_eq!(all_redactions, ["$sent1", "$sent1", "$sent0"]);
    opened.close().await.unwrap();
}

#[tokio::test]
async fn logout_retry_resumes_authorized_revocation_without_rechecking_guards() {
    let (_tmp, profile) = profile();
    let server = MockServer::start().await;
    let s = session(&server);
    profile.write("session.json", &s).unwrap();
    profile
        .write(
            "key-safe.json",
            &LocalSafe {
                ready: false,
                pending: Some(PendingKey {
                    key: "private-pending-key".into(),
                    key_id: "key".into(),
                    content: json!({}),
                }),
            },
        )
        .unwrap();
    let saved = receipt("!vault:example.test", "media-allocated");
    profile.write(&saved.name, &saved).unwrap();
    assert!(
        session::prepare_logout(&profile, false, false, false)
            .await
            .is_err()
    );
    profile
        .write(
            "logout.json",
            &session::LogoutProgress {
                access_revoked: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(
        session::prepare_logout(&profile, false, false, false)
            .await
            .unwrap()
    );
    assert!(server.received_requests().await.unwrap().is_empty());
    assert!(profile.read::<Value>("key-safe.json").unwrap().is_some());
    assert_eq!(files::receipts(&profile).unwrap().len(), 1);
}

#[tokio::test]
async fn logout_phases_are_bounded_and_keep_retryable_state() {
    let (_tmp, server, opened) = sdk_fixture().await;
    let profile = opened.profile.clone();
    profile
        .write("backup-pending.json", &json!({"pending":true}))
        .unwrap();
    opened.close().await.unwrap();
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/sync"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_secs(30))
                .set_body_json(json!({"next_batch":"delayed","rooms":{}})),
        )
        .with_priority(1)
        .mount(&server)
        .await;
    let error = crate::with_deadline(
        Duration::from_millis(500),
        session::prepare_logout(&profile, false, false, false),
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("timed out"));
    assert!(profile.read::<Value>("logout.json").unwrap().is_none());
    assert!(profile.read::<Value>("session.json").unwrap().is_some());
    Mock::given(method("POST"))
        .and(path("/revoke"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(30)))
        .mount(&server)
        .await;
    let error = crate::with_deadline(
        Duration::from_millis(500),
        session::revoke(&profile, &oidc::http().unwrap()),
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("timed out"));
    let progress: session::LogoutProgress = profile.read("logout.json").unwrap().unwrap();
    assert!(!progress.remote_done);
    assert!(profile.read::<Value>("session.json").unwrap().is_some());
}

#[tokio::test]
async fn vault_creation_rejects_bad_room_ids_before_success_or_partial_results() {
    let (_tmp, server, opened) = sdk_fixture().await;
    let responses = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::from([
        json!({}),
        json!({"room_id":null}),
        json!({"room_id":42}),
        json!({"room_id":"not-a-room-id"}),
        json!({"room_id":"!created:example.test"}),
    ])));
    Mock::given(method("POST"))
        .and(path("/_matrix/client/v3/createRoom"))
        .respond_with(move |_: &wiremock::Request| {
            ResponseTemplate::new(200).set_body_json(responses.lock().unwrap().pop_front().unwrap())
        })
        .expect(5)
        .mount(&server)
        .await;
    for _ in 0..4 {
        let error = vault::create(&opened, "Vault").await.unwrap_err();
        assert!(error.to_string().contains("room ID"));
        assert!(error.details["id"].is_null());
    }
    // Unencrypted vault creation does not need room-key backup settlement.
    let created = vault::create(&opened, "Vault").await.unwrap();
    assert_eq!(created["id"], "!created:example.test");
    opened.close().await.unwrap();
}

#[tokio::test]
async fn invalid_virtual_paths_cannot_allocate_media_or_publish_renames() {
    let (tmp, server, mut opened) = sdk_fixture().await;
    let source = tmp.path().join("file");
    fs::write(&source, b"data").unwrap();
    files::upload(&mut opened, "!vault:example.test", &source, None)
        .await
        .unwrap();
    serve_sent_history(&server).await;
    for name in [
        "../evil",
        "/etc/passwd",
        "a//b",
        ".",
        "a\\b",
        "a/",
        "a/   /b",
    ] {
        assert!(
            files::upload(&mut opened, "!vault:example.test", &source, Some(name))
                .await
                .is_err()
        );
        assert!(
            files::rename(&opened, "!vault:example.test", "$sent0", name)
                .await
                .is_err()
        );
        assert!(
            opened
                .profile
                .read::<Value>("backup-pending.json")
                .unwrap()
                .is_none()
        );
    }
    let requests = server.received_requests().await.unwrap();
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.url.path() == "/_matrix/media/v1/create")
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.url.path().contains("/send/"))
            .count(),
        1
    );
    assert!(files::receipts(&opened.profile).unwrap().is_empty());
    opened.close().await.unwrap();
}

#[tokio::test]
async fn mid_command_media_upload_401_refreshes_token_and_retries() {
    let (tmp, server, mut opened) = sdk_fixture().await;
    let source = tmp.path().join("big.txt");
    fs::write(&source, b"payload").unwrap();
    discovery(&server, &opened.session).await;
    Mock::given(method("PUT"))
        .and(path("/_matrix/media/v3/upload/example.test/media"))
        .and(wiremock::matchers::header(
            "authorization",
            format!("Bearer {}", opened.session.access_token),
        ))
        .respond_with(
            ResponseTemplate::new(401)
                .set_body_json(json!({"errcode":"M_UNKNOWN_TOKEN","error":"expired"})),
        )
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": "refreshed-access",
            "refresh_token": "refreshed-refresh",
            "token_type": "Bearer",
            "expires_in": 3600
        })))
        .expect(1)
        .mount(&server)
        .await;
    let uploaded = files::upload(&mut opened, "!vault:example.test", &source, None)
        .await
        .unwrap();
    assert_eq!(uploaded["id"], "$sent0");
    assert_eq!(opened.session.access_token, "refreshed-access");
    opened.close().await.unwrap();
}

#[tokio::test]
async fn logout_skips_sdk_open_when_nothing_to_settle_and_local_clears_wedged_profile() {
    let (_tmp, profile) = profile();
    let server = MockServer::start().await;
    let mut s = session(&server);
    // Simulate an expired session whose refresh endpoint returns 401.
    s.expires_at = 0;
    profile.write("session.json", &s).unwrap();
    // Without Key Safe ready or pending backup, prepare_logout does not open the SDK or refresh.
    assert!(
        session::prepare_logout(&profile, false, false, false)
            .await
            .unwrap()
    );
    assert!(server.received_requests().await.unwrap().is_empty());

    // When Key Safe is ready and token refresh fails, --local clears local profile state
    // while still honoring pending-upload guards unless explicitly abandoned.
    profile
        .write("key-safe.json", &json!({"ready": true, "pending": null}))
        .unwrap();
    let pending = receipt("!vault:example.test", "media-uploaded");
    profile.write(&pending.name, &pending).unwrap();
    assert!(
        session::prepare_logout(&profile, false, false, true)
            .await
            .is_err()
    );
    assert!(
        !session::prepare_logout(&profile, false, true, true)
            .await
            .unwrap()
    );
    assert!(profile.read::<Value>("session.json").unwrap().is_none());
    assert!(profile.read::<Value>("key-safe.json").unwrap().is_none());
    assert!(files::receipts(&profile).unwrap().is_empty());
    assert!(server.received_requests().await.unwrap().is_empty());
}

#[test]
fn managed_profile_output_paths_are_rejected() {
    let (tmp, profile) = profile();
    assert!(
        profile
            .reject_managed_output_path(&profile.path("session.json"))
            .is_err()
    );
    assert!(
        profile
            .reject_managed_output_path(&profile.path("db/matrix-sdk-state.sqlite3"))
            .is_err()
    );
    assert!(
        profile
            .reject_managed_output_path(&profile.path("upload-abc.json"))
            .is_err()
    );
    assert!(
        profile
            .reject_managed_output_path(&profile.dir.join("nested/../session.json"))
            .is_err()
    );
    let safe_outside = tmp.path().join("recovery-key.txt");
    assert!(profile.reject_managed_output_path(&safe_outside).is_ok());
}

#[tokio::test]
async fn vault_delete_rechecks_emptiness_after_kicking_members() {
    let (_tmp, server, opened) = sdk_fixture().await;
    let kicked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let kicked_kick = Arc::clone(&kicked);
    let kicked_messages = Arc::clone(&kicked);

    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/sync"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "next_batch": "sync-with-bob",
            "rooms": {
                "join": {
                    "!vault:example.test": {
                        "state": {
                            "events": [{
                                "type": "m.room.member",
                                "state_key": "@bob:example.test",
                                "sender": "@bob:example.test",
                                "event_id": "$bob-join",
                                "origin_server_ts": 2,
                                "content": {"membership": "join"}
                            }]
                        },
                        "timeline": {"events": [], "prev_batch": "back2", "limited": false},
                        "ephemeral": {"events": []},
                        "account_data": {"events": []},
                        "unread_notifications": {}
                    }
                }
            }
        })))
        .with_priority(1)
        .mount(&server)
        .await;
    opened.sync().await.unwrap();

    Mock::given(method("POST"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/kick"))
        .respond_with(move |_req: &wiremock::Request| {
            kicked_kick.store(true, Ordering::SeqCst);
            ResponseTemplate::new(200).set_body_json(json!({}))
        })
        .expect(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/messages"))
        .respond_with(move |_req: &wiremock::Request| {
            if kicked_messages.load(Ordering::SeqCst) {
                ResponseTemplate::new(200).set_body_json(json!({
                    "start": "s1",
                    "chunk": [{
                        "type": "m.room.message",
                        "sender": "@bob:example.test",
                        "event_id": "$latefile",
                        "origin_server_ts": 99,
                        "room_id": "!vault:example.test",
                        "content": {"msgtype": "m.file", "body": "late.txt"}
                    }]
                }))
            } else {
                ResponseTemplate::new(200).set_body_json(json!({"start": "s0", "chunk": []}))
            }
        })
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"/_matrix/client/v3/rooms/.+/leave"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .expect(0)
        .with_priority(1)
        .mount(&server)
        .await;

    let err = vault::delete(&opened, "!vault:example.test")
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("newly committed file appeared"),
        "unexpected error: {err}"
    );
    opened.close().await.unwrap();
}
