//! モックの Zoo（wiremock）に対する App API・資格情報の更新のテスト。

use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use wiremock::matchers::{body_partial_json, header, method, path, query_param};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};
use zoo_app_sdk::{
    Credentials, Document, Error, IS_COMPONENTS_V2, PostContext, PostMessage, Shape, Surface,
    SurfaceKind, TokenExchange, ZooApp,
};

fn old() -> Credentials {
    Credentials::new("old", "refresh")
}

/// 投稿の本文の `id` をそのまま返す（`{data, txid}`）。
fn echo_message(request: &Request) -> ResponseTemplate {
    let body: Value = serde_json::from_slice(&request.body).unwrap();
    ResponseTemplate::new(200).set_body_json(json!({ "data": { "id": body["id"] }, "txid": "42" }))
}

async fn mount_refresh(server: &MockServer, delay: Duration, times: u64) {
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .and(body_partial_json(
            json!({ "grant_type": "refresh_token", "refresh_token": "refresh" }),
        ))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({ "access_token": "new", "refresh_token": "rotated", "expires_in": 3600, "token_type": "Bearer", "scopes": [] }))
                .set_delay(delay),
        )
        .expect(times)
        .mount(server)
        .await;
}

async fn mount_messages(server: &MockServer) {
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(header("authorization", "Bearer old"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({ "error": "expired" })))
        .mount(server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(header("authorization", "Bearer new"))
        .respond_with(echo_message)
        .mount(server)
        .await;
}

fn message_ids(requests: &[Request]) -> Vec<String> {
    requests
        .iter()
        .filter(|r| r.url.path() == "/api/apps/v1/messages")
        .map(|r| {
            serde_json::from_slice::<Value>(&r.body).unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

#[tokio::test]
async fn refreshes_credentials_saves_them_and_retains_the_message_id() {
    let server = MockServer::start().await;
    mount_refresh(&server, Duration::ZERO, 1).await;
    mount_messages(&server).await;
    let saved = Arc::new(Mutex::new(None));
    let store = saved.clone();
    let app = ZooApp::builder(format!("{}/", server.uri()), old())
        .save_credentials(move |credentials| {
            let store = store.clone();
            async move {
                *store.lock().unwrap() = Some(credentials);
                Ok::<_, std::io::Error>(())
            }
        })
        .build()
        .unwrap();

    let created = app
        .post_message(PostMessage::new("channel", "hello"))
        .await
        .unwrap();

    let ids = message_ids(&server.received_requests().await.unwrap());
    assert_eq!(ids.len(), 2);
    assert_eq!(ids[0], ids[1], "the retry must reuse the idempotency key");
    assert_eq!(created.id, ids[0]);
    assert!(uuid_like(&created.id));
    let saved = saved.lock().unwrap().clone().unwrap();
    assert_eq!(saved.access_token, "new");
    assert_eq!(saved.refresh_token, "rotated");
    assert_eq!(saved.expires_in, Some(3600));
    assert_eq!(app.credentials(), saved);
}

fn uuid_like(id: &str) -> bool {
    id.len() == 36 && id.chars().filter(|c| *c == '-').count() == 4
}

#[tokio::test]
async fn keeps_a_caller_supplied_message_id() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(
            json!({ "id": "fixed", "channel_id": "c", "parent_id": "p" }),
        ))
        .respond_with(echo_message)
        .expect(1)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("old", "refresh")).unwrap();
    let created = app
        .post_message(PostMessage::new("c", "hi").in_thread("p").with_id("fixed"))
        .await
        .unwrap();
    assert_eq!(created.id, "fixed");
}

/// 参加していないチャンネルへの投稿の根拠（`context`）と、通知しない投稿（`silent`）を送る。
/// 省略したときは、どちらのキーも送らない（古い Zoo でも同じ要求になる）。
#[tokio::test]
async fn sends_the_post_context_and_silent_only_when_set() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo_message)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("old", "refresh")).unwrap();
    app.post_message(
        PostMessage::new("c", "hi")
            .with_id("a")
            .with_context(PostContext::GrantId("g".into())),
    )
    .await
    .unwrap();
    app.post_message(
        PostMessage::new("dm", "quiet")
            .with_id("b")
            .with_context(PostContext::EventId("e".into()))
            .silent(),
    )
    .await
    .unwrap();
    app.post_message(PostMessage::new("c", "plain").with_id("c"))
        .await
        .unwrap();
    let bodies: Vec<serde_json::Value> = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .map(|r| serde_json::from_slice(&r.body).unwrap())
        .collect();
    assert_eq!(bodies[0]["context"], json!({ "grant_id": "g" }));
    assert!(bodies[0].get("silent").is_none());
    assert_eq!(bodies[1]["context"], json!({ "event_id": "e" }));
    assert_eq!(bodies[1]["silent"], json!(true));
    assert!(bodies[2].get("context").is_none());
    assert!(bodies[2].get("silent").is_none());
}

