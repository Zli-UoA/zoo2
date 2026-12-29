use anyhow::Context;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use futures_util::FutureExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const E2EE_NOTES_MIGRATION: &str =
    include_str!("../../infra/db/migrations/20261204000003_e2ee_channel_notes.sql");

use backend::{
    config::Config,
    db::{init_db, init_db_with_pool},
    routes::create_router,
    state::AppState,
};

static CLEANUP_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    actor: &str,
    body: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .header("X-Dev-User", actor)
                .body(Body::from(if body.is_null() {
                    String::new()
                } else {
                    body.to_string()
                }))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    if let Some(location) = response.headers().get("location") {
        return (status, json!(location.to_str().unwrap()));
    }
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn create_user(app: &Router, id: &str) -> String {
    let user_name = format!("note_{}", Uuid::new_v4().simple());
    assert_eq!(
        request(
            app,
            "POST",
            "/api/users",
            id,
            json!({"id":id,"user_name":user_name,"display_name":"Notes test"}),
        )
        .await
        .0,
        StatusCode::OK
    );
    user_name
}

#[test]
fn zeee_rejects_cleartext_remote_issuers() {
    use backend::routes::channel_notes::zeee::Client;
    let build = |issuer: &str| {
        Client::new(
            "https://example.org".into(),
            issuer.into(),
            "test".into(),
            [0; 32],
        )
    };
    assert!(build("http://127.0.0.1.example.org").is_err());
    assert!(build("http://localhost@remote.example").is_err());
    assert!(build("http://[::1]:8080").is_ok());
    assert!(build("https://auth.example.org/api/auth").is_ok());
}

#[tokio::test]
async fn zeee_sync_uses_the_linked_identity_and_never_overwrites_a_detached_note()
-> anyhow::Result<()> {
    use backend::routes::channel_notes::zeee::Client;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{body_json, header, method},
    };

    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let server = MockServer::start().await;
    let issuer = server.uri();
    let token = Uuid::new_v4().to_string().repeat(2);
    let client = Client::new(server.uri(), issuer.clone(), "test-client".into(), [7; 32])?;
    let app =
        create_router(AppState::new(db.clone(), config)).layer(axum::Extension(client.clone()));
    let owner = Uuid::new_v4().to_string();
    let outsider = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    create_user(&app, &outsider).await;
    let channel = Uuid::new_v4().to_string();
    let page_id = Uuid::new_v4();
    let channel_path = format!("/api/channels/{channel}");
    let import = format!("{channel_path}/zeee-notes");
    let body = json!({"page_id":page_id});
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({
        "id": channel, "channel_name": format!("zeee_{}", Uuid::new_v4().simple()), "is_private":false
    })).await.0, StatusCode::OK);
    assert_eq!(
        request(&app, "POST", &import, &outsider, body.clone())
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    let denied = request(&app, "POST", &import, &owner, body.clone()).await;
    assert_eq!(denied.1["code"], "ZEEE_ACCOUNT_REQUIRED");
    assert!(server.received_requests().await.unwrap().is_empty());
    let subject = Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO user_identities(id,user_id,iss,sub) VALUES(gen_random_uuid()::text,$1,$2,$3)",
    )
    .bind(owner.as_str())
    .bind(issuer.as_str())
    .bind(subject.as_str())
    .exec(&mut db)
    .await?;
    let (status, start) = request(
        &app,
        "POST",
        &format!("{channel_path}/zeee-oauth"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{start}");
    let viewer = request(&app, "GET", "/api/users/me", &owner, Value::Null)
        .await
        .1;
    assert_eq!(viewer["zeee_enabled"], true);
    assert_eq!(viewer["zeee_connected"], false);
    assert!(viewer.get("zeee_revision").is_none());
    let auth = reqwest::Url::parse(start["authorize_url"].as_str().unwrap())?;
    let params = auth
        .query_pairs()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(params["code_challenge_method"], "S256");
    let callback = format!(
        "/api/zeee/oauth/callback?code=test&state={}",
        params["state"]
    );
    use wiremock::matchers::{body_string_contains, path};
    Mock::given(path("/oauth2/token")).and(body_string_contains("grant_type=authorization_code")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"access_token":"first","refresh_token":"rotate","token_type":"Bearer","expires_in":1}))).expect(1).mount(&server).await;
    let started = std::sync::Arc::new(tokio::sync::Notify::new());
    let notice = started.clone();
    let refreshed = json!({"access_token":token,"refresh_token":"next","token_type":"Bearer","expires_in":3600});
    Mock::given(path("/oauth2/token"))
        .and(body_string_contains("grant_type=refresh_token"))
        .and(body_string_contains("refresh_token=rotate"))
        .respond_with(move |_: &wiremock::Request| {
            notice.notify_one();
            ResponseTemplate::new(200)
                .set_delay(std::time::Duration::from_millis(4600))
                .set_body_json(&refreshed)
        })
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/oauth2/userinfo"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"sub":subject})))
        .mount(&server)
        .await;
    assert_eq!(
        request(&app, "GET", &callback, &owner, Value::Null).await.0,
        StatusCode::SEE_OTHER
    );
    assert_eq!(
        request(&app, "GET", &callback, &owner, Value::Null).await.0,
        StatusCode::FORBIDDEN
    );
    let viewer = request(&app, "GET", "/api/users/me", &owner, Value::Null)
        .await
        .1;
    assert_eq!(viewer["zeee_connected"], true);
    let initial_revision = viewer["zeee_revision"].as_str().unwrap();
    let stale = format!("/api/zeee/oauth?expected_revision={}", Uuid::new_v4());
    assert_eq!(
        request(&app, "DELETE", &stale, &owner, Value::Null).await.0,
        StatusCode::CONFLICT
    );
    Mock::given(path("/pages"))
        .and(body_json(json!({"query":"missing","cursor":null})))
        .respond_with(ResponseTemplate::new(403))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/pages"))
        .and(body_json(json!({"query":"","cursor":"invalid"})))
        .respond_with(ResponseTemplate::new(400))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/pages"))
        .and(header("authorization", format!("Bearer {token}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"pages":[{"id":page_id,"title":"Docs","author":"A"},{"id":Uuid::new_v4(),"title":"Other","author":"B"}],"cursor":null})))
        .mount(&server)
        .await;
    Mock::given(path("/oauth2/token"))
        .and(body_string_contains("refresh_token=rotate"))
        .respond_with(ResponseTemplate::new(429))
        .with_priority(1)
        .up_to_n_times(1)
        .expect(1)
        .mount(&server)
        .await;
    assert_eq!(
        request(&app, "GET", &import, &owner, Value::Null).await.0,
        StatusCode::BAD_GATEWAY
    );
    Mock::given(path("/oauth2/userinfo"))
        .and(header("authorization", format!("Bearer {token}")))
        .respond_with(ResponseTemplate::new(503))
        .with_priority(1)
        .up_to_n_times(1)
        .expect(1)
        .mount(&server)
        .await;
    // Drop the first search while AuthZ is exchanging its single-use refresh token.
    tokio::select! {
        _ = started.notified() => {},
        response = request(&app, "GET", &import, &owner, Value::Null) => panic!("search finished before cancellation: {}", response.0),
        _ = tokio::time::sleep(std::time::Duration::from_secs(5)) => panic!("rotation did not start"),
    }
    let (one, two) = tokio::join!(
        request(&app, "GET", &import, &owner, Value::Null),
        request(&app, "GET", &import, &owner, Value::Null)
    );
    assert_eq!((one.0, two.0), (StatusCode::OK, StatusCode::OK));
    let page = |title: &str, markdown: &str| {
        ResponseTemplate::new(200)
            .set_body_json(json!({"id":page_id,"title":title,"markdown":markdown}))
    };
    let response = std::sync::Arc::new(std::sync::Mutex::new(page("Docs", "# Original")));
    let requested = std::sync::Arc::new(tokio::sync::Notify::new());
    let replies = response.clone();
    let notify = requested.clone();
    Mock::given(method("POST"))
        .and(header("authorization", format!("Bearer {token}")))
        .and(body_json(json!({"page_id":page_id})))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            replies.lock().unwrap().clone()
        })
        .mount(&server)
        .await;
    let import_page = || request(&app, "POST", &import, &owner, json!({"page_id":page_id}));
    let race_imports = || async {
        // Discard any notification from the preceding read.
        let _ = requested.notified().now_or_never();
        let pending = import_page();
        tokio::pin!(pending);
        tokio::select! {
            biased;
            _ = requested.notified() => {},
            result = &mut pending => panic!("import finished before concurrent write: {result:?}"),
        }
        let success = import_page().await;
        let conflict = pending.await;
        assert_eq!(success.0, StatusCode::OK);
        assert_eq!(conflict.0, StatusCode::CONFLICT);
        assert_eq!(conflict.1["code"], "ZEEE_ALREADY_LINKED");
        success
    };
    // With spare capacity the losing transaction must roll back its new
    // note when the unique page link conflicts. The list below must have one note.
    let (_, created) = race_imports().await;
    let id = created["data"]["id"].as_str().unwrap();
    let note = format!("{channel_path}/notes/{id}");
    let link = format!("{note}/zeee");
    assert_eq!(created["data"]["content"], "# Original");
    let (_, catalogue) = request(&app, "GET", &import, &owner, Value::Null).await;
    assert_eq!(catalogue["data"]["pages"][0]["linked"], true);
    assert_eq!(catalogue["data"]["pages"][1]["linked"], false);
    assert_eq!(created["data"]["zeee"]["page_id"], page_id.to_string());
    *response.lock().unwrap() = ResponseTemplate::new(404);
    let before = server.received_requests().await.unwrap().len();
    let (status, error) = request(&app, "POST", &import, &owner, body).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(error["code"], "ZEEE_ALREADY_LINKED");
    assert_eq!(server.received_requests().await.unwrap().len(), before);
    *response.lock().unwrap() = page("Docs", "# Original");
    assert_eq!(
        request(
            &app,
            "GET",
            &format!("{channel_path}/notes"),
            &owner,
            Value::Null
        )
        .await
        .1["data"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let edit = json!({"title":"Zoo","content":"local","version":1});
    assert_eq!(
        request(&app, "PATCH", &note, &owner, edit).await.0,
        StatusCode::CONFLICT
    );
    let due = || async {
        toasty::sql::statement(
            "UPDATE channel_note_zeee_links SET next_sync_at=now() WHERE note_id=$1",
        )
        .bind(id)
        .exec(&mut db.clone())
        .await
        .unwrap();
    };
    let read =
        || async { request(&app, "GET", &note, &owner, Value::Null).await.1["data"].clone() };
    // A deleted channel must leave the queue even if its notes still exist.
    toasty::sql::statement("UPDATE channels SET deleted_at=now() WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut db.clone())
        .await?;
    due().await;
    assert_eq!(client.sync_due(&db).await?, 1);
    let stopped = toasty::sql::query(
        "SELECT note_id FROM channel_note_zeee_links WHERE note_id=$1 AND next_sync_at='infinity' AND attempt IS NULL",
    ).bind(id).exec(&mut db.clone()).await?;
    assert_eq!(stopped.len(), 1);
    toasty::sql::statement("UPDATE channels SET deleted_at=NULL WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut db.clone())
        .await?;
    // The owner remains a member, but making the channel private pauses Zeee access.
    toasty::sql::statement("UPDATE channels SET is_private=true WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut db.clone())
        .await?;
    let before = server.received_requests().await.unwrap().len();
    for (method, path, payload) in [
        ("POST", format!("{channel_path}/zeee-oauth"), Value::Null),
        ("GET", import.clone(), Value::Null),
        ("POST", import.clone(), json!({"page_id":page_id})),
    ] {
        assert_eq!(
            request(&app, method, &path, &owner, payload).await.0,
            StatusCode::FORBIDDEN
        );
    }
    due().await;
    client.sync_due(&db).await?;
    assert_eq!(server.received_requests().await.unwrap().len(), before);
    assert_eq!(read().await["content"], "# Original");
    assert_eq!(read().await["zeee"]["failed"], true);
    due().await;
    assert_eq!(client.sync_due(&db).await?, 1);
    let delayed = toasty::sql::query(
        "SELECT note_id FROM channel_note_zeee_links WHERE note_id=$1 AND attempt IS NULL AND next_sync_at > now()+interval '14 minutes' AND isfinite(next_sync_at)",
    ).bind(id).exec(&mut db.clone()).await?;
    assert_eq!(delayed.len(), 1);
    assert_eq!(server.received_requests().await.unwrap().len(), before);
    toasty::sql::statement("UPDATE channels SET is_private=false WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut db.clone())
        .await?;
    toasty::sql::statement("UPDATE channel_notes SET deleted_at=now() WHERE id=$1")
        .bind(id)
        .exec(&mut db.clone())
        .await?;
    due().await;
    let before = server.received_requests().await.unwrap().len();
    client.sync_due(&db).await?;
    assert_eq!(server.received_requests().await.unwrap().len(), before);
    toasty::sql::statement("UPDATE channel_notes SET deleted_at=NULL WHERE id=$1")
        .bind(id)
        .exec(&mut db.clone())
        .await?;
    let (status, error) = request(
        &app,
        "GET",
        &format!("{import}?query=missing"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(error["code"], "ZEEE_ACCOUNT_REQUIRED");
    assert_eq!(error["connected"], true);
    due().await;
    client.sync_due(&db).await?;
    assert_eq!(read().await["version"], 1);
    *response.lock().unwrap() = ResponseTemplate::new(503);
    due().await;
    client.sync_due(&db).await?;
    let stale = read().await;
    assert_eq!(stale["content"], "# Original");
    assert_eq!(stale["zeee"]["failed"], true);
    *response.lock().unwrap() = page("Renamed", "日本語\n**変更**");
    due().await;
    client.sync_due(&db).await?;
    let fresh = read().await;
    assert_eq!(fresh["title"], "Renamed");
    assert_eq!(fresh["content"], "日本語\n**変更**");
    assert_eq!(fresh["version"], 2);
    assert_eq!(fresh["zeee"]["failed"], false);
    assert_eq!(
        request(&app, "DELETE", &link, &owner, json!({"version":1}))
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(&app, "DELETE", &link, &outsider, json!({"version":2}))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    requested.notified().await;
    *response.lock().unwrap() =
        page("Late", "must not win").set_delay(std::time::Duration::from_secs(1));
    // Lose write access after the remote read started. No lock spans the request,
    // and the in-flight result must not be published under the old authorization.
    due().await;
    let (sync, archived) = tokio::join!(client.sync_due(&db), async {
        tokio::time::timeout(std::time::Duration::from_secs(5), requested.notified()).await?;
        toasty::sql::statement("UPDATE channels SET archive_at=now() WHERE id=$1")
            .bind(channel.as_str())
            .exec(&mut db.clone())
            .await?;
        Ok::<_, anyhow::Error>(())
    });
    archived?;
    sync?;
    let unchanged = read().await;
    assert_eq!(unchanged["version"], 2);
    assert_eq!(unchanged["zeee"]["failed"], true);
    toasty::sql::statement("UPDATE channels SET archive_at=NULL WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut db.clone())
        .await?;
    due().await;
    let (sync, unlinked) = tokio::join!(client.sync_due(&db), async {
        tokio::time::timeout(std::time::Duration::from_secs(5), requested.notified())
            .await
            .unwrap();
        request(&app, "DELETE", &link, &owner, json!({"version":2})).await
    });
    sync?;
    assert_eq!(unlinked.0, StatusCode::OK);
    let copy = read().await;
    assert_eq!(copy["content"], "日本語\n**変更**");
    assert!(copy["zeee"].is_null());
    assert_eq!(
        request(
            &app,
            "PATCH",
            &note,
            &owner,
            json!({"title":"Local","content":"edited","version":3})
        )
        .await
        .0,
        StatusCode::OK
    );

    // A legacy soft delete pauses sync. A new import may take the link only
    // while the old note is still deleted, and must not inherit its worker state.
    *response.lock().unwrap() = page("Old", "original");
    let (status, old) = import_page().await;
    assert_eq!(status, StatusCode::OK);
    let old_id = old["data"]["id"].as_str().unwrap();
    let old_path = format!("{channel_path}/notes/{old_id}");
    let test_db = &db;
    let set_deleted = |deleted: bool| async move {
        let sql = if deleted {
            "UPDATE channel_notes SET deleted_at=now() WHERE id=$1"
        } else {
            "UPDATE channel_notes SET deleted_at=NULL WHERE id=$1"
        };
        toasty::sql::statement(sql)
            .bind(old_id)
            .exec(&mut test_db.clone())
            .await
    };
    set_deleted(true).await?;
    let (_, catalogue) = request(&app, "GET", &import, &owner, Value::Null).await;
    assert_eq!(catalogue["data"]["pages"][0]["linked"], false);
    *response.lock().unwrap() = ResponseTemplate::new(503);
    let (status, failure) = import_page().await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(failure["code"], "ZEEE_READ_FAILED");
    set_deleted(false).await?;
    let (_, restored) = request(&app, "GET", &old_path, &owner, Value::Null).await;
    assert_eq!(restored["data"]["zeee"]["page_id"], page_id.to_string());
    set_deleted(true).await?;
    // The detached copy occupies one slot. Pause an import after its first
    // duplicate check, then let another request take the last slot.
    toasty::sql::statement(
        "INSERT INTO channel_notes(id,channel_id,title,content,position,created_user_id)
         SELECT gen_random_uuid()::text,$1,'filler','body',n,$2 FROM generate_series(1,498)n",
    )
    .bind(channel.as_str())
    .bind(owner.as_str())
    .exec(&mut db.clone())
    .await?;
    *response.lock().unwrap() = page("Replacement", "fresh");
    let success = race_imports().await;
    let other = Uuid::new_v4();
    Mock::given(path("/page"))
        .and(body_json(json!({"page_id":other})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id":other, "title":"Other", "markdown":"different page"
        })))
        .expect(1)
        .mount(&server)
        .await;
    let (status, full) = request(&app, "POST", &import, &owner, json!({"page_id":other})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(full["code"].is_null());
    assert!(full["error"].as_str().unwrap().contains("500"));
    toasty::sql::statement("DELETE FROM channel_notes WHERE channel_id=$1 AND title='filler'")
        .bind(channel.as_str())
        .exec(&mut db.clone())
        .await?;
    let new_id = success.1["data"]["id"].as_str().unwrap();
    assert_ne!(old_id, new_id);
    set_deleted(false).await?;
    *response.lock().unwrap() = page("Replacement", "updated");
    toasty::sql::statement(
        "UPDATE channel_note_zeee_links SET next_sync_at=now() WHERE channel_id=$1",
    )
    .bind(channel.as_str())
    .exec(&mut db.clone())
    .await?;
    client.sync_due(&db).await?;
    let (_, restored) = request(&app, "GET", &old_path, &owner, Value::Null).await;
    assert!(restored["data"]["zeee"].is_null());
    assert_eq!(restored["data"]["content"], "original");
    let (_, replacement) = request(
        &app,
        "GET",
        &format!("{channel_path}/notes/{new_id}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(replacement["data"]["content"], "updated");
    assert_eq!(replacement["data"]["zeee"]["failed"], false);

    assert_eq!(
        request(
            &app,
            "GET",
            &format!("{import}?cursor=invalid"),
            &owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    server.verify().await;
    server.reset().await;
    let interrupt_refresh = async |source: &str,
                                   revoked: &str,
                                   reply: ResponseTemplate,
                                   expire: bool|
           -> anyhow::Result<()> {
        let rotating = std::sync::Arc::new(tokio::sync::Notify::new());
        let notify = rotating.clone();
        Mock::given(path("/oauth2/token"))
            .and(body_string_contains(format!("refresh_token={source}")))
            .respond_with(move |_: &wiremock::Request| {
                notify.notify_one();
                reply
                    .clone()
                    .set_delay(std::time::Duration::from_millis(350))
            })
            .expect(1)
            .mount(&server)
            .await;
        toasty::sql::statement(
            "UPDATE zeee_oauth_accounts SET expires_at=now()
             WHERE identity_id IN (SELECT id FROM user_identities WHERE user_id=$1)",
        )
        .bind(owner.as_str())
        .exec(&mut db.clone())
        .await?;
        Mock::given(path("/oauth2/revoke"))
            .and(body_string_contains(format!("token={revoked}")))
            .respond_with(ResponseTemplate::new(200))
            .expect(1)
            .mount(&server)
            .await;
        let (listing, ()) =
            tokio::join!(request(&app, "GET", &import, &owner, Value::Null), async {
                tokio::time::timeout(std::time::Duration::from_secs(5), rotating.notified())
                    .await
                    .unwrap();
                if expire {
                    toasty::sql::statement(
                        "UPDATE zeee_oauth_accounts SET refreshing_until=now()
                         WHERE identity_id IN (SELECT id FROM user_identities WHERE user_id=$1)",
                    )
                    .bind(owner.as_str())
                    .exec(&mut db.clone())
                    .await
                    .unwrap();
                } else {
                    let disconnected =
                        request(&app, "DELETE", "/api/zeee/oauth", &owner, Value::Null).await;
                    assert_eq!(disconnected.0, StatusCode::OK);
                    assert_eq!(disconnected.1["revocation_confirmed"], false);
                }
                let viewer = request(&app, "GET", "/api/users/me", &owner, Value::Null).await;
                assert_eq!(viewer.1["zeee_connected"], false);
            });
        let viewer = request(&app, "GET", "/api/users/me", &owner, Value::Null).await;
        assert_eq!(viewer.1["zeee_connected"], false);
        assert_eq!(listing.0, StatusCode::FORBIDDEN);
        assert_eq!(
            request(&app, "GET", &import, &owner, Value::Null).await.0,
            StatusCode::FORBIDDEN
        );
        Ok(())
    };
    Mock::given(path("/oauth2/userinfo"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"sub":subject})))
        .mount(&server)
        .await;
    let refreshed = ResponseTemplate::new(200).set_body_json(json!({
        "access_token": "fresh", "refresh_token": "late", "token_type": "Bearer", "expires_in": 3600
    }));
    interrupt_refresh("next", "late", refreshed.clone(), false).await?;
    server.verify().await;
    server.reset().await;

    for (error, expected) in [
        ("expired", "#zeee-expired"),
        ("server_error", "#zeee-unavailable"),
        ("temporarily_unavailable", "#zeee-unavailable"),
        ("access_denied", ""),
        ("invalid_request", "#zeee-unavailable"),
    ] {
        let (_, start) = request(
            &app,
            "POST",
            &format!("{channel_path}/zeee-oauth"),
            &owner,
            Value::Null,
        )
        .await;
        let url = reqwest::Url::parse(start["authorize_url"].as_str().unwrap())?;
        let state = url.query_pairs().find(|(key, _)| key == "state").unwrap().1;
        if error == "expired" {
            toasty::sql::statement("UPDATE zeee_oauth_accounts SET pending_until=now() WHERE identity_id IN (SELECT id FROM user_identities WHERE user_id=$1)")
                .bind(owner.as_str()).exec(&mut db.clone()).await?;
        }
        let callback = format!("/api/zeee/oauth/callback?error={error}&state={state}");
        let (status, location) = request(&app, "GET", &callback, &owner, Value::Null).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(
            location,
            format!("/channels/{channel}?notes=active{expected}")
        );
        assert_eq!(
            request(&app, "GET", &callback, &owner, Value::Null).await.0,
            StatusCode::FORBIDDEN
        );
    }
    assert!(server.received_requests().await.unwrap().is_empty());

    // Only a successful grant may wake a link in backoff. An older attempt
    // must no longer be able to postpone the new grant's first sync.
    toasty::sql::statement("UPDATE channel_note_zeee_links SET failed=true,attempt=gen_random_uuid(),next_sync_at=now()+interval '15 minutes' WHERE note_id=$1")
        .bind(new_id).exec(&mut db.clone()).await?;
    for (status, expected, revoke_status) in [
        (429, "#zeee-unavailable", None),
        (503, "#zeee-unavailable", None),
        (400, "#zeee-account", None),
        (200, "", Some((200, false))),
        (200, "", Some((202, false))),
        (200, "", Some((503, false))),
        (200, "", Some((200, true))),
        (200, "", None),
    ] {
        let (_, start) = request(
            &app,
            "POST",
            &format!("{channel_path}/zeee-oauth"),
            &owner,
            Value::Null,
        )
        .await;
        let url = reqwest::Url::parse(start["authorize_url"].as_str().unwrap())?;
        let state = url.query_pairs().find(|(key, _)| key == "state").unwrap().1;
        Mock::given(path("/oauth2/token"))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({
                "access_token":"access","refresh_token":"current","token_type":"Bearer","expires_in":3600
            }))).expect(1).mount(&server).await;
        Mock::given(path("/oauth2/userinfo"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"sub":subject})))
            .mount(&server)
            .await;
        let callback = format!("/api/zeee/oauth/callback?code=status&state={state}");
        let (status, location) = request(&app, "GET", &callback, &owner, Value::Null).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(
            location,
            format!("/channels/{channel}?notes=active{expected}")
        );
        let ready = toasty::sql::query("SELECT note_id FROM channel_note_zeee_links WHERE note_id=$1 AND next_sync_at<=now() AND attempt IS NULL AND failed")
            .bind(new_id).exec(&mut db.clone()).await?;
        assert_eq!(ready.len(), usize::from(expected.is_empty()));
        let viewer = request(&app, "GET", "/api/users/me", &owner, Value::Null)
            .await
            .1;
        if expected.is_empty() {
            assert_ne!(viewer["zeee_revision"].as_str().unwrap(), initial_revision);
        }
        if let Some((code, cancel)) = revoke_status {
            let revision = viewer["zeee_revision"].as_str().unwrap();
            let disconnect_path = format!("/api/zeee/oauth?expected_revision={revision}");
            let revoked = Mock::given(path("/oauth2/revoke"))
                .and(body_string_contains("token=current"))
                .respond_with(ResponseTemplate::new(code))
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            if cancel {
                // Drop the request while the account row is locked, before DELETE commits.
                let (lock, connection) = tokio_postgres::connect(
                    &Config::from_env().database_url,
                    tokio_postgres::NoTls,
                )
                .await?;
                tokio::spawn(connection);
                lock.batch_execute("BEGIN").await?;
                let pid = lock
                    .query_one(
                        "SELECT pg_backend_pid() FROM zeee_oauth_accounts a JOIN user_identities i
                     ON i.id=a.identity_id WHERE i.user_id=$1 FOR UPDATE OF a",
                        &[&owner],
                    )
                    .await?
                    .get(0);
                tokio::select! {
                    blocked = wait_until_blocked_by(&lock, pid) => { blocked?; },
                    _ = request(&app, "DELETE", &disconnect_path, &owner, Value::Null) => panic!("disconnect did not wait for the lock"),
                }
                lock.batch_execute("COMMIT").await?;
                tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    revoked.wait_until_satisfied(),
                )
                .await?;
            } else {
                let (status, result) =
                    request(&app, "DELETE", &disconnect_path, &owner, Value::Null).await;
                assert_eq!(status, StatusCode::OK);
                assert_eq!(result["revocation_confirmed"], code == 200);
                assert_eq!(result["already_disconnected"], false);
                for path in [disconnect_path.as_str(), "/api/zeee/oauth"] {
                    let (status, repeated) =
                        request(&app, "DELETE", path, &owner, Value::Null).await;
                    assert_eq!(status, StatusCode::OK);
                    assert_eq!(repeated["connected"], false);
                    assert_eq!(repeated["already_disconnected"], true);
                    assert_eq!(repeated["revocation_confirmed"], false);
                }
            }
            assert_eq!(
                request(&app, "GET", &import, &owner, Value::Null).await.0,
                StatusCode::FORBIDDEN
            );
        }
        server.verify().await;
        server.reset().await;
    }

    // A throttled refresh leaves the old token usable. Disconnect cannot
    // revoke it directly while the refresh worker holds the credentials.
    interrupt_refresh("current", "current", ResponseTemplate::new(429), false).await?;
    server.verify().await;
    server.reset().await;

    // Once /me reports an expired lease, neither a successful rotation nor a
    // throttled exchange may put credentials back without a new authorization.
    for (response, revoked) in [(refreshed, "late"), (ResponseTemplate::new(429), "current")] {
        let (_, start) = request(
            &app,
            "POST",
            &format!("{channel_path}/zeee-oauth"),
            &owner,
            Value::Null,
        )
        .await;
        let url = reqwest::Url::parse(start["authorize_url"].as_str().unwrap())?;
        let state = url.query_pairs().find(|(key, _)| key == "state").unwrap().1;
        Mock::given(path("/oauth2/token")).and(body_string_contains("grant_type=authorization_code"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "access_token":"access","refresh_token":"current","token_type":"Bearer","expires_in":3600
            }))).expect(1).mount(&server).await;
        Mock::given(path("/oauth2/userinfo"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"sub":subject})))
            .mount(&server)
            .await;
        let callback = format!("/api/zeee/oauth/callback?code=lease&state={state}");
        let (_, location) = request(&app, "GET", &callback, &owner, Value::Null).await;
        assert_eq!(location, format!("/channels/{channel}?notes=active"));
        interrupt_refresh("current", revoked, response, true).await?;
        server.verify().await;
        server.reset().await;
    }

    // A different account in the AuthZ browser session cannot authorize this identity.
    let (_, start) = request(
        &app,
        "POST",
        &format!("{channel_path}/zeee-oauth"),
        &owner,
        Value::Null,
    )
    .await;
    let auth = reqwest::Url::parse(start["authorize_url"].as_str().unwrap())?;
    let state = auth
        .query_pairs()
        .find(|(name, _)| name == "state")
        .unwrap()
        .1;
    Mock::given(path("/oauth2/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token":"other","refresh_token":"other-refresh","token_type":"Bearer","expires_in":3600
        }))).expect(1).mount(&server).await;
    Mock::given(path("/oauth2/userinfo"))
        .and(header("authorization", "Bearer other"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"sub":"different-account"})))
        .expect(1)
        .mount(&server)
        .await;
    let callback = format!("/api/zeee/oauth/callback?code=other&state={state}");
    let (status, location) = request(&app, "GET", &callback, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(
        location,
        format!("/channels/{channel}?notes=active#zeee-account")
    );
    assert_eq!(
        request(&app, "GET", &import, &owner, Value::Null).await.0,
        StatusCode::FORBIDDEN
    );

    // A rejected grant must be revoked even if the browser closes during exchange.
    server.verify().await;
    server.reset().await;
    let (_, start) = request(
        &app,
        "POST",
        &format!("{channel_path}/zeee-oauth"),
        &owner,
        Value::Null,
    )
    .await;
    let url = reqwest::Url::parse(start["authorize_url"].as_str().unwrap())?;
    let state = url.query_pairs().find(|(key, _)| key == "state").unwrap().1;
    let callback = format!("/api/zeee/oauth/callback?code=invalid&state={state}");
    let exchanging = std::sync::Arc::new(tokio::sync::Notify::new());
    let notify = exchanging.clone();
    Mock::given(path("/oauth2/token"))
        .respond_with(move |_: &wiremock::Request| {
            notify.notify_one();
            ResponseTemplate::new(200).set_delay(std::time::Duration::from_millis(200))
                .set_body_json(json!({"access_token":"bad","refresh_token":"rejected","token_type":"Bearer","expires_in":86401}))
        }).expect(1).mount(&server).await;
    let revoked = Mock::given(path("/oauth2/revoke"))
        .and(body_string_contains("token=rejected"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount_as_scoped(&server)
        .await;
    let timeout = std::time::Duration::from_secs(5);
    tokio::select! {
        _ = exchanging.notified() => {},
        _ = request(&app, "GET", &callback, &owner, Value::Null) => panic!("callback returned before cancellation"),
        _ = tokio::time::sleep(timeout) => panic!("exchange did not start"),
    }
    tokio::time::timeout(timeout, revoked.wait_until_satisfied()).await?;
    // sync_due claims across all channels, including disconnected accounts.
    toasty::sql::statement("DELETE FROM channel_note_zeee_links WHERE channel_id=$1")
        .bind(channel.as_str())
        .exec(&mut db)
        .await?;
    Ok(())
}

async fn wait_until_blocked_by(
    observer: &tokio_postgres::Client,
    blocker_pid: i32,
) -> anyhow::Result<i32> {
    let result = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let waiting = observer
                .query_opt(
                    "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid)) LIMIT 1",
                    &[&blocker_pid],
                )
                .await?;
            if let Some(waiting) = waiting {
                break Ok::<i32, anyhow::Error>(waiting.get(0));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    match result {
        Ok(result) => result,
        Err(error) => {
            let waiting = observer
                .query(
                    "SELECT format('%s|%s|%s|%s', pid, coalesce(wait_event_type, ''), query, pg_blocking_pids(pid)) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
                    &[],
                )
                .await?
                .into_iter()
                .map(|row| row.get::<_, String>(0))
                .collect::<Vec<_>>();
            anyhow::bail!(
                "timed out waiting for a session blocked by {blocker_pid}; current sessions: {waiting:?}; {error}"
            );
        }
    }
}

/// Wait until at least two distinct sessions are waiting on an advisory lock held by
/// `blocker_pid`. Used by the concurrent-create test to prove both API requests are
/// serialized on the channel's note lock rather than racing for positions.
async fn wait_until_two_advisory_waiters(
    observer: &tokio_postgres::Client,
    blocker_pid: i32,
) -> anyhow::Result<Vec<i32>> {
    let result = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let waiting = observer
                .query(
                    "SELECT DISTINCT pid FROM pg_locks \
                     WHERE locktype = 'advisory' AND NOT granted \
                       AND $1 = ANY(pg_blocking_pids(pid))",
                    &[&blocker_pid],
                )
                .await?;
            if waiting.len() >= 2 {
                break Ok::<Vec<i32>, anyhow::Error>(
                    waiting.into_iter().map(|row| row.get(0)).collect(),
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    match result {
        Ok(result) => result,
        Err(error) => {
            let sessions = observer
                .query(
                    "SELECT format('%s|%s|%s|%s', pid, coalesce(wait_event_type, ''), query, pg_blocking_pids(pid)) \
                     FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
                    &[],
                )
                .await?
                .into_iter()
                .map(|row| row.get::<_, String>(0))
                .collect::<Vec<_>>();
            anyhow::bail!(
                "timed out waiting for two sessions blocked by {blocker_pid}; current sessions: {sessions:?}; {error}"
            );
        }
    }
}

async fn wait_until_application_blocked_by(
    observer: &tokio_postgres::Client,
    application_name: &str,
    blocker_pid: i32,
) -> anyhow::Result<i32> {
    let result = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let waiting = observer
                .query_opt(
                    "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock' AND $2 = ANY(pg_blocking_pids(pid)) LIMIT 1",
                    &[&application_name, &blocker_pid],
                )
                .await?;
            if let Some(waiting) = waiting {
                break Ok::<i32, anyhow::Error>(waiting.get(0));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    match result {
        Ok(result) => result,
        Err(error) => {
            let waiting = observer
                .query(
                    "SELECT format('%s|%s|%s|%s|%s', pid, application_name, coalesce(wait_event_type, ''), query, pg_blocking_pids(pid)) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
                    &[],
                )
                .await?
                .into_iter()
                .map(|row| row.get::<_, String>(0))
                .collect::<Vec<_>>();
            anyhow::bail!(
                "timed out waiting for application {application_name:?} to be blocked by {blocker_pid}; current sessions: {waiting:?}; {error}"
            );
        }
    }
}

fn database_url_with_application_name(database_url: &str, application_name: &str) -> String {
    format!(
        "{database_url}{}application_name={application_name}",
        if database_url.contains('?') { '&' } else { '?' }
    )
}

#[tokio::test]
async fn notes_hide_public_channels_from_nonmember_guests() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    let guest = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    create_user(&app, &guest).await;
    toasty::sql::statement("UPDATE users SET guest_kind = 'multi' WHERE id = $1")
        .bind(guest.as_str())
        .exec(&mut db)
        .await?;
    let channel = Uuid::new_v4().to_string();
    let created = request(&app, "POST", "/api/channels", &owner, json!({
        "id": channel, "channel_name": format!("notes_{}", Uuid::new_v4().simple()), "is_private": false
    })).await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    let notes = format!("/api/channels/{channel}/notes");
    let created_note = request(
        &app,
        "POST",
        &notes,
        &owner,
        json!({"title":"private from guests", "content":"content"}),
    )
    .await;
    assert_eq!(created_note.0, StatusCode::OK);
    let note_id = created_note.1["data"]["id"].as_str().unwrap();
    assert_eq!(
        request(&app, "GET", &notes, &guest, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "GET",
            &format!("{notes}/{note_id}"),
            &guest,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    Ok(())
}

#[tokio::test]
async fn direct_sql_position_change_invalidates_an_in_flight_reorder() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_direct_sql_race_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    let collection = format!("/api/channels/{channel}/notes");
    let mut ids = Vec::new();
    for title in ["A", "B"] {
        let note = request(
            &app,
            "POST",
            &collection,
            &owner,
            json!({"title":title,"content":""}),
        )
        .await;
        assert_eq!(note.0, StatusCode::OK, "{}", note.1);
        ids.push(note.1["data"]["id"].as_str().unwrap().to_owned());
    }

    let (mut writer_connection, writer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(writer_driver);
    let writer_pid: i32 = writer_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let writer = writer_connection.transaction().await?;
    writer
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&channel],
        )
        .await?;
    writer
        .execute(
            "UPDATE channel_notes SET position = 2 WHERE id = $1",
            &[&ids[0]],
        )
        .await?;

    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let api = app.clone();
    let path = format!("{collection}/order");
    let actor = owner.clone();
    let reorder = tokio::spawn(async move {
        request(
            &api,
            "PATCH",
            &path,
            &actor,
            json!({"expected_note_ids":ids.clone(),"note_ids":[ids[1].clone(),ids[0].clone()]}),
        )
        .await
    });
    let reorder_pid = wait_until_blocked_by(&observer, writer_pid)
        .await
        .context("wait for reorder to serialize with direct SQL position change")?;
    let waiting_query: String = observer
        .query_one(
            "SELECT query FROM pg_stat_activity WHERE pid = $1",
            &[&reorder_pid],
        )
        .await?
        .get(0);
    assert!(
        waiting_query.contains("pg_advisory_xact_lock"),
        "reorder must wait for the common lock before reading positions, got: {waiting_query}"
    );
    writer.commit().await?;

    let (status, body) = reorder.await?;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "reorder must recheck expected IDs after direct SQL commits: {body}"
    );
    Ok(())
}

#[tokio::test]
async fn channel_note_api_writes_and_cascade_are_independent_across_channels() -> anyhow::Result<()>
{
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // 1 つの接続が blocked write で占有される間も、別チャンネルの書き込みや observer が
    // それぞれ専用接続を取れるように固定サイズのプールを使う (環境変数の既定に左右されない)。
    let db = init_db_with_pool(&config.database_url, 4).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let first = Uuid::new_v4().to_string();
    let second = Uuid::new_v4().to_string();
    for channel in [&first, &second] {
        let created = request(
            &app,
            "POST",
            "/api/channels",
            &owner,
            json!({
                "id": channel,
                "channel_name": format!("notes_independent_{}", Uuid::new_v4().simple()),
                "is_private": true
            }),
        )
        .await;
        assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    }

    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&first],
        )
        .await?;
    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);

    let first_app = app.clone();
    let first_owner = owner.clone();
    let first_id = first.clone();
    let blocked_write = tokio::spawn(async move {
        request(
            &first_app,
            "POST",
            &format!("/api/channels/{first_id}/notes"),
            &first_owner,
            json!({"title":"blocked","content":""}),
        )
        .await
    });
    wait_until_blocked_by(&observer, blocker_pid)
        .await
        .context("first channel API write waits on its channel lock")?;

    let (second_status, second_body) = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        request(
            &app,
            "POST",
            &format!("/api/channels/{second}/notes"),
            &owner,
            json!({"title":"independent","content":""}),
        ),
    )
    .await?;
    assert_eq!(second_status, StatusCode::OK, "{second_body}");

    blocker.commit().await?;
    let (first_status, first_body) = blocked_write.await?;
    assert_eq!(first_status, StatusCode::OK, "{first_body}");

    // A held note lock in one channel must not make a FK cascade in another
    // channel wait for a removed global note-write trigger.
    let note_lock = blocker_connection.transaction().await?;
    note_lock
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&first],
        )
        .await?;
    let (cascade_connection, cascade_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(cascade_driver);
    cascade_connection
        .execute("DELETE FROM channel_user WHERE channel_id = $1", &[&second])
        .await?;
    let deleted = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        cascade_connection.execute("DELETE FROM channels WHERE id = $1", &[&second]),
    )
    .await??;
    assert_eq!(deleted, 1);
    let remaining: i64 = cascade_connection
        .query_one(
            "SELECT count(*) FROM channel_notes WHERE channel_id = $1",
            &[&second],
        )
        .await?
        .get(0);
    assert_eq!(remaining, 0, "channel cascade must delete its notes");
    note_lock.commit().await?;
    Ok(())
}