#[tokio::test]
async fn creates_and_revokes_post_grants() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .and(body_partial_json(json!({ "event_id": "ev" })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "g1", "channel_id": "c", "granted_by": "u", "source_event_id": "ev",
            "created_at": "2026-12-13T00:00:00Z", "expires_at": "2028-01-17T00:00:00Z", "revoked_at": null
        })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/apps/v1/post-grants/g1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
        .expect(1)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("old", "refresh")).unwrap();
    let grant = app.create_post_grant("ev").await.unwrap();
    assert_eq!(grant.id, "g1");
    assert_eq!(grant.channel_id, "c");
    assert_eq!(grant.granted_by, "u");
    assert_eq!(grant.revoked_at, None);
    app.revoke_post_grant("g1").await.unwrap();
}

#[tokio::test]
async fn serializes_concurrent_refreshes_into_one() {
    let server = MockServer::start().await;
    mount_refresh(&server, Duration::from_millis(200), 1).await;
    mount_messages(&server).await;
    let saves = Arc::new(AtomicUsize::new(0));
    let counter = saves.clone();
    let app = ZooApp::builder(server.uri(), old())
        .save_credentials(move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
            async { Ok::<_, std::io::Error>(()) }
        })
        .build()
        .unwrap();

    let tasks: Vec<_> = (0..10)
        .map(|i| {
            let app = app.clone();
            tokio::spawn(async move {
                app.post_message(PostMessage::new("c", format!("{i}")))
                    .await
            })
        })
        .collect();
    for task in tasks {
        task.await.unwrap().unwrap();
    }
    assert_eq!(saves.load(Ordering::SeqCst), 1);
    server.verify().await;
}

#[tokio::test]
async fn a_cancelled_request_does_not_abandon_the_single_use_refresh() {
    let server = MockServer::start().await;
    mount_refresh(&server, Duration::from_millis(300), 1).await;
    mount_messages(&server).await;
    let saves = Arc::new(AtomicUsize::new(0));
    let counter = saves.clone();
    let app = ZooApp::builder(server.uri(), old())
        .save_credentials(move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
            async { Ok::<_, std::io::Error>(()) }
        })
        .build()
        .unwrap();

    // 更新の途中で呼び出しを取り消しても、更新と保存は最後まで行う。
    let cancelled = tokio::time::timeout(
        Duration::from_millis(100),
        app.post_message(PostMessage::new("c", "first")),
    )
    .await;
    assert!(cancelled.is_err());
    let second = app
        .post_message(PostMessage::new("c", "second"))
        .await
        .unwrap();
    assert!(uuid_like(&second.id));
    assert_eq!(saves.load(Ordering::SeqCst), 1);
    assert_eq!(app.credentials().access_token, "new");
    server.verify().await;
}

#[tokio::test]
async fn keeps_refreshed_credentials_that_could_not_be_saved_and_retries_the_save() {
    let server = MockServer::start().await;
    // 更新は単回使用なので、2 回目の呼び出しで更新し直してはいけない。
    mount_refresh(&server, Duration::ZERO, 1).await;
    mount_messages(&server).await;
    let attempts = Arc::new(AtomicUsize::new(0));
    let saved = Arc::new(Mutex::new(None));
    let app = {
        let (attempts, saved) = (attempts.clone(), saved.clone());
        ZooApp::builder(server.uri(), old())
            .save_credentials(move |credentials| {
                let attempt = attempts.fetch_add(1, Ordering::SeqCst);
                let saved = saved.clone();
                async move {
                    // 1 回目（更新の直後）と 2 回目（次の呼び出しでのやり直し）は失敗する。
                    if attempt < 2 {
                        return Err(std::io::Error::other("disk full"));
                    }
                    *saved.lock().unwrap() = Some(credentials);
                    Ok(())
                }
            })
            .build()
            .unwrap()
    };

    let error = app
        .post_message(PostMessage::new("c", "first").with_id("first"))
        .await
        .unwrap_err();
    assert!(matches!(error, Error::SaveCredentials(_)), "{error:?}");
    assert!(!format!("{error} {error:?}").contains("rotated"));
    assert_eq!(app.credentials().access_token, "new");
    assert_eq!(app.credentials().refresh_token, "rotated");

    // 保存のやり直しが失敗しても、呼び出しは新しい資格情報で成功する。
    let second = app
        .post_message(PostMessage::new("c", "second"))
        .await
        .unwrap();
    assert!(uuid_like(&second.id));
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert!(saved.lock().unwrap().is_none());

    // その次の呼び出しで保存できる。保存できた後はやり直さない。
    app.post_message(PostMessage::new("c", "third"))
        .await
        .unwrap();
    app.post_message(PostMessage::new("c", "fourth"))
        .await
        .unwrap();
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
    assert_eq!(saved.lock().unwrap().clone().unwrap(), app.credentials());

    let authorizations: Vec<_> = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path() == "/api/apps/v1/messages")
        .map(|r| r.headers["authorization"].to_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        authorizations,
        ["Bearer old", "Bearer new", "Bearer new", "Bearer new"]
    );
    server.verify().await;
}