#[tokio::test]
async fn direct_sql_insert_delete_and_move_can_follow_the_note_lock_contract() -> anyhow::Result<()>
{
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let source = Uuid::new_v4().to_string();
    let destination = Uuid::new_v4().to_string();
    for channel in [&source, &destination] {
        let created = request(
            &app,
            "POST",
            "/api/channels",
            &owner,
            json!({
                "id": channel,
                "channel_name": format!("notes_write_lock_{}", Uuid::new_v4().simple()),
                "is_private": true
            }),
        )
        .await;
        assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    }
    let mut note_ids = Vec::new();
    for title in ["Delete", "Move"] {
        let note = request(
            &app,
            "POST",
            &format!("/api/channels/{source}/notes"),
            &owner,
            json!({"title":title,"content":""}),
        )
        .await;
        assert_eq!(note.0, StatusCode::OK, "{}", note.1);
        note_ids.push(note.1["data"]["id"].as_str().unwrap().to_owned());
    }

    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);

    let insert_id = Uuid::new_v4().to_string();
    let insert_tx = blocker_connection.transaction().await?;
    insert_tx
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&source],
        )
        .await?;
    let (insert_connection, insert_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(insert_driver);
    let insert_owner = owner.clone();
    let insert_channel = source.clone();
    let insert_write = tokio::spawn(async move {
        let mut connection = insert_connection;
        let tx = connection.transaction().await?;
        tx.query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&insert_channel],
        )
        .await?;
        let inserted = tx
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id) VALUES ($1, $2, 'Direct', '', $3)",
                &[&insert_id, &insert_channel, &insert_owner],
            )
            .await?;
        tx.commit().await?;
        Ok::<_, tokio_postgres::Error>(inserted)
    });
    wait_until_blocked_by(&observer, blocker_pid)
        .await
        .context("direct INSERT waits before writing note rows")?;
    insert_tx.commit().await?;
    assert_eq!(insert_write.await??, 1);

    let delete_tx = blocker_connection.transaction().await?;
    delete_tx
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&source],
        )
        .await?;
    let (delete_connection, delete_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(delete_driver);
    let delete_id = note_ids[0].clone();
    let delete_channel = source.clone();
    let delete_write = tokio::spawn(async move {
        let mut connection = delete_connection;
        let tx = connection.transaction().await?;
        tx.query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&delete_channel],
        )
        .await?;
        let deleted = tx
            .execute("DELETE FROM channel_notes WHERE id = $1", &[&delete_id])
            .await?;
        tx.commit().await?;
        Ok::<_, tokio_postgres::Error>(deleted)
    });
    wait_until_blocked_by(&observer, blocker_pid)
        .await
        .context("direct DELETE waits before writing note rows")?;
    delete_tx.commit().await?;
    assert_eq!(delete_write.await??, 1);

    let move_tx = blocker_connection.transaction().await?;
    let mut lock_channels = vec![source.clone(), destination.clone()];
    lock_channels.sort();
    for channel in lock_channels {
        move_tx
            .query_one(
                "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
                &[&channel],
            )
            .await?;
    }
    let (move_connection, move_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(move_driver);
    let move_id = note_ids[1].clone();
    let move_channel = destination.clone();
    let move_source = source.clone();
    let move_write = tokio::spawn(async move {
        let mut connection = move_connection;
        let tx = connection.transaction().await?;
        let mut channels = vec![move_source, move_channel.clone()];
        channels.sort();
        for channel in channels {
            tx.query_one(
                "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
                &[&channel],
            )
            .await?;
        }
        let updated = tx
            .execute(
                "UPDATE channel_notes SET channel_id = $1, position = 0 WHERE id = $2",
                &[&move_channel, &move_id],
            )
            .await?;
        tx.commit().await?;
        Ok::<_, tokio_postgres::Error>(updated)
    });
    wait_until_blocked_by(&observer, blocker_pid)
        .await
        .context("direct UPDATE/move waits before writing note rows")?;
    move_tx.commit().await?;
    assert_eq!(move_write.await??, 1);
    Ok(())
}

#[tokio::test]
async fn notes_cannot_store_plaintext_in_encrypted_channels() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel, "channel_name": format!("notes_{}", Uuid::new_v4().simple()),
            "is_private": true, "encrypted": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    let notes = format!("/api/channels/{channel}/notes");
    assert_eq!(
        request(&app, "GET", &notes, &owner, Value::Null).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &notes,
            &owner,
            json!({"title":"secret", "content":"plaintext"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    Ok(())
}

#[tokio::test]
async fn encryption_rejects_active_and_restorable_deleted_notes() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;

    for deleted in [false, true] {
        let channel = Uuid::new_v4().to_string();
        let created = request(
            &app,
            "POST",
            "/api/channels",
            &owner,
            json!({
                "id": channel,
                "channel_name": format!("notes_encrypt_{}", Uuid::new_v4().simple()),
                "is_private": true
            }),
        )
        .await;
        assert_eq!(created.0, StatusCode::OK, "{}", created.1);
        let note = request(
            &app,
            "POST",
            &format!("/api/channels/{channel}/notes"),
            &owner,
            json!({"title":"recoverable plaintext", "content":"private note"}),
        )
        .await;
        assert_eq!(note.0, StatusCode::OK, "{}", note.1);

        let (connection, driver) =
            tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        if deleted {
            connection
                .execute(
                    "UPDATE channel_notes SET deleted_at = (statement_timestamp() AT TIME ZONE 'UTC') - interval '23 hours' WHERE id = $1",
                    &[&note.1["data"]["id"].as_str().unwrap()],
                )
                .await?;
        }
        let (status, body) = request(
            &app,
            "POST",
            &format!("/api/channels/{channel}/encrypt"),
            &owner,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["code"], "E2EE_CONVERSION_BLOCKED", "{body}");
        assert_eq!(body["blockers"], json!(["channel_notes"]), "{body}");
        let encrypted: bool = connection
            .query_one("SELECT encrypted FROM channels WHERE id = $1", &[&channel])
            .await?
            .get(0);
        assert!(
            !encrypted,
            "failed conversion must leave channel unencrypted"
        );
    }

    let encrypted_channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": encrypted_channel,
            "channel_name": format!("notes_encrypted_{}", Uuid::new_v4().simple()),
            "is_private": true,
            "encrypted": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    let (connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let insert = connection
        .execute(
            "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id) VALUES ($1, $2, 'plaintext', 'body', $3)",
            &[&Uuid::new_v4().to_string(), &encrypted_channel, &owner],
        )
        .await;
    let error = insert.expect_err("DB must reject plaintext note writes after encryption");
    assert_eq!(error.code().map(|code| code.code()), Some("23514"));
    Ok(())
}

#[tokio::test]
async fn channel_note_creation_serializes_with_channel_encryption() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    // blocked write の待機で 1 接続が占有される間も、暗号化要求と後続のノート書き込みが
    // 専用接続を取れるように固定サイズのプールを使う。
    let db = init_db_with_pool(&config.database_url, 4).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_encrypt_race_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one(
            "SELECT id FROM channels WHERE id = $1 FOR UPDATE",
            &[&channel],
        )
        .await?;

    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let api = app.clone();
    let encrypt_path = format!("/api/channels/{channel}/encrypt");
    let encrypt_actor = owner.clone();
    let encrypt = tokio::spawn(async move {
        request(&api, "POST", &encrypt_path, &encrypt_actor, Value::Null).await
    });
    let encrypt_pid = wait_until_blocked_by(&observer, blocker_pid)
        .await
        .context("wait for encryption request to block on the channel")?;

    let api = app.clone();
    let path = format!("/api/channels/{channel}/notes");
    let actor = owner.clone();
    let pending = tokio::spawn(async move {
        request(
            &api,
            "POST",
            &path,
            &actor,
            json!({"title":"must not be stored", "content":"plaintext"}),
        )
        .await
    });
    wait_until_blocked_by(&observer, encrypt_pid)
        .await
        .context("wait for note request to queue behind the encryption transaction")?;
    blocker.commit().await?;
    let (status, body) =
        tokio::time::timeout(std::time::Duration::from_secs(10), encrypt).await??;
    assert_eq!(status, StatusCode::OK, "{body}");
    let response = tokio::time::timeout(std::time::Duration::from_secs(10), pending).await??;
    assert_eq!(response.0, StatusCode::BAD_REQUEST, "{}", response.1);

    let note_count: i64 = observer
        .query_one(
            "SELECT count(*) FROM channel_notes WHERE channel_id = $1",
            &[&channel],
        )
        .await?
        .get(0);
    assert_eq!(
        note_count, 0,
        "plaintext note must not be inserted after conversion"
    );

    let encrypted_channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": encrypted_channel,
            "channel_name": format!("notes_direct_race_{}", Uuid::new_v4().simple()),
            "is_private": true,
            "encrypted": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let direct_url = config.database_url.clone();
    let direct_channel_for_insert = encrypted_channel;
    let owner_for_insert = owner.clone();
    let insert = tokio::spawn(async move {
        let (connection, driver) =
            tokio_postgres::connect(&direct_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        connection
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id) VALUES ($1, $2, 'plaintext', 'body', $3)",
                &[&Uuid::new_v4().to_string(), &direct_channel_for_insert, &owner_for_insert],
            )
            .await
    });
    let error = insert
        .await?
        .expect_err("the direct write should fail after conversion commits");
    assert_eq!(error.code().map(|code| code.code()), Some("23514"));
    Ok(())
}

#[tokio::test]
async fn api_update_and_direct_sql_update_do_not_deadlock() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let (status, created) = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({"id":channel,"channel_name":format!("notes_deadlock_{}", Uuid::new_v4().simple()),"is_private":false}),
    ).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let collection = format!("/api/channels/{channel}/notes");
    let (status, note) = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"initial","content":"body"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{note}");
    let note_id = note["data"]["id"].as_str().unwrap().to_owned();

    let (mut direct, direct_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(direct_driver);
    let direct_pid: i32 = direct
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let direct_tx = direct.transaction().await?;
    direct_tx
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&channel],
        )
        .await?;

    let api = app.clone();
    let actor = owner.clone();
    let path = format!("{collection}/{note_id}");
    let update = tokio::spawn(async move {
        request(
            &api,
            "PATCH",
            &path,
            &actor,
            json!({"title":"api","content":"body","version":1}),
        )
        .await
    });
    let observer = tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer.1);
    wait_until_blocked_by(&observer.0, direct_pid).await?;
    let waiting_on_advisory: bool = observer
        .0
        .query_one(
            "SELECT EXISTS ( \
               SELECT 1 FROM pg_stat_activity \
               WHERE direct_pid = ANY(pg_blocking_pids(pid)) \
                 AND query LIKE '%pg_advisory_xact_lock%' \
             ) FROM (SELECT $1::int AS direct_pid) AS p",
            &[&direct_pid],
        )
        .await?
        .get(0);
    assert!(
        waiting_on_advisory,
        "API must wait on pg_advisory_xact_lock before touching channel_notes rows"
    );

    // API が advisory ロックより先に channel_notes の行ロックを取っていたら、この
    // UPDATE は待ち続ける。2 秒で打ち切り、ロック順の退行として失敗させる
    direct_tx
        .execute("SET LOCAL lock_timeout = '2s'", &[])
        .await?;
    if let Err(error) = direct_tx
        .execute(
            "UPDATE channel_notes SET title = 'direct' WHERE id = $1",
            &[&note_id],
        )
        .await
    {
        let _ = direct_tx.rollback().await;
        let mut update = update;
        match tokio::time::timeout(std::time::Duration::from_secs(10), &mut update).await {
            Ok(Ok((status, body))) => {
                panic!(
                    "lock-order regression: the API held the channel_notes row before the \
                     channel-notes advisory lock (direct UPDATE failed: {error}; API returned \
                     {status} {body})"
                );
            }
            Ok(Err(join_error)) => {
                panic!(
                    "lock-order regression: the API held the channel_notes row before the \
                     channel-notes advisory lock (direct UPDATE failed: {error}; API task failed: \
                     {join_error})"
                );
            }
            Err(_) => {
                update.abort();
                panic!(
                    "lock-order regression: the API held the channel_notes row before the \
                     channel-notes advisory lock (direct UPDATE failed: {error}; API task did not \
                     finish after the blocker rolled back)"
                );
            }
        }
    }

    direct_tx.commit().await?;
    let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(10), update).await??;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["data"]["title"], "api");
    Ok(())
}

#[tokio::test]
async fn concurrent_creates_by_different_members_get_distinct_positions() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let database_url = config.database_url.clone();
    // 2 つの API リクエストと advisory ロックを持つ接続が、環境の
    // DB_MAX_POOL_SIZE に関係なく同時に接続できるようにする
    let db = init_db_with_pool(&database_url, 4).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = Uuid::new_v4().to_string();
    let first_member = Uuid::new_v4().to_string();
    let second_member = Uuid::new_v4().to_string();
    for user in [&owner, &first_member, &second_member] {
        create_user(&app, user).await;
    }
    let channel = Uuid::new_v4().to_string();
    let (status, body) = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({"id":channel,"channel_name":format!("notes_create_race_{}", Uuid::new_v4().simple()),"is_private":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for member in [&first_member, &second_member] {
        assert_eq!(
            request(
                &app,
                "POST",
                &format!("/api/channels/{channel}/users"),
                &owner,
                json!({"user_id":member}),
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    let notes = format!("/api/channels/{channel}/notes");
    // チャンネルの advisory ロックを別の接続で保持したまま、2 人の作成を同時に投げる。
    // 両方が同じロックで待つ (別々の DB 接続を使う) ことを確かめてから解放する
    let (mut blocker, blocker_driver) =
        tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker_tx = blocker.transaction().await?;
    blocker_tx
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&channel],
        )
        .await?;
    let (observer, observer_driver) =
        tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);

    let first_app = app.clone();
    let second_app = app.clone();
    let first_notes = notes.clone();
    let second_notes = notes.clone();
    let first_actor = first_member.clone();
    let second_actor = second_member.clone();
    let mut creates = tokio::task::JoinSet::new();
    creates.spawn(async move {
        request(
            &first_app,
            "POST",
            &first_notes,
            &first_actor,
            json!({"title":"A0","content":""}),
        )
        .await
    });
    creates.spawn(async move {
        request(
            &second_app,
            "POST",
            &second_notes,
            &second_actor,
            json!({"title":"B0","content":""}),
        )
        .await
    });
    let waiting_pids = wait_until_two_advisory_waiters(&observer, blocker_pid).await?;
    assert_eq!(
        waiting_pids.len(),
        2,
        "both creates must wait on the channel-notes advisory lock: {waiting_pids:?}"
    );
    blocker_tx.commit().await?;
    let result = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while let Some(created) = creates.join_next().await {
            let (status, body) = created?;
            anyhow::ensure!(status == StatusCode::OK, "{status}: {body}");
        }
        Ok::<_, anyhow::Error>(())
    })
    .await;
    match result {
        Ok(result) => result?,
        Err(_) => {
            creates.shutdown().await;
            anyhow::bail!("concurrent creates did not finish after releasing the advisory lock");
        }
    }

    for round in 1..20 {
        let (first, second) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::join!(
                request(
                    &app,
                    "POST",
                    &notes,
                    &first_member,
                    json!({"title":format!("A{round}"),"content":""})
                ),
                request(
                    &app,
                    "POST",
                    &notes,
                    &second_member,
                    json!({"title":format!("B{round}"),"content":""})
                ),
            )
        })
        .await
        .map_err(|_| anyhow::anyhow!("concurrent creates timed out in round {round}"))?;
        assert_eq!(first.0, StatusCode::OK, "{}", first.1);
        assert_eq!(second.0, StatusCode::OK, "{}", second.1);
    }
    let mut position_db = db.clone();
    let rows = toasty::sql::query(
        "SELECT position FROM channel_notes WHERE channel_id = $1 AND deleted_at IS NULL ORDER BY position",
    )
    .bind(channel.as_str())
    .exec(&mut position_db)
    .await?;
    let positions = rows
        .iter()
        .map(|row| match row {
            toasty::stmt::Value::Record(record) => match record.fields.first() {
                Some(toasty::stmt::Value::I32(value)) => i64::from(*value),
                other => panic!("unexpected position: {other:?}"),
            },
            other => panic!("unexpected result: {other:?}"),
        })
        .collect::<Vec<_>>();
    assert_eq!(positions, (0..40).collect::<Vec<_>>());
    Ok(())
}