#[tokio::test]
async fn reports_a_failed_refresh_with_its_status() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(
            ResponseTemplate::new(401)
                .set_body_json(json!({ "error": "Invalid or consumed OAuth grant" })),
        )
        .mount(&server)
        .await;
    mount_messages(&server).await;
    let app = ZooApp::new(server.uri(), old()).unwrap();
    let error = app
        .post_message(PostMessage::new("c", "hello"))
        .await
        .unwrap_err();
    assert_eq!(error.status(), Some(401));
    assert_eq!(
        error.api().unwrap().message,
        "Invalid or consumed OAuth grant"
    );
}

fn token_requests(requests: &[Request]) -> usize {
    requests
        .iter()
        .filter(|r| r.url.path() == "/api/apps/oauth/token")
        .count()
}

#[tokio::test]
async fn shares_a_failed_refresh_with_the_calls_waiting_for_it() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(
            ResponseTemplate::new(503)
                .set_body_json(json!({ "error": "unavailable" }))
                .set_delay(Duration::from_millis(300)),
        )
        .mount(&server)
        .await;
    mount_messages(&server).await;
    let app = ZooApp::new(server.uri(), old()).unwrap();

    // 同時に 401 を受けた 10 件は、1 回の更新の失敗を共有する（同じ更新を 10 回繰り返さない）。
    let tasks: Vec<_> = (0..10)
        .map(|i| {
            let app = app.clone();
            tokio::spawn(async move {
                app.post_message(PostMessage::new("c", format!("{i}")))
                    .await
            })
        })
        .collect();
    for task in tasks {
        let error = task.await.unwrap().unwrap_err();
        assert_eq!(error.status(), Some(503), "{error:?}");
    }
    assert_eq!(
        token_requests(&server.received_requests().await.unwrap()),
        1
    );

    // 失敗した更新が終わった後の呼び出しは、更新をやり直す。
    let error = app
        .post_message(PostMessage::new("c", "later"))
        .await
        .unwrap_err();
    assert_eq!(error.status(), Some(503));
    assert_eq!(
        token_requests(&server.received_requests().await.unwrap()),
        2
    );
}

#[tokio::test]
async fn reports_an_unreadable_refresh_response_as_a_refresh_error() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(200).set_body_string("not json"))
        .expect(1)
        .mount(&server)
        .await;
    mount_messages(&server).await;
    let app = ZooApp::new(server.uri(), old()).unwrap();
    let error = app
        .post_message(PostMessage::new("c", "hello"))
        .await
        .unwrap_err();
    assert!(matches!(error, Error::Refresh(_)), "{error:?}");
    assert_eq!(app.credentials(), old());
    server.verify().await;
}

#[tokio::test]
async fn a_custom_refresher_replaces_the_exchange_and_the_save() {
    let server = MockServer::start().await;
    mount_refresh(&server, Duration::from_millis(100), 1).await;
    mount_messages(&server).await;
    let calls = Arc::new(Mutex::new(Vec::new()));
    let saves = Arc::new(AtomicUsize::new(0));
    let (seen, counter) = (calls.clone(), saves.clone());
    let app = ZooApp::builder(server.uri(), old())
        .save_credentials(move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
            async { Ok::<_, std::io::Error>(()) }
        })
        .refresh_with(move |stale: Credentials, exchange: TokenExchange| {
            let seen = seen.clone();
            async move {
                seen.lock().unwrap().push(stale.access_token.clone());
                exchange.exchange(&stale.refresh_token).await
            }
        })
        .build()
        .unwrap();

    // 同時に 10 件が 401 を受けても、置き換えた更新は 1 回だけ呼ぶ。
    let tasks: Vec<_> = (0..10)
        .map(|i| {
            let app = app.clone();
            tokio::spawn(async move {
                app.post_message(PostMessage::new("c", format!("{i}")))
                    .await
            })
        })
        .collect();
    for task in tasks {
        task.await.unwrap().unwrap();
    }
    assert_eq!(*calls.lock().unwrap(), ["old"]);
    assert_eq!(
        saves.load(Ordering::SeqCst),
        0,
        "the refresher saves instead"
    );
    assert_eq!(app.credentials().refresh_token, "rotated");
    server.verify().await;
}