#[tokio::test]
async fn concurrent_creates_and_reorder_delete_keep_active_order_consistent() -> anyhow::Result<()>
{
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = Uuid::new_v4().to_string();
    let second_member = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    create_user(&app, &second_member).await;
    let channel = Uuid::new_v4().to_string();
    let (status, body) = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({"id":channel,"channel_name":format!("notes_order_race_{}", Uuid::new_v4().simple()),"is_private":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/api/channels/{channel}/users"),
            &owner,
            json!({"user_id":second_member}),
        )
        .await
        .0,
        StatusCode::OK
    );
    let notes = format!("/api/channels/{channel}/notes");
    let item_a = request(
        &app,
        "POST",
        &notes,
        &owner,
        json!({"title":"A","content":""}),
    )
    .await
    .1["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let item_b = request(
        &app,
        "POST",
        &notes,
        &owner,
        json!({"title":"B","content":""}),
    )
    .await
    .1["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let (created_by_owner, created) = tokio::join!(
        request(
            &app,
            "POST",
            &notes,
            &owner,
            json!({"title":"D","content":""}),
        ),
        request(
            &app,
            "POST",
            &notes,
            &second_member,
            json!({"title":"C","content":""}),
        ),
    );
    assert_eq!(created_by_owner.0, StatusCode::OK, "{}", created_by_owner.1);
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let (status, list) = request(&app, "GET", &notes, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let ids = list["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|note| note["id"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(ids.len(), 4);
    let created_id = created.1["data"]["id"].as_str().unwrap().to_owned();
    let owner_created_id = created_by_owner.1["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let requested_order = vec![item_b.clone(), created_id, owner_created_id, item_a];
    let order_path = format!("{notes}/order");
    let delete_path = format!("{notes}/{item_b}");
    let (reordered, deleted) = tokio::join!(
        request(
            &app,
            "PATCH",
            &order_path,
            &owner,
            json!({"expected_note_ids":ids.clone(),"note_ids":requested_order.clone()}),
        ),
        request(
            &app,
            "DELETE",
            &delete_path,
            &second_member,
            json!({"permanent":true,"version":1}),
        ),
    );
    assert!(
        [StatusCode::OK, StatusCode::CONFLICT].contains(&reordered.0),
        "unexpected reorder response: {} {}",
        reordered.0,
        reordered.1
    );
    assert_eq!(deleted.0, StatusCode::OK, "{}", deleted.1);

    let mut position_db = db;
    let rows = toasty::sql::query(
        "SELECT id, position FROM channel_notes WHERE channel_id = $1 AND deleted_at IS NULL ORDER BY position",
    )
    .bind(channel.as_str())
    .exec(&mut position_db)
    .await?;
    let mut actual_ids = Vec::with_capacity(rows.len());
    let mut positions = Vec::with_capacity(rows.len());
    for row in rows {
        let toasty::stmt::Value::Record(record) = row else {
            panic!("unexpected result: {row:?}");
        };
        let mut fields = record.fields.into_iter();
        let Some(toasty::stmt::Value::String(id)) = fields.next() else {
            panic!("unexpected note id");
        };
        let Some(toasty::stmt::Value::I32(position)) = fields.next() else {
            panic!("unexpected note position");
        };
        actual_ids.push(id);
        positions.push(position);
    }
    let mut unique_positions = positions.clone();
    unique_positions.sort_unstable();
    unique_positions.dedup();
    assert_eq!(
        unique_positions.len(),
        positions.len(),
        "active positions must be unique: {positions:?}"
    );
    if reordered.0 == StatusCode::OK {
        let expected_positions = requested_order
            .iter()
            .enumerate()
            .filter(|(_, id)| *id != &item_b)
            .map(|(position, _)| position as i32)
            .collect::<Vec<_>>();
        assert_eq!(
            positions, expected_positions,
            "a committed reorder must preserve positions assigned before deletion: {positions:?}"
        );
    }
    let mut expected_ids = if reordered.0 == StatusCode::OK {
        requested_order
    } else {
        ids
    };
    expected_ids.retain(|id| id != &item_b);
    assert_eq!(
        actual_ids, expected_ids,
        "remaining notes must keep the order the reorder either committed or refused: reorder={} {}",
        reordered.0, reordered.1
    );
    Ok(())
}

#[test]
fn e2ee_notes_migration_locks_writers_before_preflight_and_trigger_installation() {
    let channels_lock = E2EE_NOTES_MIGRATION
        .find("LOCK TABLE channels IN SHARE ROW EXCLUSIVE MODE NOWAIT;")
        .expect("migration must acquire the channel lock without waiting");
    let notes_lock = E2EE_NOTES_MIGRATION
        .find("LOCK TABLE channel_notes IN SHARE ROW EXCLUSIVE MODE NOWAIT;")
        .expect("migration must acquire the note lock without waiting");
    let preflight = E2EE_NOTES_MIGRATION
        .find("USING ERRCODE = '55000';")
        .expect("migration must retain its data preflight");
    let trigger = E2EE_NOTES_MIGRATION
        .find("CREATE TRIGGER channel_notes_e2ee_reject_plaintext")
        .expect("migration must install the plaintext guard");

    assert!(channels_lock < notes_lock);
    assert!(notes_lock < preflight);
    assert!(preflight < trigger);
}

#[tokio::test]
async fn migration_write_barrier_racing_api_write_and_encryption_keeps_channel_safe()
-> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    let database_url = config.database_url.clone();
    let suffix = Uuid::new_v4().simple().to_string();
    let api_application_name = format!("notes_api_barrier_api_{suffix}");
    let conversion_application_name = format!("notes_api_barrier_conversion_{suffix}");
    config.database_url = database_url_with_application_name(&database_url, &api_application_name);
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let (status, body) = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({"id":channel,"channel_name":format!("notes_migration_race_{}", Uuid::new_v4().simple()),"is_private":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (mut migration_connection, migration_driver) =
        tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(migration_driver);
    let blocker_pid: i32 = migration_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let migration_tx = migration_connection.transaction().await?;
    migration_tx
        .batch_execute(
            "LOCK TABLE channels IN SHARE ROW EXCLUSIVE MODE; LOCK TABLE channel_notes IN SHARE ROW EXCLUSIVE MODE;",
        )
        .await?;

    let direct_url =
        database_url_with_application_name(&database_url, &conversion_application_name);
    let direct_channel = channel.clone();
    let conversion = tokio::spawn(async move {
        let (connection, driver) =
            tokio_postgres::connect(&direct_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        connection
            .execute(
                "UPDATE channels SET encrypted = true WHERE id = $1",
                &[&direct_channel],
            )
            .await
    });
    let api = app.clone();
    let notes = format!("/api/channels/{channel}/notes");
    let actor = owner.clone();
    let write = tokio::spawn(async move {
        request(
            &api,
            "POST",
            &notes,
            &actor,
            json!({"title":"migration overlap","content":"plaintext"}),
        )
        .await
    });
    let (observer, observer_driver) =
        tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let conversion_pid =
        wait_until_application_blocked_by(&observer, &conversion_application_name, blocker_pid)
            .await?;
    let api_pid =
        wait_until_application_blocked_by(&observer, &api_application_name, blocker_pid).await?;
    assert_ne!(
        api_pid, conversion_pid,
        "API and conversion must use distinct sessions"
    );

    migration_tx.commit().await?;
    let (api_result, conversion_result) =
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::join!(write, conversion)
        })
        .await?;
    let api_result = api_result?;
    let conversion_result = conversion_result?;
    match (api_result.0, conversion_result) {
        (StatusCode::OK, Err(error)) => assert_eq!(
            error.code().map(|code| code.code()),
            Some("23514"),
            "conversion must reject a note committed during the overlap"
        ),
        (StatusCode::BAD_REQUEST, Ok(_)) => {}
        (status, conversion) => panic!(
            "unsafe or unexpected migration race outcome: API {status}, conversion {conversion:?}, body {}",
            api_result.1
        ),
    }
    let state = observer
        .query_one(
            "SELECT c.encrypted, count(n.id) FROM channels c LEFT JOIN channel_notes n ON n.channel_id = c.id AND (n.deleted_at IS NULL OR n.deleted_at >= (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours') WHERE c.id = $1 GROUP BY c.id",
            &[&channel],
        )
        .await?;
    let encrypted: bool = state.get(0);
    let plaintext_note_count: i64 = state.get(1);
    assert!(
        !encrypted || plaintext_note_count == 0,
        "encrypted channel must not retain active or restorable notes"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "disables a trigger and commits an encrypted channel with a legacy plaintext note; run alone against a disposable PostgreSQL database"]
async fn e2ee_migration_preflight_reports_sqlstate_55000_and_preserves_legacy_note()
-> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    let app = create_router(AppState::new(
        init_db(&config.database_url).await?,
        config.clone(),
    ));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let (status, body) = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({"id":channel,"channel_name":format!("notes_migration_preflight_{}", Uuid::new_v4().simple()),"is_private":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let tx = connection.transaction().await?;
    tx.execute(
        "UPDATE channels SET encrypted = true WHERE id = $1",
        &[&channel],
    )
    .await?;
    tx.batch_execute("SAVEPOINT direct_note_attempt").await?;
    let rejected_note = tx
        .execute(
            "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id) VALUES ($1, $2, 'direct plaintext', 'body', $3)",
            &[&Uuid::new_v4().to_string(), &channel, &owner],
        )
        .await
        .expect_err("direct SQL must not insert plaintext into an encrypted channel");
    assert_eq!(rejected_note.code().map(|code| code.code()), Some("23514"));
    tx.batch_execute("ROLLBACK TO SAVEPOINT direct_note_attempt")
        .await?;
    tx.batch_execute(
        "ALTER TABLE channel_notes DISABLE TRIGGER channel_notes_e2ee_reject_plaintext",
    )
    .await?;
    let legacy_id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id) VALUES ($1, $2, 'legacy', 'plaintext', $3)",
        &[&legacy_id, &channel, &owner],
    )
    .await?;
    tx.batch_execute(
        "ALTER TABLE channel_notes ENABLE TRIGGER channel_notes_e2ee_reject_plaintext",
    )
    .await?;
    // Commit the pre-migration note first. Rolling everything back in one
    // transaction would also undo the note, and the test would not prove that
    // a note which existed before the failure is preserved.
    tx.commit().await?;

    let error = connection
        .batch_execute(E2EE_NOTES_MIGRATION)
        .await
        .expect_err("preflight must refuse to strand an encrypted plaintext note");
    assert_eq!(error.code().map(|code| code.code()), Some("55000"));
    let preserved = connection
        .query_one(
            "SELECT title, content FROM channel_notes WHERE id = $1",
            &[&legacy_id],
        )
        .await?;
    assert_eq!(preserved.get::<_, String>(0), "legacy");
    assert_eq!(preserved.get::<_, String>(1), "plaintext");
    Ok(())
}

#[tokio::test]
async fn expired_notes_are_purged_without_touching_live_recent_or_locked_notes()
-> anyhow::Result<()> {
    let _cleanup_guard = CLEANUP_TEST_LOCK.lock().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(&app, "POST", "/api/channels", &owner, json!({
        "id":channel,"channel_name":format!("purge_{}", Uuid::new_v4().simple()),"is_private":false
    })).await;
    assert_eq!(created.0, StatusCode::OK);
    let collection = format!("/api/channels/{channel}/notes");
    let mut ids = Vec::new();
    for title in ["active", "recent", "expired", "locked"] {
        let (status, value) = request(
            &app,
            "POST",
            &collection,
            &owner,
            json!({"title":title,"content":"text"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        ids.push(value["data"]["id"].as_str().unwrap().to_owned());
    }
    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    // API の削除は物理削除になった。cleanup が片付けるのは旧版が論理削除で残した行なので、SQL で用意する。
    connection.execute("UPDATE channel_notes SET deleted_at = (statement_timestamp() AT TIME ZONE 'UTC') - interval '1 hour', version = version + 1 WHERE id = $1", &[&ids[1]]).await?;
    connection.execute("UPDATE channel_notes SET deleted_at = (statement_timestamp() AT TIME ZONE 'UTC') - interval '25 hours' WHERE id = ANY($1)", &[&&ids[2..]]).await?;
    connection
        .execute(
            "UPDATE channel_notes_cleanup_cursor SET last_channel_id = (SELECT max(id) FROM channels WHERE id < $1) WHERE id = true",
            &[&channel],
        )
        .await?;
    let locked = connection.transaction().await?;
    locked
        .query_one(
            "SELECT id FROM channel_notes WHERE id = $1 FOR UPDATE",
            &[&ids[3]],
        )
        .await?;
    let mut purged_unlocked_expired = false;
    for _ in 0..100 {
        let cleanup_db = db.clone();
        let mut cleanup = tokio::spawn(async move {
            backend::routes::channel_notes::purge_expired_notes(&cleanup_db).await
        });
        let completed = tokio::time::timeout(std::time::Duration::from_secs(2), &mut cleanup).await;
        match completed {
            Ok(result) => {
                result??;
            }
            Err(_) => {
                // Release the row lock first so the spawned cleanup can finish instead of
                // continuing after this test returns and changes the next test's fixtures.
                let rollback = locked.rollback().await;
                // Keep CLEANUP_TEST_LOCK until the task has really stopped. If it ignores the
                // abort, awaiting again bounds that wait instead of detaching the task.
                if tokio::time::timeout(std::time::Duration::from_secs(5), &mut cleanup)
                    .await
                    .is_err()
                {
                    cleanup.abort();
                    let _ = cleanup.await;
                }
                rollback?;
                anyhow::bail!("cleanup must skip row locks rather than wait");
            }
        }
        let rows = locked
            .query("SELECT id FROM channel_notes WHERE id = ANY($1)", &[&ids])
            .await?;
        let remaining: Vec<String> = rows.iter().map(|row| row.get(0)).collect();
        assert!(remaining.contains(&ids[0]));
        assert!(remaining.contains(&ids[1]));
        assert!(remaining.contains(&ids[3]));
        if !remaining.contains(&ids[2]) {
            purged_unlocked_expired = true;
            break;
        }
    }
    assert!(
        purged_unlocked_expired,
        "expired unlocked note should be purged within bounded passes"
    );
    locked.commit().await?;
    connection
        .execute(
            "UPDATE channel_notes_cleanup_cursor SET last_channel_id = (SELECT max(id) FROM channels WHERE id < $1) WHERE id = true",
            &[&channel],
        )
        .await?;
    for _ in 0..100 {
        backend::routes::channel_notes::purge_expired_notes(&db).await?;
        if connection
            .query_opt("SELECT id FROM channel_notes WHERE id=$1", &[&ids[3]])
            .await?
            .is_none()
        {
            break;
        }
    }
    assert!(
        connection
            .query_opt("SELECT id FROM channel_notes WHERE id=$1", &[&ids[3]])
            .await?
            .is_none()
    );
    backend::routes::channel_notes::purge_expired_notes(&db).await?;
    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM channel_notes WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute(
            "DELETE FROM channel_user WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = $1", &[&channel])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn expired_note_cleanup_skips_a_locked_channel_without_blocking_other_channels()
-> anyhow::Result<()> {
    let _cleanup_guard = CLEANUP_TEST_LOCK.lock().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let owner = Uuid::new_v4().to_string();

    // Cleanup visits channel IDs in sorted order. Holding the later channel
    // reproduces the old lock-and-wait behavior after it has locked the first.
    let channel_base = Uuid::new_v4().as_u128() & !0xff;
    let free_channel_a = Uuid::from_u128(channel_base + 1).to_string();
    let free_channel_b = Uuid::from_u128(channel_base + 2).to_string();
    let busy_channel = Uuid::from_u128(channel_base + 3).to_string();
    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    blocker_connection
        .execute(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, 'Cleanup test')",
            &[&owner],
        )
        .await?;
    for channel in [&free_channel_a, &free_channel_b, &busy_channel] {
        blocker_connection
            .execute(
                "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $2, $3, false)",
                &[&channel, &format!("purge_{}", Uuid::new_v4().simple()), &owner],
            )
            .await?;
    }
    for channel in [&free_channel_a, &free_channel_b] {
        blocker_connection
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id, deleted_at) \
                 SELECT gen_random_uuid()::text, $1, 'expired', 'text', $2, \
                        (statement_timestamp() AT TIME ZONE 'UTC') - interval '36500 days' \
                 FROM generate_series(1, 60)",
                &[&channel, &owner],
            )
            .await?;
    }
    blocker_connection
        .execute(
            "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id, deleted_at) \
             VALUES (gen_random_uuid()::text, $1, 'expired', 'text', $2, \
                     (statement_timestamp() AT TIME ZONE 'UTC') - interval '36500 days')",
            &[&busy_channel, &owner],
        )
        .await?;
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&busy_channel],
        )
        .await?;

    // Reproduce the former multi-lock sequence on PostgreSQL: it holds the
    // first channel's advisory lock while waiting for the second one. A writer
    // for the first channel then cannot acquire its lock either.
    let (mut legacy_connection, legacy_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(legacy_driver);
    let legacy_free_channel = free_channel_a.clone();
    let legacy_busy_channel = busy_channel.clone();
    let legacy = tokio::spawn(async move {
        let tx = legacy_connection.transaction().await?;
        tx.query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&legacy_free_channel],
        )
        .await?;
        tx.query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&legacy_busy_channel],
        )
        .await?;
        tx.commit().await
    });
    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    wait_until_blocked_by(&observer, blocker_pid)
        .await
        .context("legacy multi-channel lock acquisition waits on the held channel")?;
    let (mut writer_connection, writer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(writer_driver);
    let writer = writer_connection.transaction().await?;
    let first_channel_available: bool = writer
        .query_one(
            "SELECT pg_try_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&free_channel_a],
        )
        .await?
        .get(0);
    assert!(
        !first_channel_available,
        "the legacy cleanup waiter retains the earlier channel lock and blocks its writer"
    );
    writer.commit().await?;
    blocker.commit().await?;
    legacy.await??;

    blocker_connection
        .execute(
            "UPDATE channel_notes_cleanup_cursor SET last_channel_id = (SELECT max(id) FROM channels WHERE id < $1) WHERE id = true",
            &[&free_channel_a],
        )
        .await?;
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
            &[&busy_channel],
        )
        .await?;

    let cleanup_db = db.clone();
    let cleanup = tokio::spawn(async move {
        backend::routes::channel_notes::purge_expired_notes(&cleanup_db).await
    });
    let mut cleanup = cleanup;
    let completed = tokio::time::timeout(std::time::Duration::from_secs(2), &mut cleanup).await;
    let cleanup_result = match completed {
        Ok(result) => result??,
        Err(_) => {
            blocker.commit().await?;
            cleanup.await??;
            anyhow::bail!("cleanup waited on a channel lock while holding earlier channel locks")
        }
    };
    assert!(
        (1..=100).contains(&cleanup_result),
        "cleanup must make progress without exceeding its per-pass upper bound, got {cleanup_result}"
    );
    let remaining = blocker
        .query(
            "SELECT channel_id, count(*)::int FROM channel_notes WHERE channel_id IN ($1, $2, $3) GROUP BY channel_id",
            &[&free_channel_a, &free_channel_b, &busy_channel],
        )
        .await?;
    let remaining: std::collections::HashMap<String, i32> = remaining
        .iter()
        .map(|row| (row.get(0), row.get(1)))
        .collect();
    let remaining_a = remaining.get(&free_channel_a).copied().unwrap_or(0);
    let remaining_b = remaining.get(&free_channel_b).copied().unwrap_or(0);
    assert!(remaining_a < 60 && remaining_b < 60, "{remaining:?}");
    assert!(
        remaining_a.abs_diff(remaining_b) <= 1,
        "eligible channels should receive a fair share: {remaining:?}"
    );
    assert_eq!(remaining.get(&busy_channel), Some(&1), "{remaining:?}");
    blocker.commit().await?;

    for _ in 0..200 {
        let count = backend::routes::channel_notes::purge_expired_notes(&db).await?;
        assert!(count <= 100, "cleanup exceeded its per-pass upper bound");
        let remaining: i64 = blocker_connection
            .query_one(
                "SELECT count(*) FROM channel_notes WHERE channel_id IN ($1, $2, $3)",
                &[&free_channel_a, &free_channel_b, &busy_channel],
            )
            .await?
            .get(0);
        if remaining == 0 {
            break;
        }
    }
    let remaining: i64 = blocker_connection
        .query_one(
            "SELECT count(*) FROM channel_notes WHERE channel_id IN ($1, $2, $3)",
            &[&free_channel_a, &free_channel_b, &busy_channel],
        )
        .await?
        .get(0);
    assert_eq!(
        remaining, 0,
        "all eligible and previously skipped notes are purged"
    );
    let cleanup = blocker_connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id IN ($1, $2, $3)",
            &[&free_channel_a, &free_channel_b, &busy_channel],
        )
        .await?;
    cleanup
        .execute(
            "DELETE FROM channels WHERE id IN ($1, $2, $3)",
            &[&free_channel_a, &free_channel_b, &busy_channel],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable NOTES_CLEANUP_TEST_DATABASE_URL"]
async fn expired_note_cleanup_reuses_unused_batch_capacity() -> anyhow::Result<()> {
    let _cleanup_guard = CLEANUP_TEST_LOCK.lock().await;
    let mut config = Config::from_env();
    config.database_url = std::env::var("NOTES_CLEANUP_TEST_DATABASE_URL")?;
    let db = init_db(&config.database_url).await?;
    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let database: String = connection
        .query_one("SELECT current_database()", &[])
        .await?
        .get(0);
    anyhow::ensure!(
        database.starts_with("zoo2_notes_cleanup_test_"),
        "refusing non-dedicated cleanup test database"
    );
    let owner = Uuid::new_v4().to_string();
    connection
        .execute(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1::text, $1::text, 'Cleanup batch test')",
            &[&owner],
        )
        .await?;
    let channels: Vec<String> = (0..5).map(|_| Uuid::new_v4().to_string()).collect();
    for (index, channel) in channels.iter().enumerate() {
        connection.execute("INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1::text, $1::text, $2, false)", &[channel, &owner]).await?;
        let amount: i32 = if index == 0 { 200 } else { 1 };
        connection.execute("INSERT INTO channel_notes (id, channel_id, title, content, created_user_id, deleted_at) SELECT gen_random_uuid()::text, $1, 'expired', 'text', $2, (statement_timestamp() AT TIME ZONE 'UTC') - interval '25 hours' FROM generate_series(1, $3::int)", &[channel, &owner, &amount]).await?;
    }
    let deleted = backend::routes::channel_notes::purge_expired_notes(&db).await?;
    assert_eq!(
        deleted, 100,
        "unused shares must be reassigned to channels with backlog"
    );
    let small_remaining: i64 = connection
        .query_one(
            "SELECT count(*) FROM channel_notes WHERE channel_id = ANY($1)",
            &[&&channels[1..]],
        )
        .await?
        .get(0);
    assert_eq!(
        small_remaining, 0,
        "each channel must receive a fair initial share"
    );
    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = ANY($1)",
            &[&channels],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = ANY($1)", &[&channels])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn expired_note_cleanup_shares_each_pass_evenly_across_channels() -> anyhow::Result<()> {
    let _cleanup_guard = CLEANUP_TEST_LOCK.lock().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let owner = Uuid::new_v4().to_string();
    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    connection
        .execute(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, 'Cleanup quota test')",
            &[&owner],
        )
        .await?;

    // Generate unique sorted channel IDs so retries or parallel processes cannot collide.
    let mut channels: Vec<String> = (0..3).map(|_| Uuid::new_v4().to_string()).collect();
    channels.sort();
    for (index, channel) in channels.iter().enumerate() {
        connection
            .execute(
                "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $2, $3, false)",
                &[channel, &format!("purge_quota_{}", Uuid::new_v4().simple()), &owner],
            )
            .await?;
        let amount: i32 = if index == 1 { 1 } else { 100 };
        connection
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id, deleted_at) \
                 SELECT gen_random_uuid()::text, $1, 'expired', 'text', $2, \
                        (statement_timestamp() AT TIME ZONE 'UTC') - interval '25 hours' \
                 FROM generate_series(1, $3::int)",
                &[channel, &owner, &amount],
            )
            .await?;
    }
    connection
        .execute(
            "UPDATE channel_notes_cleanup_cursor SET last_channel_id = '' WHERE id = true",
            &[],
        )
        .await?;

    // Isolate this test from any pre-existing expired notes in other channels by
    // holding their channel-note advisory locks while purge_expired_notes runs.
    let lock_tx = connection.transaction().await?;
    lock_tx
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || channel_id, 0)) \
             FROM ( \
                 SELECT DISTINCT channel_id FROM channel_notes \
                 WHERE deleted_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours' \
                   AND channel_id <> ALL($1) \
                 ORDER BY channel_id \
             ) foreign_channels",
            &[&channels],
        )
        .await?;

    let purge_result = backend::routes::channel_notes::purge_expired_notes(&db).await;
    lock_tx.rollback().await?;
    let deleted = purge_result?;
    assert_eq!(deleted, 100, "the cleanup batch must use its full quota");
    let mut remaining = Vec::with_capacity(channels.len());
    for channel in &channels {
        let count: i64 = connection
            .query_one(
                "SELECT count(*) FROM channel_notes WHERE channel_id = $1",
                &[channel],
            )
            .await?
            .get(0);
        remaining.push(count);
    }
    let deleted_per_channel: Vec<i64> = remaining
        .iter()
        .zip([100i64, 1, 100])
        .map(|(remaining, initial)| initial - remaining)
        .collect();
    assert_eq!(
        deleted_per_channel,
        vec![50, 1, 49],
        "each pass must give every active channel the same share instead of \
         letting later channels consume the capacity left by smaller ones"
    );

    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = ANY($1)",
            &[&channels],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = ANY($1)", &[&channels])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn expired_note_cleanup_advances_cursor_past_served_channels() -> anyhow::Result<()> {
    let _cleanup_guard = CLEANUP_TEST_LOCK.lock().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let owner = Uuid::new_v4().to_string();
    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    connection
        .execute(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, 'Cleanup cursor test')",
            &[&owner],
        )
        .await?;

    // 60 channels with a persistent backlog. One pass can delete at most 100
    // notes, so its first pass serves only the leading channels; the cursor
    // must stop there instead of jumping to the end of the scanned page.
    let channel_base = Uuid::new_v4().as_u128() & !0xff;
    let channels: Vec<String> = (1..=60)
        .map(|index| Uuid::from_u128(channel_base + index).to_string())
        .collect();
    for channel in &channels {
        connection
            .execute(
                "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $2, $3, false)",
                &[channel, &format!("purge_cursor_{}", Uuid::new_v4().simple()), &owner],
            )
            .await?;
        connection
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id, deleted_at) \
                 SELECT gen_random_uuid()::text, $1, 'expired', 'text', $2, \
                        (statement_timestamp() AT TIME ZONE 'UTC') - interval '25 hours' \
                 FROM generate_series(1, 10)",
                &[channel, &owner],
            )
            .await?;
    }
    connection
        .execute(
            "UPDATE channel_notes_cleanup_cursor SET last_channel_id = (SELECT max(id) FROM channels WHERE id < $1) WHERE id = true",
            &[&channels[0]],
        )
        .await?;

    // Isolate this test from any pre-existing expired notes in other channels
    // by holding their channel-note advisory locks while cleanup runs.
    let lock_tx = connection.transaction().await?;
    lock_tx
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || channel_id, 0)) \
             FROM ( \
                 SELECT DISTINCT channel_id FROM channel_notes \
                 WHERE deleted_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours' \
                   AND channel_id <> ALL($1) \
                 ORDER BY channel_id \
             ) foreign_channels",
            &[&channels],
        )
        .await?;

    let first = backend::routes::channel_notes::purge_expired_notes(&db).await?;
    let second = backend::routes::channel_notes::purge_expired_notes(&db).await?;
    lock_tx.rollback().await?;
    assert_eq!(first, 100, "the first pass must use its full quota");
    assert_eq!(
        second, 100,
        "the next pass must start at the first unserved channel and use its full quota"
    );

    let rows = connection
        .query(
            "SELECT channel_id, count(*)::bigint FROM channel_notes \
             WHERE channel_id = ANY($1) GROUP BY channel_id",
            &[&channels],
        )
        .await?;
    let remaining: std::collections::HashMap<String, i64> =
        rows.iter().map(|row| (row.get(0), row.get(1))).collect();
    for channel in &channels[50..] {
        let deleted = 10 - remaining.get(channel).copied().unwrap_or(0);
        assert!(
            deleted > 0,
            "trailing channels must not be starved by the next pass; channel={channel}, remaining={:?}",
            remaining.get(channel)
        );
    }

    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = ANY($1)",
            &[&channels],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = ANY($1)", &[&channels])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn expired_note_cleanup_scans_past_one_hundred_busy_channels() -> anyhow::Result<()> {
    let _cleanup_guard = CLEANUP_TEST_LOCK.lock().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let owner = Uuid::new_v4().to_string();
    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    connection
        .execute(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, 'Cleanup scan test')",
            &[&owner],
        )
        .await?;

    let channel_base = Uuid::new_v4().as_u128() & !0xff;
    let channels: Vec<String> = (1..=101)
        .map(|index| Uuid::from_u128(channel_base + index).to_string())
        .collect();
    for channel in &channels {
        connection
            .execute(
                "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $2, $3, false)",
                &[channel, &format!("purge_{}", Uuid::new_v4().simple()), &owner],
            )
            .await?;
        connection
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id, deleted_at) \
                 VALUES (gen_random_uuid()::text, $1, 'expired', 'text', $2, \
                         (statement_timestamp() AT TIME ZONE 'UTC') - interval '25 hours')",
                &[channel, &owner],
            )
            .await?;
    }

    connection
        .execute(
            "UPDATE channel_notes_cleanup_cursor SET last_channel_id = (SELECT max(id) FROM channels WHERE id < $1) WHERE id = true",
            &[&channels[0]],
        )
        .await?;
    let blocker = connection.transaction().await?;
    for channel in &channels[..100] {
        blocker
            .query_one(
                "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
                &[channel],
            )
            .await?;
    }

    let purge_result = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        backend::routes::channel_notes::purge_expired_notes(&db),
    )
    .await;
    let deleted = match purge_result {
        Ok(res) => res?,
        Err(_) => {
            let _ = blocker.rollback().await;
            anyhow::bail!("purge_expired_notes timed out waiting on locked channels");
        }
    };
    assert!(
        (1..=100).contains(&deleted),
        "cleanup must reach later channels without exceeding its per-pass cap, got {deleted}"
    );
    let remaining: i64 = blocker
        .query_one(
            "SELECT count(*) FROM channel_notes WHERE channel_id = $1",
            &[&channels[100]],
        )
        .await?
        .get(0);
    assert_eq!(remaining, 0, "the later unlocked channel must be purged");

    blocker.commit().await?;
    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = ANY($1)",
            &[&channels],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = ANY($1)", &[&channels])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn expired_note_cleanup_rotates_across_a_persistent_backlog() -> anyhow::Result<()> {
    let _cleanup_guard = CLEANUP_TEST_LOCK.lock().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let owner = Uuid::new_v4().to_string();
    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    connection
        .execute(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, 'Cleanup fairness test')",
            &[&owner],
        )
        .await?;

    let channel_base = Uuid::new_v4().as_u128() & !0xff;
    let mut channels: Vec<String> = (1..=220)
        .map(|index| Uuid::from_u128(channel_base + index).to_string())
        .collect();
    for channel in &channels {
        connection
            .execute(
                "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $2, $3, false)",
                &[channel, &format!("purge_fair_{}", Uuid::new_v4().simple()), &owner],
            )
            .await?;
        connection
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id, deleted_at) \
                 SELECT gen_random_uuid()::text, $1, 'expired', 'text', $2, \
                        (statement_timestamp() AT TIME ZONE 'UTC') - interval '25 hours' \
                 FROM generate_series(1, 20)",
                &[channel, &owner],
            )
            .await?;
    }

    connection
        .execute(
            "UPDATE channel_notes_cleanup_cursor SET last_channel_id = (SELECT max(id) FROM channels WHERE id < $1) WHERE id = true",
            &[&channels[0]],
        )
        .await?;
    let (first_worker, second_worker) =
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::join!(
                backend::routes::channel_notes::purge_expired_notes(&db),
                backend::routes::channel_notes::purge_expired_notes(&db),
            )
        })
        .await?;
    let concurrent_deleted = first_worker? + second_worker?;
    assert!(
        concurrent_deleted <= 200,
        "concurrent cleanup workers must respect their per-pass caps"
    );

    // Grow the candidate set while cleanup is in progress. These one-note
    // channels also leave the eligible set as they are purged.
    let churn_channels: Vec<String> = (300..312)
        .map(|index| Uuid::from_u128(channel_base + index).to_string())
        .collect();
    for channel in &churn_channels {
        connection
            .execute(
                "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $2, $3, false)",
                &[channel, &format!("purge_churn_{}", Uuid::new_v4().simple()), &owner],
            )
            .await?;
        connection
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, created_user_id, deleted_at) \
                 VALUES (gen_random_uuid()::text, $1, 'new expired', 'text', $2, \
                         (statement_timestamp() AT TIME ZONE 'UTC') - interval '25 hours')",
                &[channel, &owner],
            )
            .await?;
    }
    channels.extend(churn_channels.iter().cloned());

    // With a growing and shrinking candidate set, repeated cleanup passes
    // must keep advancing instead of repeatedly choosing a fixed prefix.
    for _ in 0..200 {
        let deleted = backend::routes::channel_notes::purge_expired_notes(&db).await?;
        assert!(deleted <= 100, "cleanup exceeded its per-pass upper bound");
        let remaining_notes: i64 = connection
            .query_one(
                "SELECT count(*) FROM channel_notes WHERE channel_id = ANY($1)",
                &[&channels],
            )
            .await?
            .get(0);
        if remaining_notes == 0 {
            break;
        }
    }
    let counts = connection
        .query(
            "SELECT channel_id, count(*)::int FROM channel_notes WHERE channel_id = ANY($1) GROUP BY channel_id",
            &[&channels],
        )
        .await?;
    let remaining: std::collections::HashMap<String, i32> =
        counts.iter().map(|row| (row.get(0), row.get(1))).collect();
    let untouched: Vec<_> = channels
        .iter()
        .filter(|channel| remaining.get(*channel).copied().unwrap_or(0) == 20)
        .collect();
    assert!(
        untouched.is_empty(),
        "all channels in the persistent backlog must make progress; untouched={untouched:?}"
    );
    let remaining_churn: i64 = connection
        .query_one(
            "SELECT count(*) FROM channel_notes WHERE channel_id = ANY($1)",
            &[&churn_channels],
        )
        .await?
        .get(0);
    assert_eq!(remaining_churn, 0, "new candidates must not be starved");
    let remaining_notes: i64 = connection
        .query_one(
            "SELECT count(*) FROM channel_notes WHERE channel_id = ANY($1)",
            &[&channels],
        )
        .await?
        .get(0);
    assert_eq!(remaining_notes, 0, "all 220+ candidates must drain");

    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = ANY($1)",
            &[&channels],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = ANY($1)", &[&channels])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn note_timestamp_format_ignores_postgres_datestyle() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let separator = if config.database_url.contains('?') {
        '&'
    } else {
        '?'
    };
    config.database_url = format!(
        "{}{}options=-c%20DateStyle%3DSQL%2CDMY",
        config.database_url, separator
    );
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id":channel,
            "channel_name":format!("notes_datestyle_{}", Uuid::new_v4().simple()),
            "is_private":false
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    let collection = format!("/api/channels/{channel}/notes");
    let (status, note) = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"timestamp","content":"format"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{note}");
    let note_id = note["data"]["id"].as_str().unwrap();

    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let legacy_timestamp: String = connection
        .query_one(
            "SELECT replace(timestamp '2026-11-15 12:34:56.789'::text, ' ', 'T')",
            &[],
        )
        .await?
        .get(0);
    assert_eq!(legacy_timestamp, "15/11/2026T12:34:56.789");
    let mut active_created_at = Value::Null;
    let mut active_updated_at = Value::Null;
    for (fraction, expected) in [("000", ""), ("120", ".12"), ("123", ".123")] {
        connection
            .execute(
                "UPDATE channel_notes SET created_at = $2::text::timestamp, updated_at = $3::text::timestamp WHERE id = $1",
                &[&note_id, &format!("2026-11-15 12:34:56.{fraction}"), &format!("2026-11-15 12:34:57.{fraction}")],
            )
            .await?;
        let (status, active) = request(&app, "GET", &collection, &owner, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{active}");
        let active_note = active["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == note_id)
            .context("created note missing from normal list")?;
        let created = format!("2026-11-15T12:34:56{expected}");
        let updated = format!("2026-11-15T12:34:57{expected}");
        assert_eq!(active_note["created_at"], created);
        assert_eq!(active_note["updated_at"], updated);
        active_created_at = active_note["created_at"].clone();
        active_updated_at = active_note["updated_at"].clone();
    }
    assert_eq!(active_created_at, "2026-11-15T12:34:56.123");
    assert_eq!(active_updated_at, "2026-11-15T12:34:57.123");

    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM channel_user WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = $1", &[&channel])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn channel_notes_wait_for_channel_and_membership_changes_before_authorizing()
-> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    let member = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    create_user(&app, &member).await;
    let channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner,
        json!({"id":channel,"channel_name":format!("lock_{}", Uuid::new_v4().simple()),"is_private":false})).await.0, StatusCode::OK);
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/api/channels/{channel}/users"),
            &owner,
            json!({"user_id":member})
        )
        .await
        .0,
        StatusCode::OK
    );
    let collection = format!("/api/channels/{channel}/notes");

    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let blocker_pid: i32 = connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);

    // An uncommitted archive holds the row lock while authorization sees the old state.
    let tx = connection.transaction().await?;
    tx.execute(
        "UPDATE channels SET archive_at = now() WHERE id = $1",
        &[&channel],
    )
    .await?;
    let api = app.clone();
    let path = collection.clone();
    let actor = owner.clone();
    let pending = tokio::spawn(async move {
        request(
            &api,
            "POST",
            &path,
            &actor,
            json!({"title":"Race","content":""}),
        )
        .await
    });
    wait_until_blocked_by(&observer, blocker_pid).await?;
    assert!(
        !pending.is_finished(),
        "write must wait for the archive transaction"
    );
    tx.commit().await?;
    assert_eq!(pending.await?.0, StatusCode::BAD_REQUEST);

    connection
        .execute(
            "UPDATE channels SET archive_at = NULL WHERE id = $1",
            &[&channel],
        )
        .await?;
    // Membership removal similarly holds the row until commit.
    let tx = connection.transaction().await?;
    tx.execute(
        "DELETE FROM channel_user WHERE channel_id = $1 AND user_id = $2",
        &[&channel, &member],
    )
    .await?;
    let api = app.clone();
    let path = collection.clone();
    let actor = member.clone();
    let pending = tokio::spawn(async move {
        request(
            &api,
            "POST",
            &path,
            &actor,
            json!({"title":"Race","content":""}),
        )
        .await
    });
    wait_until_blocked_by(&observer, blocker_pid).await?;
    assert!(
        !pending.is_finished(),
        "write must wait for membership removal"
    );
    tx.commit().await?;
    assert_eq!(pending.await?.0, StatusCode::FORBIDDEN);
    Ok(())
}

#[tokio::test]
async fn channel_notes_get_waits_for_visibility_and_membership_changes() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    let member = Uuid::new_v4().to_string();
    let outsider = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    create_user(&app, &member).await;
    create_user(&app, &outsider).await;

    let public_channel = Uuid::new_v4().to_string();
    let public_name = format!("notes_get_{}", Uuid::new_v4().simple());
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/channels",
            &owner,
            json!({
                "id":public_channel,"channel_name":public_name,"is_private":false
            })
        )
        .await
        .0,
        StatusCode::OK
    );
    let collection = format!("/api/channels/{public_channel}/notes");
    assert_eq!(
        request(
            &app,
            "POST",
            &collection,
            &owner,
            json!({"title":"secret after privatization","content":"body"})
        )
        .await
        .0,
        StatusCode::OK
    );

    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let blocker_pid: i32 = connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let tx = connection.transaction().await?;
    tx.execute(
        "UPDATE channels SET is_private = true WHERE id = $1",
        &[&public_channel],
    )
    .await?;
    let api = app.clone();
    let path = collection.clone();
    let actor = outsider.clone();
    let pending =
        tokio::spawn(async move { request(&api, "GET", &path, &actor, Value::Null).await });
    wait_until_blocked_by(&observer, blocker_pid).await?;
    assert!(
        !pending.is_finished(),
        "GET must wait for a concurrent visibility change"
    );
    tx.commit().await?;
    assert_eq!(pending.await?.0, StatusCode::NOT_FOUND);

    let private_channel = Uuid::new_v4().to_string();
    let private_name = format!("notes_get_{}", Uuid::new_v4().simple());
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/channels",
            &owner,
            json!({
                "id":private_channel,"channel_name":private_name,"is_private":true
            })
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/api/channels/{private_channel}/users"),
            &owner,
            json!({"user_id":member})
        )
        .await
        .0,
        StatusCode::OK
    );
    let private_notes = format!("/api/channels/{private_channel}/notes");
    assert_eq!(
        request(
            &app,
            "POST",
            &private_notes,
            &owner,
            json!({"title":"member secret","content":"body"})
        )
        .await
        .0,
        StatusCode::OK
    );

    let tx = connection.transaction().await?;
    // Model app/webhook/Slack membership cleanup, which deletes channel_user
    // without first locking the channel row.
    tx.execute(
        "DELETE FROM channel_user WHERE channel_id = $1 AND user_id = $2",
        &[&private_channel, &member],
    )
    .await?;
    let api = app.clone();
    let path = private_notes;
    let actor = member;
    let pending =
        tokio::spawn(async move { request(&api, "GET", &path, &actor, Value::Null).await });
    wait_until_blocked_by(&observer, blocker_pid).await?;
    assert!(
        !pending.is_finished(),
        "GET must wait for membership removal even when it does not lock the channel"
    );
    tx.commit().await?;
    assert_eq!(pending.await?.0, StatusCode::NOT_FOUND);
    Ok(())
}

#[tokio::test]
async fn adding_user_serializes_guest_transition_before_channel_lock() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    let guest = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    // 既定チャンネルがある環境では create_user が guest をそこへ参加させ、テスト対象の
    // 追加と合わせて非 DM 所属が 2 件になり single への遷移 (23514) が失敗する。
    // 直接行を挿入し、テスト対象の追加だけが guest の所属になるようにする。
    let (setup_connection, setup_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(setup_driver);
    setup_connection
        .execute(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, 'Guest transition test')",
            &[&guest],
        )
        .await?;
    let channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({
        "id":channel,"channel_name":format!("notes_guest_lock_{}", Uuid::new_v4().simple()),"is_private":false
    })).await.0, StatusCode::OK);

    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one(
            "SELECT id FROM channels WHERE id = $1 FOR UPDATE",
            &[&channel],
        )
        .await?;

    let add_app = app.clone();
    let add_path = format!("/api/channels/{channel}/users");
    let add_guest = guest.clone();
    let add = tokio::spawn(async move {
        request(
            &add_app,
            "POST",
            &add_path,
            &owner,
            json!({"user_id":add_guest}),
        )
        .await
    });
    let (observe_connection, observe_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observe_driver);
    let add_pid = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let waiting = observe_connection.query_opt(
                "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%channels%' AND query LIKE '%NO KEY UPDATE%' AND $1 = ANY(pg_blocking_pids(pid)) LIMIT 1",
                &[&blocker_pid],
            ).await?;
            if let Some(row) = waiting { break Ok::<i32, anyhow::Error>(row.get(0)); }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }).await??;

    let (update_connection, update_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(update_driver);
    let update_guest = guest.clone();
    let update = tokio::spawn(async move {
        update_connection
            .execute(
                "UPDATE users SET guest_kind = 'single' WHERE id = $1",
                &[&update_guest],
            )
            .await
    });
    wait_until_blocked_by(&observe_connection, add_pid).await?;
    let transition_waited_for_add = !update.is_finished();
    assert!(
        transition_waited_for_add,
        "a guest_kind transition must wait while add_channel_user holds the user row"
    );

    // Release the channel, allow the add to finish, then let the transition
    // commit. With the former conditional lock, the transition completed while
    // add waited on the channel; a notes GET then reproduced the deadlock.
    blocker.commit().await?;
    let add_response = tokio::time::timeout(std::time::Duration::from_secs(10), add).await??;
    assert_eq!(add_response.0, StatusCode::OK, "{}", add_response.1);
    update.await??;

    assert_eq!(
        request(
            &app,
            "GET",
            &format!("/api/channels/{channel}/notes"),
            &guest,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    Ok(())
}

#[tokio::test]
async fn channel_creation_rechecks_guest_kind_after_waiting_for_user_lock() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let user = Uuid::new_v4().to_string();
    create_user(&app, &user).await;

    let (mut transition_connection, transition_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(transition_driver);
    let transition_pid: i32 = transition_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let transition = transition_connection.transaction().await?;
    transition
        .execute(
            "UPDATE users SET guest_kind = 'multi' WHERE id = $1",
            &[&user],
        )
        .await?;

    let create_app = app.clone();
    let create_user_id = user.clone();
    let create = tokio::spawn(async move {
        request(
            &create_app,
            "POST",
            "/api/channels",
            &create_user_id,
            json!({
                "channel_name": format!("guest_create_race_{}", Uuid::new_v4().simple()),
                "is_private": false
            }),
        )
        .await
    });
    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let waiting: bool = observer
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FOR NO KEY UPDATE%' AND $1 = ANY(pg_blocking_pids(pid)))",
                    &[&transition_pid],
                )
                .await?
                .get(0);
            if waiting {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        Ok::<(), tokio_postgres::Error>(())
    })
    .await??;

    transition.commit().await?;
    let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(10), create).await??;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    Ok(())
}

#[tokio::test]
async fn channel_note_timestamps_are_utc_and_delete_is_physical_in_non_utc_sessions()
-> anyhow::Result<()> {
    let _cleanup_guard = CLEANUP_TEST_LOCK.lock().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let separator = if config.database_url.contains('?') {
        '&'
    } else {
        '?'
    };
    config.database_url = format!(
        "{}{}options=-c%20timezone%3DAsia/Tokyo",
        config.database_url, separator
    );
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({
        "id":channel,"channel_name":format!("notes_tz_{}", Uuid::new_v4().simple()),"is_private":false
    })).await.0, StatusCode::OK);
    let collection = format!("/api/channels/{channel}/notes");
    let (status, created) = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"timezone","content":"body"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let note_id = created["data"]["id"].as_str().unwrap();
    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let update_started = tokio::time::Instant::now();
    let (status, updated) = request(
        &app,
        "PATCH",
        &format!("{collection}/{note_id}"),
        &owner,
        json!({"title":"changed","content":"body","version":1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    let rows = connection.query(
        "SELECT current_setting('TimeZone'), EXTRACT(EPOCH FROM (statement_timestamp() - (updated_at AT TIME ZONE 'UTC')))::double precision FROM channel_notes WHERE id = $1",
        &[&note_id],
    ).await?;
    assert_eq!(rows[0].get::<_, String>(0), "Asia/Tokyo");
    let age_seconds: f64 = rows[0].get(1);
    assert!(
        (0.0..=update_started.elapsed().as_secs_f64() + 0.1).contains(&age_seconds),
        "update updated_at must be stored as UTC, age={age_seconds}"
    );

    // 削除済みは保持しない。削除 API は行を物理削除する。
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("{collection}/{note_id}"),
            &owner,
            json!({"permanent":true,"version":2})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(
        connection
            .query_opt("SELECT id FROM channel_notes WHERE id = $1", &[&note_id])
            .await?
            .is_none(),
        "deleting a note must remove the row instead of keeping a tombstone"
    );
    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM channel_notes WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute(
            "DELETE FROM channel_user WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = $1", &[&channel])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn channel_note_create_and_update_reject_nul_in_title_or_content() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({
        "id":channel,"channel_name":format!("notes_nul_{}", Uuid::new_v4().simple()),"is_private":false
    })).await.0, StatusCode::OK);
    let collection = format!("/api/channels/{channel}/notes");
    for field in ["title", "content"] {
        let mut input = json!({"title":"valid title","content":"valid content"});
        input[field] = Value::String("invalid\0text".into());
        assert_eq!(
            request(&app, "POST", &collection, &owner, input).await.0,
            StatusCode::BAD_REQUEST,
            "create accepted NUL in {field}"
        );
    }
    let (status, created) = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"valid title","content":"valid content"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let note_id = created["data"]["id"].as_str().unwrap();
    for field in ["title", "content"] {
        let mut input = json!({"title":"valid title","content":"valid content","version":1});
        input[field] = Value::String("invalid\0text".into());
        assert_eq!(
            request(
                &app,
                "PATCH",
                &format!("{collection}/{note_id}"),
                &owner,
                input
            )
            .await
            .0,
            StatusCode::BAD_REQUEST,
            "update accepted NUL in {field}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn channel_note_paths_and_cursors_reject_nul() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({
        "id":channel,"channel_name":format!("notes_nul_cursor_{}", Uuid::new_v4().simple()),"is_private":false
    })).await.0, StatusCode::OK);
    let collection = format!("/api/channels/{channel}/notes");
    let (status, created) = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"valid title","content":"valid content"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");

    // A NUL in the path `note_id` must be a 400 before any SQL sees it.
    for path in [
        format!("{collection}/%00"),
        format!("{collection}/bad%00id"),
    ] {
        let (status, body) = request(&app, "GET", &path, &owner, Value::Null).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}: {body}");
    }

    // The active list cursor's id is arbitrary text, but NUL cannot reach SQL.
    for id in ["%00", "bad%00id"] {
        let (status, body) = request(
            &app,
            "GET",
            &format!("{collection}?after=d41d8cd98f00b204e9800998ecf8427e%200%20{id}"),
            &owner,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "after id={id}: {body}");
    }

    Ok(())
}