#[tokio::test]
async fn a_custom_refresher_can_adopt_credentials_refreshed_elsewhere() {
    let server = MockServer::start().await;
    // Zoo の更新は呼ばない（別のプロセスが更新済みの資格情報を、共有の保存先から読む）。
    mount_refresh(&server, Duration::ZERO, 0).await;
    mount_messages(&server).await;
    let app = ZooApp::builder(server.uri(), old())
        .refresh_with(|_, _| async { Ok(Credentials::new("new", "rotated")) })
        .build()
        .unwrap();
    app.post_message(PostMessage::new("c", "hello"))
        .await
        .unwrap();
    assert_eq!(app.credentials(), Credentials::new("new", "rotated"));
    server.verify().await;
}

#[tokio::test]
async fn a_failing_custom_refresher_keeps_the_old_credentials() {
    let server = MockServer::start().await;
    mount_messages(&server).await;
    let app = ZooApp::builder(server.uri(), old())
        .refresh_with(|_, _| async {
            Err(Error::RefreshWith(Box::new(std::io::Error::other(
                "db down",
            ))))
        })
        .build()
        .unwrap();
    let error = app
        .post_message(PostMessage::new("c", "hello"))
        .await
        .unwrap_err();
    // 待っていた呼び出しと共有するため、置き換えた更新の失敗は `Error::Refresh` に包んで返す。
    let Error::Refresh(shared) = &error else {
        panic!("{error:?}");
    };
    assert!(
        matches!(
            shared.0.downcast_ref::<Error>(),
            Some(Error::RefreshWith(_))
        ),
        "{error:?}"
    );
    assert_eq!(app.credentials(), old());
}

#[tokio::test]
async fn shares_a_failed_custom_refresh_with_the_calls_waiting_for_it() {
    let server = MockServer::start().await;
    mount_messages(&server).await;
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let app = ZooApp::builder(server.uri(), old())
        .refresh_with(move |_, _| {
            counter.fetch_add(1, Ordering::SeqCst);
            async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                Err(Error::RefreshWith(Box::new(std::io::Error::other(
                    "db down",
                ))))
            }
        })
        .build()
        .unwrap();
    let tasks: Vec<_> = (0..10)
        .map(|i| {
            let app = app.clone();
            tokio::spawn(async move {
                app.post_message(PostMessage::new("c", format!("{i}")))
                    .await
            })
        })
        .collect();
    for task in tasks {
        let error = task.await.unwrap().unwrap_err();
        assert!(matches!(error, Error::Refresh(_)), "{error:?}");
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(app.credentials(), old());
}

#[tokio::test]
async fn retries_after_429_and_exposes_retry_after_when_exhausted() {
    let server = MockServer::start().await;
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/auth"))
        .respond_with(move |_: &Request| {
            if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                ResponseTemplate::new(429)
                    .insert_header("retry-after", "1")
                    .set_body_json(json!({ "error": "Rate limit exceeded" }))
            } else {
                ResponseTemplate::new(200).set_body_json(json!({
                    "app_id": "app", "installation_id": "inst", "user_id": "bot",
                    "bot_user_id": "bot", "scopes": ["messages:write"], "delegated": false
                }))
            }
        })
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), old()).unwrap();
    let started = Instant::now();
    let auth = app.auth().await.unwrap();
    assert!(started.elapsed() >= Duration::from_secs(1));
    assert_eq!(auth.bot_user_id.as_deref(), Some("bot"));
    assert_eq!(calls.load(Ordering::SeqCst), 2);

    let limited = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/auth"))
        .respond_with(
            ResponseTemplate::new(429)
                .insert_header("retry-after", "1")
                .set_body_json(json!({ "error": "Rate limit exceeded", "code": "rate_limited" })),
        )
        .expect(3)
        .mount(&limited)
        .await;
    let app = ZooApp::new(limited.uri(), old()).unwrap();
    let error = app.auth().await.unwrap_err();
    let api = error.api().unwrap();
    assert_eq!(api.status, 429);
    assert_eq!(api.retry_after, Some(Duration::from_secs(1)));
    assert_eq!(api.code(), Some("rate_limited"));
    assert_eq!(api.message, "Rate limit exceeded");
}