#[tokio::test]
async fn channel_notes_get_rechecks_deactivation_after_authentication() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    let actor = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    create_user(&app, &actor).await;
    let channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({
        "id":channel,"channel_name":format!("notes_deactivate_{}", Uuid::new_v4().simple()),"is_private":false
    })).await.0, StatusCode::OK);
    let collection = format!("/api/channels/{channel}/notes");
    assert_eq!(
        request(
            &app,
            "POST",
            &collection,
            &owner,
            json!({"title":"must stay private after deactivation","content":"body"})
        )
        .await
        .0,
        StatusCode::OK
    );

    let (mut update_connection, update_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(update_driver);
    let update_pid: i32 = update_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let update = update_connection.transaction().await?;
    update
        .execute(
            "UPDATE users SET guest_kind = 'deactivated' WHERE id = $1",
            &[&actor],
        )
        .await?;

    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let api = app.clone();
    let path = collection;
    let request_actor = actor.clone();
    let pending =
        tokio::spawn(async move { request(&api, "GET", &path, &request_actor, Value::Null).await });
    // ノート認可のユーザー行ロックが状態変更を待つまで、更新を確定させない。
    wait_until_blocked_by(&observer, update_pid).await?;
    update.commit().await?;
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(5), pending)
            .await??
            .0,
        StatusCode::FORBIDDEN,
        "a request whose AuthUser check preceded deactivation must recheck active state in its transaction"
    );
    Ok(())
}

#[tokio::test]
async fn channel_notes_get_rechecks_guest_status_before_public_read() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    let actor = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    create_user(&app, &actor).await;
    let channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({
        "id":channel,"channel_name":format!("notes_guest_{}", Uuid::new_v4().simple()),"is_private":false
    })).await.0, StatusCode::OK);
    let collection = format!("/api/channels/{channel}/notes");
    assert_eq!(
        request(
            &app,
            "POST",
            &collection,
            &owner,
            json!({"title":"non-member public note","content":"body"})
        )
        .await
        .0,
        StatusCode::OK
    );

    let (mut update_connection, update_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(update_driver);
    let update_pid: i32 = update_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let update = update_connection.transaction().await?;
    update
        .execute(
            "UPDATE users SET guest_kind = 'multi' WHERE id = $1",
            &[&actor],
        )
        .await?;

    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let api = app.clone();
    let path = collection;
    let request_actor = actor.clone();
    let pending =
        tokio::spawn(async move { request(&api, "GET", &path, &request_actor, Value::Null).await });
    // ノート認可のユーザー行ロックが状態変更を待つまで、更新を確定させない。
    wait_until_blocked_by(&observer, update_pid).await?;
    update.commit().await?;
    assert_eq!(
        tokio::time::timeout(std::time::Duration::from_secs(5), pending)
            .await??
            .0,
        StatusCode::NOT_FOUND,
        "a user changed to guest after authorization must not read public notes without membership"
    );
    Ok(())
}

#[tokio::test]
async fn channel_notes_enforce_access_and_compare_versions_atomically() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    let member = Uuid::new_v4().to_string();
    let outsider = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    create_user(&app, &member).await;
    create_user(&app, &outsider).await;

    let channel = Uuid::new_v4().to_string();
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/channels",
            &owner,
            json!({"id":channel,"channel_name":format!("notes_{}", Uuid::new_v4().simple()),"is_private":false}),
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/api/channels/{channel}/users"),
            &owner,
            json!({"user_id":member}),
        )
        .await
        .0,
        StatusCode::OK
    );
    let collection = format!("/api/channels/{channel}/notes");

    // Public-channel read follows message visibility; writes require membership.
    let (list_status, list_body) = request(&app, "GET", &collection, &outsider, Value::Null).await;
    assert_eq!(list_status, StatusCode::OK, "{list_body}");
    assert_eq!(
        request(
            &app,
            "POST",
            &collection,
            &outsider,
            json!({"title":"No","content":"write"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (status, created) = request(
        &app,
        "POST",
        &collection,
        &member,
        json!({"title":"Runbook","content":"First draft"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!created["txid"].as_str().unwrap_or_default().is_empty());
    let note = &created["data"];
    let note_id = note["id"].as_str().unwrap();
    assert_eq!(note["version"], 1);

    // A member can read and update the note; stale update and stale delete both conflict.
    let item = format!("{collection}/{note_id}");
    assert_eq!(
        request(&app, "GET", &collection, &outsider, Value::Null)
            .await
            .1["data"][0]["title"],
        "Runbook"
    );
    let (first, second) = tokio::join!(
        request(
            &app,
            "PATCH",
            &item,
            &owner,
            json!({"title":"Runbook v2a","content":"Concurrent draft A","version":1}),
        ),
        request(
            &app,
            "PATCH",
            &item,
            &member,
            json!({"title":"Runbook v2b","content":"Concurrent draft B","version":1}),
        ),
    );
    assert_eq!(
        [first.0, second.0]
            .into_iter()
            .filter(|status| *status == StatusCode::OK)
            .count(),
        1
    );
    assert_eq!(
        [first.0, second.0]
            .into_iter()
            .filter(|status| *status == StatusCode::CONFLICT)
            .count(),
        1
    );
    let updated = if first.0 == StatusCode::OK {
        first.1
    } else {
        second.1
    };
    assert_eq!(updated["data"]["version"], 2);
    assert_eq!(
        request(
            &app,
            "PATCH",
            &item,
            &member,
            json!({"title":"Stale","content":"Lost","version":1})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &item,
            &member,
            json!({"permanent":true,"version":1})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    // 旧版の画面は復元できると案内したまま `version` だけを送る。物理削除への同意がなければ消さない。
    assert_eq!(
        request(&app, "DELETE", &item, &member, json!({"version":2}))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(&app, "GET", &item, &member, Value::Null).await.0,
        StatusCode::OK
    );
    let created_second = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"Second","content":""}),
    )
    .await
    .1;
    let second_id = created_second["data"]["id"].as_str().unwrap();
    // Deletion is permanent: the row is removed and no deleted list or restore exists.
    let third_id = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"Third","content":"gone"}),
    )
    .await
    .1["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let third_item = format!("{collection}/{third_id}");
    assert_eq!(
        request(
            &app,
            "DELETE",
            &third_item,
            &outsider,
            json!({"permanent":true,"version":1})
        )
        .await
        .0,
        StatusCode::FORBIDDEN,
        "non-members must not delete notes"
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &third_item,
            &member,
            json!({"permanent":true,"version":1})
        )
        .await
        .0,
        StatusCode::OK
    );
    let (deleted_connection, deleted_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(deleted_driver);
    assert!(
        deleted_connection
            .query_opt("SELECT id FROM channel_notes WHERE id = $1", &[&third_id])
            .await?
            .is_none(),
        "deleted notes must not be kept as tombstones"
    );
    assert_eq!(
        request(&app, "GET", &third_item, &member, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &third_item,
            &member,
            json!({"permanent":true,"version":2})
        )
        .await
        .0,
        StatusCode::NOT_FOUND,
        "deleting an already deleted note reports not found"
    );
    for removed in [
        ("GET", format!("{collection}/deleted")),
        ("POST", format!("{third_item}/restore")),
    ] {
        let status = request(&app, removed.0, &removed.1, &member, Value::Null)
            .await
            .0;
        assert!(
            [StatusCode::NOT_FOUND, StatusCode::METHOD_NOT_ALLOWED].contains(&status),
            "{} {} must no longer be served: {status}",
            removed.0,
            removed.1
        );
    }
    let listed = request(&app, "GET", &collection, &member, Value::Null)
        .await
        .1;
    let listed_ids = listed["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|note| note["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(listed_ids, vec![note_id, second_id]);

    // Order is shared state and must include all active notes exactly once.
    assert_eq!(
        request(
            &app,
            "PATCH",
            &format!("{collection}/order"),
            &member,
            json!({"expected_note_ids":[note_id,second_id],"note_ids":[second_id,note_id]})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "PATCH",
            &format!("{collection}/order"),
            &owner,
            json!({"expected_note_ids":[note_id,second_id],"note_ids":[note_id,second_id]})
        )
        .await
        .0,
        StatusCode::CONFLICT,
        "a reorder based on an older order must not overwrite another client's update"
    );
    assert_eq!(
        request(&app, "GET", &collection, &outsider, Value::Null)
            .await
            .1["data"][0]["id"],
        second_id
    );
    // Private-channel visibility is hidden from non-members even for direct note URLs.
    let private_channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({"id":private_channel,"channel_name":format!("private_notes_{}", Uuid::new_v4().simple()),"is_private":true})).await.0, StatusCode::OK);
    let private_notes = format!("/api/channels/{private_channel}/notes");
    assert_eq!(
        request(&app, "GET", &private_notes, &outsider, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &private_notes,
            &outsider,
            json!({"title":"Secret","content":"No"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    // Archived channels remain readable, but note mutations stop.
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/api/channels/{channel}/archive"),
            &owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(&app, "GET", &collection, &member, Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "PATCH",
            &item,
            &member,
            json!({"title":"No edit","content":"No","version":2})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &item,
            &member,
            json!({"permanent":true,"version":2})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );

    // DM notes follow DM membership even if a guessed channel ID is known.
    let (status, dm) = request(
        &app,
        "POST",
        "/api/dms",
        &owner,
        json!({"target_user_ids":[member]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let dm_channel = dm["data"]["id"].as_str().unwrap();
    let dm_notes = format!("/api/channels/{dm_channel}/notes");
    assert_eq!(
        request(&app, "GET", &dm_notes, &outsider, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let (status, dm_note) = request(
        &app,
        "POST",
        &dm_notes,
        &owner,
        json!({"title":"Private","content":"DM only"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        request(&app, "GET", &dm_notes, &member, Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "GET",
            &format!("{dm_notes}/{}", dm_note["data"]["id"].as_str().unwrap()),
            &outsider,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            &format!("/api/channels/{channel}"),
            &owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(&app, "GET", &collection, &member, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    Ok(())
}

#[tokio::test]
async fn channel_note_update_after_delete_returns_not_found() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_deleted_patch_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let collection = format!("/api/channels/{channel}/notes");
    let (status, note) = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"Original","content":"Before delete"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{note}");
    let note_id = note["data"]["id"].as_str().unwrap();
    let item = format!("{collection}/{note_id}");

    assert_eq!(
        request(
            &app,
            "DELETE",
            &item,
            &owner,
            json!({"permanent":true,"version":1})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "PATCH",
            &item,
            &owner,
            json!({"title":"Mutated","content":"While deleted","version":2})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM channel_user WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = $1", &[&channel])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn channel_note_duplicate_positions_tie_break_deterministically() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_dup_pos_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let mut id_a = Uuid::new_v4().to_string();
    let mut id_b = Uuid::new_v4().to_string();
    if id_a > id_b {
        std::mem::swap(&mut id_a, &mut id_b);
    }
    let (mut connection, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    // Insert the higher ID first at position 0, then the lower ID at the same
    // position so heap scan order differs from (position, id) order.
    for (id, title) in [(&id_b, "High ID"), (&id_a, "Low ID")] {
        connection
            .execute(
                "INSERT INTO channel_notes (id, channel_id, title, content, position, version, created_user_id, created_at, updated_at)
                 VALUES ($1, $2, $3, 'body', 0, 1, $4, statement_timestamp() AT TIME ZONE 'UTC', statement_timestamp() AT TIME ZONE 'UTC')",
                &[id, &channel, &title, &owner],
            )
            .await?;
    }

    let collection = format!("/api/channels/{channel}/notes");
    let (status, listed) = request(&app, "GET", &collection, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let listed_ids: Vec<&str> = listed["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(listed_ids, vec![id_a.as_str(), id_b.as_str()]);

    assert_eq!(
        request(
            &app,
            "PATCH",
            &format!("{collection}/order"),
            &owner,
            json!({"expected_note_ids":[id_b, id_a],"note_ids":[id_b, id_a]})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(
            &app,
            "PATCH",
            &format!("{collection}/order"),
            &owner,
            json!({"expected_note_ids":[id_a, id_b],"note_ids":[id_b, id_a]})
        )
        .await
        .0,
        StatusCode::OK
    );

    let cleanup = connection.transaction().await?;
    cleanup
        .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
        .await?;
    cleanup
        .execute(
            "DELETE FROM channel_user WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute(
            "DELETE FROM app_deliveries WHERE channel_id = $1",
            &[&channel],
        )
        .await?;
    cleanup
        .execute("DELETE FROM channels WHERE id = $1", &[&channel])
        .await?;
    cleanup
        .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
        .await?;
    cleanup
        .execute("DELETE FROM users WHERE id = $1", &[&owner])
        .await?;
    cleanup.commit().await?;
    Ok(())
}

#[tokio::test]
async fn active_notes_per_channel_are_limited_on_create() -> anyhow::Result<()> {
    use backend::routes::channel_notes::MAX_ACTIVE_NOTES_PER_CHANNEL;

    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_limit_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let (client, connection) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(connection);
    let seed_prefix = format!("seed-{}-", Uuid::new_v4().simple());
    // 既存の作成者と非暗号化チャンネルを参照するため、trigger と外部キーを有効なまま
    // 挿入できる。session_replication_role はロールによっては設定できない。
    let seed = format!(
        "BEGIN; \
         INSERT INTO channel_notes(id,channel_id,title,content,position,version,created_user_id,created_at,updated_at) \
         SELECT '{seed_prefix}'||n,'{channel}','title','content',n,1,'{owner}', \
           now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC' \
         FROM generate_series(0,{}::integer-1)n; COMMIT;",
        MAX_ACTIVE_NOTES_PER_CHANNEL - 1
    );
    client.batch_execute(&seed).await?;

    let last = request(
        &app,
        "POST",
        &format!("/api/channels/{channel}/notes"),
        &owner,
        json!({"title":"last","content":"body"}),
    )
    .await;
    assert_eq!(last.0, StatusCode::OK, "{}", last.1);
    let last_id = last.1["data"]["id"].as_str().unwrap().to_owned();

    let rejected = request(
        &app,
        "POST",
        &format!("/api/channels/{channel}/notes"),
        &owner,
        json!({"title":"over","content":"body"}),
    )
    .await;
    assert_eq!(rejected.0, StatusCode::CONFLICT, "{}", rejected.1);

    // Deleting a note frees capacity immediately because nothing is kept.
    let removed = request(
        &app,
        "DELETE",
        &format!("/api/channels/{channel}/notes/{last_id}"),
        &owner,
        json!({"permanent":true,"version": 1}),
    )
    .await;
    assert_eq!(removed.0, StatusCode::OK, "{}", removed.1);

    let refilled = request(
        &app,
        "POST",
        &format!("/api/channels/{channel}/notes"),
        &owner,
        json!({"title":"refill","content":"body"}),
    )
    .await;
    assert_eq!(refilled.0, StatusCode::OK, "{}", refilled.1);
    Ok(())
}

#[tokio::test]
async fn active_notes_list_is_paginated_by_position_and_id() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_active_page_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let (client, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    let prefix = format!("active-page-{}-", Uuid::new_v4().simple());
    client
        .execute(
            "INSERT INTO channel_notes (id, channel_id, title, content, position, version, created_user_id, created_at, updated_at) \
             SELECT $1 || lpad(n::text, 3, '0'), $2, 'title', 'content', n, 1, $3, \
               now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC' \
             FROM generate_series(0, 204) n",
            &[&prefix, &channel, &owner],
        )
        .await?;

    let collection = format!("/api/channels/{channel}/notes");
    let (status, body) = request(&app, "GET", &collection, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let page1 = body["data"].as_array().unwrap();
    assert_eq!(page1.len(), 50, "the default page is 50 notes");
    let last = page1.last().unwrap();
    assert_eq!(
        last["id"].as_str().unwrap(),
        format!("{prefix}049"),
        "items arrive in (position, id) order"
    );
    assert_eq!(
        last["position"].as_i64(),
        Some(49),
        "each item carries its position so clients can build the next cursor"
    );
    // 一覧は本文を返さない。本文は取得 API で別途読む。
    for item in page1 {
        assert!(
            item.get("content").is_none(),
            "the active list must omit content: {item}"
        );
        assert!(
            item["order_token"]
                .as_str()
                .is_some_and(|token| !token.is_empty()),
            "each item carries the channel-wide order token: {item}"
        );
    }
    let order_token = page1[0]["order_token"].as_str().unwrap().to_owned();
    let (status, item) = request(
        &app,
        "GET",
        &format!("{collection}/{}", page1[0]["id"].as_str().unwrap()),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{item}");
    assert_eq!(
        item["data"]["content"], "content",
        "the single-note API still returns content"
    );

    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?limit=200"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let page = body["data"].as_array().unwrap();
    assert_eq!(page.len(), 200, "limit=200 caps the page at 200 notes");
    assert_eq!(
        page.last().unwrap()["id"].as_str().unwrap(),
        format!("{prefix}199"),
        "limit=200 stops at the 200th note in (position, id) order"
    );

    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?limit=250"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let page = body["data"].as_array().unwrap();
    assert_eq!(
        page.len(),
        200,
        "limit=250 is clamped to the 200-note upper bound"
    );
    assert_eq!(
        page.last().unwrap()["id"].as_str().unwrap(),
        format!("{prefix}199"),
        "the clamped page ends at the same 200th note"
    );

    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?limit=0"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["data"].as_array().unwrap().len(),
        1,
        "limit is clamped to at least 1"
    );

    // Walk every page with a non-default limit and the cursor built from the
    // Walk every page with a non-default limit and the cursor built from the
    // previous page's last item, and confirm the pages cover all notes exactly
    // once in (position, id) order. The cursor is
    // "<order_token> <position> <id>", so an unchanged order lets the walk
    // continue while a concurrent mutation would return 409.
    let mut seen: Vec<(i64, String)> = Vec::new();
    let mut after = String::new();
    // 205 notes at limit=37 take 6 pages (5 full + one of 20). Refuse to loop
    // further: an unbounded walk hides a cursor that never advances.
    let expected_max_pages = 7;
    let mut pages = 0usize;
    loop {
        pages += 1;
        assert!(
            pages <= expected_max_pages,
            "the cursor walk needed more than {expected_max_pages} pages for 205 notes"
        );
        let path = if after.is_empty() {
            format!("{collection}?limit=37")
        } else {
            format!("{collection}?limit=37&after={after}")
        };
        let (status, body) = request(&app, "GET", &path, &owner, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let page = body["data"].as_array().unwrap().clone();
        if page.is_empty() {
            break;
        }
        let last = page.last().unwrap();
        let last_position = last["position"].as_i64().unwrap().to_string();
        let last_id = last["id"].as_str().unwrap().to_owned();
        assert_eq!(
            last["order_token"].as_str(),
            Some(order_token.as_str()),
            "the order token stays stable while the channel is unchanged"
        );
        seen.extend(page.iter().map(|note| {
            (
                note["position"].as_i64().unwrap(),
                note["id"].as_str().unwrap().to_owned(),
            )
        }));
        after = format!("{order_token}%20{last_position}%20{last_id}");
        if page.len() < 37 {
            break;
        }
    }
    assert_eq!(seen.len(), 205, "every active note is covered exactly once");
    assert_eq!(
        seen.iter().collect::<std::collections::HashSet<_>>().len(),
        seen.len(),
        "pages never repeat an item"
    );
    let mut ordered = seen.clone();
    ordered.sort();
    assert_eq!(
        seen, ordered,
        "pages keep (position, id) order across requests"
    );

    // 同一 position のノートは id で順序を確定させる。直接 SQL はノートロック契約に
    // 従って任意の position を書けるため、重複しても一覧の順序は一意に決まらないと
    // ならない (ORDER BY position, id)。
    let tie_channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": tie_channel,
            "channel_name": format!("notes_active_tie_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    client
        .execute(
            "INSERT INTO channel_notes (id, channel_id, title, content, position, version, created_user_id, created_at, updated_at) \
             SELECT $1 || k, $2, 'title', 'content', p, 1, $3, \
               now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC' \
             FROM (VALUES ('tie-z', 5), ('tie-a', 5), ('tie-m', 5), ('tie-b', 7), ('tie-c', 7)) AS ties(k, p)",
            &[&prefix, &tie_channel, &owner],
        )
        .await?;
    let tie_collection = format!("/api/channels/{tie_channel}/notes");
    let (status, body) = request(&app, "GET", &tie_collection, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let tie_order: Vec<(i64, String)> = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|note| {
            (
                note["position"].as_i64().unwrap(),
                note["id"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    let expected: Vec<(i64, String)> = [
        ("tie-a", 5i64),
        ("tie-m", 5),
        ("tie-z", 5),
        ("tie-b", 7),
        ("tie-c", 7),
    ]
    .iter()
    .map(|(id, position)| (*position, format!("{prefix}{id}")))
    .collect();
    assert_eq!(
        tie_order, expected,
        "duplicate positions are tie-broken by id in ORDER BY position, id"
    );

    for bad in [
        "not-a-cursor",
        "999%20",
        "%20999",
        "four%20id",
        // 3 部形式になっていても、position が数値でない・id 区切りが欠けたものは 400。
        "d41d8cd98f00b204e9800998ecf8427e%20abc%20id",
        "d41d8cd98f00b204e9800998ecf8427e%20999",
        "%20%20",
    ] {
        let (status, body) = request(
            &app,
            "GET",
            &format!("{collection}?after={bad}"),
            &owner,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "after={bad}: {body}");
    }
    // 整形式だが現在の並びと一致しないトークンは 400 ではなく 409 で再読み込みを促す。
    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?after=d41d8cd98f00b204e9800998ecf8427e%2050%20x"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "a well-formed but stale order token must return 409: {body}"
    );
    Ok(())
}

#[tokio::test]
async fn active_notes_pagination_returns_409_when_order_changes_mid_walk() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_walk_conflict_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let collection = format!("/api/channels/{channel}/notes");
    let mut ids = Vec::new();
    for title in ["A", "B", "C", "D"] {
        let note = request(
            &app,
            "POST",
            &collection,
            &owner,
            json!({"title":title,"content":""}),
        )
        .await;
        assert_eq!(note.0, StatusCode::OK, "{}", note.1);
        ids.push(note.1["data"]["id"].as_str().unwrap().to_owned());
    }
    // 最初のページと継続カーソルを取る。
    let cursor_after_page = |limit: usize| {
        let app = app.clone();
        let owner = owner.clone();
        let collection = collection.clone();
        async move {
            let (status, body) = request(
                &app,
                "GET",
                &format!("{collection}?limit={limit}"),
                &owner,
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let page = body["data"].as_array().unwrap().clone();
            assert_eq!(page.len(), limit);
            let last = page.last().unwrap();
            let token = last["order_token"].as_str().unwrap().to_owned();
            let position = last["position"].as_i64().unwrap().to_string();
            let id = last["id"].as_str().unwrap().to_owned();
            format!("{token}%20{position}%20{id}")
        }
    };
    let stale = cursor_after_page(2).await;

    // 並べ替えがあれば order_token が変わるため、古いカーソルの継続は 409 になる。
    let mut rotated = ids.clone();
    rotated.rotate_left(1);
    let (status, body) = request(
        &app,
        "PATCH",
        &format!("{collection}/order"),
        &owner,
        json!({"expected_note_ids":ids,"note_ids":rotated}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", body);
    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?limit=2&after={stale}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "continuing with a pre-reorder cursor must return 409: {body}"
    );

    // 追加も構成 (と order_token) を変える。
    let stale = cursor_after_page(2).await;
    let added = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"E","content":""}),
    )
    .await;
    assert_eq!(added.0, StatusCode::OK, "{}", added.1);
    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?limit=2&after={stale}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "continuing with a pre-add cursor must return 409: {body}"
    );
    let added_id = added.1["data"]["id"].as_str().unwrap().to_owned();

    // 削除も構成を変えるため、削除前の古いカーソルは 409 になる。
    let stale = cursor_after_page(2).await;
    let (status, body) = request(
        &app,
        "DELETE",
        &format!("{collection}/{}", ids[3]),
        &owner,
        json!({"permanent":true,"version":1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", body);
    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?limit=2&after={stale}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "continuing with a pre-delete cursor must return 409: {body}"
    );

    // 変更後の現在順から作ったカーソルは継続できる。
    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?limit=200"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let final_page = body["data"].as_array().unwrap();
    assert_eq!(final_page.len(), 4, "{body}");
    assert!(
        final_page.iter().any(|note| note["id"] == added_id),
        "the added note is part of the final order: {body}"
    );
    let fresh = cursor_after_page(2).await;
    let (status, body) = request(
        &app,
        "GET",
        &format!("{collection}?limit=2&after={fresh}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["data"].as_array().unwrap().len(),
        2,
        "a cursor built after the mutations continues normally: {body}"
    );
    Ok(())
}

#[tokio::test]
async fn empty_id_notes_continue_across_page_boundaries() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_empty_id_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    let (mut client, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);

    // 空でない兄弟ノートは、別のテストや別のチャンネルの行と衝突しない id にする。
    // 空の id は DB 全体で 1 つだけなので、このテストの入力としてだけ使う。
    let z_id = format!("z_{channel}");
    let m_id = format!("m_{channel}");

    // 予期しない panic でも後片付けを必ず走らせ、空 id の行を残さない。
    let outcome = std::panic::AssertUnwindSafe(async {
        let page_ids = |body: &Value| -> anyhow::Result<Vec<String>> {
            body["data"]
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("response data is not an array: {body}"))?
                .iter()
                .map(|note| {
                    note["id"]
                        .as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| anyhow::anyhow!("note is missing a string id: {note}"))
                })
                .collect()
        };
        // 直接 SQL はノートロック契約に従う限り任意の text id (空文字を含む) を書ける。
        // 空の id をページ境界に置き、カーソル "<token> <position> " (末尾の空白と空 id)
        // で次ページに継続できることを確認する。
        client
            .batch_execute(&format!(
                "INSERT INTO channel_notes (id, channel_id, title, content, position, version, created_user_id, created_at, updated_at) \
                 VALUES ('', '{channel}', 'empty', 'body', 0, 1, '{owner}', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'), \
                        ('{z_id}', '{channel}', 'z', 'body', 0, 1, '{owner}', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'), \
                        ('{m_id}', '{channel}', 'm', 'body', 1, 1, '{owner}', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC');"
            ))
            .await?;

        let collection = format!("/api/channels/{channel}/notes");
        let (status, body) = request(&app, "GET", &collection, &owner, Value::Null).await;
        anyhow::ensure!(status == StatusCode::OK, "{body}");
        let page = page_ids(&body)?;
        anyhow::ensure!(page.len() == 3, "{body}");
        anyhow::ensure!(
            page.first().is_some_and(String::is_empty),
            "the empty id sorts first at position 0: {body}"
        );
        anyhow::ensure!(
            page.get(1).is_some_and(|id| id == &z_id),
            "the z note sorts second at position 0: {body}"
        );
        anyhow::ensure!(
            page.get(2).is_some_and(|id| id == &m_id),
            "the m note sorts last at position 1: {body}"
        );
        let token = body["data"]
            .as_array()
            .and_then(|page| page.first())
            .and_then(|note| note["order_token"].as_str())
            .ok_or_else(|| anyhow::anyhow!("missing order_token on the first note: {body}"))?
            .to_owned();

        let (status, body) = request(
            &app,
            "GET",
            &format!("{collection}?limit=1"),
            &owner,
            Value::Null,
        )
        .await;
        anyhow::ensure!(status == StatusCode::OK, "{body}");
        anyhow::ensure!(
            page_ids(&body)?.first().is_some_and(String::is_empty),
            "the first active page starts with the empty id: {body}"
        );

        // カーソル "<token> 0 " の id 部分は空文字。区切りはあるため 400 ではなく継続する。
        let (status, body) = request(
            &app,
            "GET",
            &format!("{collection}?limit=1&after={token}%200%20"),
            &owner,
            Value::Null,
        )
        .await;
        anyhow::ensure!(status == StatusCode::OK, "{body}");
        anyhow::ensure!(
            page_ids(&body)?.first().is_some_and(|id| id == &z_id),
            "the empty-id cursor continues at the next id at the same position: {body}"
        );
        let (status, body) = request(
            &app,
            "GET",
            &format!("{collection}?limit=1&after={token}%200%20z_{channel}"),
            &owner,
            Value::Null,
        )
        .await;
        anyhow::ensure!(status == StatusCode::OK, "{body}");
        anyhow::ensure!(
            page_ids(&body)?.first().is_some_and(|id| id == &m_id),
            "the cursor continues at the last id: {body}"
        );
        // id 区切りそのものが欠けたカーソルは 400。
        let (status, body) = request(
            &app,
            "GET",
            &format!("{collection}?limit=1&after={token}%200"),
            &owner,
            Value::Null,
        )
        .await;
        anyhow::ensure!(status == StatusCode::BAD_REQUEST, "{body}");

        Ok::<(), anyhow::Error>(())
    })
    .catch_unwind()
    .await;
    let test_result: anyhow::Result<()> = match outcome {
        Ok(result) => result,
        Err(payload) => {
            let message = payload
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| payload.downcast_ref::<&str>().copied())
                .unwrap_or("non-string panic payload");
            Err(anyhow::anyhow!(
                "empty-id pagination test panicked: {message}"
            ))
        }
    };

    // 空の id は DB 全体で一意なため、アサーションや panic の後も必ず片付ける。
    // ほかのチャンネル・ユーザーの行は消さず、このテストが作った行だけを消す。
    let cleanup_result: anyhow::Result<()> = async {
        let cleanup = client.transaction().await?;
        cleanup
            .execute("SET LOCAL zoo.suppress_app_events = 'on'", &[])
            .await?;
        // 直接 SQL の削除もノートロック契約に従い、チャンネルの advisory lock と
        // `channels` の共有ロックを先に取ってから `channel_notes` を触る。
        cleanup
            .query_one(
                "SELECT pg_advisory_xact_lock(hashtextextended('channel-notes:' || $1, 0))",
                &[&channel],
            )
            .await?;
        cleanup
            .execute(
                "SELECT 1 FROM channels WHERE id = $1 FOR SHARE",
                &[&channel],
            )
            .await?;
        cleanup
            .execute(
                "DELETE FROM channel_notes WHERE channel_id = $1",
                &[&channel],
            )
            .await?;
        cleanup
            .execute(
                "DELETE FROM channel_user WHERE channel_id = $1",
                &[&channel],
            )
            .await?;
        // 既定チャンネルへの参加行は ON DELETE RESTRICT でユーザー削除を拒否する。
        // このテストで作ったユーザーの参加行だけを先に消す。
        cleanup
            .execute("DELETE FROM channel_user WHERE user_id = $1", &[&owner])
            .await?;
        cleanup
            .execute(
                "DELETE FROM app_deliveries WHERE channel_id = $1",
                &[&channel],
            )
            .await?;
        cleanup
            .execute("DELETE FROM channels WHERE id = $1", &[&channel])
            .await?;
        cleanup
            .execute("DELETE FROM users WHERE id = $1", &[&owner])
            .await?;
        cleanup.commit().await?;
        Ok(())
    }
    .await;
    match (test_result, cleanup_result) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(err), Ok(())) | (Ok(()), Err(err)) => Err(err),
        (Err(test_err), Err(cleanup_err)) => Err(anyhow::anyhow!(
            "{test_err:#}; cleanup failed: {cleanup_err:#}"
        )),
    }
}

#[tokio::test]
async fn extreme_positions_are_compacted_on_create() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let (client, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);

    // 作成: MAX(position) = i32::MAX のとき、+1 は integer オーバーフローになる。
    // (position, id) 順の連番へ詰め直してから末尾へ追加するため、相対順序は保たれる。
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_max_pos_create_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);
    let low_id = format!("max-pos-create-low-{}", Uuid::new_v4().simple());
    let high_id = format!("max-pos-create-high-{}", Uuid::new_v4().simple());
    client
        .batch_execute(&format!(
            "INSERT INTO channel_notes (id, channel_id, title, content, position, version, created_user_id, created_at, updated_at) \
             VALUES ('{low_id}', '{channel}', 'low', 'body', 2147483646, 1, '{owner}', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'), \
                    ('{high_id}', '{channel}', 'high', 'body', 2147483647, 1, '{owner}', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC');"
        ))
        .await?;
    let collection = format!("/api/channels/{channel}/notes");
    let appended = request(
        &app,
        "POST",
        &collection,
        &owner,
        json!({"title":"appended","content":"body"}),
    )
    .await;
    assert_eq!(appended.0, StatusCode::OK, "{}", appended.1);
    let appended_id = appended.1["data"]["id"].as_str().unwrap().to_owned();
    let (status, body) = request(&app, "GET", &collection, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let order: Vec<(i64, String)> = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|note| {
            (
                note["position"].as_i64().unwrap(),
                note["id"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    assert_eq!(
        order,
        vec![
            (0, low_id.clone()),
            (1, high_id.clone()),
            (2, appended_id.clone()),
        ],
        "create compacts extreme positions to 0..2 preserving relative order: {body}"
    );
    Ok(())
}

#[tokio::test]
async fn list_and_reorder_use_the_same_id_collation_for_position_ties() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    create_user(&app, &owner).await;
    let channel = Uuid::new_v4().to_string();
    let created = request(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({
            "id": channel,
            "channel_name": format!("notes_collation_{}", Uuid::new_v4().simple()),
            "is_private": true
        }),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK, "{}", created.1);

    // 'a' と 'Z' はコードポイント順 ('Z' < 'a') と一部の照合順序 ('a' < 'Z') で
    // 逆順になる。並べ替えの現在順序は一覧と同じ SQL の ORDER BY position, id で
    // 決めるため、クライアントは一覧の並びをそのまま expected_note_ids に使える。
    // id は DB 全体で一意のため、uuid の接尾辞で衝突を避ける。
    let lower_id = format!("a-{}", Uuid::new_v4().simple());
    let upper_id = format!("Z-{}", Uuid::new_v4().simple());
    let (client, driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(driver);
    client
        .batch_execute(&format!(
            "INSERT INTO channel_notes (id, channel_id, title, content, position, version, created_user_id, created_at, updated_at) \
             VALUES ('{lower_id}', '{channel}', 'lower', 'body', 0, 1, '{owner}', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'), \
                    ('{upper_id}', '{channel}', 'upper', 'body', 0, 1, '{owner}', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC');"
        ))
        .await?;

    let collection = format!("/api/channels/{channel}/notes");
    let (status, body) = request(&app, "GET", &collection, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let listed: Vec<String> = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|note| note["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        listed
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len(),
        listed.len(),
        "{body}"
    );
    let mut reversed = listed.clone();
    reversed.reverse();

    let (status, body) = request(
        &app,
        "PATCH",
        &format!("{collection}/order"),
        &owner,
        json!({"expected_note_ids":listed,"note_ids":reversed}),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "reorder must accept the list's (position, id) order as expected_note_ids: {body}"
    );
    let (status, body) = request(&app, "GET", &collection, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let after: Vec<String> = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|note| note["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        after.first(),
        listed.last(),
        "the reorder applied the reversed list order: {body}"
    );
    Ok(())
}