#[tokio::test]
async fn sends_the_documented_requests() {
    let server = MockServer::start().await;
    let ok =
        || ResponseTemplate::new(200).set_body_json(json!({ "data": { "id": "x" }, "txid": "1" }));
    Mock::given(method("PATCH"))
        .and(path("/api/apps/v1/messages/m%2F1"))
        .and(body_partial_json(json!({ "content": "edited" })))
        .respond_with(ok())
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages/m1/reactions"))
        .and(body_partial_json(json!({ "emoji": ":+1:" })))
        .respond_with(ok())
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/apps/v1/messages/m1/reactions"))
        .and(query_param("emoji", ":+1:"))
        .respond_with(ok())
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/dms"))
        .and(body_partial_json(json!({ "target_user_ids": ["u1"] })))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({ "data": { "id": "dm" }, "txid": "1" })),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages/m1/components"))
        .and(body_partial_json(json!({ "flags": IS_COMPONENTS_V2, "components": [{ "type": 10, "content": "<plain>*hi*</plain>" }] })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "id": "m1" })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/surfaces"))
        .and(body_partial_json(json!({ "kind": "ephemeral", "user_id": "u1", "channel_id": "c1", "flags": 0, "components": [] })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "id": "s1" })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .and(query_param("channel_id", "c1"))
        .and(query_param("offset", "-1"))
        .and(header("authorization", "Bearer old"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!([])))
        .expect(1)
        .mount(&server)
        .await;

    let app = ZooApp::new(server.uri(), old()).unwrap();
    app.update_message("m/1", "edited").await.unwrap();
    app.add_reaction("m1", ":+1:").await.unwrap();
    app.remove_reaction("m1", ":+1:").await.unwrap();
    assert_eq!(app.open_dm("u1").await.unwrap().id, "dm");
    let text =
        zoo_app_sdk::components::Component::TextDisplay(zoo_app_sdk::components::TextDisplay {
            id: None,
            content: zoo_app_sdk::plain("*hi*"),
        });
    app.set_components("m1", &Document::new(IS_COMPONENTS_V2, vec![text]))
        .await
        .unwrap();
    let surface = Surface {
        kind: SurfaceKind::Ephemeral,
        user_id: "u1".into(),
        channel_id: Some("c1".into()),
        trigger_id: Some("secret-trigger".into()),
        document: Document::default(),
    };
    assert!(!format!("{surface:?}").contains("secret-trigger"));
    app.publish(&surface).await.unwrap();
    let shape = app
        .shape(
            Shape::ChannelUsers,
            &[("channel_id", "c1"), ("offset", "-1")],
        )
        .await
        .unwrap();
    assert_eq!(shape.status(), 200);
    server.verify().await;
}

#[tokio::test]
async fn responds_to_a_response_path_without_the_bearer_token() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/app-responses/zoo_response_abc123"))
        .respond_with(|request: &Request| {
            assert!(!request.headers.contains_key("authorization"));
            ResponseTemplate::new(200).set_body_json(json!({ "id": "r1" }))
        })
        .expect(1)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), old()).unwrap();
    let document = Document::default();
    let value = app
        .respond("/api/app-responses/zoo_response_abc123", &document)
        .await
        .unwrap();
    assert_eq!(value["id"], "r1");
    for bad in [
        "/api/apps/v1/messages",
        "/api/app-responses/",
        "/api/app-responses/a/../b",
        "https://evil.example/api/app-responses/x",
    ] {
        assert!(
            matches!(app.respond(bad, &document).await, Err(Error::Invalid(_))),
            "{bad}"
        );
    }
    server.verify().await;
}

#[tokio::test]
async fn rejects_invalid_paths_and_base_urls() {
    let app = ZooApp::new("https://zoo.example", old()).unwrap();
    for bad in ["auth", "//evil.example/x"] {
        let result: Result<Value, _> = app.request(zoo_app_sdk::Method::GET, bad, None).await;
        assert!(matches!(result, Err(Error::Invalid(_))));
    }
    assert!(ZooApp::new("ftp://zoo.example", old()).is_err());
    assert!(ZooApp::new("https://zoo.example?x=1", old()).is_err());
}

#[test]
fn debug_output_masks_secrets() {
    let credentials = Credentials::new("access-secret", "refresh-secret");
    let debug = format!("{credentials:?}");
    assert!(!debug.contains("access-secret") && !debug.contains("refresh-secret"));
    let app = ZooApp::new("https://zoo.example", credentials).unwrap();
    assert!(!format!("{app:?}").contains("secret"));
}
