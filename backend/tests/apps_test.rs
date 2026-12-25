#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use citadel_apps::test_support::delivery as delivery_test;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;
async fn req(
    app: &Router,
    method: &str,
    path: &str,
    actor: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut r = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if actor.starts_with("zoo_at_") || actor.starts_with("zoo_mcp_at_") {
        r = r.header("authorization", format!("Bearer {actor}"));
    } else {
        r = r.header("x-dev-user", actor);
    }
    let response = app
        .clone()
        .oneshot(r.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}
#[tokio::test]
async fn app_approval_auth_channel_events_and_revocation() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = Uuid::new_v4().to_string();
    let stranger = Uuid::new_v4().to_string();
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    for actor in [&owner, &stranger, &admin.to_string()] {
        let status=req(&app,"POST","/api/users",actor,json!({"id":actor,"user_name":format!("appstest_{}",Uuid::new_v4().simple()),"display_name":"App tester"})).await.0;
        assert!(status == StatusCode::OK || (actor == admin && status == StatusCode::CONFLICT));
    }
    let manifest = json!({"scopes":["messages:read","messages:write","dm:write","ui:write"],"events":["message.created"],"transport":"websocket","dm_enabled":true,"redirect_uris":["https://example.com/callback"]});
    let (status, created) = req(
        &app,
        "POST",
        "/api/apps",
        &owner,
        json!({"name":"Echo","description":"Echo app","manifest":manifest}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let id = created["id"].as_str().unwrap();
    let bot = created["bot_user_id"].as_str().unwrap();
    let action = |a: &str| format!("/api/apps/{id}/actions/{a}");
    assert_eq!(
        req(&app, "POST", &action("token"), &owner, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(&app, "POST", &action("submit"), &owner, Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        req(&app, "POST", &action("install"), &owner, Value::Null)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &action("install"),
            admin,
            json!({"revision":1})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(&app, "POST", &action("token"), &stranger, Value::Null)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    let (status, token) = req(&app, "POST", &action("token"), &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let access = token["access_token"].as_str().unwrap();
    let channel = Uuid::new_v4().to_string();
    assert_eq!(req(&app,"POST","/api/channels",&owner,json!({"id":channel,"channel_name":format!("appstest_{}",Uuid::new_v4().simple()),"is_private":true})).await.0,StatusCode::OK);
    let message = Uuid::new_v4().to_string();
    let body = json!({"id":message,"channel_id":channel,"content":"hello"});
    assert_eq!(
        req(&app, "POST", "/api/apps/v1/messages", access, body.clone())
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/channels/{channel}"),
            &stranger,
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/channels/{channel}"),
            &owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    let (status, posted) = req(&app, "POST", "/api/apps/v1/messages", access, body.clone()).await;
    assert_eq!(status, StatusCode::OK, "{posted}");
    assert_eq!(posted["data"]["user_id"], bot);
    assert_eq!(
        req(&app, "POST", "/api/apps/v1/messages", access, body)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "POST",
            "/api/messages",
            &owner,
            json!({"channel_id":channel,"content":"human event"})
        )
        .await
        .0,
        StatusCode::OK
    );
    let mut database = db.clone();
    let mut tx = database.transaction().await?;
    let installs = crate::test_db::query(
        &mut tx,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1",
        &[id],
    )
    .await?;
    let installation = installs[0]["id"].as_str().unwrap();
    drop(tx);
    let event = delivery_test::claim(&db, installation).await?.unwrap();
    assert_eq!(event["event"]["type"], "message.created");
    assert_eq!(event["event"]["actor_id"], owner);
    let (status, users) = req(&app, "GET", "/api/users", &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!users.as_array().unwrap().iter().any(|u| u["id"] == bot));
    assert_eq!(
        req(
            &app,
            "POST",
            "/api/dms",
            &owner,
            json!({"target_user_ids":[bot]})
        )
        .await
        .0,
        StatusCode::OK
    );
    // A refresh token is single-use, and rotation revokes its access token.
    let (status, rotated) = req(
        &app,
        "POST",
        "/api/apps/oauth/token",
        &owner,
        json!({"grant_type":"refresh_token","refresh_token":token["refresh_token"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rotated}");
    assert_eq!(
        req(&app, "GET", "/api/apps/v1/auth", access, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        req(
            &app,
            "POST",
            "/api/apps/oauth/token",
            &owner,
            json!({"grant_type":"refresh_token","refresh_token":token["refresh_token"]})
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        req(&app, "POST", &action("disable"), &owner, Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "GET",
            "/api/apps/v1/auth",
            rotated["access_token"].as_str().unwrap(),
            Value::Null
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    Ok(())
}

async fn fixture() -> anyhow::Result<(AppState, Router, String, String, String, String, String)> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // The lock tests hold one connection while concurrent requests and the observer need their own, so the
    // environment's DB_MAX_POOL_SIZE must not decide whether they can run.
    let pool = backend::db::configured_max_pool_size().max(8);
    let state = AppState::new(
        backend::db::init_db_with_pool(&config.database_url, pool).await?,
        config,
    );
    let router = create_router(state.clone());
    let owner = Uuid::new_v4().to_string();
    let stranger = Uuid::new_v4().to_string();
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    for actor in [&owner, &stranger, &admin.to_string()] {
        let status=req(&router,"POST","/api/users",actor,json!({"id":actor,"user_name":format!("appfix_{}",Uuid::new_v4().simple()),"display_name":"Developer"})).await.0;
        assert!(status == StatusCode::OK || actor == admin && status == StatusCode::CONFLICT);
    }
    let manifest = json!({"scopes":["messages:read","messages:write","ui:write","commands:read"],"events":["message.created","app.mentioned","app.uninstalled","command.invoked","action.invoked","view.submitted","shortcut.invoked","home.opened"],"transport":"websocket","event_url":"https://callbacks.example.test/private-path","commands":["echo"],"message_shortcuts":["inspect"],"redirect_uris":["https://example.com/callback"]});
    let (status, app) = req(
        &router,
        "POST",
        "/api/apps",
        &owner,
        json!({"name":"Fixture","manifest":manifest}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{app}");
    let id = app["id"].as_str().unwrap().to_owned();
    assert_eq!(
        req(
            &router,
            "POST",
            &format!("/api/apps/{id}/actions/submit"),
            &owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &router,
            "POST",
            &format!("/api/apps/{id}/actions/install"),
            admin,
            json!({"revision":999})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        req(
            &router,
            "POST",
            &format!("/api/apps/{id}/actions/install"),
            admin,
            json!({"revision":1})
        )
        .await
        .0,
        StatusCode::OK
    );
    let (status, token) = req(
        &router,
        "POST",
        &format!("/api/apps/{id}/actions/token"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let channel = Uuid::new_v4().to_string();
    assert_eq!(req(&router,"POST","/api/channels",&owner,json!({"id":channel,"channel_name":format!("appfix_{}",Uuid::new_v4().simple()),"is_private":true})).await.0,StatusCode::OK);
    assert_eq!(
        req(
            &router,
            "POST",
            &format!("/api/apps/{id}/channels/{channel}"),
            &owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    Ok((
        state,
        router,
        owner,
        stranger,
        id,
        token["access_token"].as_str().unwrap().to_owned(),
        channel,
    ))
}
#[tokio::test]
async fn mcp_oauth_posts_as_the_user_and_enforces_audience_and_grant() -> anyhow::Result<()> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let (state, public, owner, stranger, _, bot, channel) = fixture().await?;
    let private = backend::apps::api::mcp_router(state.clone());
    let (status, metadata) = req(
        &private,
        "GET",
        "/.well-known/oauth-protected-resource/mcp",
        "",
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let resource = metadata["resource"].as_str().unwrap();
    assert_eq!(resource, "https://api.zli.chat/mcp");
    let (_, server) = req(
        &private,
        "GET",
        "/.well-known/oauth-authorization-server",
        "",
        Value::Null,
    )
    .await;
    assert_eq!(server["code_challenge_methods_supported"], json!(["S256"]));
    let registration = "/mcp/oauth/register";
    let client_name = "Zoo 記録ツール <β>";
    let (status, reg) = req(
        &private,
        "POST",
        registration,
        "",
        json!({
            "redirect_uris": ["HTTP://127.0.0.1:4545/callback"],
            "client_name": format!(" {client_name} "),
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{reg}");
    assert_eq!(reg["client_name"], client_name);
    let client = reg["client_id"].as_str().unwrap();
    let verifier = "a".repeat(64);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let redirect = "http://127.0.0.1:4546/callback";
    let mut authorization = json!({
        "client_id": client, "redirect_uri": redirect, "response_type":"code", "resource":resource,
        "scope":"channels:read messages:read messages:write", "state":"client-state",
        "code_challenge_method":"S256","code_challenge":challenge,
    });
    let as_query = |value: &Value| -> String {
        let mut url = reqwest::Url::parse("https://example.invalid").unwrap();
        for (key, value) in value.as_object().unwrap() {
            url.query_pairs_mut()
                .append_pair(key, value.as_str().unwrap());
        }
        url.query().unwrap().to_owned()
    };
    let query = as_query(&authorization);
    let browser = private
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/mcp/oauth/authorize?{query}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await?;
    assert_eq!(browser.status(), StatusCode::SEE_OTHER);
    let consent_url = reqwest::Url::parse(browser.headers()["location"].to_str().unwrap())?;
    assert_eq!(
        consent_url.origin().ascii_serialization(),
        "https://zli.chat"
    );
    assert_eq!(consent_url.path(), "/apps-authorize");
    let mut invalid_scope = authorization.clone();
    invalid_scope["scope"] = json!("not-supported");
    let response = private
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/mcp/oauth/authorize?{}", as_query(&invalid_scope)))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    let callback = reqwest::Url::parse(response.headers()["location"].to_str()?)?;
    assert_eq!(callback.port(), Some(4546));
    let callback_params: std::collections::HashMap<_, _> = callback.query_pairs().collect();
    assert_eq!(callback_params["error"], "invalid_scope");
    assert_eq!(callback_params["state"], "client-state");
    let consent_path = "/api/mcp/oauth/consent";
    let (_, info) = req(
        &public,
        "GET",
        &format!("{consent_path}?{query}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(info["name"], "MCP");
    assert_eq!(info["self_reported_name"], client_name);
    assert_eq!(info["redirect_uri"], redirect);
    let mut invalid = authorization.clone();
    invalid["redirect_uri"] = json!("https://example.invalid/forged");
    invalid["approved"] = json!(true);
    invalid["scopes"] = json!(["messages:write"]);
    assert_eq!(
        req(&public, "POST", consent_path, &owner, invalid).await.0,
        StatusCode::BAD_REQUEST
    );
    authorization["scopes"] = json!(["channels:read", "messages:read", "messages:write"]);
    authorization["approved"] = json!(false);
    let (_, denied) = req(&public, "POST", consent_path, &owner, authorization.clone()).await;
    assert!(
        denied["redirect_uri"]
            .as_str()
            .unwrap()
            .contains("error=access_denied")
    );
    authorization["approved"] = json!(true);
    let (status, unconfirmed) =
        req(&public, "POST", consent_path, &owner, authorization.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(unconfirmed["error"], "invalid_scope");
    authorization["confirm_write"] = json!(true);
    let (status, unconfirmed) =
        req(&public, "POST", consent_path, &owner, authorization.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(unconfirmed["error"], "invalid_request");
    authorization["confirm_client_name"] = json!("Different client");
    assert_eq!(
        req(&public, "POST", consent_path, &owner, authorization.clone())
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    authorization["confirm_client_name"] = json!(info["self_reported_name"]);
    let exchange = |input: Value| {
        let private = private.clone();
        let form = as_query(&input);
        async move {
            let response = private
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/mcp/oauth/token")
                        .header("content-type", "application/x-www-form-urlencoded")
                        .body(Body::from(form))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            (
                status,
                serde_json::from_slice::<Value>(
                    &to_bytes(response.into_body(), 16_384).await.unwrap(),
                )
                .unwrap(),
            )
        }
    };
    let code_for = |result: Value| -> String {
        let url = reqwest::Url::parse(result["redirect_uri"].as_str().unwrap()).unwrap();
        assert_eq!(
            url.query_pairs()
                .find(|(name, _)| name == "state")
                .unwrap()
                .1,
            "client-state"
        );
        assert_eq!(
            url.query_pairs().find(|(name, _)| name == "iss").unwrap().1,
            "https://api.zli.chat"
        );
        url.query_pairs()
            .find(|(name, _)| name == "code")
            .unwrap()
            .1
            .into_owned()
    };
    let (status, callback) =
        req(&public, "POST", consent_path, &owner, authorization.clone()).await;
    assert_eq!(status, StatusCode::OK, "{callback}");
    let code = code_for(callback);
    let request = |code: &str| {
        json!({
            "grant_type":"authorization_code", "code":code, "client_id":client,
            "redirect_uri":redirect,"resource":resource,"code_verifier":verifier,
        })
    };
    let mut wrong = request(&code);
    wrong["redirect_uri"] = json!("http://127.0.0.1:4545/callback");
    assert_eq!(exchange(wrong).await.1["error"], "invalid_grant");
    let mut wrong = request(&code);
    wrong["redirect_uri"] = json!("HTTP://127.0.0.1:4546/callback");
    assert_eq!(exchange(wrong).await.1["error"], "invalid_grant");
    let mut wrong = request(&code);
    wrong["resource"] = json!("https://else.example/mcp");
    assert_eq!(exchange(wrong).await.1["error"], "invalid_target");
    let mut wrong = request(&code);
    wrong["code_verifier"] = json!("b".repeat(64));
    assert_eq!(exchange(wrong).await.1["error"], "invalid_grant");
    let (status, issued) = exchange(request(&code)).await;
    assert_eq!(status, StatusCode::OK, "{issued}");
    assert_eq!(exchange(request(&code)).await.1["error"], "invalid_grant");
    let token = issued["access_token"].as_str().unwrap();
    let refresh = issued["refresh_token"].as_str().unwrap();
    assert_eq!(issued["expires_in"], 900);

    let path = "/api/apps/v1/messages";
    let message =
        |id: &str| json!({"id":id,"channel_id":channel,"content":"Local attribution test"});
    let ordinary = Uuid::new_v4().to_string();
    let (status, result) = req(&public, "POST", path, &bot, message(&ordinary)).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert!(result["data"]["mcp_app_name"].is_null());
    let human = Uuid::new_v4().to_string();
    let (status, result) = req(&public, "POST", "/api/messages", &owner, message(&human)).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert!(result["data"]["mcp_app_name"].is_null());
    assert_eq!(
        req(&private, "POST", path, token, message(&human)).await.0,
        StatusCode::CONFLICT
    );
    let root = Uuid::new_v4().to_string();
    assert_eq!(
        req(&private, "POST", path, &bot, message(&root)).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        req(&public, "POST", path, token, message(&root)).await.0,
        StatusCode::UNAUTHORIZED
    );
    let mut spoofed = message(&root);
    spoofed["mcp_app_name"] = json!("Forged");
    assert_eq!(
        req(&private, "POST", path, token, spoofed).await.0,
        // An unreadable body is the JSON 400 of the App API (app_api_rejections), not axum's 422.
        StatusCode::BAD_REQUEST
    );
    let (status, result) = req(&private, "POST", path, token, message(&root)).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["data"]["mcp_app_name"], client_name);
    assert_eq!(result["data"]["user_id"], owner);
    let (_, peer_callback) = req(
        &public,
        "POST",
        consent_path,
        &stranger,
        authorization.clone(),
    )
    .await;
    let (_, peer) = exchange(request(&code_for(peer_callback))).await;
    let peer_token = peer["access_token"].as_str().unwrap();
    assert_eq!(
        req(
            &private,
            "POST",
            path,
            peer_token,
            message(&Uuid::new_v4().to_string())
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    let shape = |query: String| {
        let public = public.clone();
        let request = Request::builder()
            .uri(format!("/api/shapes/messages?channel_id={channel}&{query}"))
            .header("x-dev-user", &owner)
            .body(Body::empty())
            .unwrap();
        async move {
            let response = public.oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let header = |name| response.headers()[name].to_str().unwrap().to_owned();
            let (handle, offset) = (header("electric-handle"), header("electric-offset"));
            let data = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            let rows: Vec<Value> = serde_json::from_slice(&data).unwrap();
            (handle, offset, rows)
        }
    };
    let (handle, offset, history) = shape("offset=-1".into()).await;
    let input = |id: &str| history.iter().find(|row| row["value"]["id"] == id).unwrap();
    assert_eq!(input(&root)["value"]["mcp_app_name"], client_name);
    assert!(input(&ordinary)["value"]["mcp_app_name"].is_null());
    assert!(input(&human)["value"]["mcp_app_name"].is_null());

    let reply = Uuid::new_v4().to_string();
    let mut body = message(&reply);
    body["parent_id"] = json!(root);
    let (status, result) = req(&private, "POST", path, token, body).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["data"]["mcp_app_name"], client_name);
    assert_eq!(result["data"]["user_id"], owner);
    let (_, _, live) = shape(format!("handle={handle}&offset={offset}&live=true")).await;
    let row = live.iter().find(|row| row["value"]["id"] == reply).unwrap();
    assert_eq!(row["value"]["parent_id"], root);
    assert_eq!(row["value"]["mcp_app_name"], client_name);
    let public_channel = Uuid::new_v4().to_string();
    let (status, result) = req(&public, "POST", "/api/channels", &owner, json!({
        "id": public_channel, "channel_name": format!("mcprace_{}", Uuid::new_v4().simple()), "is_private": false,
    })).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    let mut db = state.db.clone();
    let mut exit = db.transaction().await?;
    let pid = crate::test_db::one(&mut exit,
        "DELETE FROM channel_user WHERE channel_id=$1 AND user_id=$2 RETURNING to_json(pg_backend_pid()::text)::text",
        &[&public_channel, &owner]).await?;
    let pending = req(
        &private,
        "POST",
        path,
        token,
        json!({
            "id": Uuid::new_v4(), "channel_id": public_channel, "content": "Concurrent membership removal",
        }),
    );
    tokio::pin!(pending);
    let mut observer = state.db.clone();
    tokio::select! {
        result = &mut pending => panic!("MCP posting should wait for membership removal: {result:?}"),
        result = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let mut observer = observer.transaction().await?;
                let result = crate::test_db::one(&mut observer,
                    "SELECT to_json(EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND $1::text::integer = ANY(pg_blocking_pids(pid))))::text",
                    &[pid.as_str().unwrap()]).await;
                drop(observer);
                match result {
                    Ok(value) if value == true => return Ok(()),
                    Ok(_) => tokio::time::sleep(std::time::Duration::from_millis(10)).await,
                    Err(error) => return Err(error),
                }
            }
        }) => result??,
    }
    exit.commit().await?;
    assert_eq!(pending.await.0, StatusCode::NOT_FOUND);
    toasty::sql::statement(
        "UPDATE mcp_oauth_grants g SET expires_at=now()+interval '60 seconds' FROM mcp_oauth_credentials t
         WHERE g.code_hash=t.grant_hash AND t.access_hash=$1",
    )
    .bind(backend::apps::hash(token))
    .exec(&mut db)
    .await?;
    let rotation = json!({"grant_type":"refresh_token","resource":resource,"client_id":client,"refresh_token":refresh,"scope":"messages:read"});
    let (status, next) = exchange(rotation.clone()).await;
    assert_eq!(status, StatusCode::OK, "{next}");
    assert!((1..=60).contains(&next["expires_in"].as_i64().unwrap()));
    let next_token = next["access_token"].as_str().unwrap();
    assert_eq!(
        req(&private, "GET", "/api/apps/v1/auth", token, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        req(&private, "POST", path, next_token, message(&root))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(exchange(rotation).await.1["error"], "invalid_grant");
    assert_eq!(
        req(
            &private,
            "GET",
            "/api/apps/v1/auth",
            next_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let mut db = state.db.clone();
    toasty::sql::statement(
        "UPDATE mcp_oauth_grants g SET rotations=4096 FROM mcp_oauth_credentials t
         WHERE g.code_hash=t.grant_hash AND t.access_hash=$1",
    )
    .bind(backend::apps::hash(peer_token))
    .exec(&mut db)
    .await?;
    let refresh_at_limit = json!({
        "grant_type": "refresh_token", "resource": resource, "client_id": client,
        "refresh_token": peer["refresh_token"],
    });
    assert_eq!(exchange(refresh_at_limit).await.1["error"], "invalid_grant");
    assert_eq!(
        req(
            &private,
            "GET",
            "/api/apps/v1/auth",
            peer_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    let form = as_query(&json!({"token":peer_token, "client_id":client}));
    let revoked = private
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/mcp/oauth/revoke")
                .header("content-type", "application/x-www-form-urlencoded")
                .body(Body::from(form))
                .unwrap(),
        )
        .await?;
    assert_eq!(revoked.status(), StatusCode::OK);
    assert_eq!(
        req(
            &private,
            "GET",
            "/api/apps/v1/auth",
            peer_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let registration_body =
        json!({"redirect_uris":[redirect], "grant_types":["authorization_code"]});
    let (status, code_only) = req(
        &private,
        "POST",
        registration,
        "",
        registration_body.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{code_only}");
    assert_eq!(code_only["grant_types"], json!(["authorization_code"]));
    assert_eq!(code_only["client_name"], "MCP");
    let unnamed = json!({
        "client_id": code_only["client_id"], "redirect_uri": redirect, "response_type": "code",
        "resource": resource, "scope": "messages:read", "code_challenge_method": "S256",
        "code_challenge": challenge,
    });
    let (_, info) = req(
        &public,
        "GET",
        &format!("{consent_path}?{}", as_query(&unnamed)),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(info["name"], "MCP");
    assert!(info["self_reported_name"].is_null());
    let mut code_only_authorization = authorization;
    code_only_authorization["client_id"] = code_only["client_id"].clone();
    code_only_authorization
        .as_object_mut()
        .unwrap()
        .remove("confirm_client_name");
    let (status, callback) = req(
        &public,
        "POST",
        consent_path,
        &owner,
        code_only_authorization,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{callback}");
    let mut code_only_exchange = request(&code_for(callback));
    code_only_exchange["client_id"] = code_only["client_id"].clone();
    let (status, tokens) = exchange(code_only_exchange).await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    assert!(tokens.get("refresh_token").is_none());
    let (status, result) = req(
        &private,
        "POST",
        path,
        tokens["access_token"].as_str().unwrap(),
        message(&Uuid::new_v4().to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["data"]["mcp_app_name"], "MCP");
    assert_eq!(result["data"]["user_id"], owner);
    let mut tx = db.transaction().await?;
    let usage = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('used',used)::text FROM mcp_oauth_registration_capacity WHERE singleton",
        &[],
    ).await?["used"].as_i64().unwrap();
    toasty::sql::statement(
        "UPDATE mcp_oauth_registration_capacity SET used=100000 WHERE singleton",
    )
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    let rejected = req(&private, "POST", registration, "", registration_body).await;
    toasty::sql::statement("UPDATE mcp_oauth_registration_capacity SET used=$1 WHERE singleton")
        .bind(i32::try_from(usage)?)
        .exec(&mut db)
        .await?;
    assert_eq!(rejected.0, StatusCode::SERVICE_UNAVAILABLE);
    Ok(())
}

#[tokio::test]
async fn oauth_pkce_replay_and_user_consent() -> anyhow::Result<()> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let (_state, app, owner, stranger, id, _access, channel) = fixture().await?;
    let (status, public) = req(
        &app,
        "GET",
        &format!("/api/apps/{id}"),
        &stranger,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(public["manifest"].get("event_url").is_none());
    let (_, private) = req(&app, "GET", &format!("/api/apps/{id}"), &owner, Value::Null).await;
    assert_eq!(
        private["manifest"]["event_url"],
        "https://callbacks.example.test/private-path"
    );

    let verifier = "a".repeat(64);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let authorize = json!({"app_id":id,"redirect_uri":"https://example.com/callback","code_challenge":challenge,"scopes":["messages:write"],"state":"opaque-state"});
    let mut invalid = authorize.clone();
    invalid["redirect_uri"] = json!("https://attacker.example/callback");
    assert_eq!(
        req(&app, "POST", "/api/apps/oauth/authorize", &owner, invalid)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let (status, grant) = req(&app, "POST", "/api/apps/oauth/authorize", &owner, authorize).await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let url = reqwest::Url::parse(grant["redirect_uri"].as_str().unwrap())?;
    let code = url
        .query_pairs()
        .find(|(k, _)| k == "code")
        .unwrap()
        .1
        .into_owned();
    let exchange = json!({"grant_type":"authorization_code","code":code,"redirect_uri":"https://example.com/callback","code_verifier":verifier});
    let mut invalid = exchange.clone();
    invalid["code_verifier"] = json!("b".repeat(64));
    assert_eq!(
        req(&app, "POST", "/api/apps/oauth/token", &stranger, invalid)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let (status, tokens) = req(
        &app,
        "POST",
        "/api/apps/oauth/token",
        &stranger,
        exchange.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    assert_eq!(
        req(&app, "POST", "/api/apps/oauth/token", &stranger, exchange)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let access = tokens["access_token"].as_str().unwrap();
    let (status, message) = req(
        &app,
        "POST",
        "/api/apps/v1/messages",
        access,
        json!({"channel_id":channel,"content":"delegated"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{message}");
    assert_eq!(message["data"]["user_id"], owner);
    assert_eq!(
        req(
            &app,
            "POST",
            "/api/apps/v1/surfaces",
            access,
            json!({"kind":"home","user_id":owner,"blocks":[]})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            "DELETE",
            &format!("/api/apps/{id}/authorization"),
            &owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(&app, "GET", "/api/apps/v1/auth", access, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    Ok(())
}
#[tokio::test]
async fn private_ui_trigger_binding_and_transactional_events() -> anyhow::Result<()> {
    let (state, app, owner, stranger, id, access, channel) = fixture().await?;
    let (status, invocation) = req(
        &app,
        "POST",
        "/api/apps/commands/echo",
        &owner,
        json!({"channel_id":channel,"text":"hello"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{invocation}");
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let row = crate::test_db::one(
        &mut tx,
        "SELECT payload::jsonb::text FROM app_deliveries WHERE event_id=$1",
        &[invocation["event_id"].as_str().unwrap()],
    )
    .await?;
    drop(tx);
    let publish = json!({"kind":"modal","user_id":owner,"channel_id":channel,"trigger_id":row["data"]["trigger_id"],"blocks":[{"type":"input","action_id":"answer","label":"Answer","required":true}]});
    let mut wrong = publish.clone();
    wrong["channel_id"] = Value::Null;
    assert_eq!(
        req(&app, "POST", "/api/apps/v1/surfaces", &access, wrong)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let (status, surface) = req(
        &app,
        "POST",
        "/api/apps/v1/surfaces",
        &access,
        publish.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{surface}");
    assert_eq!(
        req(&app, "POST", "/api/apps/v1/surfaces", &access, publish)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let (status, private) = req(&app, "GET", "/api/app-surfaces", &stranger, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        !private
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["id"] == surface["id"])
    );
    let submit = json!({"kind":"submit","surface_id":surface["id"],"channel_id":channel,"values":{"answer":"yes"}});
    let mut missing = submit.clone();
    missing["values"] = json!({});
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/invoke"),
            &owner,
            missing
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/invoke"),
            &owner,
            submit.clone()
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/invoke"),
            &owner,
            submit
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    // Async response tokens can create only one private response for the original user/channel.
    let path = row["data"]["response_path"].as_str().unwrap();
    let response = json!([{"type":"text","text":"Only you"}]);
    assert_eq!(
        req(&app, "POST", path, &stranger, response.clone()).await.0,
        StatusCode::OK
    );
    assert_eq!(
        req(&app, "POST", path, &stranger, response).await.0,
        StatusCode::NOT_FOUND
    );
    let (status, post) = req(
        &app,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":channel,"content":"interactive message"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{post}");
    let message_id = post["data"]["id"].as_str().unwrap();
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/v1/messages/{message_id}/blocks"),
            &access,
            json!([{"type":"button","action_id":"inspect","label":"Inspect"}])
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(req(&app,"POST",&format!("/api/apps/{id}/invoke"),&owner,json!({"kind":"action","channel_id":channel,"message_id":message_id,"action_id":"inspect"})).await.0,StatusCode::OK);
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/invoke"),
            &owner,
            json!({"kind":"shortcut","channel_id":channel,"message_id":message_id,"name":"inspect"})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/invoke"),
            &stranger,
            json!({"kind":"shortcut","channel_id":channel,"message_id":message_id,"name":"inspect"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    // Every interaction row keeps the scope invoke required (command: commands:read, home/action/submit/options:
    // ui:write, message shortcut: messages:read). An approval that drops it stops the row, even when an admin resends
    // it; restoring the scope lets it through again. Rows an older backend wrote without the scope get the same rule.
    let (status, home) = req(
        &app,
        "POST",
        &format!("/api/apps/{id}/invoke"),
        &owner,
        json!({"kind":"home"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{home}");
    let rows = sql(&state,"SELECT json_build_object('id',d.id,'event',d.event_id,'type',d.event_type,'scope',d.required_scope,'installation',d.installation_id)::text FROM app_deliveries d JOIN app_installations i ON i.id=d.installation_id WHERE i.app_id=$1 AND d.event_type IN('command.invoked','shortcut.invoked','action.invoked','view.submitted','options.requested','home.opened')",&[&id]).await?;
    let mut seen: Vec<&str> = rows.iter().map(|r| r["type"].as_str().unwrap()).collect();
    seen.sort();
    assert_eq!(
        seen,
        [
            "action.invoked",
            "command.invoked",
            "home.opened",
            "shortcut.invoked",
            "view.submitted"
        ]
    );
    for row in &rows {
        let event = row["event"].as_str().unwrap();
        let installation = row["installation"].as_str().unwrap();
        let scope = match row["type"].as_str().unwrap() {
            "command.invoked" => "commands:read",
            "shortcut.invoked" => "messages:read",
            _ => "ui:write",
        };
        assert_eq!(row["scope"], scope, "{row}");
        assert_eq!(delivery_allowed(&state, event).await?, true, "{row}");
        for legacy in [false, true] {
            if legacy {
                sql(&state,"UPDATE app_deliveries SET required_scope=NULL WHERE event_id=$1 RETURNING '{}'::text",&[event]).await?;
            }
            sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb - $2)::text WHERE id=$1 RETURNING '{}'::text",&[installation,scope]).await?;
            let (status, retried) = req(
                &app,
                "POST",
                &format!(
                    "/api/apps/{id}/deliveries/{}/retry",
                    row["id"].as_str().unwrap()
                ),
                &owner,
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{retried}");
            assert_eq!(
                delivery_allowed(&state, event).await?,
                false,
                "{row} {legacy}"
            );
            sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb || jsonb_build_array($2::text))::text WHERE id=$1 RETURNING '{}'::text",&[installation,scope]).await?;
            assert_eq!(
                delivery_allowed(&state, event).await?,
                true,
                "{row} {legacy}"
            );
        }
    }
    // An older backend wrote message shortcuts with only data.message_id (no data.message): they still need
    // messages:read. Its global shortcuts (message_id null) need no scope.
    let shortcut = rows
        .iter()
        .find(|r| r["type"] == "shortcut.invoked")
        .unwrap();
    let (event, installation) = (
        shortcut["event"].as_str().unwrap(),
        shortcut["installation"].as_str().unwrap(),
    );
    sql(&state,"UPDATE app_deliveries SET required_scope=NULL,payload=(payload::jsonb #- '{data,message}')::text WHERE event_id=$1 AND payload::jsonb #>> '{data,message_id}' IS NOT NULL RETURNING '{}'::text",&[event]).await?;
    sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb - 'messages:read')::text WHERE id=$1 RETURNING '{}'::text",&[installation]).await?;
    assert_eq!(delivery_allowed(&state, event).await?, false);
    sql(&state,"UPDATE app_deliveries SET payload=jsonb_set(payload::jsonb,'{data,message_id}','null')::text WHERE event_id=$1 RETURNING '{}'::text",&[event]).await?;
    assert_eq!(delivery_allowed(&state, event).await?, true);
    sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb || '[\"messages:read\"]'::jsonb)::text WHERE id=$1 RETURNING '{}'::text",&[installation]).await?;
    // A home.opened queued for a channel is not delivered once the channel turns encrypted (encrypted channels are
    // private; checked in a transaction that is rolled back, so the channel stays as it was for the rest of the test).
    let (status, home) = req(
        &app,
        "POST",
        &format!("/api/apps/{id}/invoke"),
        &owner,
        json!({"kind":"home","channel_id":channel}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{home}");
    let home_event = home["event_id"].as_str().unwrap();
    assert_eq!(delivery_allowed(&state, home_event).await?, true);
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let check = "SELECT json_build_object('allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE d.event_id=$1";
    crate::test_db::one(
        &mut tx,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING '{}'::text",
        &[&channel],
    )
    .await?;
    let private = crate::test_db::one(&mut tx, check, &[home_event]).await?;
    // The bot stays in the channel through the conversion, which needs an E2EE grant.
    crate::test_db::one(&mut tx,"INSERT INTO e2ee_bot_grants(channel_id,bot_user_id,granted_by) SELECT $2,bot_user_id,$3 FROM apps WHERE id=$1 RETURNING '{}'::text",&[&id,&channel,&owner]).await?;
    crate::test_db::one(
        &mut tx,
        "UPDATE channels SET encrypted=true WHERE id=$1 RETURNING '{}'::text",
        &[&channel],
    )
    .await?;
    let encrypted = crate::test_db::one(&mut tx, check, &[home_event]).await?;
    drop(tx);
    assert_eq!(private["allowed"], true);
    assert_eq!(encrypted["allowed"], false);
    assert_eq!(delivery_allowed(&state, home_event).await?, true);
    let rolled_back = Uuid::new_v4().to_string();
    let mut tx = db.transaction().await?;
    toasty::sql::statement(
        "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$2,$3,'rolled back')",
    )
    .bind(rolled_back.as_str())
    .bind(owner.as_str())
    .bind(channel.as_str())
    .exec(&mut tx)
    .await?;
    tx.rollback().await?;
    let mut tx = db.transaction().await?;
    let v=crate::test_db::one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM app_deliveries WHERE payload::jsonb->'data'->>'id'=$1",&[&rolled_back]).await?;
    assert_eq!(v["count"], 0);
    Ok(())
}
#[tokio::test]
async fn websocket_delivery_ack_and_single_use_ticket() -> anyhow::Result<()> {
    use futures_util::{SinkExt, StreamExt};
    let (state, app, owner, _stranger, id, access, channel) = fixture().await?;
    assert_eq!(
        req(
            &app,
            "POST",
            "/api/messages",
            &owner,
            json!({"channel_id":channel,"content":"socket message"})
        )
        .await
        .0,
        StatusCode::OK
    );
    let (status, ticket) = req(
        &app,
        "POST",
        "/api/apps/v1/socket-ticket",
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{ticket}");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let url = format!(
        "ws://{address}/api/apps/v1/socket?ticket={}",
        ticket["ticket"].as_str().unwrap()
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await?;
    assert!(tokio_tungstenite::connect_async(&url).await.is_err());
    let hello = ws.next().await.unwrap()?;
    assert_eq!(
        serde_json::from_str::<Value>(hello.to_text()?)?["type"],
        "hello"
    );
    let message = tokio::time::timeout(std::time::Duration::from_secs(5), ws.next())
        .await?
        .unwrap()?;
    let event: Value = serde_json::from_str(message.to_text()?)?;
    assert_eq!(event["event"]["data"]["content"], "socket message");
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({"ack":event["delivery_id"],"ack_token":event["ack_token"]})
            .to_string()
            .into(),
    ))
    .await?;
    tokio::time::timeout(std::time::Duration::from_secs(2),async{
 loop{let mut db=state.db.clone();let mut tx=db.transaction().await.unwrap();let v=crate::test_db::one(&mut tx,"SELECT json_build_object('acked',acked_at IS NOT NULL)::text FROM app_deliveries WHERE id=$1",&[event["delivery_id"].as_str().unwrap()]).await.unwrap();if v["acked"]==true{break;}tokio::time::sleep(std::time::Duration::from_millis(20)).await;}
 }).await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    crate::test_db::one(
        &mut tx,
        "UPDATE apps SET status='disabled' WHERE id=$1 RETURNING '{}'::text",
        &[&id],
    )
    .await?;
    tx.commit().await?;
    let message = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
        .await?
        .unwrap()?;
    let terminal: Value = serde_json::from_str(message.to_text()?)?;
    assert_eq!(terminal["event"]["type"], "app.uninstalled");
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({"ack":terminal["delivery_id"],"ack_token":terminal["ack_token"]})
            .to_string()
            .into(),
    ))
    .await?;
    server.abort();
    Ok(())
}

#[tokio::test]
async fn reapproval_invalidates_old_codes_tokens_and_queued_events() -> anyhow::Result<()> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let (state, app, owner, _stranger, id, access, channel) = fixture().await?;
    let verifier = "c".repeat(64);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let(status,grant)=req(&app,"POST","/api/apps/oauth/authorize",&owner,json!({"app_id":id,"redirect_uri":"https://example.com/callback","code_challenge":challenge,"scopes":["messages:write"],"state":"revision-test"})).await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let url = reqwest::Url::parse(grant["redirect_uri"].as_str().unwrap())?;
    let code = url
        .query_pairs()
        .find(|(key, _)| key == "code")
        .unwrap()
        .1
        .into_owned();
    assert_eq!(
        req(
            &app,
            "POST",
            "/api/messages",
            &owner,
            json!({"channel_id":channel,"content":"old authorization"})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "PATCH",
            &format!("/api/apps/{id}"),
            &owner,
            json!({"name":"Restricted app","manifest":{"scopes":[],"events":[]}})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/actions/submit"),
            &owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("/api/apps/{id}/actions/install"),
            backend::auth::DEFAULT_DEV_USER_ID,
            json!({"revision":2})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(&app, "GET", "/api/apps/v1/auth", &access, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(req(&app,"POST","/api/apps/oauth/token",&owner,json!({"grant_type":"authorization_code","code":code,"redirect_uri":"https://example.com/callback","code_verifier":verifier})).await.0,StatusCode::UNAUTHORIZED);
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let row = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1",
        &[&id],
    )
    .await?;
    drop(tx);
    assert!(
        delivery_test::claim(&state.db, row["id"].as_str().unwrap())
            .await?
            .is_none()
    );
    Ok(())
}

#[tokio::test]
async fn command_suggestions_only_include_available_approved_installations() -> anyhow::Result<()> {
    let (state, app, owner, stranger, id, _access, channel) = fixture().await?;
    let path = format!("/api/apps/commands?channel_id={channel}");
    let expected = json!([{"app_id":id,"app_name":"Fixture","name":"echo"}]);
    // Workspace-wide commands of apps installed by other tests may also appear for members.
    let fixture_commands = |rows: Value| {
        Value::Array(
            rows.as_array()
                .unwrap()
                .iter()
                .filter(|row| row["app_id"] == id.as_str())
                .cloned()
                .collect(),
        )
    };
    let (status, rows) = req(&app, "GET", &path, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{rows}");
    assert_eq!(fixture_commands(rows), expected);
    assert_eq!(
        req(&app, "GET", &path, &stranger, Value::Null).await.1,
        json!([])
    );
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let bot = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('id',bot_user_id)::text FROM apps WHERE id=$1",
        &[&id],
    )
    .await?;
    drop(tx);
    assert_eq!(
        req(&app, "GET", &path, bot["id"].as_str().unwrap(), Value::Null)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            "GET",
            &format!("/api/apps/commands?channel_id={}", Uuid::new_v4()),
            &owner,
            Value::Null
        )
        .await
        .1,
        json!([])
    );
    // Editing the draft manifest must not change the approved command registry.
    for (sql, available) in [
        (
            "UPDATE apps SET manifest=jsonb_set(manifest::jsonb,'{commands}','[\"draft_only\"]'::jsonb)::text WHERE id=$1 RETURNING '{}'::text",
            true,
        ),
        (
            "UPDATE app_installations SET active=false WHERE app_id=$1 RETURNING '{}'::text",
            false,
        ),
        (
            "UPDATE app_installations SET active=true,scopes='[]' WHERE app_id=$1 RETURNING '{}'::text",
            false,
        ),
        (
            "UPDATE app_installations SET scopes='[\"commands:read\"]' WHERE app_id=$1 RETURNING '{}'::text",
            true,
        ),
        (
            "UPDATE apps SET status='disabled' WHERE id=$1 RETURNING '{}'::text",
            false,
        ),
        (
            "UPDATE apps SET status='installed' WHERE id=$1 RETURNING '{}'::text",
            true,
        ),
        (
            "DELETE FROM channel_user WHERE channel_id=(SELECT channel_id FROM channel_user WHERE user_id=(SELECT bot_user_id FROM apps WHERE id=$1) LIMIT 1) AND user_id=(SELECT bot_user_id FROM apps WHERE id=$1) RETURNING '{}'::text",
            false,
        ),
    ] {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        crate::test_db::one(&mut tx, sql, &[&id]).await?;
        tx.commit().await?;
        let (status, rows) = req(&app, "GET", &path, &owner, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{rows}");
        assert_eq!(
            fixture_commands(rows),
            if available {
                expected.clone()
            } else {
                json!([])
            },
            "{sql}"
        );
    }
    Ok(())
}

/// Creates, submits and approves an app. Returns (app id, installation id, bot user name).
async fn approved_app(
    router: &Router,
    state: &AppState,
    owner: &str,
    name: &str,
    manifest: Value,
) -> anyhow::Result<(String, String, String)> {
    let (status, app) = req(
        router,
        "POST",
        "/api/apps",
        owner,
        json!({"name":name,"manifest":manifest}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{app}");
    let id = app["id"].as_str().unwrap().to_owned();
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    for (action, actor, body) in [
        ("submit", owner, Value::Null),
        ("install", admin, json!({"revision":1})),
    ] {
        let (status, v) = req(
            router,
            "POST",
            &format!("/api/apps/{id}/actions/{action}"),
            actor,
            body,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{action}: {v}");
    }
    let row = sql(
        state,
        "SELECT json_build_object('installation',i.id,'bot',u.user_name)::text FROM app_installations i JOIN apps a ON a.id=i.app_id JOIN users u ON u.id=a.bot_user_id WHERE a.id=$1",
        &[&id],
    )
    .await?;
    Ok((
        id,
        row[0]["installation"].as_str().unwrap().to_owned(),
        row[0]["bot"].as_str().unwrap().to_owned(),
    ))
}

async fn sql(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<Vec<Value>> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = crate::test_db::query(&mut tx, statement, params).await?;
    tx.commit().await?;
    Ok(rows)
}

/// The backend PID of a test transaction (to find the requests that wait on its locks).
async fn backend_pid(tx: &mut toasty::Transaction<'_>) -> anyhow::Result<String> {
    let rows = crate::test_db::query(
        tx,
        "SELECT json_build_object('pid',pg_backend_pid()::text)::text",
        &[],
    )
    .await?;
    Ok(rows[0]["pid"].as_str().unwrap().to_owned())
}

/// How many sessions running `pattern` (LIKE) wait, directly or behind another waiter, on a lock held by
/// `holder`. Waits of other tests running at the same time are not counted.
async fn lock_waiters(state: &AppState, holder: &str, pattern: &str) -> anyhow::Result<i64> {
    let rows = sql(
        state,
        "WITH RECURSIVE w(pid) AS (SELECT pid FROM pg_stat_activity WHERE $1::text::integer = ANY(pg_blocking_pids(pid)) UNION SELECT a.pid FROM pg_stat_activity a JOIN w ON w.pid = ANY(pg_blocking_pids(a.pid))) SELECT json_build_object('n',count(*))::text FROM pg_stat_activity a JOIN w USING(pid) WHERE a.wait_event_type='Lock' AND a.query LIKE $2",
        &[holder, pattern],
    )
    .await?;
    Ok(rows[0]["n"].as_i64().unwrap_or(0))
}

async fn delivery_allowed(state: &AppState, event: &str) -> anyhow::Result<Value> {
    let rows = sql(
        state,
        "SELECT json_build_object('allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE event_id=$1",
        &[event],
    )
    .await?;
    Ok(rows[0]["allowed"].clone())
}

/// `messages:read.addressed` with `command_availability: "workspace"`
/// (docs/apps.md「参加していないチャンネルでのコマンド」).
#[tokio::test]
async fn workspace_commands_and_mentions_reach_apps_outside_their_channels() -> anyhow::Result<()> {
    let (state, router, owner, stranger, _fixture_app, _access, _fixture_channel) =
        fixture().await?;
    let tag = Uuid::new_v4().simple().to_string();
    let command = format!("remind{}", &tag[..8]);
    let joined_command = format!("joined{}", &tag[..8]);
    let base = json!({"scopes":["messages:read","messages:write","ui:write","commands:read","messages:read.addressed"],"events":["app.mentioned","command.invoked","shortcut.invoked","action.invoked","view.submitted"],"transport":"websocket","commands":[command],"message_shortcuts":["remind_me"]});
    // workspace availability needs the addressed scope.
    let mut invalid = base.clone();
    invalid["scopes"] = json!(["messages:read", "commands:read"]);
    invalid["command_availability"] = json!("workspace");
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps",
        &owner,
        json!({"name":"Invalid","manifest":invalid}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    let mut workspace_manifest = base.clone();
    workspace_manifest["command_availability"] = json!("workspace");
    let (workspace, installation, bot_name) =
        approved_app(&router, &state, &owner, "Workspace bot", workspace_manifest).await?;
    // Same scopes with the default availability: commands stay limited to channels with the bot.
    let mut joined_manifest = base.clone();
    joined_manifest["commands"] = json!([joined_command]);
    let (_joined, joined_installation, _joined_bot) =
        approved_app(&router, &state, &owner, "Joined bot", joined_manifest).await?;
    // The default is not stored, so older backends (deny_unknown_fields) can still read it.
    let stored = sql(
        &state,
        "SELECT json_build_object('joined',(SELECT manifest::jsonb ? 'command_availability' FROM app_installations WHERE id=$1),'workspace',(SELECT manifest::jsonb->>'command_availability' FROM app_installations WHERE id=$2))::text",
        &[&joined_installation, &installation],
    )
    .await?;
    assert_eq!(stored[0], json!({"joined":false,"workspace":"workspace"}));

    let mut channels = Vec::new();
    // Encrypted channels are always private (channels_encrypted_private).
    for private in [false, true, true, false] {
        let id = Uuid::new_v4().to_string();
        let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":id,"channel_name":format!("addr_{}",Uuid::new_v4().simple()),"is_private":private})).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        channels.push(id);
    }
    let [public, private, encrypted, archived] = <[String; 4]>::try_from(channels).unwrap();
    sql(
        &state,
        "UPDATE channels SET encrypted=true WHERE id=$1 RETURNING '{}'::text",
        &[&encrypted],
    )
    .await?;
    sql(
        &state,
        "UPDATE channels SET archive_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&archived],
    )
    .await?;
    let (status, dm) = req(
        &router,
        "POST",
        "/api/dms",
        &owner,
        json!({"target_user_ids":[stranger]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{dm}");
    let dm = dm["data"]["id"].as_str().unwrap().to_owned();
    let guest = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/users",&guest,json!({"id":guest,"user_name":format!("guest_{}",Uuid::new_v4().simple()),"display_name":"Guest"})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "UPDATE users SET is_guest=true WHERE id=$1 RETURNING '{}'::text",
        &[&guest],
    )
    .await?;

    // A guest who belongs to a second public channel.
    let guest_public = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":guest_public,"channel_name":format!("addr_{}",Uuid::new_v4().simple()),"is_private":false})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) RETURNING '{}'::text",
        &[&guest, &guest_public],
    )
    .await?;

    let listed = |rows: &Value, name: &str| {
        rows.as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["name"] == name))
    };
    for (channel, actor, expected) in [
        (&public, &owner, true),
        // Public channels are visible to people who have not joined (except guests).
        (&public, &stranger, true),
        (&public, &guest, false),
        // Guests only in the public channels they belong to.
        (&guest_public, &guest, true),
        // Private channels need the bot, even for members (docs/apps.md: the bot must be invited).
        (&private, &owner, false),
        (&private, &stranger, false),
        (&encrypted, &owner, false),
        (&archived, &owner, false),
        (&dm, &owner, false),
    ] {
        let (status, rows) = req(
            &router,
            "GET",
            &format!("/api/apps/commands?channel_id={channel}"),
            actor,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{rows}");
        assert_eq!(
            listed(&rows, &command),
            expected,
            "{channel} {actor} {rows}"
        );
        assert!(!listed(&rows, &joined_command), "{rows}");
    }

    // A command where the bot has not joined; the event carries the actor and the client context.
    let run = |name: &str| format!("/api/apps/commands/{name}");
    let (status, v) = req(
        &router,
        "POST",
        &run(&command),
        &owner,
        json!({"channel_id":public,"text":"x","client_timezone":"../etc/passwd"}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    let (status, invoked) = req(&router,"POST",&run(&command),&owner,json!({"channel_id":public,"text":"tomorrow 9:00","client_timezone":"Asia/Tokyo","client_locale":"ja"})).await;
    assert_eq!(status, StatusCode::OK, "{invoked}");
    let (status, v) = req(
        &router,
        "POST",
        &run(&joined_command),
        &owner,
        json!({"channel_id":public,"text":"x"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    for (channel, actor) in [
        (&encrypted, &owner),
        (&archived, &owner),
        (&dm, &owner),
        (&private, &owner),
        (&private, &stranger),
        (&public, &guest),
    ] {
        let (status, v) = req(
            &router,
            "POST",
            &format!("/api/apps/{workspace}/invoke"),
            actor,
            json!({"kind":"command","name":command,"channel_id":channel,"values":{"text":"x"}}),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{channel} {actor} {v}");
    }
    let event_id = invoked["event_id"].as_str().unwrap().to_owned();
    let row = sql(&state,"SELECT json_build_object('payload',payload::jsonb,'actor',actor_id,'allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE event_id=$1",&[&event_id]).await?;
    assert_eq!(row[0]["actor"], owner.as_str());
    assert_eq!(row[0]["allowed"], true);
    let data = &row[0]["payload"]["data"];
    assert_eq!(data["actor"], json!({"id":owner,"is_admin":false}));
    assert_eq!(data["client_timezone"], "Asia/Tokyo");
    assert_eq!(data["client_locale"], "ja");
    // The event names the channel it ran in, so an App can match `#name` without joining.
    let named = sql(
        &state,
        "SELECT json_build_object('name',channel_name)::text FROM channels WHERE id=$1",
        &[&public],
    )
    .await
    .unwrap();
    assert_eq!(data["channel_name"], named[0]["name"]);
    // The bot is not a member, yet the queued event is claimable.
    let claimed = delivery_test::claim(&state.db, &installation)
        .await?
        .expect("the addressed command is delivered");
    assert_eq!(claimed["event"]["id"], event_id.as_str());

    // Message shortcut: id, channel, author, time and link, without the body.
    let message = Uuid::new_v4().to_string();
    let (status, v) = req(
        &router,
        "POST",
        "/api/messages",
        &owner,
        json!({"id":message,"channel_id":public,"content":"secret plans"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, shortcut) = req(
        &router,
        "POST",
        &format!("/api/apps/{workspace}/invoke"),
        &stranger,
        json!({"kind":"shortcut","name":"remind_me","channel_id":public,"message_id":message}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{shortcut}");
    let shortcut_event = shortcut["event_id"].as_str().unwrap().to_owned();
    let row = sql(&state,"SELECT json_build_object('data',payload::jsonb->'data')::text FROM app_deliveries WHERE event_id=$1",&[&shortcut_event]).await?;
    let target = &row[0]["data"]["message"];
    assert_eq!(target["id"], message.as_str());
    assert_eq!(target["channel_id"], public.as_str());
    assert_eq!(target["user_id"], owner.as_str());
    assert!(target["created_at"].is_string(), "{target}");
    assert_eq!(
        target["link"],
        format!("/channels/{public}?message={message}")
    );
    assert!(!row[0].to_string().contains("secret plans"), "{row:?}");
    assert_eq!(row[0]["data"]["actor"]["id"], stranger.as_str());
    assert!(row[0]["data"]["client_timezone"].is_null());

    // The claim re-checks the actor: a stranger who became a guest no longer sees the channel.
    assert_eq!(delivery_allowed(&state, &shortcut_event).await?, true);
    sql(
        &state,
        "UPDATE users SET is_guest=true WHERE id=$1 RETURNING '{}'::text",
        &[&stranger],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &shortcut_event).await?, false);
    sql(
        &state,
        "UPDATE users SET is_guest=false WHERE id=$1 RETURNING '{}'::text",
        &[&stranger],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &shortcut_event).await?, true);
    // A message shortcut carries the target message (author, time, link), so it needs messages:read at
    // delivery too: an approval that drops the scope stops the queued event, even if it is resent.
    let row = sql(&state,"SELECT json_build_object('scope',required_scope)::text FROM app_deliveries WHERE event_id=$1",&[&shortcut_event]).await?;
    assert_eq!(row[0]["scope"], "messages:read");
    sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb - 'messages:read')::text WHERE id=$1 RETURNING '{}'::text",&[&installation]).await?;
    assert_eq!(delivery_allowed(&state, &shortcut_event).await?, false);
    sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb || '[\"messages:read\"]'::jsonb)::text WHERE id=$1 RETURNING '{}'::text",&[&installation]).await?;
    assert_eq!(delivery_allowed(&state, &shortcut_event).await?, true);
    // ...or an approval without the scope.
    let (status, later) = req(
        &router,
        "POST",
        &run(&command),
        &owner,
        json!({"channel_id":public,"text":"x"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{later}");
    let later = later["event_id"].as_str().unwrap().to_owned();
    assert_eq!(delivery_allowed(&state, &later).await?, true);
    sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb - 'messages:read.addressed')::text WHERE id=$1 RETURNING '{}'::text",&[&installation]).await?;
    assert_eq!(delivery_allowed(&state, &later).await?, false);
    sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb || '[\"messages:read.addressed\"]'::jsonb)::text WHERE id=$1 RETURNING '{}'::text",&[&installation]).await?;
    assert_eq!(delivery_allowed(&state, &later).await?, true);
    // ...or without commands:read, even though the workspace availability and the addressed scope stay.
    let row = sql(&state,"SELECT json_build_object('scope',required_scope)::text FROM app_deliveries WHERE event_id=$1",&[&later]).await?;
    assert_eq!(row[0]["scope"], "commands:read");
    sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb - 'commands:read')::text WHERE id=$1 RETURNING '{}'::text",&[&installation]).await?;
    assert_eq!(delivery_allowed(&state, &later).await?, false);
    sql(&state,"UPDATE app_installations SET scopes=(scopes::jsonb || '[\"commands:read\"]'::jsonb)::text WHERE id=$1 RETURNING '{}'::text",&[&installation]).await?;
    assert_eq!(delivery_allowed(&state, &later).await?, true);
    // Rows written without an actor (by an older backend) keep the old rule: the bot must be a member.
    sql(
        &state,
        "UPDATE app_deliveries SET actor_id=NULL WHERE event_id=$1 RETURNING '{}'::text",
        &[&later],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &later).await?, false);

    // A command queued in the public channel, before the channel turns private (checked below).
    let (status, queued) = req(
        &router,
        "POST",
        &run(&command),
        &owner,
        json!({"channel_id":public,"text":"x"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{queued}");
    let queued = queued["event_id"].as_str().unwrap().to_owned();
    assert_eq!(delivery_allowed(&state, &queued).await?, true);

    // Mentions reach the app in public channels it has not joined, not in private ones.
    for channel in [&public, &private] {
        let (status, v) = req(
            &router,
            "POST",
            "/api/messages",
            &owner,
            json!({"channel_id":channel,"content":format!("hi @{bot_name} there")}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
    }
    let mentions = "SELECT json_build_object('channel',channel_id,'actor',actor_id,'allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE installation_id=$1 AND event_type='app.mentioned'";
    assert_eq!(
        sql(&state, mentions, &[&installation]).await?,
        vec![json!({"channel":public,"actor":owner,"allowed":true})]
    );
    // Queued mentions and commands stop being deliverable once the channel turns private.
    sql(
        &state,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    assert_eq!(
        sql(&state, mentions, &[&installation]).await?,
        vec![json!({"channel":public,"actor":owner,"allowed":false})]
    );
    assert_eq!(delivery_allowed(&state, &queued).await?, false);

    // Inviting the bot to the private channel makes the commands work there (the joined rule).
    let bot_id = sql(
        &state,
        "SELECT to_json(bot_user_id)::text FROM apps WHERE id=$1",
        &[&workspace],
    )
    .await?[0]
        .as_str()
        .unwrap()
        .to_owned();
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) RETURNING '{}'::text",
        &[&bot_id, &private],
    )
    .await?;
    let (status, rows) = req(
        &router,
        "GET",
        &format!("/api/apps/commands?channel_id={private}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rows}");
    assert!(listed(&rows, &command), "{rows}");
    let (status, joined) = req(
        &router,
        "POST",
        &run(&command),
        &owner,
        json!({"channel_id":private,"text":"x"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{joined}");
    let joined = joined["event_id"].as_str().unwrap().to_owned();
    assert_eq!(delivery_allowed(&state, &joined).await?, true);
    // Members only: someone outside the private channel still cannot use it.
    let (status, v) = req(
        &router,
        "POST",
        &run(&command),
        &stranger,
        json!({"channel_id":private,"text":"x"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    // Once the bot leaves, the queued command is no longer deliverable.
    sql(
        &state,
        "DELETE FROM channel_user WHERE user_id=$1 AND channel_id=$2 RETURNING '{}'::text",
        &[&bot_id, &private],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &joined).await?, false);
    // Workspace-wide commands show up in every test's channels; take this one away again.
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/{workspace}/actions/disable"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    Ok(())
}

/// Apps without `messages:read.addressed` keep the membership rule for mentions and commands.
#[tokio::test]
async fn apps_without_the_addressed_scope_still_need_the_bot_in_the_channel() -> anyhow::Result<()>
{
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let command = format!("plain{}", &Uuid::new_v4().simple().to_string()[..8]);
    let (_app, installation, bot_name) = approved_app(&router,&state,&owner,"Plain bot",json!({"scopes":["messages:read","commands:read"],"events":["app.mentioned","command.invoked"],"transport":"websocket","commands":[command]})).await?;
    let public = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":public,"channel_name":format!("plain_{}",Uuid::new_v4().simple()),"is_private":false})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, v) = req(
        &router,
        "POST",
        "/api/messages",
        &owner,
        json!({"channel_id":public,"content":format!("@{bot_name} hello")}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let rows = sql(&state,"SELECT json_build_object('n',count(*))::text FROM app_deliveries WHERE installation_id=$1 AND event_type='app.mentioned'",&[&installation]).await?;
    assert_eq!(rows[0]["n"], 0);
    let (status, rows) = req(
        &router,
        "GET",
        &format!("/api/apps/commands?channel_id={public}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rows}");
    assert!(
        !rows
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["name"] == command.as_str()),
        "{rows}"
    );
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/commands/{command}"),
        &owner,
        json!({"channel_id":public}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    Ok(())
}

/// The workspace switch for posts to unjoined channels is global. The test that turns it off holds the write
/// side while it is off; tests that post to unjoined channels hold the read side, so they never see it off.
static UNJOINED_SWITCH: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

/// Marks an event as delivered (and acknowledged) to its installation, as a socket claim would.
async fn delivered(state: &AppState, installation: &str, event: &str) -> anyhow::Result<()> {
    let rows = sql(
        state,
        "UPDATE app_deliveries SET first_delivered_at=COALESCE(first_delivered_at,now()),acked_at=now() WHERE installation_id=$1 AND event_id=$2 RETURNING '{}'::text",
        &[installation, event],
    )
    .await?;
    assert_eq!(rows.len(), 1, "{event}");
    Ok(())
}

fn code(v: &Value) -> &str {
    v["code"].as_str().unwrap_or_default()
}

/// `messages:write.unjoined`: posts, edits and components in public channels the bot has not joined,
/// on the strength of an event context or a post grant (docs/apps.md「参加していないチャンネルへの投稿」).
#[tokio::test]
async fn unjoined_posts_follow_the_event_context_and_post_grants() -> anyhow::Result<()> {
    // Another test turns the switch off while it holds the write guard; the posts here expect it on.
    let posting = UNJOINED_SWITCH.read().await;
    let (state, router, owner, stranger, fixture_app, _fixture_access, _fixture_channel) =
        fixture().await?;
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    let tag = Uuid::new_v4().simple().to_string();
    let command = format!("unjoined{}", &tag[..8]);
    let manifest = json!({"scopes":["messages:read","messages:write","messages:write.unjoined","messages:read.addressed","ui:write","commands:read","dm:write"],"events":["app.mentioned","command.invoked","action.invoked","view.submitted","shortcut.invoked"],"transport":"websocket","dm_enabled":true,"commands":[command],"command_availability":"workspace","redirect_uris":["https://example.com/callback"]});
    // messages:write.unjoined needs messages:write.
    let mut invalid = manifest.clone();
    invalid["scopes"] = json!(["messages:write.unjoined"]);
    invalid["events"] = json!([]);
    invalid["commands"] = json!([]);
    invalid
        .as_object_mut()
        .unwrap()
        .remove("command_availability");
    invalid["dm_enabled"] = json!(false);
    invalid.as_object_mut().unwrap().remove("redirect_uris");
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps",
        &owner,
        json!({"name":"Invalid","manifest":invalid}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    let (app_id, installation, bot_name) =
        approved_app(&router, &state, &owner, "Unjoined bot", manifest.clone()).await?;
    let (status, token) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/token"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let access = token["access_token"].as_str().unwrap().to_owned();
    let bot = sql(
        &state,
        "SELECT json_build_object('id',bot_user_id)::text FROM apps WHERE id=$1",
        &[&app_id],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let mut channels = Vec::new();
    for private in [false, false, true, false, false, false] {
        let id = Uuid::new_v4().to_string();
        let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":id,"channel_name":format!("unj_{}",Uuid::new_v4().simple()),"is_private":private})).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        channels.push(id);
    }
    let [public, other, private, managed, archived, encrypted] =
        <[String; 6]>::try_from(channels).unwrap();
    sql(
        &state,
        "UPDATE channels SET posting_policy='managers' WHERE id=$1 RETURNING '{}'::text",
        &[&managed],
    )
    .await?;
    let run = |actor: String, channel: String| {
        let router = router.clone();
        let command = command.clone();
        async move {
            let (status, v) = req(
                &router,
                "POST",
                &format!("/api/apps/commands/{command}"),
                &actor,
                json!({"channel_id":channel,"text":"x"}),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{v}");
            v["event_id"].as_str().unwrap().to_owned()
        }
    };
    let post = |context: Value, channel: String| {
        let router = router.clone();
        let access = access.clone();
        async move {
            req(
                &router,
                "POST",
                "/api/apps/v1/messages",
                &access,
                json!({"channel_id":channel,"content":"reply","context":context}),
            )
            .await
        }
    };

    // An event context works only after delivery, in its own channel.
    let event = run(owner.clone(), public.clone()).await;
    let (status, v) = post(json!({"event_id":event}), public.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(code(&v), "APP_CONTEXT_EXPIRED");
    // The socket claim records the first delivery.
    let claimed = delivery_test::claim(&state.db, &installation)
        .await?
        .expect("the command is delivered");
    assert_eq!(claimed["event"]["id"], event.as_str());
    let (status, posted) = post(json!({"event_id":event}), public.clone()).await;
    assert_eq!(status, StatusCode::OK, "{posted}");
    assert_eq!(posted["data"]["user_id"], bot.as_str());
    let first = posted["data"]["id"].as_str().unwrap().to_owned();
    // No context, someone else's channel, or an unknown event: the channel stays hidden.
    for (context, channel) in [
        (Value::Null, public.clone()),
        (json!({"event_id":event}), other.clone()),
        (
            json!({"event_id":Uuid::new_v4().to_string()}),
            public.clone(),
        ),
        (
            json!({"grant_id":Uuid::new_v4().to_string()}),
            public.clone(),
        ),
    ] {
        let (status, v) = post(context.clone(), channel).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{context} {v}");
    }
    let (status, v) = post(json!({"event_id":event,"grant_id":event}), public.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    let (status, v) = post(json!({}), public.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    // A user token cannot use the scope: a context in a channel the person has not joined is 403 (in a
    // channel the person has joined, the token posts as the person as before and ignores the context).
    {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        use sha2::{Digest, Sha256};
        let verifier = "c".repeat(64);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let (status, granted) = req(&router,"POST","/api/apps/oauth/authorize",&stranger,json!({"app_id":app_id,"redirect_uri":"https://example.com/callback","code_challenge":challenge,"scopes":["messages:write","messages:write.unjoined"],"state":"s"})).await;
        assert_eq!(status, StatusCode::OK, "{granted}");
        let url = reqwest::Url::parse(granted["redirect_uri"].as_str().unwrap())?;
        let code = url
            .query_pairs()
            .find(|(k, _)| k == "code")
            .unwrap()
            .1
            .into_owned();
        let (status, tokens) = req(&router,"POST","/api/apps/oauth/token",&stranger,json!({"grant_type":"authorization_code","code":code,"redirect_uri":"https://example.com/callback","code_verifier":verifier})).await;
        assert_eq!(status, StatusCode::OK, "{tokens}");
        let user_token = tokens["access_token"].as_str().unwrap();
        // Post grants belong to the installation: a user token can neither list nor revoke them.
        for (method, path) in [
            ("GET", "/api/apps/v1/post-grants".to_owned()),
            (
                "DELETE",
                format!("/api/apps/v1/post-grants/{}", Uuid::new_v4()),
            ),
        ] {
            let (status, v) = req(&router, method, &path, user_token, Value::Null).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {v}");
        }
        let fresh = run(owner.clone(), other.clone()).await;
        delivered(&state, &installation, &fresh).await?;
        let (status, v) = req(
            &router,
            "POST",
            "/api/apps/v1/messages",
            user_token,
            json!({"channel_id":other,"content":"as the person","context":{"event_id":fresh}}),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
        let (status, v) = req(
            &router,
            "POST",
            "/api/apps/v1/messages",
            user_token,
            json!({"channel_id":other,"content":"as the person"}),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    }
    // Editing the bot's own post needs the same context and counts as a write.
    let (status, v) = req(
        &router,
        "PATCH",
        &format!("/api/apps/v1/messages/{first}"),
        &access,
        json!({"content":"edited"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let (status, v) = req(
        &router,
        "PATCH",
        &format!("/api/apps/v1/messages/{first}"),
        &access,
        json!({"content":"edited","context":{"event_id":event}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!(v["data"]["content"], "edited");
    let (status, v) = req(&router,"POST",&format!("/api/apps/v1/messages/{first}/components"),&access,json!({"components":[{"type":1,"components":[{"type":2,"style":1,"label":"Done","custom_id":"done"}]}],"context":{"event_id":event}})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    // Three writes per event.
    let (status, v) = post(json!({"event_id":event}), public.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(code(&v), "APP_CONTEXT_LIMIT");
    // The audit log names the person, the context and the channel.
    let audit = sql(&state,"SELECT json_build_object('actor',actor_id,'action',action)::text FROM app_audit_log WHERE app_id=$1 AND action LIKE 'unjoined.%' ORDER BY created_at",&[&app_id]).await?;
    assert_eq!(
        audit,
        vec![
            json!({"actor":owner,"action":format!("unjoined.posted event:{event} channel:{public}")}),
            json!({"actor":owner,"action":format!("unjoined.edited event:{event} channel:{public}")}),
            json!({"actor":owner,"action":format!("unjoined.components event:{event} channel:{public}")}),
        ]
    );

    // Concurrent writes with one context never exceed the limit.
    let event = run(owner.clone(), public.clone()).await;
    delivered(&state, &installation, &event).await?;
    let results = futures_util::future::join_all(
        (0..6).map(|_| post(json!({"event_id":event}), public.clone())),
    )
    .await;
    let ok = results
        .iter()
        .filter(|(status, _)| *status == StatusCode::OK)
        .count();
    assert_eq!(ok, 3, "{results:?}");
    assert!(
        results
            .iter()
            .all(|(status, v)| *status == StatusCode::OK || code(v) == "APP_CONTEXT_LIMIT"),
        "{results:?}"
    );

    // The context expires 15 minutes after the first delivery.
    let event = run(owner.clone(), public.clone()).await;
    delivered(&state, &installation, &event).await?;
    sql(&state,"UPDATE app_deliveries SET first_delivered_at=now()-interval '16 minutes' WHERE event_id=$1 RETURNING '{}'::text",&[&event]).await?;
    let (status, v) = post(json!({"event_id":event}), public.clone()).await;
    assert_eq!(code(&v), "APP_CONTEXT_EXPIRED", "{status} {v}");

    // Posting restrictions apply to the person behind the context, not to the bot.
    for (actor, expected) in [(&stranger, Some("POSTING_RESTRICTED")), (&owner, None)] {
        let event = run(actor.clone(), managed.clone()).await;
        delivered(&state, &installation, &event).await?;
        let (status, v) = post(json!({"event_id":event}), managed.clone()).await;
        match expected {
            Some(expected) => assert_eq!(code(&v), expected, "{status} {v}"),
            None => assert_eq!(status, StatusCode::OK, "{v}"),
        }
    }
    // Private channels (v1), archived and encrypted channels refuse even with a valid context.
    // Commands in a private channel the bot has not joined do not reach the app (PR2), and an event from
    // before the channel turned private cannot be used once it is private.
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/commands/{command}"),
        &owner,
        json!({"channel_id":private,"text":"x"}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let set_private = |value: bool| {
        let state = state.clone();
        let private = private.clone();
        async move {
            sql(
                &state,
                "UPDATE channels SET is_private=$2::boolean WHERE id=$1 RETURNING '{}'::text",
                &[&private, if value { "true" } else { "false" }],
            )
            .await
        }
    };
    set_private(false).await?;
    let event = run(owner.clone(), private.clone()).await;
    delivered(&state, &installation, &event).await?;
    let (status, earlier) = post(json!({"event_id":event}), private.clone()).await;
    assert_eq!(status, StatusCode::OK, "{earlier}");
    set_private(true).await?;
    let (status, v) = post(json!({"event_id":event}), private.clone()).await;
    assert_eq!(code(&v), "UNJOINED_CHANNEL_UNSUPPORTED", "{status} {v}");
    // Editing the post made while the channel was public gives the same reason (not a 404).
    let (status, v) = req(
        &router,
        "PATCH",
        &format!(
            "/api/apps/v1/messages/{}",
            earlier["data"]["id"].as_str().unwrap()
        ),
        &access,
        json!({"content":"edited","context":{"event_id":event}}),
    )
    .await;
    assert_eq!(code(&v), "UNJOINED_CHANNEL_UNSUPPORTED", "{status} {v}");
    let event = run(owner.clone(), archived.clone()).await;
    delivered(&state, &installation, &event).await?;
    sql(
        &state,
        "UPDATE channels SET archive_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&archived],
    )
    .await?;
    let (status, v) = post(json!({"event_id":event}), archived.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    let event = run(owner.clone(), encrypted.clone()).await;
    delivered(&state, &installation, &event).await?;
    let (status, grant) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let encrypted_grant = grant["id"].as_str().unwrap().to_owned();
    let retried = Uuid::new_v4().to_string();
    let with_id = json!({"id":retried,"channel_id":encrypted,"content":"before","context":{"grant_id":encrypted_grant}});
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        with_id.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "UPDATE channels SET is_private=true,encrypted=true WHERE id=$1 RETURNING '{}'::text",
        &[&encrypted],
    )
    .await?;
    for context in [
        json!({"event_id":event}),
        json!({"grant_id":encrypted_grant}),
    ] {
        let (status, v) = post(context.clone(), encrypted.clone()).await;
        assert_eq!(code(&v), "E2EE_APPS_FORBIDDEN", "{context} {status} {v}");
    }
    // A retry with the same post ID does not hand back the stored message once the channel is encrypted,
    // and editing that post gives the same reason.
    let (status, v) = req(&router, "POST", "/api/apps/v1/messages", &access, with_id).await;
    assert_eq!(code(&v), "E2EE_APPS_FORBIDDEN", "{status} {v}");
    let (status, v) = req(
        &router,
        "PATCH",
        &format!("/api/apps/v1/messages/{retried}"),
        &access,
        json!({"content":"after","context":{"grant_id":encrypted_grant}}),
    )
    .await;
    assert_eq!(code(&v), "E2EE_APPS_FORBIDDEN", "{status} {v}");

    // A guest's context holds while the guest is a member of the channel.
    let guest = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/users",&guest,json!({"id":guest,"user_name":format!("guest_{}",Uuid::new_v4().simple()),"display_name":"Guest"})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "UPDATE users SET is_guest=true WHERE id=$1 RETURNING '{}'::text",
        &[&guest],
    )
    .await?;
    sql(&state,"INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP) RETURNING '{}'::text",&[&guest,&other]).await?;
    let event = run(guest.clone(), other.clone()).await;
    delivered(&state, &installation, &event).await?;
    let (status, v) = post(json!({"event_id":event}), other.clone()).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "DELETE FROM channel_user WHERE user_id=$1 AND channel_id=$2 RETURNING '{}'::text",
        &[&guest, &other],
    )
    .await?;
    let (status, v) = post(json!({"event_id":event}), other.clone()).await;
    assert_eq!(code(&v), "APP_CONTEXT_USER_FORBIDDEN", "{status} {v}");
    // A deactivated person's event context stops working too.
    let event = run(stranger.clone(), public.clone()).await;
    delivered(&state, &installation, &event).await?;
    sql(
        &state,
        "UPDATE users SET is_deactivated=true WHERE id=$1 RETURNING '{}'::text",
        &[&stranger],
    )
    .await?;
    let (status, v) = post(json!({"event_id":event}), public.clone()).await;
    sql(
        &state,
        "UPDATE users SET is_deactivated=false WHERE id=$1 RETURNING '{}'::text",
        &[&stranger],
    )
    .await?;
    assert_eq!(code(&v), "APP_CONTEXT_USER_FORBIDDEN", "{status} {v}");

    // Post grants: one per event, reusable, checked on every use, revocable.
    let event = run(stranger.clone(), public.clone()).await;
    delivered(&state, &installation, &event).await?;
    let (status, grant) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    assert_eq!(grant["channel_id"], public.as_str());
    assert_eq!(grant["granted_by"], stranger.as_str());
    let grant_id = grant["id"].as_str().unwrap().to_owned();
    let (status, again) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["id"], grant_id.as_str());
    for _ in 0..4 {
        let (status, v) = post(json!({"grant_id":grant_id}), public.clone()).await;
        assert_eq!(status, StatusCode::OK, "{v}");
    }
    let (status, v) = post(json!({"grant_id":grant_id}), other.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let (status, page) = req(
        &router,
        "GET",
        "/api/apps/v1/post-grants?limit=200",
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert!(
        page["grants"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["id"] == grant_id.as_str()),
        "{page}"
    );
    sql(
        &state,
        "UPDATE users SET is_deactivated=true WHERE id=$1 RETURNING '{}'::text",
        &[&stranger],
    )
    .await?;
    let (status, v) = post(json!({"grant_id":grant_id}), public.clone()).await;
    assert_eq!(code(&v), "APP_CONTEXT_USER_FORBIDDEN", "{status} {v}");
    sql(
        &state,
        "UPDATE users SET is_deactivated=false WHERE id=$1 RETURNING '{}'::text",
        &[&stranger],
    )
    .await?;
    // A mention cannot create a grant (only the person's own operations can).
    let (status, v) = req(
        &router,
        "POST",
        "/api/messages",
        &owner,
        json!({"channel_id":public,"content":format!("@{bot_name} hi")}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let mention = sql(&state,"SELECT json_build_object('id',event_id)::text FROM app_deliveries WHERE installation_id=$1 AND event_type='app.mentioned' ORDER BY created_at DESC LIMIT 1",&[&installation]).await?[0]["id"].as_str().unwrap().to_owned();
    delivered(&state, &installation, &mention).await?;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":mention}),
    )
    .await;
    assert_eq!(code(&v), "APP_CONTEXT_INVALID", "{status} {v}");
    // ...but it can answer the mention.
    let (status, v) = post(json!({"event_id":mention}), public.clone()).await;
    assert_eq!(status, StatusCode::OK, "{v}");

    // The administrator's switch stops every app; deleting the bot's own posts still works.
    let switch = |actor: String, enabled: bool| {
        let router = router.clone();
        async move {
            req(
                &router,
                "PATCH",
                "/api/workspace/app-settings",
                &actor,
                json!({"unjoined_posts_enabled":enabled}),
            )
            .await
        }
    };
    assert_eq!(switch(owner.clone(), false).await.0, StatusCode::FORBIDDEN);
    let since = sql(
        &state,
        "SELECT json_build_object('t',clock_timestamp())::text",
        &[],
    )
    .await?[0]["t"]
        .as_str()
        .unwrap()
        .to_owned();
    // Other tests post to unjoined channels in parallel; keep them out while the switch is off.
    drop(posting);
    let switched_off = UNJOINED_SWITCH.write().await;
    let (status, v) = switch(admin.to_string(), false).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, v) = post(json!({"grant_id":grant_id}), public.clone()).await;
    let disabled = (status, code(&v).to_owned());
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/apps/v1/messages/{first}"),
        &access,
        Value::Null,
    )
    .await;
    let deleted = status;
    let restored = switch(admin.to_string(), true).await.0;
    drop(switched_off);
    let _posting = UNJOINED_SWITCH.read().await;
    assert_eq!(
        disabled,
        (StatusCode::FORBIDDEN, "UNJOINED_POSTS_DISABLED".to_owned())
    );
    assert_eq!(deleted, StatusCode::OK, "{v}");
    assert_eq!(restored, StatusCode::OK);
    let (status, v) = req(
        &router,
        "GET",
        "/api/workspace/app-settings",
        admin,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!(v, json!({"unjoined_posts_enabled":true}));
    // Each change (not a repeat of the current value) leaves who and when in workspace_audit_log.
    assert_eq!(switch(admin.to_string(), true).await.0, StatusCode::OK);
    let changes = sql(&state,"SELECT json_build_object('actor',actor_id,'action',action)::text FROM workspace_audit_log WHERE created_at>=$1::timestamptz ORDER BY created_at",&[&since]).await?;
    assert_eq!(
        changes,
        vec![
            json!({"actor":admin,"action":"app_settings.unjoined_posts enabled:false"}),
            json!({"actor":admin,"action":"app_settings.unjoined_posts enabled:true"}),
        ]
    );
    // Deleting a post in a channel the bot has not joined is audited with the deletion.
    let deleted_audit = sql(
        &state,
        "SELECT json_build_object('actor',actor_id)::text FROM app_audit_log WHERE app_id=$1 AND action=$2",
        &[&app_id, &format!("unjoined.deleted message:{first} channel:{public}")],
    )
    .await?;
    assert_eq!(deleted_audit, vec![json!({"actor":bot})]);

    // Revoked grants stop working.
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/apps/v1/post-grants/{grant_id}"),
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert!(v["revoked_at"].is_string(), "{v}");
    let revoked_at = v["revoked_at"].clone();
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/apps/v1/post-grants/{grant_id}"),
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!(v["revoked_at"], revoked_at);
    let revocations = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM app_audit_log WHERE app_id=$1 AND action=$2",
        &[
            &app_id,
            &format!("unjoined.grant_revoked grant:{grant_id} channel:{public}"),
        ],
    )
    .await?;
    assert_eq!(revocations[0]["n"], 1);
    let (status, v) = post(json!({"grant_id":grant_id}), public.clone()).await;
    assert_eq!(code(&v), "APP_GRANT_REVOKED", "{status} {v}");

    // silent: only in a DM between the bot and one person; no notification is created.
    let (status, dm) = req(
        &router,
        "POST",
        "/api/apps/v1/dms",
        &access,
        json!({"target_user_ids":[owner]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{dm}");
    let dm = dm["data"]["id"].as_str().unwrap().to_owned();
    let notified = |message: String| {
        let state = state.clone();
        async move {
            sql(&state,"SELECT json_build_object('n',count(*))::text FROM notifications WHERE message_id=$1",&[&message]).await.unwrap()[0]["n"].as_i64().unwrap()
        }
    };
    let (status, quiet) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":dm,"content":"saved","silent":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{quiet}");
    assert_eq!(
        notified(quiet["data"]["id"].as_str().unwrap().to_owned()).await,
        0
    );
    let (status, loud) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":dm,"content":"due"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{loud}");
    assert_eq!(
        notified(loud["data"]["id"].as_str().unwrap().to_owned()).await,
        1
    );
    let event = run(owner.clone(), public.clone()).await;
    delivered(&state, &installation, &event).await?;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":public,"content":"x","silent":true,"context":{"event_id":event}}),
    )
    .await;
    assert_eq!(code(&v), "SILENT_TARGET_UNSUPPORTED", "{status} {v}");
    // A DM between two bots has no person to spare a notification: silent is refused there too.
    let other_bot = sql(
        &state,
        "SELECT json_build_object('id',bot_user_id)::text FROM apps WHERE id=$1",
        &[&fixture_app],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let bots_dm = Uuid::new_v4().to_string();
    sql(&state,"INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm,created_at) VALUES($1,$2,$3,true,true,now()) RETURNING '{}'::text",&[&bots_dm,&format!("dm_{}",Uuid::new_v4().simple()),&bot]).await?;
    sql(&state,"INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$3,CURRENT_TIMESTAMP),($2,$3,CURRENT_TIMESTAMP) RETURNING '{}'::text",&[&bot,&other_bot,&bots_dm]).await?;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":bots_dm,"content":"x","silent":true}),
    )
    .await;
    assert_eq!(code(&v), "SILENT_TARGET_UNSUPPORTED", "{status} {v}");

    // Ephemeral replies where the bot has not joined: response_path, and surfaces with the event.
    let row = sql(&state,"SELECT json_build_object('path',payload::jsonb->'data'->>'response_path')::text FROM app_deliveries WHERE event_id=$1",&[&event]).await?;
    let path = row[0]["path"].as_str().unwrap().to_owned();
    let (status, v) = req(
        &router,
        "POST",
        &path,
        "",
        json!({"components":[{"type":10,"content":"Only you can see this"}]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, surfaces) = req(&router, "GET", "/api/app-surfaces", &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{surfaces}");
    assert!(
        surfaces
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == v["id"]),
        "{surfaces}"
    );
    let surface = |context: Value| {
        let router = router.clone();
        let access = access.clone();
        let owner = owner.clone();
        let public = public.clone();
        async move {
            req(&router,"POST","/api/apps/v1/surfaces",&access,json!({"kind":"ephemeral","user_id":owner,"channel_id":public,"components":[{"type":10,"content":"hi"}],"context":context})).await
        }
    };
    assert_eq!(surface(Value::Null).await.0, StatusCode::NOT_FOUND);
    let (status, v) = surface(json!({"event_id":event})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    // A modal in a channel the bot has not joined: the command's trigger_id ties it to the person and the channel.
    let event = run(owner.clone(), public.clone()).await;
    let row = sql(
        &state,
        "SELECT payload::jsonb::text FROM app_deliveries WHERE event_id=$1",
        &[&event],
    )
    .await?;
    let trigger = row[0]["data"]["trigger_id"].clone();
    let modal = |user: &str, channel: &str| json!({"kind":"modal","user_id":user,"channel_id":channel,"trigger_id":trigger,"blocks":[{"type":"input","action_id":"answer","label":"Answer","required":true}]});
    for (user, channel) in [(&stranger, &public), (&owner, &other)] {
        let (status, v) = req(
            &router,
            "POST",
            "/api/apps/v1/surfaces",
            &access,
            modal(user, channel),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{user} {channel} {v}");
    }
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/surfaces",
        &access,
        modal(&owner, &public),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    // The trigger is single-use.
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/surfaces",
        &access,
        modal(&owner, &public),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");

    // Approval: a re-approval that keeps the scope keeps grants but ends older event contexts; one that
    // drops the scope revokes grants; disabling revokes them too.
    let event = run(owner.clone(), public.clone()).await;
    delivered(&state, &installation, &event).await?;
    let (status, grant) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let kept = grant["id"].as_str().unwrap().to_owned();
    let reapprove = |manifest: Value, revision: i64| {
        let router = router.clone();
        let app_id = app_id.clone();
        let owner = owner.clone();
        async move {
            let (status, v) = req(
                &router,
                "PATCH",
                &format!("/api/apps/{app_id}"),
                &owner,
                json!({"name":"Unjoined bot","description":"","manifest":manifest}),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{v}");
            for (action, actor, body) in [
                ("submit", owner.as_str(), Value::Null),
                ("install", admin, json!({"revision":revision})),
            ] {
                let (status, v) = req(
                    &router,
                    "POST",
                    &format!("/api/apps/{app_id}/actions/{action}"),
                    actor,
                    body,
                )
                .await;
                assert_eq!(status, StatusCode::OK, "{action}: {v}");
            }
            let (status, token) = req(
                &router,
                "POST",
                &format!("/api/apps/{app_id}/actions/token"),
                &owner,
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{token}");
            token["access_token"].as_str().unwrap().to_owned()
        }
    };
    let mut wider = manifest.clone();
    wider["events"]
        .as_array_mut()
        .unwrap()
        .push(json!("message.created"));
    let access = reapprove(wider.clone(), 2).await;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":public,"content":"x","context":{"event_id":event}}),
    )
    .await;
    assert_eq!(code(&v), "APP_CONTEXT_EXPIRED", "{status} {v}");
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":public,"content":"x","context":{"grant_id":kept}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let mut narrower = wider.clone();
    narrower["scopes"]
        .as_array_mut()
        .unwrap()
        .retain(|s| s != "messages:write.unjoined");
    let access = reapprove(narrower, 3).await;
    let revoked = sql(&state,"SELECT json_build_object('n',count(*))::text FROM app_post_grants WHERE installation_id=$1 AND revoked_at IS NULL",&[&installation]).await?;
    assert_eq!(revoked[0]["n"], 0);
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":public,"content":"x","context":{"grant_id":kept}}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    // AppConsole: the audit history shows administrative actions only; posts have their own keyset list.
    let (status, history) = req(
        &router,
        "GET",
        &format!("/api/apps/{app_id}/records/audit"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{history}");
    let actions: Vec<&str> = history
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["action"].as_str().unwrap())
        .collect();
    assert!(!actions.is_empty(), "{history}");
    assert!(
        actions.iter().all(|a| !a.starts_with("unjoined.")),
        "{actions:?}"
    );
    let (status, posts) = req(
        &router,
        "GET",
        &format!("/api/apps/{app_id}/records/audit?category=posts"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{posts}");
    let posts = posts.as_array().unwrap().clone();
    assert!(posts.len() > 10, "{posts:?}");
    assert!(
        posts
            .iter()
            .all(|e| e["action"].as_str().unwrap().starts_with("unjoined.")),
        "{posts:?}"
    );
    let at = posts[1]["created_at"].as_str().unwrap();
    let before = posts[1]["id"].as_str().unwrap();
    let (status, rest) = req(
        &router,
        "GET",
        &format!(
            "/api/apps/{app_id}/records/audit?category=posts&before_at={}&before_id={before}",
            urlencoding(at)
        ),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rest}");
    assert_eq!(rest.as_array().unwrap()[..], posts[2..], "{rest}");
    // The same instant with an offset PostgreSQL would not parse (+16:00) reads the same page.
    let shifted = at
        .parse::<jiff::Timestamp>()?
        .display_with_offset(jiff::tz::offset(16))
        .to_string();
    let (status, same) = req(
        &router,
        "GET",
        &format!(
            "/api/apps/{app_id}/records/audit?category=posts&before_at={}&before_id={before}",
            urlencoding(&shifted)
        ),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{shifted} {same}");
    assert_eq!(same, rest);
    // An instant before year 1 in UTC is not a timestamp PostgreSQL stores: 400, not a database error. Year 1
    // itself still reads.
    for (at, expected) in [
        ("0001-01-01T00:00:00+01:00", StatusCode::BAD_REQUEST),
        ("0001-01-01T00:00:00Z", StatusCode::OK),
    ] {
        let (status, v) = req(
            &router,
            "GET",
            &format!(
                "/api/apps/{app_id}/records/audit?category=posts&before_at={}&before_id={before}",
                urlencoding(at)
            ),
            &owner,
            Value::Null,
        )
        .await;
        assert_eq!(status, expected, "{at} {v}");
    }
    for query in [
        "category=posts&before_id=x",
        "category=other",
        "before_at=x",
    ] {
        let (status, v) = req(
            &router,
            "GET",
            &format!("/api/apps/{app_id}/records/audit?{query}"),
            &owner,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{query} {v}");
    }
    // Workspace-wide commands show up in every test's channels; take this one away again.
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/disable"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    Ok(())
}

/// Disabling an app revokes its post grants (the trigger on app_installations).
#[tokio::test]
async fn disabling_an_app_revokes_its_post_grants() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let command = format!("grant{}", &Uuid::new_v4().simple().to_string()[..8]);
    let (app_id, installation, _bot) = approved_app(&router,&state,&owner,"Grant bot",json!({"scopes":["messages:write","messages:write.unjoined","commands:read","messages:read.addressed"],"events":["command.invoked"],"transport":"websocket","commands":[command],"command_availability":"workspace"})).await?;
    let (status, token) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/token"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let access = token["access_token"].as_str().unwrap();
    let public = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":public,"channel_name":format!("grant_{}",Uuid::new_v4().simple()),"is_private":false})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/commands/{command}"),
        &owner,
        json!({"channel_id":public}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let event = v["event_id"].as_str().unwrap().to_owned();
    delivered(&state, &installation, &event).await?;
    let (status, grant) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/disable"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let row = sql(
        &state,
        "SELECT json_build_object('revoked',revoked_at IS NOT NULL)::text FROM app_post_grants WHERE id=$1",
        &[grant["id"].as_str().unwrap()],
    )
    .await?;
    assert_eq!(row[0]["revoked"], true);
    Ok(())
}

fn urlencoding(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// An unjoined-post app with a token, a public channel the bot has not joined and a command there.
async fn unjoined_app(
    router: &Router,
    state: &AppState,
    owner: &str,
    name: &str,
) -> anyhow::Result<(String, String, String, String, String)> {
    let command = format!("grant{}", &Uuid::new_v4().simple().to_string()[..8]);
    let (app_id, installation, _bot) = approved_app(router,state,owner,name,json!({"scopes":["messages:write","messages:write.unjoined","commands:read","messages:read.addressed"],"events":["command.invoked"],"transport":"websocket","commands":[command],"command_availability":"workspace"})).await?;
    let (status, token) = req(
        router,
        "POST",
        &format!("/api/apps/{app_id}/actions/token"),
        owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let public = Uuid::new_v4().to_string();
    let (status, v) = req(router,"POST","/api/channels",owner,json!({"id":public,"channel_name":format!("grant_{}",Uuid::new_v4().simple()),"is_private":false})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    Ok((
        app_id,
        installation,
        token["access_token"].as_str().unwrap().to_owned(),
        public,
        command,
    ))
}

async fn delivered_command(
    router: &Router,
    state: &AppState,
    installation: &str,
    owner: &str,
    command: &str,
    channel: &str,
) -> anyhow::Result<String> {
    let (status, v) = req(
        router,
        "POST",
        &format!("/api/apps/commands/{command}"),
        owner,
        json!({"channel_id":channel}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let event = v["event_id"].as_str().unwrap().to_owned();
    delivered(state, installation, &event).await?;
    Ok(event)
}

/// Post grants are capped per installation (MAX_LIVE_GRANTS), the same event still returns its grant,
/// and maintenance revokes expired grants and deletes old revoked grants and old post audits.
#[tokio::test]
async fn post_grants_are_capped_and_expire() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let (app_id, installation, access, public, command) =
        unjoined_app(&router, &state, &owner, "Capped bot").await?;
    let create = |event: String| {
        let router = router.clone();
        let access = access.clone();
        async move {
            req(
                &router,
                "POST",
                "/api/apps/v1/post-grants",
                &access,
                json!({"event_id":event}),
            )
            .await
        }
    };
    // 999 live grants (one of them already expired but not yet revoked by maintenance).
    sql(&state,"INSERT INTO app_post_grants(id,installation_id,channel_id,granted_by,source_event_id,expires_at) SELECT gen_random_uuid()::text,$1,$2,$3,gen_random_uuid()::text,CASE WHEN n=1 THEN now()-interval '1 second' ELSE now()+interval '400 days' END FROM generate_series(1,999) n RETURNING '{}'::text",&[&installation,&public,&owner]).await?;
    let first =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, grant) = create(first.clone()).await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let second =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, v) = create(second.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{v}");
    assert_eq!(code(&v), "APP_GRANT_LIMIT");
    assert_eq!(v["limit"], 1000);
    // The same event returns its grant even at the limit.
    let (status, again) = create(first.clone()).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["id"], grant["id"]);
    // Concurrent creations never exceed the limit.
    let mut events = Vec::new();
    for _ in 0..4 {
        events.push(
            delivered_command(&router, &state, &installation, &owner, &command, &public).await?,
        );
    }
    // Maintenance revokes the expired grant, which frees one slot.
    delivery_test::cleanup_expired(&state.db).await?;
    let results = futures_util::future::join_all(events.iter().cloned().map(create)).await;
    let ok = results
        .iter()
        .filter(|(status, _)| *status == StatusCode::OK)
        .count();
    assert_eq!(ok, 1, "{results:?}");
    let live = sql(&state,"SELECT json_build_object('n',count(*))::text FROM app_post_grants WHERE installation_id=$1 AND revoked_at IS NULL",&[&installation]).await?;
    assert_eq!(live[0]["n"], 1000);
    // Revoking a grant frees a slot.
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/apps/v1/post-grants/{}", grant["id"].as_str().unwrap()),
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, v) = create(second).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    // Revoked grants are deleted 30 days after revocation, post audits after 90 days; admin audits stay.
    sql(&state,"UPDATE app_post_grants SET revoked_at=now()-interval '31 days' WHERE id=$1 RETURNING '{}'::text",&[grant["id"].as_str().unwrap()]).await?;
    sql(&state,"UPDATE app_audit_log SET created_at=now()-interval '91 days' WHERE app_id=$1 RETURNING '{}'::text",&[&app_id]).await?;
    delivery_test::cleanup_expired(&state.db).await?;
    let left = sql(&state,"SELECT json_build_object('grant',(SELECT count(*) FROM app_post_grants WHERE id=$1),'posts',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action LIKE 'unjoined.%'),'admin',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action NOT LIKE 'unjoined.%'))::text",&[grant["id"].as_str().unwrap(),&app_id]).await?;
    assert_eq!(left[0]["grant"], 0, "{left:?}");
    assert_eq!(left[0]["posts"], 0, "{left:?}");
    assert!(left[0]["admin"].as_i64().unwrap() > 0, "{left:?}");
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/disable"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    Ok(())
}

/// Disabling or re-approving without the scope while posts with a grant are in flight: every post either
/// lands (with its audit row) before the revocation or fails, and nothing fails with a server error.
#[tokio::test]
async fn revocation_races_with_unjoined_posts() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    for reapprove in [false, true] {
        let name = if reapprove {
            "Race reapprove"
        } else {
            "Race disable"
        };
        let (app_id, installation, access, public, command) =
            unjoined_app(&router, &state, &owner, name).await?;
        let event =
            delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
        let (status, grant) = req(
            &router,
            "POST",
            "/api/apps/v1/post-grants",
            &access,
            json!({"event_id":event}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{grant}");
        let grant_id = grant["id"].as_str().unwrap().to_owned();
        // Post grants created while the revocation runs must not survive it.
        let mut fresh = Vec::new();
        for _ in 0..4 {
            fresh.push(
                delivered_command(&router, &state, &installation, &owner, &command, &public)
                    .await?,
            );
        }
        let post = || {
            let router = router.clone();
            let access = access.clone();
            let public = public.clone();
            let grant_id = grant_id.clone();
            async move {
                req(
                    &router,
                    "POST",
                    "/api/apps/v1/messages",
                    &access,
                    json!({"channel_id":public,"content":"race","context":{"grant_id":grant_id}}),
                )
                .await
            }
        };
        // 再承認（scope を外す変更の申請と承認）も、投稿・許可の作成と並行に始める。申請で App が pending に
        // なる前に認証を通った要求が、再承認と競合する。
        let revoke = async {
            if reapprove {
                let (status, v) = req(&router,"PATCH",&format!("/api/apps/{app_id}"),&owner,json!({"name":name,"description":"","manifest":{"scopes":["messages:write","commands:read","messages:read.addressed"],"events":["command.invoked"],"transport":"websocket","commands":[command],"command_availability":"workspace"}})).await;
                assert_eq!(status, StatusCode::OK, "{v}");
                let (status, v) = req(
                    &router,
                    "POST",
                    &format!("/api/apps/{app_id}/actions/submit"),
                    &owner,
                    Value::Null,
                )
                .await;
                assert_eq!(status, StatusCode::OK, "{v}");
                req(
                    &router,
                    "POST",
                    &format!("/api/apps/{app_id}/actions/install"),
                    admin,
                    json!({"revision":2}),
                )
                .await
            } else {
                req(
                    &router,
                    "POST",
                    &format!("/api/apps/{app_id}/actions/disable"),
                    &owner,
                    Value::Null,
                )
                .await
            }
        };
        let create = |event: String| {
            let router = router.clone();
            let access = access.clone();
            async move {
                req(
                    &router,
                    "POST",
                    "/api/apps/v1/post-grants",
                    &access,
                    json!({"event_id":event}),
                )
                .await
            }
        };
        let (posts, revoked, created) = tokio::join!(
            futures_util::future::join_all((0..8).map(|_| post())),
            revoke,
            futures_util::future::join_all(fresh.into_iter().map(create))
        );
        assert_eq!(revoked.0, StatusCode::OK, "{}", revoked.1);
        assert!(
            created
                .iter()
                .all(|(status, _)| *status == StatusCode::OK || status.is_client_error()),
            "{created:?}"
        );
        let live = sql(&state,"SELECT json_build_object('n',count(*))::text FROM app_post_grants WHERE installation_id=$1 AND revoked_at IS NULL",&[&installation]).await?;
        assert_eq!(live[0]["n"], 0, "{created:?}");
        assert!(
            posts
                .iter()
                .all(|(status, _)| *status == StatusCode::OK || status.is_client_error()),
            "{posts:?}"
        );
        let ok = posts
            .iter()
            .filter(|(status, _)| *status == StatusCode::OK)
            .count();
        let row = sql(&state,"SELECT json_build_object('revoked',(SELECT revoked_at IS NOT NULL FROM app_post_grants WHERE id=$1),'audited',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action LIKE 'unjoined.posted grant:%'),'posted',(SELECT count(*) FROM messages m JOIN apps a ON a.bot_user_id=m.user_id WHERE a.id=$2 AND m.channel_id=$3))::text",&[&grant_id,&app_id,&public]).await?;
        assert_eq!(row[0]["revoked"], true, "{row:?}");
        assert_eq!(row[0]["audited"], ok as i64, "{row:?} {posts:?}");
        assert_eq!(row[0]["posted"], ok as i64, "{row:?} {posts:?}");
        let (status, v) = post().await;
        assert!(status.is_client_error(), "{status} {v}");
        if reapprove {
            let (status, v) = req(
                &router,
                "POST",
                &format!("/api/apps/{app_id}/actions/disable"),
                &owner,
                Value::Null,
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{v}");
        }
    }
    Ok(())
}

/// Review follow-ups for addressed events: account emoji shortcodes and remote accounts are not mentions,
/// commands of apps that do not subscribe to `command.invoked` neither list nor shadow other apps, the
/// claim re-checks the actor even when the bot has joined the channel, and encrypted channels take no
/// interactions.
#[tokio::test]
async fn addressed_events_check_mentions_subscriptions_and_the_actor() -> anyhow::Result<()> {
    let (state, router, owner, stranger, _id, _access, _private) = fixture().await?;
    let command = format!("shared{}", &Uuid::new_v4().simple().to_string()[..8]);
    // Workspace-available, but subscribes only to mentions: `/command` cannot run (invoke answers 403).
    let (silent, silent_installation, silent_bot) = approved_app(&router,&state,&owner,"Silent bot",json!({"scopes":["messages:read","commands:read","messages:read.addressed"],"events":["app.mentioned"],"transport":"websocket","commands":[command],"command_availability":"workspace"})).await?;
    let (runner, _runner_installation, _runner_bot) = approved_app(&router,&state,&owner,"Runner bot",json!({"scopes":["messages:read","commands:read","messages:read.addressed"],"events":["command.invoked"],"transport":"websocket","commands":[command],"command_availability":"workspace"})).await?;
    let public = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":public,"channel_name":format!("review_{}",Uuid::new_v4().simple()),"is_private":false})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    // The runner's bot has joined; the owner is a member, the stranger is not.
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) SELECT bot_user_id,$2,now() FROM apps WHERE id=$1 RETURNING '{}'::text",
        &[&runner, &public],
    )
    .await?;

    // The account emoji `:@bot:` is not a mention (docs/account-emojis.md); `@bot` is.
    let mentions = "SELECT json_build_object('n',count(*))::text FROM app_deliveries WHERE installation_id=$1 AND event_type='app.mentioned'";
    for (content, expected) in [
        (format!(":@{silent_bot}:"), 0),
        (format!("look :@{silent_bot}: here"), 0),
        // A remote account with the same name (`@name@host`) is not the local bot.
        (format!("@{silent_bot}@remote.example"), 0),
        (format!("ping @{silent_bot}@remote.example."), 0),
        (format!("hi @{silent_bot}"), 1),
        // Both the remote account and the local bot: the local mention still counts.
        (
            format!("@{silent_bot}@remote.example and @{silent_bot}."),
            2,
        ),
        // The bot has not joined, so only unmistakable mentions count (is_addressed_mention): posts with
        // any MFM markup (code, URLs, links, `<plain>` and other tags, `$[...]` functions, quotes,
        // math, search) never reach it, nor does a mention glued to a preceding character.
        (format!("profile https://remote.example/@{silent_bot}"), 2),
        (format!("profile remote.example/@{silent_bot}"), 2),
        (format!("run `@{silent_bot}` here"), 2),
        (format!("```\nping @{silent_bot}\n```"), 2),
        (format!("code `x` then @{silent_bot}"), 2),
        (format!("<plain>write @{silent_bot} to call it</plain>"), 2),
        (
            format!("<plain>\nwrite\n @{silent_bot} to call it\n</plain>"),
            2,
        ),
        (format!("<center>hi @{silent_bot}</center>"), 2),
        (format!("$[x2 hi @{silent_bot}]"), 2),
        (format!("$[unknown @{silent_bot}]"), 2),
        (format!("> said @{silent_bot}"), 2),
        (format!("[ask @{silent_bot}](https://remote.example)"), 2),
        (format!("\\( @{silent_bot} \\)"), 2),
        (format!("how to use @{silent_bot} 検索"), 2),
        (format!("foo@{silent_bot}"), 2),
        (format!("**@{silent_bot}**"), 2),
        // The whole `#tag（@bot）` is one hashtag on screen.
        (format!("社内メモ #tag（@{silent_bot}）"), 2),
        (format!("~~@{silent_bot}~~"), 2),
        (format!("_see @{silent_bot}_"), 2),
        // Any markup character keeps the post from unjoined bots, even when the mention is real.
        (format!("10:00 @{silent_bot}"), 2),
        (format!("@{silent_bot} at the start"), 3),
        (format!("(@{silent_bot})"), 4),
        (format!("「@{silent_bot}」お願い"), 5),
        (format!("thanks、@{silent_bot}。"), 6),
        (format!("line one\n@{silent_bot} please"), 7),
        (format!("hey @{silent_bot}!"), 8),
    ] {
        let (status, v) = req(
            &router,
            "POST",
            "/api/messages",
            &owner,
            json!({"channel_id":public,"content":content}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
        let rows = sql(&state, mentions, &[&silent_installation]).await?;
        assert_eq!(rows[0]["n"], expected, "{content}");
    }

    // Queued while the bot was a member (the lenient is_mention), delivered after it left: the claim
    // re-checks the body with is_addressed_mention, so only unmistakable mentions still go out.
    let joined_channel = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":joined_channel,"channel_name":format!("review_{}",Uuid::new_v4().simple()),"is_private":false})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) SELECT bot_user_id,$2,now() FROM apps WHERE id=$1 RETURNING '{}'::text",
        &[&silent, &joined_channel],
    )
    .await?;
    let plain = format!("<plain>write @{silent_bot} to call it</plain>");
    let genuine = format!("@{silent_bot} please");
    let mut queued_mentions = Vec::new();
    for content in [&plain, &genuine] {
        let (status, v) = req(
            &router,
            "POST",
            "/api/messages",
            &owner,
            json!({"channel_id":joined_channel,"content":content}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
        let rows = sql(&state,"SELECT to_json(event_id)::text FROM app_deliveries WHERE installation_id=$1 AND event_type='app.mentioned' AND channel_id=$2 AND payload::jsonb->'data'->>'content'=$3",&[&silent_installation,&joined_channel,content]).await?;
        assert_eq!(rows.len(), 1, "{content}: {rows:?}");
        let event = rows[0].as_str().unwrap().to_owned();
        assert_eq!(delivery_allowed(&state, &event).await?, true, "{content}");
        queued_mentions.push(event);
    }
    sql(
        &state,
        "DELETE FROM channel_user WHERE channel_id=$2 AND user_id=(SELECT bot_user_id FROM apps WHERE id=$1) RETURNING '{}'::text",
        &[&silent, &joined_channel],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &queued_mentions[0]).await?, false);
    assert_eq!(delivery_allowed(&state, &queued_mentions[1]).await?, true);

    // A guest's mention reaches the app that has not joined only while the guest belongs to the channel.
    let guest = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/users",&guest,json!({"id":guest,"user_name":format!("guest_{}",Uuid::new_v4().simple()),"display_name":"Guest"})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "UPDATE users SET is_guest=true WHERE id=$1 RETURNING '{}'::text",
        &[&guest],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) RETURNING '{}'::text",
        &[&guest, &public],
    )
    .await?;
    let (status, v) = req(
        &router,
        "POST",
        "/api/messages",
        &guest,
        json!({"channel_id":public,"content":format!("hello @{silent_bot}")}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let guest_mention = sql(&state,"SELECT to_json(event_id)::text FROM app_deliveries WHERE installation_id=$1 AND event_type='app.mentioned' AND actor_id=$2",&[&silent_installation,&guest]).await?;
    assert_eq!(guest_mention.len(), 1, "{guest_mention:?}");
    let guest_mention = guest_mention[0].as_str().unwrap().to_owned();
    assert_eq!(delivery_allowed(&state, &guest_mention).await?, true);
    // ...and only while the author is not deactivated.
    sql(
        &state,
        "UPDATE users SET is_deactivated=true WHERE id=$1 RETURNING '{}'::text",
        &[&guest],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &guest_mention).await?, false);
    sql(
        &state,
        "UPDATE users SET is_deactivated=false WHERE id=$1 RETURNING '{}'::text",
        &[&guest],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &guest_mention).await?, true);
    sql(
        &state,
        "DELETE FROM channel_user WHERE user_id=$1 AND channel_id=$2 RETURNING '{}'::text",
        &[&guest, &public],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &guest_mention).await?, false);

    // Only the app that subscribes to command.invoked is listed and resolved by name.
    let (status, rows) = req(
        &router,
        "GET",
        &format!("/api/apps/commands?channel_id={public}"),
        &stranger,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rows}");
    let apps: Vec<&Value> = rows
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["name"] == command.as_str())
        .map(|row| &row["app_id"])
        .collect();
    assert_eq!(apps, vec![&json!(runner)], "{rows}");
    let mut queued = Vec::new();
    for actor in [&owner, &stranger] {
        let (status, v) = req(
            &router,
            "POST",
            &format!("/api/apps/commands/{command}"),
            actor,
            json!({"channel_id":public,"text":"x"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
        queued.push(v["event_id"].as_str().unwrap().to_owned());
    }
    for event in &queued {
        assert_eq!(delivery_allowed(&state, event).await?, true);
    }

    // The channel turns private while the commands wait. The bot is still a member, but the stranger
    // (not a member) can no longer see it: only the member's command stays deliverable.
    sql(
        &state,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &queued[0]).await?, true);
    assert_eq!(delivery_allowed(&state, &queued[1]).await?, false);

    // Encrypted channels never take interactions, even with the bot invited (e2ee_bot_grants): the
    // command text would reach the app in plain text.
    let encrypted = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":encrypted,"channel_name":format!("review_{}",Uuid::new_v4().simple()),"is_private":true})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "INSERT INTO e2ee_bot_grants(channel_id,bot_user_id,granted_by) SELECT $2,bot_user_id,$3 FROM apps WHERE id=$1 RETURNING '{}'::text",
        &[&runner, &encrypted, &owner],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) SELECT bot_user_id,$2,now() FROM apps WHERE id=$1 RETURNING '{}'::text",
        &[&runner, &encrypted],
    )
    .await?;
    let (status, before) = req(
        &router,
        "POST",
        &format!("/api/apps/commands/{command}"),
        &owner,
        json!({"channel_id":encrypted,"text":"x"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{before}");
    let before = before["event_id"].as_str().unwrap().to_owned();
    assert_eq!(delivery_allowed(&state, &before).await?, true);
    sql(
        &state,
        "UPDATE channels SET encrypted=true WHERE id=$1 RETURNING '{}'::text",
        &[&encrypted],
    )
    .await?;
    assert_eq!(delivery_allowed(&state, &before).await?, false);
    let (status, rows) = req(
        &router,
        "GET",
        &format!("/api/apps/commands?channel_id={encrypted}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rows}");
    assert!(
        !rows
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["name"] == command.as_str()),
        "{rows}"
    );
    for (path, body) in [
        (
            format!("/api/apps/commands/{command}"),
            json!({"channel_id":encrypted,"text":"x"}),
        ),
        (
            format!("/api/apps/{runner}/invoke"),
            json!({"kind":"command","name":command,"channel_id":encrypted,"values":{"text":"x"}}),
        ),
    ] {
        let (status, v) = req(&router, "POST", &path, &owner, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path} {v}");
    }

    for app in [&runner, &silent] {
        let (status, v) = req(
            &router,
            "POST",
            &format!("/api/apps/{app}/actions/disable"),
            &owner,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
        if app == &runner {
            // Only the app that does not subscribe to command.invoked declares the command now: running it
            // by name answers 403 like invoke, not 404 (which clients take as "not a command" and post
            // the text as a message).
            let (status, v) = req(
                &router,
                "POST",
                &format!("/api/apps/commands/{command}"),
                &owner,
                json!({"channel_id":joined_channel,"text":"x"}),
            )
            .await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
        }
    }
    Ok(())
}

/// `is_addressed_mention` (the mention check for apps whose bot has not joined) never matches a post
/// in which the display (client-types/src/mfm.rs, the same reading as the Web's mfm-js) does not
/// render `@bot` as a mention. Runs a corpus of MFM contexts, alone and in pairs, through both.
#[tokio::test]
async fn addressed_mentions_never_match_what_the_display_does_not_render_as_a_mention()
-> anyhow::Result<()> {
    use zoo2_client_types::mfm::{Tone, parse};
    let (state, _router, _owner, _stranger, _id, _access, _channel) = fixture().await?;
    const TEMPLATES: &[&str] = &[
        "{m}",
        "hi {m}",
        "{m} please",
        "({m})",
        "（{m}）",
        "「{m}」",
        "『{m}』",
        "、{m}。",
        "{m}.",
        "{m}!",
        "{m}?",
        "{m}:",
        "{m},",
        "line\n{m}",
        "{m}\nnext",
        "x{m}",
        "1{m}",
        "{m}x",
        "{m}_x",
        "{m}-x",
        "{m}.x",
        "{m}@host",
        "{m}@host.example",
        "@x{m}",
        "{m}@",
        ":{m}:",
        "#{m}",
        "#tag（{m}）",
        "#tag {m}",
        "`{m}`",
        "``{m}``",
        "```\n{m}\n```",
        "```\n{m}",
        "**{m}**",
        "*{m}*",
        "_{m}_",
        "__{m}__",
        "~~{m}~~",
        "<b>{m}</b>",
        "<i>{m}</i>",
        "<small>{m}</small>",
        "<center>{m}</center>",
        "<plain>{m}</plain>",
        "<plain> {m}</plain>",
        "<plain>\n {m}\n</plain>",
        "<plain>\n{m}",
        "$[x2 {m}]",
        "$[unknown {m}]",
        "$[spin.speed=2s {m}]",
        "> {m}",
        ">{m}",
        "[{m}](https://a.example)",
        "?[{m}](https://a.example)",
        "[x](https://a.example/{m})",
        "https://a.example/{m}",
        "http://a.example/?q={m}",
        "a.example/{m}",
        "\\({m}\\)",
        "\\[{m}\\]",
        "{m} 検索",
        "{m} Search",
        "{m} [検索]",
        "{m} [search]",
        "10:00 {m}",
        "a|{m}",
        "{{m}}",
        "'{m}'",
        "\"{m}\"",
        "[{m}]",
        "<{m}>",
        "{m}　",
        "　{m}",
        "\t{m}",
        "😀{m}",
        "😀 {m}",
        ":smile: {m}",
        "a & {m}",
        "{m}%",
    ];
    // Names may use lowercase letters, digits, `.`, `-` and `_` anywhere (backend/src/validation.rs), so a
    // registered name can end with `.`, which the display always trims as punctuation.
    for bot in [
        "bot1",
        "re.mind",
        "a_b-c",
        "reviewer.",
        "a.b.",
        "a-",
        "a_",
        "a..b",
        "-a",
        "_a",
        ".a",
        "a.",
    ] {
        let mention = format!("@{bot}");
        let mut corpus: Vec<String> = Vec::new();
        for first in TEMPLATES {
            corpus.push(first.replace("{m}", &mention));
            for second in TEMPLATES {
                for glue in [" ", "\n", ""] {
                    corpus.push(format!(
                        "{}{glue}{}",
                        first.replace("{m}", &mention),
                        second.replace("{m}", &mention)
                    ));
                }
            }
        }
        let matched = sql(
            &state,
            "SELECT COALESCE(json_agg(is_addressed_mention(c,$2) ORDER BY o),'[]')::text FROM jsonb_array_elements_text($1::jsonb) WITH ORDINALITY t(c,o)",
            &[&serde_json::to_string(&corpus)?, bot],
        )
        .await?;
        let matched = matched[0].as_array().unwrap();
        assert_eq!(matched.len(), corpus.len());
        let mut positives = 0;
        for (content, matched) in corpus.iter().zip(matched) {
            if matched != true {
                continue;
            }
            positives += 1;
            let rendered = parse(content, None).iter().any(|line| {
                line.spans
                    .iter()
                    .any(|span| span.style.tone == Tone::Mention && span.content == mention)
            });
            assert!(
                rendered,
                "is_addressed_mention matched {content:?} for {bot}, but the display does not render {mention} as a mention"
            );
        }
        // Not vacuous: plain mentions still match, except for names the display never renders as a
        // mention (a trailing `.` is punctuation there) and names the two displays disagree on (the Web's
        // mfm-js also trims a trailing `-` and never renders a name starting with `-` or `.`).
        if bot.ends_with(['.', '-']) || bot.starts_with(['-', '.']) {
            assert_eq!(positives, 0, "{bot}");
        } else {
            assert!(positives > 100, "{bot}: only {positives} matches");
        }
    }
    // What the Web's parser (mfm-js) renders differently from client-types/src/mfm.rs, checked with mfm-js
    // itself: `@a-` is a mention of `a` there, and `@-a` / `@.a` are plain text. None of them may match.
    for (content, bot) in [
        ("@a- hi", "a-"),
        ("@a- hi", "a"),
        ("@a-. hi", "a"),
        ("@a.- hi", "a"),
        ("@-a hi", "-a"),
        ("@.a hi", ".a"),
        ("(@a- hi", "a-"),
    ] {
        let matched = sql(
            &state,
            "SELECT json_build_object('m',is_addressed_mention($1,$2))::text",
            &[content, bot],
        )
        .await?;
        assert_eq!(matched[0]["m"], false, "{content:?} for {bot}");
    }
    // ...while what both render as the same mention still matches.
    for (content, bot) in [
        ("@a-b hi", "a-b"),
        ("@a_ hi", "a_"),
        ("@a. hi", "a"),
        ("@a@ hi", "a"),
    ] {
        let matched = sql(
            &state,
            "SELECT json_build_object('m',is_addressed_mention($1,$2))::text",
            &[content, bot],
        )
        .await?;
        assert_eq!(matched[0]["m"], true, "{content:?} for {bot}");
    }
    Ok(())
}

/// The unjoined paths do not tell an app about channels it cannot see: someone else's post, a missing post and
/// a post in a hidden channel answer the same 404 for edit, components and delete; surfaces need their own
/// proof before the channel is looked at; only the bot's own posts get the channel's reason.
#[tokio::test]
async fn unjoined_paths_do_not_reveal_hidden_posts_or_channels() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let command = format!("oracle{}", &Uuid::new_v4().simple().to_string()[..8]);
    let (_app_id, installation, _bot) = approved_app(&router,&state,&owner,"Oracle bot",json!({"scopes":["messages:write","messages:write.unjoined","commands:read","messages:read.addressed","ui:write"],"events":["command.invoked"],"transport":"websocket","commands":[command],"command_availability":"workspace"})).await?;
    let app_id = _app_id;
    let (status, token) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/token"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let access = token["access_token"].as_str().unwrap().to_owned();
    let channel = |private: bool| {
        let router = router.clone();
        let owner = owner.clone();
        async move {
            let id = Uuid::new_v4().to_string();
            let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":id,"channel_name":format!("oracle_{}",Uuid::new_v4().simple()),"is_private":private})).await;
            assert_eq!(status, StatusCode::OK, "{v}");
            id
        }
    };
    let public = channel(false).await;
    let private = channel(true).await;
    let human_post = |channel: String| {
        let router = router.clone();
        let owner = owner.clone();
        async move {
            let (status, v) = req(
                &router,
                "POST",
                "/api/messages",
                &owner,
                json!({"channel_id":channel,"content":"secret"}),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{v}");
            v["data"]["id"].as_str().unwrap().to_owned()
        }
    };
    let hidden = human_post(private.clone()).await;
    let others = human_post(public.clone()).await;
    let missing = Uuid::new_v4().to_string();
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, grant) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let context = json!({"grant_id":grant["id"]});
    // The same answer, with the message ID taken out of the text.
    let same = |id: &str, (status, v): (StatusCode, Value)| {
        (
            status,
            v["error"].as_str().unwrap_or_default().replace(id, "<id>"),
        )
    };
    // A token without messages:write.unjoined (only messages:write) must not tell the posts apart either.
    let (narrow_app, _narrow_installation, _narrow_bot) = approved_app(
        &router,
        &state,
        &owner,
        "Narrow bot",
        json!({"scopes":["messages:write","ui:write"],"events":[],"transport":"websocket"}),
    )
    .await?;
    let (status, token) = req(
        &router,
        "POST",
        &format!("/api/apps/{narrow_app}/actions/token"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let narrow = token["access_token"].as_str().unwrap().to_owned();
    // Someone else's deleted post.
    let removed = human_post(public.clone()).await;
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/messages/{removed}"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    // Every (token, context) pair: edit, components and delete answer the same for a hidden post, someone
    // else's post in a public channel, a deleted post and a missing post (a context of the wrong type too).
    sql(
        &state,
        "DELETE FROM app_rate_limits WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id IN($1,$2)) RETURNING '{}'::text",
        &[&app_id, &narrow_app],
    )
    .await?;
    for token in [&access, &narrow] {
        for context in [
            None,
            Some(context.clone()),
            Some(json!({})),
            Some(json!({"event_id":"not-a-uuid"})),
            Some(json!({"event_id":42})),
            Some(json!({"event_id":Uuid::new_v4(),"grant_id":Uuid::new_v4()})),
        ] {
            let mut answers = Vec::new();
            for id in [&hidden, &others, &removed, &missing] {
                let mut edit = json!({"content":"edited"});
                let mut parts = json!({"components":[{"type":10,"content":"parts"}]});
                if let Some(context) = &context {
                    edit["context"] = context.clone();
                    parts["context"] = context.clone();
                }
                let path = format!("/api/apps/v1/messages/{id}");
                answers.push((
                    same(id, req(&router, "PATCH", &path, token, edit).await),
                    same(
                        id,
                        req(&router, "POST", &format!("{path}/components"), token, parts).await,
                    ),
                    same(id, req(&router, "DELETE", &path, token, Value::Null).await),
                ));
            }
            assert!(
                answers.iter().all(|a| a == &answers[0]),
                "{context:?} {answers:?}"
            );
            assert_eq!(answers[0].0.0, StatusCode::NOT_FOUND, "{answers:?}");
            assert_eq!(answers[0].1.0, StatusCode::NOT_FOUND, "{answers:?}");
            assert_eq!(answers[0].2.0, StatusCode::NOT_FOUND, "{answers:?}");
        }
    }

    // This test sends more than the per-minute limit of one installation (120); start each part afresh so
    // a 429 cannot stand in for the answer being compared.
    sql(
        &state,
        "DELETE FROM app_rate_limits WHERE installation_id=$1 RETURNING '{}'::text",
        &[&installation],
    )
    .await?;
    // Posting with a context that does not point at the target: a missing channel, a deleted channel, a
    // private channel, an encrypted channel and another public channel answer the same (with and without a
    // post ID), so the text does not tell whether the channel exists or what kind it is.
    let deleted = channel(false).await;
    sql(
        &state,
        "UPDATE channels SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&deleted],
    )
    .await?;
    let encrypted = channel(true).await;
    sql(
        &state,
        "UPDATE channels SET encrypted=true WHERE id=$1 RETURNING '{}'::text",
        &[&encrypted],
    )
    .await?;
    let elsewhere = channel(false).await;
    let nowhere = Uuid::new_v4().to_string();
    for with_id in [false, true] {
        let mut answers = Vec::new();
        for target in [&nowhere, &deleted, &private, &encrypted, &elsewhere] {
            let mut body = json!({"channel_id":target,"content":"probe","context":context});
            if with_id {
                body["id"] = json!(Uuid::new_v4());
            }
            let (status, v) = req(&router, "POST", "/api/apps/v1/messages", &access, body).await;
            answers.push((status, v["error"].clone(), v["code"].clone()));
        }
        assert_eq!(answers[0].0, StatusCode::NOT_FOUND, "{answers:?}");
        assert!(
            answers.iter().all(|a| a == &answers[0]),
            "{with_id} {answers:?}"
        );
    }

    // This test sends more than the per-minute limit of one installation (120); start each part afresh so
    // a 429 cannot stand in for the answer being compared.
    sql(
        &state,
        "DELETE FROM app_rate_limits WHERE installation_id=$1 RETURNING '{}'::text",
        &[&installation],
    )
    .await?;
    // The bot's own post gets the channel's reason, for delete as for edit.
    let own = Uuid::new_v4().to_string();
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"id":own,"channel_id":public,"content":"mine","context":context}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/apps/v1/messages/{own}"),
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(code(&v), "UNJOINED_CHANNEL_UNSUPPORTED", "{status} {v}");
    sql(
        &state,
        "UPDATE channels SET is_private=false WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;

    // A retry with the same post ID: the context check and the lookup of the stored post share one
    // transaction, so the channel cannot be encrypted in between (the check's channel lock is still held
    // while the lookup waits on the post).
    let retry = json!({"id":own,"channel_id":public,"content":"mine","context":context});
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&own],
    )
    .await?;
    let holder = backend_pid(&mut hold).await?;
    let try_encrypt = || async {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        crate::test_db::query(
            &mut tx,
            "SELECT json_build_object('t',set_config('lock_timeout','300ms',true))::text",
            &[],
        )
        .await?;
        let result = crate::test_db::query(
            &mut tx,
            "UPDATE channels SET is_private=true,encrypted=true WHERE id=$1 RETURNING '{}'::text",
            &[&public],
        )
        .await;
        drop(tx);
        anyhow::Ok(result.is_err())
    };
    // Control: the test's own lock on the post does not stop the encryption (it is rolled back).
    assert!(
        !try_encrypt().await?,
        "the post lock alone blocked the encryption"
    );
    let pending = tokio::spawn({
        let router = router.clone();
        let access = access.clone();
        let retry = retry.clone();
        async move { req(&router, "POST", "/api/apps/v1/messages", &access, retry).await }
    });
    let mut waiting = false;
    for _ in 0..100 {
        if lock_waiters(&state, &holder, "%FROM messages WHERE id=$1 FOR SHARE%").await? > 0 {
            waiting = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(
        waiting,
        "the retry never reached the lookup of the stored post"
    );
    assert!(
        try_encrypt().await?,
        "encryption committed while the retry was between its check and its lookup"
    );
    hold.commit().await?;
    let (status, v) = pending.await?;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!(v["data"]["id"], own.as_str(), "{v}");
    // This test sends more than the per-minute limit of one installation (120); start each part afresh so
    // a 429 cannot stand in for the answer being compared.
    sql(
        &state,
        "DELETE FROM app_rate_limits WHERE installation_id=$1 RETURNING '{}'::text",
        &[&installation],
    )
    .await?;
    // Concurrent posts with the same ID and a grant: the ones that lose the insert race read the stored post
    // back after checking the grant in the same transaction. After the grant is revoked, no retry (single or
    // concurrent) hands the stored post back.
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, second) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{second}");
    let raced = Uuid::new_v4().to_string();
    let body = json!({"id":raced,"channel_id":public,"content":"raced","context":{"grant_id":second["id"]}});
    let burst = || {
        futures_util::future::join_all((0..6).map(|_| {
            let router = router.clone();
            let access = access.clone();
            let body = body.clone();
            async move { req(&router, "POST", "/api/apps/v1/messages", &access, body).await }
        }))
    };
    let first = burst().await;
    assert!(
        first
            .iter()
            .all(|(status, v)| *status == StatusCode::OK && v["data"]["id"] == raced.as_str()),
        "{first:?}"
    );
    let (status, v) = req(
        &router,
        "DELETE",
        &format!(
            "/api/apps/v1/post-grants/{}",
            second["id"].as_str().unwrap()
        ),
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let after = burst().await;
    assert!(
        after
            .iter()
            .all(|(status, v)| *status == StatusCode::FORBIDDEN && code(v) == "APP_GRANT_REVOKED"),
        "{after:?}"
    );

    // Once encrypted, neither the retry nor the delete hands anything back.
    sql(
        &state,
        "UPDATE channels SET is_private=true,encrypted=true WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    let (status, v) = req(&router, "POST", "/api/apps/v1/messages", &access, retry).await;
    assert_eq!(code(&v), "E2EE_APPS_FORBIDDEN", "{status} {v}");
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/apps/v1/messages/{own}"),
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(code(&v), "E2EE_APPS_FORBIDDEN", "{status} {v}");

    // This test sends more than the per-minute limit of one installation (120); start each part afresh so
    // a 429 cannot stand in for the answer being compared.
    sql(
        &state,
        "DELETE FROM app_rate_limits WHERE installation_id=$1 RETURNING '{}'::text",
        &[&installation],
    )
    .await?;
    // Surfaces in channels the bot has not joined need their own proof before the channel is looked at:
    // a home surface, an ephemeral message without its event or a modal without its trigger answer the same
    // 404 whether the channel is public, private or missing. A post grant is not proof for a surface (400).
    let open = channel(false).await;
    let surface = |kind: &str, channel: &str, extra: Value| {
        let mut body = json!({"kind":kind,"user_id":owner,"channel_id":channel,"components":[{"type":10,"content":"hi"}]});
        for (k, v) in extra.as_object().unwrap() {
            body[k] = v.clone();
        }
        let router = router.clone();
        let access = access.clone();
        async move { req(&router, "POST", "/api/apps/v1/surfaces", &access, body).await }
    };
    let gone = Uuid::new_v4().to_string();
    for (kind, extra) in [
        ("home", json!({})),
        ("ephemeral", json!({})),
        ("ephemeral", json!({"context":{"event_id":Uuid::new_v4()}})),
        ("modal", json!({"trigger_id":Uuid::new_v4()})),
    ] {
        let mut answers = Vec::new();
        for target in [&open, &private, &gone] {
            answers.push(surface(kind, target, extra.clone()).await);
        }
        assert_eq!(answers[0].0, StatusCode::NOT_FOUND, "{kind} {answers:?}");
        assert!(
            answers.iter().all(|a| a == &answers[0]),
            "{kind} {answers:?}"
        );
    }
    let (status, v) = surface(
        "ephemeral",
        &open,
        json!({"context":{"grant_id":grant["id"]}}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");

    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/disable"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    Ok(())
}

/// Two requests with the same post ID race for the last use of an event context: the one that waits on the
/// use counter and then hits the limit hands back the post the other one stored (the app may have lost the
/// first answer), while a new post on the same event is still refused.
#[tokio::test]
async fn a_retry_that_loses_the_last_event_use_returns_the_stored_post() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let (app_id, installation, access, public, command) =
        unjoined_app(&router, &state, &owner, "Last use bot").await?;
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let delivery = sql(
        &state,
        "SELECT json_build_object('id',id)::text FROM app_deliveries WHERE installation_id=$1 AND event_id=$2",
        &[&installation, &event],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // Two of the three uses are gone.
    sql(
        &state,
        "INSERT INTO app_context_uses(delivery_id,uses) VALUES($1,2) RETURNING '{}'::text",
        &[&delivery],
    )
    .await?;
    // Hold the counter so that both requests pass the stored-post check and then wait on it.
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM app_context_uses WHERE delivery_id=$1 FOR UPDATE",
        &[&delivery],
    )
    .await?;
    let holder = backend_pid(&mut hold).await?;
    let id = Uuid::new_v4().to_string();
    let body = json!({"id":id,"channel_id":public,"content":"once","context":{"event_id":event}});
    let send = || {
        let router = router.clone();
        let access = access.clone();
        let body = body.clone();
        tokio::spawn(
            async move { req(&router, "POST", "/api/apps/v1/messages", &access, body).await },
        )
    };
    let (a, b) = (send(), send());
    let mut waiting = 0;
    for _ in 0..100 {
        // Only the two requests queued behind this test's lock (other tests may wait on other rows).
        waiting = lock_waiters(&state, &holder, "INSERT INTO app_context_uses%").await?;
        if waiting >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(waiting, 2, "both requests should wait on the use counter");
    hold.commit().await?;
    let (a, b) = (a.await?, b.await?);
    for (status, v) in [&a, &b] {
        assert_eq!(*status, StatusCode::OK, "{a:?} {b:?}");
        assert_eq!(v["data"]["id"], id.as_str(), "{v}");
    }
    let row = sql(&state,"SELECT json_build_object('posts',(SELECT count(*) FROM messages WHERE id=$1),'uses',(SELECT uses FROM app_context_uses WHERE delivery_id=$2))::text",&[&id,&delivery]).await?;
    assert_eq!(row[0], json!({"posts":1,"uses":3}));
    // A new post (another ID) on the same event is still the fourth use.
    let (status, v) = req(&router,"POST","/api/apps/v1/messages",&access,json!({"id":Uuid::new_v4(),"channel_id":public,"content":"again","context":{"event_id":event}})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(code(&v), "APP_CONTEXT_LIMIT", "{v}");
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/disable"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    Ok(())
}

/// Writes to a channel the bot has not joined check again under the locks they take: an upper-case UUID
/// context matches the stored lower-case ID, components wait for the post's lock and do not touch (or spend a
/// use on) a post deleted meanwhile, a delete waits for the channel and the post (a privatized channel is
/// 403, the second of two deletes is 404 and only one is audited), and with posts turned off an archived
/// channel answers the same with and without a post ID.
#[tokio::test]
async fn unjoined_writes_check_again_under_their_locks() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.write().await;
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let (app_id, installation, access, public, command) =
        unjoined_app(&router, &state, &owner, "Relock bot").await?;
    let post = |body: Value| {
        let router = router.clone();
        let access = access.clone();
        async move { req(&router, "POST", "/api/apps/v1/messages", &access, body).await }
    };

    // Upper-case UUIDs name the same event and grant.
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let upper = event.to_uppercase();
    let (status, v) =
        post(json!({"channel_id":public,"content":"upper","context":{"event_id":upper}})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, grant) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":upper}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    assert_eq!(grant["source_event_id"], event.as_str(), "{grant}");
    let (status, again) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["id"], grant["id"], "{again}");
    let grant_id = grant["id"].as_str().unwrap().to_owned();
    let by_grant = json!({"grant_id":grant_id.to_uppercase()});
    let mut posted = Vec::new();
    for n in 0..3 {
        let (status, v) =
            post(json!({"channel_id":public,"content":format!("by grant {n}"),"context":by_grant}))
                .await;
        assert_eq!(status, StatusCode::OK, "{v}");
        posted.push(v["data"]["id"].as_str().unwrap().to_owned());
    }

    let mut db = state.db.clone();
    // Components on a post deleted while they wait for its lock: 404, no use of the event spent, no audit.
    let fresh =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let target = posted[0].clone();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&target],
    )
    .await?;
    crate::test_db::query(
        &mut hold,
        "UPDATE messages SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&target],
    )
    .await?;
    let pending = tokio::spawn({
        let router = router.clone();
        let access = access.clone();
        let target = target.clone();
        let fresh = fresh.clone();
        async move {
            req(
                &router,
                "POST",
                &format!("/api/apps/v1/messages/{target}/components"),
                &access,
                json!({"components":[{"type":10,"content":"late"}],"context":{"event_id":fresh}}),
            )
            .await
        }
    });
    let mut waiting = 0;
    for _ in 0..100 {
        waiting = lock_waiters(&state, &holder, "%").await?;
        if waiting >= 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(waiting, 1, "the components never waited on the post");
    hold.commit().await?;
    let (status, v) = pending.await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let row = sql(&state,"SELECT json_build_object('uses',(SELECT count(*) FROM app_context_uses u JOIN app_deliveries d ON d.id=u.delivery_id WHERE d.installation_id=$1 AND d.event_id=$2),'audits',(SELECT count(*) FROM app_audit_log WHERE app_id=$3 AND action LIKE 'unjoined.components%'),'components',(SELECT components IS NOT NULL FROM messages WHERE id=$4))::text",&[&installation,&fresh,&app_id,&target]).await?;
    assert_eq!(row[0], json!({"uses":0,"audits":0,"components":false}));

    // Two deletes of the same post at once: one deletes it, the other answers 404, one audit.
    let target = posted[1].clone();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&target],
    )
    .await?;
    let delete = || {
        let router = router.clone();
        let access = access.clone();
        let target = target.clone();
        tokio::spawn(async move {
            req(
                &router,
                "DELETE",
                &format!("/api/apps/v1/messages/{target}"),
                &access,
                Value::Null,
            )
            .await
        })
    };
    let (a, b) = (delete(), delete());
    let mut waiting = 0;
    for _ in 0..100 {
        waiting = lock_waiters(&state, &holder, "%").await?;
        if waiting >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(waiting, 2, "both deletes should wait on the post");
    hold.commit().await?;
    let mut statuses = vec![a.await?.0, b.await?.0];
    statuses.sort();
    assert_eq!(statuses, vec![StatusCode::OK, StatusCode::NOT_FOUND]);
    let audits = sql(&state,"SELECT json_build_object('n',count(*))::text FROM app_audit_log WHERE app_id=$1 AND action LIKE $2",&[&app_id,&format!("unjoined.deleted message:{target}%")]).await?;
    assert_eq!(audits[0]["n"], 1, "{audits:?}");

    // A delete that waits while the channel turns private answers like a post to a private channel.
    let target = posted[2].clone();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(
        &mut hold,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    let pending = delete_one(&router, &access, &target);
    let mut waiting = 0;
    for _ in 0..100 {
        waiting = lock_waiters(&state, &holder, "%").await?;
        if waiting >= 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(waiting, 1, "the delete never waited on the channel");
    hold.commit().await?;
    let (status, v) = pending.await?;
    assert_eq!(code(&v), "UNJOINED_CHANNEL_UNSUPPORTED", "{status} {v}");
    let row = sql(
        &state,
        "SELECT json_build_object('deleted',deleted_at IS NOT NULL)::text FROM messages WHERE id=$1",
        &[&target],
    )
    .await?;
    assert_eq!(row[0], json!({"deleted":false}));
    sql(
        &state,
        "UPDATE channels SET is_private=false WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;

    // Posts turned off and the channel archived: the same 403 with and without a post ID.
    sql(
        &state,
        "UPDATE channels SET archive_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    // Turned off directly (not through the API) so other tests that count the settings' audit rows do not
    // see this test's switch.
    let switch = |enabled: bool| {
        let state = state.clone();
        async move {
            sql(
                &state,
                "UPDATE workspace_settings SET apps_unjoined_posts=$1::boolean WHERE id='workspace' RETURNING '{}'::text",
                &[if enabled { "true" } else { "false" }],
            )
            .await
        }
    };
    switch(false).await?;
    let mut answers = Vec::new();
    for body in [
        json!({"channel_id":public,"content":"off","context":by_grant}),
        json!({"id":Uuid::new_v4(),"channel_id":public,"content":"off","context":by_grant}),
    ] {
        let (status, v) = post(body).await;
        answers.push((status, code(&v).to_owned()));
    }
    switch(true).await?;
    assert_eq!(
        answers,
        vec![
            (StatusCode::FORBIDDEN, "UNJOINED_POSTS_DISABLED".to_owned()),
            (StatusCode::FORBIDDEN, "UNJOINED_POSTS_DISABLED".to_owned()),
        ]
    );
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/disable"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    Ok(())
}

fn delete_one(
    router: &Router,
    access: &str,
    id: &str,
) -> tokio::task::JoinHandle<(StatusCode, Value)> {
    let router = router.clone();
    let access = access.to_owned();
    let id = id.to_owned();
    tokio::spawn(async move {
        req(
            &router,
            "DELETE",
            &format!("/api/apps/v1/messages/{id}"),
            &access,
            Value::Null,
        )
        .await
    })
}

/// A token revoked while a write to a channel the bot has not joined waits for a lock does not write: the
/// delete, a post with a grant, the components, an edit, a thread reply and a new post grant answer 401 and
/// leave the post, the message, the grant and the audit as they were, also when the wait comes from a trigger
/// (the display trigger locks a reply's thread parent when the reply is deleted or its components change). An event context that runs out while a
/// post, a resend or a guest's post grant waits is refused the same way (403 `APP_CONTEXT_EXPIRED`, the use
/// not counted, no grant).
#[tokio::test]
async fn unjoined_writes_stop_when_the_token_is_revoked_while_they_wait() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, stranger, _id, _access, _private) = fixture().await?;
    let (app_id, installation, access, public, command) =
        unjoined_app(&router, &state, &owner, "Revoked bot").await?;
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, grant) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let grant_id = grant["id"].as_str().unwrap().to_owned();
    let context = json!({"grant_id":grant_id});
    let mut posted = Vec::new();
    for n in 0..2 {
        let (status, v) = req(
            &router,
            "POST",
            "/api/apps/v1/messages",
            &access,
            json!({"channel_id":public,"content":format!("kept {n}"),"context":context}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
        posted.push(v["data"]["id"].as_str().unwrap().to_owned());
    }
    let new_token = || async {
        let (status, token) = req(
            &router,
            "POST",
            &format!("/api/apps/{app_id}/actions/token"),
            &owner,
            Value::Null,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{token}");
        token["access_token"].as_str().unwrap().to_owned()
    };
    let mut db = state.db.clone();
    // Holds `lock` (a statement that takes a row lock), sends the request with a fresh token, runs `during`
    // while the request waits, then lets it go.
    macro_rules! changed_while_waiting {
        ($lock:expr, $params:expr, $method:expr, $path:expr, $body:expr, $during:expr, $during_params:expr) => {{
            let token = new_token().await;
            let mut hold = db.transaction().await?;
            let holder = backend_pid(&mut hold).await?;
            crate::test_db::query(&mut hold, $lock, $params).await?;
            let pending = tokio::spawn({
                let router = router.clone();
                let path: String = $path;
                let body: Value = $body;
                async move { req(&router, $method, &path, &token, body).await }
            });
            let mut waiting = 0;
            for _ in 0..100 {
                waiting = lock_waiters(&state, &holder, "%").await?;
                if waiting >= 1 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            assert_eq!(waiting, 1, "the request never waited: {}", $path);
            let changed = sql(&state, $during, $during_params).await?;
            assert_eq!(changed.len(), 1, "{}", $during);
            hold.commit().await?;
            pending.await?
        }};
    }
    // The same, revoking every token of the installation while the request waits.
    macro_rules! revoked_while_waiting {
        ($lock:expr, $params:expr, $method:expr, $path:expr, $body:expr) => {
            changed_while_waiting!(
                $lock,
                $params,
                $method,
                $path,
                $body,
                "UPDATE app_credentials SET revoked_at=now() WHERE installation_id=$1 AND revoked_at IS NULL AND id=(SELECT id FROM app_credentials WHERE installation_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1) RETURNING '{}'::text",
                &[&installation]
            )
        };
    }
    let posts_audited = |state: AppState, app_id: String| async move {
        sql(&state,"SELECT json_build_object('n',count(*))::text FROM app_audit_log WHERE app_id=$1 AND action LIKE 'unjoined.posted%'",&[&app_id]).await.map(|r| r[0]["n"].as_i64().unwrap())
    };

    // The delete waits on the channel.
    let (status, v) = revoked_while_waiting!(
        "SELECT '{}'::text FROM channels WHERE id=$1 FOR UPDATE",
        &[&public],
        "DELETE",
        format!("/api/apps/v1/messages/{}", posted[0]),
        Value::Null
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    let row = sql(&state,"SELECT json_build_object('deleted',(SELECT deleted_at IS NOT NULL FROM messages WHERE id=$1),'audits',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action LIKE 'unjoined.deleted%'))::text",&[&posted[0],&app_id]).await?;
    assert_eq!(row[0], json!({"deleted":false,"audits":0}));

    // A post with a grant waits on the grant.
    let id = Uuid::new_v4().to_string();
    let (status, v) = revoked_while_waiting!(
        "SELECT '{}'::text FROM app_post_grants WHERE id=$1 FOR UPDATE",
        &[&grant_id],
        "POST",
        "/api/apps/v1/messages".to_owned(),
        json!({"id":id,"channel_id":public,"content":"late","context":context})
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    let row = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM messages WHERE id=$1",
        &[&id],
    )
    .await?;
    assert_eq!(row[0], json!({"n":0}));

    // Components wait on the post.
    let (status, v) = revoked_while_waiting!(
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&posted[1]],
        "POST",
        format!("/api/apps/v1/messages/{}/components", posted[1]),
        json!({"components":[{"type":10,"content":"late"}],"context":context})
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    let row = sql(&state,"SELECT json_build_object('components',(SELECT components IS NOT NULL FROM messages WHERE id=$1),'audits',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action LIKE 'unjoined.components%'))::text",&[&posted[1],&app_id]).await?;
    assert_eq!(row[0], json!({"components":false,"audits":0}));

    // An edit waits on the post.
    let (status, v) = revoked_while_waiting!(
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&posted[1]],
        "PATCH",
        format!("/api/apps/v1/messages/{}", posted[1]),
        json!({"content":"late","context":context})
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    let row = sql(&state,"SELECT json_build_object('content',(SELECT content FROM messages WHERE id=$1),'audits',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action LIKE 'unjoined.edited%'))::text",&[&posted[1],&app_id]).await?;
    assert_eq!(row[0], json!({"content":"kept 1","audits":0}));

    // A reply waits on its thread root (another reply to the same thread holds it).
    let before = posts_audited(state.clone(), app_id.clone()).await?;
    let reply = Uuid::new_v4().to_string();
    let (status, v) = revoked_while_waiting!(
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&posted[0]],
        "POST",
        "/api/apps/v1/messages".to_owned(),
        json!({"id":reply,"channel_id":public,"parent_id":posted[0],"content":"late reply","context":context})
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    let row = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM messages WHERE id=$1",
        &[&reply],
    )
    .await?;
    assert_eq!(row[0], json!({"n":0}));
    assert_eq!(posts_audited(state.clone(), app_id.clone()).await?, before);

    // A new post grant waits on the channel.
    let second =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, v) = revoked_while_waiting!(
        "SELECT '{}'::text FROM channels WHERE id=$1 FOR UPDATE",
        &[&public],
        "POST",
        "/api/apps/v1/post-grants".to_owned(),
        json!({"event_id":second})
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    let row = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM app_post_grants WHERE installation_id=$1 AND source_event_id=$2",
        &[&installation, &second],
    )
    .await?;
    assert_eq!(row[0], json!({"n":0}));

    // The event context runs out while a post waits on its use count: 403, and the use is not counted.
    let third =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let token = new_token().await;
    let stored = Uuid::new_v4().to_string();
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &token,
        json!({"id":stored,"channel_id":public,"content":"first use","context":{"event_id":third}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let age = "UPDATE app_deliveries SET first_delivered_at=first_delivered_at-interval '20 minutes' WHERE installation_id=$1 AND event_id=$2 RETURNING '{}'::text";
    let (status, v) = changed_while_waiting!(
        "SELECT '{}'::text FROM app_context_uses WHERE delivery_id=(SELECT id FROM app_deliveries WHERE installation_id=$1 AND event_id=$2) FOR UPDATE",
        &[&installation, &third],
        "POST",
        "/api/apps/v1/messages".to_owned(),
        json!({"channel_id":public,"content":"second use","context":{"event_id":third}}),
        age,
        &[&installation, &third]
    );
    assert_eq!(code(&v), "APP_CONTEXT_EXPIRED", "{status} {v}");
    let row = sql(&state,"SELECT json_build_object('uses',uses)::text FROM app_context_uses WHERE delivery_id=(SELECT id FROM app_deliveries WHERE installation_id=$1 AND event_id=$2)",&[&installation,&third]).await?;
    assert_eq!(row[0], json!({"uses":1}));

    // A resend of a stored post waits on the post while its event context runs out: 403 like a resend sent
    // after the deadline.
    let fourth =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let token = new_token().await;
    let stored = Uuid::new_v4().to_string();
    let body =
        json!({"id":stored,"channel_id":public,"content":"stored","context":{"event_id":fourth}});
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &token,
        body.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, v) = changed_while_waiting!(
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&stored],
        "POST",
        "/api/apps/v1/messages".to_owned(),
        body.clone(),
        age,
        &[&installation, &fourth]
    );
    assert_eq!(code(&v), "APP_CONTEXT_EXPIRED", "{status} {v}");

    // A post grant waits on the installation while a re-approval revokes the token: 401 like any request with
    // a revoked token (not the 404 of a missing event).
    let fifth =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, v) = revoked_while_waiting!(
        "SELECT '{}'::text FROM app_installations WHERE id=$1 FOR UPDATE",
        &[&installation],
        "POST",
        "/api/apps/v1/post-grants".to_owned(),
        json!({"event_id":fifth})
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");

    // A guest's post grant waits on the guest's membership while the event runs out: 403, no grant (new or
    // the one the event already made) is returned and nothing is audited.
    let guest = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/users",&guest,json!({"id":guest,"user_name":format!("guest_{}",Uuid::new_v4().simple()),"display_name":"Guest"})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "UPDATE users SET is_guest=true WHERE id=$1 RETURNING '{}'::text",
        &[&guest],
    )
    .await?;
    sql(&state,"INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP) RETURNING '{}'::text",&[&guest,&public]).await?;
    let granted =
        delivered_command(&router, &state, &installation, &guest, &command, &public).await?;
    let token = new_token().await;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &token,
        json!({"event_id":granted}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let fresh =
        delivered_command(&router, &state, &installation, &guest, &command, &public).await?;
    let grants_audited = || {
        let state = state.clone();
        let app_id = app_id.clone();
        async move {
            sql(&state,"SELECT json_build_object('n',count(*))::text FROM app_audit_log WHERE app_id=$1 AND action LIKE 'unjoined.grant_created%'",&[&app_id]).await.map(|r| r[0]["n"].as_i64().unwrap())
        }
    };
    let audited = grants_audited().await?;
    for event in [&granted, &fresh] {
        let (status, v) = changed_while_waiting!(
            "SELECT '{}'::text FROM channel_user WHERE channel_id=$1 AND user_id=$2 FOR UPDATE",
            &[&public, &guest],
            "POST",
            "/api/apps/v1/post-grants".to_owned(),
            json!({"event_id":event}),
            age,
            &[&installation, event]
        );
        assert_eq!(code(&v), "APP_CONTEXT_EXPIRED", "{status} {v}");
    }
    let row = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM app_post_grants WHERE installation_id=$1 AND source_event_id=$2",
        &[&installation, &fresh],
    )
    .await?;
    assert_eq!(row[0], json!({"n":0}));
    assert_eq!(grants_audited().await?, audited);

    // Deleting a reply or replacing its components updates the reply, and the display trigger then locks the
    // thread's parent (another reply to the same thread may hold it). A token revoked or an event context run
    // out in that wait refuses the write: the reply, its components, the use count and the audit stay as they were.
    let token = new_token().await;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &token,
        json!({"channel_id":public,"parent_id":posted[0],"content":"reply","context":context}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let reply = v["data"]["id"].as_str().unwrap().to_owned();
    let (status, v) = revoked_while_waiting!(
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&posted[0]],
        "DELETE",
        format!("/api/apps/v1/messages/{reply}"),
        Value::Null
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    let action = format!("unjoined.deleted message:{reply}%");
    let row = sql(&state,"SELECT json_build_object('deleted',(SELECT deleted_at IS NOT NULL FROM messages WHERE id=$1),'audits',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action LIKE $3))::text",&[&reply,&app_id,&action]).await?;
    assert_eq!(row[0], json!({"deleted":false,"audits":0}));
    let sixth =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, v) = changed_while_waiting!(
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&posted[0]],
        "POST",
        format!("/api/apps/v1/messages/{reply}/components"),
        json!({"components":[{"type":10,"content":"late"}],"context":{"event_id":sixth}}),
        age,
        &[&installation, &sixth]
    );
    assert_eq!(code(&v), "APP_CONTEXT_EXPIRED", "{status} {v}");
    let row = sql(&state,"SELECT json_build_object('components',(SELECT components IS NOT NULL FROM messages WHERE id=$1),'uses',(SELECT count(*) FROM app_context_uses WHERE delivery_id=(SELECT id FROM app_deliveries WHERE installation_id=$2 AND event_id=$3)),'audits',(SELECT count(*) FROM app_audit_log WHERE app_id=$4 AND action LIKE 'unjoined.components%'))::text",&[&reply,&installation,&sixth,&app_id]).await?;
    assert_eq!(row[0], json!({"components":false,"uses":0,"audits":0}));

    // The person behind an event context is deactivated while a reply waits on its thread parent: the final
    // check is the same as the first (verify), so the reply is refused like a request after the deactivation.
    let seventh =
        delivered_command(&router, &state, &installation, &stranger, &command, &public).await?;
    let late = Uuid::new_v4().to_string();
    let (status, v) = changed_while_waiting!(
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&posted[0]],
        "POST",
        "/api/apps/v1/messages".to_owned(),
        json!({"id":late,"channel_id":public,"parent_id":posted[0],"content":"late","context":{"event_id":seventh}}),
        "UPDATE users SET is_deactivated=true WHERE id=$1 RETURNING '{}'::text",
        &[&stranger]
    );
    assert_eq!(code(&v), "APP_CONTEXT_USER_FORBIDDEN", "{status} {v}");
    let row = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM messages WHERE id=$1",
        &[&late],
    )
    .await?;
    assert_eq!(row[0], json!({"n":0}));

    // A re-approval completes while a reply waits on its thread parent: it revokes the token and moves
    // authorized_at past the event's first delivery at once. The reply answers 401 (the app should refresh its
    // credentials), not the 403 of an expired event. Last, since every earlier event is now stale.
    let eighth =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let late = Uuid::new_v4().to_string();
    let (status, v) = changed_while_waiting!(
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR UPDATE",
        &[&posted[0]],
        "POST",
        "/api/apps/v1/messages".to_owned(),
        json!({"id":late,"channel_id":public,"parent_id":posted[0],"content":"late","context":{"event_id":eighth}}),
        "WITH revoked AS (UPDATE app_credentials SET revoked_at=now() WHERE installation_id=$1 AND revoked_at IS NULL RETURNING installation_id) UPDATE app_installations SET authorized_at=clock_timestamp() WHERE id=$1 AND EXISTS(SELECT 1 FROM revoked) RETURNING '{}'::text",
        &[&installation]
    );
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    let row = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM messages WHERE id=$1",
        &[&late],
    )
    .await?;
    assert_eq!(row[0], json!({"n":0}));

    // A deleted channel answers 404 before an expired event context (403), whether the post names its id (the
    // stored retry checks first) or not.
    let ninth =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let token = new_token().await;
    let stored = Uuid::new_v4().to_string();
    let body =
        json!({"id":stored,"channel_id":public,"content":"before","context":{"event_id":ninth}});
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &token,
        body.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(&state, age, &[&installation, &ninth]).await?;
    sql(
        &state,
        "UPDATE channels SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    let mut fresh_id = body.clone();
    fresh_id["id"] = json!(Uuid::new_v4().to_string());
    let mut no_id = body.clone();
    no_id.as_object_mut().unwrap().remove("id");
    for body in [body, fresh_id, no_id] {
        let (status, v) = req(
            &router,
            "POST",
            "/api/apps/v1/messages",
            &token,
            body.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body} {v}");
    }

    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/disable"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    Ok(())
}

/// Reading the history does not lock the App: it returns while another request holds the App and its
/// installation rows (a settings change, a revoke), so concurrent reads of one App do not wait on each other.
#[tokio::test]
async fn app_records_read_without_locking_the_app() -> anyhow::Result<()> {
    let (state, router, owner, _stranger, id, _access, _private) = fixture().await?;
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM apps WHERE id=$1 FOR UPDATE",
        &[&id],
    )
    .await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM app_installations WHERE app_id=$1 FOR UPDATE",
        &[&id],
    )
    .await?;
    for path in [
        format!("/api/apps/{id}/records/audit"),
        format!("/api/apps/{id}/records/audit?category=posts"),
        format!("/api/apps/{id}/records/versions"),
        format!("/api/apps/{id}/records/credentials"),
    ] {
        let (status, v) = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            req(&router, "GET", &path, &owner, Value::Null),
        )
        .await
        .unwrap_or_else(|_| panic!("{path} waited on the App lock"));
        assert_eq!(status, StatusCode::OK, "{path}: {v}");
    }
    hold.rollback().await?;
    Ok(())
}

/// Holds `lock` in a transaction of its own, sends the request, and runs `during` while the request waits on
/// that lock. Returns the response once the lock is released.
async fn deactivated_while_waiting(
    state: &AppState,
    router: &Router,
    lock: (&str, &[&str]),
    request: (&str, String, &str, Value),
    during: (&str, &[&str]),
) -> anyhow::Result<(StatusCode, Value)> {
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(&mut hold, lock.0, lock.1).await?;
    let (method, path, actor, body) = request;
    let pending = tokio::spawn({
        let router = router.clone();
        let (method, actor) = (method.to_owned(), actor.to_owned());
        let path = path.clone();
        async move { req(&router, &method, &path, &actor, body).await }
    });
    // 失敗はパニックにせず Err で返し、保留した要求を止める（呼び出し側が共有の設定を戻してから伝える）。
    let ready = async {
        wait_for_waiter(state, &holder, &path).await?;
        let changed = sql(state, during.0, during.1).await?.len();
        anyhow::ensure!(changed == 1, "{} changed {changed} rows", during.0);
        anyhow::Ok(())
    }
    .await;
    if let Err(err) = ready {
        pending.abort();
        hold.rollback().await?;
        return Err(err);
    }
    hold.commit().await?;
    Ok(pending.await?)
}

/// A person deactivated while their request waits on a lock does not write: an administrator's change of the
/// app settings is refused (403, the setting and workspace_audit_log unchanged), and a user-delegated token
/// that saves a surface is refused like any request from a deactivated person's token (401, nothing saved).
#[tokio::test]
async fn deactivation_while_waiting_stops_admin_settings_and_delegated_writes() -> anyhow::Result<()>
{
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let (state, router, _owner, stranger, id, _access, _channel) = fixture().await?;
    let deactivate = "UPDATE users SET is_deactivated=true WHERE id=$1 RETURNING '{}'::text";

    // An administrator re-enables app posts while the settings row is locked, and is deactivated meanwhile.
    let admin = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/users",&admin,json!({"id":admin,"user_name":format!("appadmin_{}",Uuid::new_v4().simple()),"display_name":"Admin"})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(&state,"INSERT INTO role(id,role_name) VALUES('role_admin','admin') ON CONFLICT DO NOTHING RETURNING '{}'::text",&[]).await?;
    sql(
        &state,
        "INSERT INTO user_role(user_id,role_id) VALUES($1,'role_admin') RETURNING '{}'::text",
        &[&admin],
    )
    .await?;
    let audits = || {
        let state = state.clone();
        let admin = admin.clone();
        async move {
            sql(&state,"SELECT json_build_object('n',count(*))::text FROM workspace_audit_log WHERE actor_id=$1",&[&admin]).await.map(|r| r[0]["n"].as_i64().unwrap())
        }
    };
    {
        // Other tests post to unjoined channels in parallel; keep them out while the switch is off.
        let _switched_off = UNJOINED_SWITCH.write().await;
        sql(&state,"UPDATE workspace_settings SET apps_unjoined_posts=false WHERE id='workspace' RETURNING '{}'::text",&[]).await?;
        let result = deactivated_while_waiting(
            &state,
            &router,
            (
                "SELECT '{}'::text FROM workspace_settings WHERE id='workspace' FOR UPDATE",
                &[],
            ),
            (
                "PATCH",
                "/api/workspace/app-settings".to_owned(),
                &admin,
                json!({"unjoined_posts_enabled":true}),
            ),
            (deactivate, &[&admin]),
        )
        .await;
        let setting = sql(&state,"SELECT json_build_object('on',apps_unjoined_posts)::text FROM workspace_settings WHERE id='workspace'",&[]).await;
        sql(&state,"UPDATE workspace_settings SET apps_unjoined_posts=true WHERE id='workspace' RETURNING '{}'::text",&[]).await?;
        let (status, v) = result?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
        assert_eq!(setting?[0], json!({"on":false}));
    }
    assert_eq!(audits().await?, 0);

    // A token the stranger delegated to the app saves the stranger's home surface while the installation is
    // locked, and the stranger is deactivated meanwhile.
    let verifier = "a".repeat(64);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let (status, grant) = req(&router,"POST","/api/apps/oauth/authorize",&stranger,json!({"app_id":id,"redirect_uri":"https://example.com/callback","code_challenge":challenge,"scopes":["ui:write"],"state":"s"})).await;
    assert_eq!(status, StatusCode::OK, "{grant}");
    let url = reqwest::Url::parse(grant["redirect_uri"].as_str().unwrap())?;
    let code = url
        .query_pairs()
        .find(|(k, _)| k == "code")
        .unwrap()
        .1
        .into_owned();
    let (status, tokens) = req(&router,"POST","/api/apps/oauth/token",&stranger,json!({"grant_type":"authorization_code","code":code,"redirect_uri":"https://example.com/callback","code_verifier":verifier})).await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    let delegated = tokens["access_token"].as_str().unwrap().to_owned();
    let home = json!({"kind":"home","user_id":stranger,"components":[{"type":10,"content":"hi"}]});
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/surfaces",
        &delegated,
        home.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let saved = || {
        let state = state.clone();
        let stranger = stranger.clone();
        async move {
            sql(&state,"SELECT json_build_object('doc',document::jsonb)::text FROM app_ui WHERE user_id=$1 AND kind='home'",&[&stranger]).await.map(|r| r[0]["doc"].to_string())
        }
    };
    let before = saved().await?;
    let installation = sql(
        &state,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1",
        &[&id],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut changed = home.clone();
    changed["components"] = json!([{"type":10,"content":"late"}]);
    let (status, v) = deactivated_while_waiting(
        &state,
        &router,
        (
            "SELECT '{}'::text FROM app_installations WHERE id=$1 FOR UPDATE",
            &[&installation],
        ),
        (
            "POST",
            "/api/apps/v1/surfaces".to_owned(),
            &delegated,
            changed,
        ),
        (deactivate, &[&stranger]),
    )
    .await?;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");
    assert_eq!(saved().await?, before);
    Ok(())
}

/// A surface saved while its channel is being deleted (the save waits on the channel row for its foreign key)
/// answers 404 like a request sent after the deletion, and nothing is saved.
#[tokio::test]
async fn a_surface_saved_while_its_channel_is_deleted_is_not_kept() -> anyhow::Result<()> {
    let (state, router, owner, _stranger, _id, access, channel) = fixture().await?;
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM channels WHERE id=$1 FOR UPDATE",
        &[&channel],
    )
    .await?;
    let pending = tokio::spawn({
        let (router, access, owner, channel) = (
            router.clone(),
            access.clone(),
            owner.clone(),
            channel.clone(),
        );
        async move {
            req(&router,"POST","/api/apps/v1/surfaces",&access,json!({"kind":"ephemeral","user_id":owner,"channel_id":channel,"components":[{"type":10,"content":"while deleting"}]})).await
        }
    });
    let mut waiting = 0;
    for _ in 0..100 {
        waiting = lock_waiters(&state, &holder, "%").await?;
        if waiting >= 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(waiting, 1, "the surface never waited on the channel");
    crate::test_db::query(
        &mut hold,
        "UPDATE channels SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&channel],
    )
    .await?;
    hold.commit().await?;
    let (status, v) = pending.await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let row = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM app_ui WHERE channel_id=$1 AND user_id=$2",
        &[&channel, &owner],
    )
    .await?;
    assert_eq!(row[0], json!({"n":0}));
    Ok(())
}

/// A modal's trigger and a `response_path` are checked against the clock when they are consumed, but the save
/// that follows can wait on the channel row (its foreign key). If either expires while the save waits, the
/// request answers 404 like an expired one, and neither the surface nor the consumption is kept.
#[tokio::test]
async fn a_trigger_or_response_path_that_expires_while_the_surface_waits_is_not_used()
-> anyhow::Result<()> {
    let (state, router, owner, _stranger, _id, access, channel) = fixture().await?;
    let (status, invocation) = req(
        &router,
        "POST",
        "/api/apps/commands/echo",
        &owner,
        json!({"channel_id":channel,"text":"hello"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{invocation}");
    let row = sql(
        &state,
        "SELECT payload::jsonb::text FROM app_deliveries WHERE event_id=$1",
        &[invocation["event_id"].as_str().unwrap()],
    )
    .await?;
    let trigger = row[0]["data"]["trigger_id"].as_str().unwrap().to_string();
    let path = row[0]["data"]["response_path"]
        .as_str()
        .unwrap()
        .to_string();
    let modal = json!({"kind":"modal","user_id":owner,"channel_id":channel,"trigger_id":trigger,"blocks":[{"type":"input","action_id":"answer","label":"Answer","required":true}]});
    // Holds the channel row while the request saves, and lets the consumed right expire before releasing it.
    async fn expire_while_waiting(
        state: &AppState,
        channel: &str,
        expire: &str,
        params: &[&str],
        send: impl std::future::Future<Output = (StatusCode, Value)> + Send + 'static,
    ) -> anyhow::Result<(StatusCode, Value)> {
        let mut db = state.db.clone();
        let mut hold = db.transaction().await?;
        let holder = backend_pid(&mut hold).await?;
        crate::test_db::query(
            &mut hold,
            "SELECT '{}'::text FROM channels WHERE id=$1 FOR UPDATE",
            &[channel],
        )
        .await?;
        let expiry = sql(state, expire, params).await?;
        assert_eq!(expiry.len(), 1, "the right to expire was not found");
        let pending = tokio::spawn(send);
        let mut waiting = 0;
        for _ in 0..100 {
            waiting = lock_waiters(state, &holder, "%").await?;
            if waiting >= 1 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert_eq!(waiting, 1, "the save never waited on the channel");
        // The request consumed the right (live for 3 seconds, so a slow start still reaches the save) and waits
        // on the channel; let the right pass its expiry while the save still waits.
        let at = expiry[0]["at"].as_str().unwrap_or_default().to_owned();
        loop {
            let past = sql(
                state,
                "SELECT json_build_object('past',clock_timestamp()>$1::timestamptz)::text",
                &[&at],
            )
            .await?;
            if past[0]["past"] == true {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        hold.rollback().await?;
        Ok(pending.await?)
    }
    let (status, v) = expire_while_waiting(
        &state,
        &channel,
        "UPDATE app_ui SET expires_at=clock_timestamp()+interval '3 seconds' WHERE id=$1 AND kind='trigger' RETURNING json_build_object('at',expires_at)::text",
        &[&trigger],
        {
            let (router, access, modal) = (router.clone(), access.clone(), modal.clone());
            async move { req(&router, "POST", "/api/apps/v1/surfaces", &access, modal).await }
        },
    )
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let kept = sql(
        &state,
        "SELECT json_build_object('trigger',count(*) FILTER(WHERE id=$1),'modal',count(*) FILTER(WHERE kind='modal'))::text FROM app_ui WHERE channel_id=$2",
        &[&trigger, &channel],
    )
    .await?;
    assert_eq!(
        kept[0],
        json!({"trigger":1,"modal":0}),
        "the expired trigger must not be consumed or used"
    );

    let (status, v) = expire_while_waiting(
        &state,
        &channel,
        "UPDATE app_responses SET expires_at=clock_timestamp()+interval '3 seconds' WHERE channel_id=$1 AND user_id=$2 AND used_at IS NULL RETURNING json_build_object('at',expires_at)::text",
        &[&channel, &owner],
        {
            let (router, owner, path) = (router.clone(), owner.clone(), path.clone());
            async move {
                req(&router, "POST", &path, &owner, json!([{"type":"text","text":"late"}])).await
            }
        },
    )
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let kept = sql(
        &state,
        "SELECT json_build_object('unused',(SELECT count(*) FROM app_responses WHERE channel_id=$1 AND user_id=$2 AND used_at IS NULL),'ephemeral',(SELECT count(*) FROM app_ui WHERE channel_id=$1 AND kind='ephemeral'))::text",
        &[&channel, &owner],
    )
    .await?;
    assert_eq!(
        kept[0],
        json!({"unused":1,"ephemeral":0}),
        "the expired response token must not be consumed or used"
    );
    Ok(())
}

/// A bot that created a public channel and is still in it cannot delete its post once the channel is
/// archived: the App API's ordinary write check hides archived channels (404), and the unjoined delete that
/// follows answers 400 like an unjoined post or edit, before the post or the audit changes. The channel
/// creator's exception for archived channels must not let it through, nor record it as `unjoined.deleted`.
#[tokio::test]
async fn an_archived_channel_stops_the_unjoined_delete_of_its_creator_bot() -> anyhow::Result<()> {
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let (app_id, _installation, access, public, _command) =
        unjoined_app(&router, &state, &owner, "Archived creator bot").await?;
    let bot = sql(
        &state,
        "SELECT json_build_object('id',bot_user_id)::text FROM apps WHERE id=$1",
        &[&app_id],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // The bot created the channel and joined it.
    sql(
        &state,
        "WITH c AS (UPDATE channels SET created_user_id=$2 WHERE id=$1 RETURNING id) INSERT INTO channel_user(user_id,channel_id,joined_at) SELECT $2,id,now() FROM c RETURNING '{}'::text",
        &[&public, &bot],
    )
    .await?;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":public,"content":"joined"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let message = v["data"]["id"].as_str().unwrap().to_owned();
    sql(
        &state,
        "UPDATE channels SET archive_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/apps/v1/messages/{message}"),
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
    let kept = sql(
        &state,
        "SELECT json_build_object('live',(SELECT deleted_at IS NULL FROM messages WHERE id=$1),'audit',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action LIKE 'unjoined.deleted%'))::text",
        &[&message, &app_id],
    )
    .await?;
    assert_eq!(kept[0], json!({"live":true,"audit":0}));
    Ok(())
}

/// Waits until a request waits on a lock that `holder` holds (or on a waiter of it).
async fn wait_for_waiter(state: &AppState, holder: &str, what: &str) -> anyhow::Result<()> {
    for _ in 0..100 {
        if lock_waiters(state, holder, "%").await? >= 1 {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    anyhow::bail!("{what} never waited on the held lock")
}

/// A bot's own post in a private channel that was deleted (only the channel row is marked) answers 404 like
/// any deleted channel, not 403 for the private channel: the channel's state is judged once, under its lock.
#[tokio::test]
async fn deleting_a_post_in_a_deleted_private_channel_is_not_found() -> anyhow::Result<()> {
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let (app_id, _installation, access, _public, _command) =
        unjoined_app(&router, &state, &owner, "Deleted private bot").await?;
    let bot = sql(
        &state,
        "SELECT json_build_object('id',bot_user_id)::text FROM apps WHERE id=$1",
        &[&app_id],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let private = Uuid::new_v4().to_string();
    let (status, v) = req(&router,"POST","/api/channels",&owner,json!({"id":private,"channel_name":format!("p_{}",Uuid::new_v4().simple()),"is_private":true})).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) RETURNING '{}'::text",
        &[&bot, &private],
    )
    .await?;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":private,"content":"in private"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let message = v["data"]["id"].as_str().unwrap().to_owned();
    sql(
        &state,
        "UPDATE channels SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&private],
    )
    .await?;
    let (status, v) = req(
        &router,
        "DELETE",
        &format!("/api/apps/v1/messages/{message}"),
        &access,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let kept = sql(
        &state,
        "SELECT json_build_object('live',(SELECT deleted_at IS NULL FROM messages WHERE id=$1),'audit',(SELECT count(*) FROM app_audit_log WHERE app_id=$2 AND action LIKE 'unjoined.deleted%'))::text",
        &[&message, &app_id],
    )
    .await?;
    assert_eq!(kept[0], json!({"live":true,"audit":0}));
    Ok(())
}

/// Lock waits that end after the state changed answer as a request sent after the change would:
/// - a post that waits on the last use of an event while the event expires: 403 `APP_CONTEXT_EXPIRED`, not
///   `APP_CONTEXT_LIMIT`;
/// - a post and an edit that read an archived channel, then wait on its row while it is unarchived: allowed;
/// - an edit that waits on its post while another edit advances the revision: 409 with a live event, 403
///   `APP_CONTEXT_EXPIRED` if the event expired meanwhile, and 401 if the token was revoked meanwhile;
/// - a revoke of a grant that does not exist, waiting on the rate-limit row while the token is revoked: 401;
/// - a grant from an expired event in a deleted channel: 404 like the other unjoined writes.
#[tokio::test]
async fn unjoined_writes_answer_with_the_state_after_their_waits() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let (app_id, installation, access, public, command) =
        unjoined_app(&router, &state, &owner, "After the wait bot").await?;
    let mut db = state.db.clone();
    let spawn = |method: &'static str, path: String, token: String, body: Value| {
        let router = router.clone();
        tokio::spawn(async move { req(&router, method, &path, &token, body).await })
    };

    // The last use of an event, taken while this post waits on the uses row, and the event expires meanwhile.
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    for n in 0..2 {
        let (status, v) = req(
            &router,
            "POST",
            "/api/apps/v1/messages",
            &access,
            json!({"channel_id":public,"content":format!("use {n}"),"context":{"event_id":event}}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
    }
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(&mut hold,"UPDATE app_context_uses SET uses=uses+1 WHERE delivery_id=(SELECT id FROM app_deliveries WHERE installation_id=$1 AND event_id=$2) RETURNING '{}'::text",&[&installation,&event]).await?;
    let pending = spawn(
        "POST",
        "/api/apps/v1/messages".into(),
        access.clone(),
        json!({"channel_id":public,"content":"late","context":{"event_id":event}}),
    );
    wait_for_waiter(&state, &holder, "the post").await?;
    sql(&state,"UPDATE app_deliveries SET first_delivered_at=now()-interval '16 minutes' WHERE installation_id=$1 AND event_id=$2 RETURNING '{}'::text",&[&installation,&event]).await?;
    hold.commit().await?;
    let (status, v) = pending.await?;
    assert_eq!(
        (status, code(&v)),
        (StatusCode::FORBIDDEN, "APP_CONTEXT_EXPIRED"),
        "{v}"
    );

    // Unarchived while the post and the edit wait on the channel row: both use the state after the wait.
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &access,
        json!({"channel_id":public,"content":"to edit","context":{"event_id":event}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let target = v["data"]["id"].as_str().unwrap().to_owned();
    for (method, path, body) in [
        (
            "POST",
            "/api/apps/v1/messages".to_owned(),
            json!({"channel_id":public,"content":"after unarchive","context":{"event_id":event}}),
        ),
        (
            "PATCH",
            format!("/api/apps/v1/messages/{target}"),
            json!({"content":"edited after unarchive","context":{"event_id":event}}),
        ),
    ] {
        sql(
            &state,
            "UPDATE channels SET archive_at=now() WHERE id=$1 RETURNING '{}'::text",
            &[&public],
        )
        .await?;
        let mut hold = db.transaction().await?;
        let holder = backend_pid(&mut hold).await?;
        crate::test_db::query(
            &mut hold,
            "UPDATE channels SET archive_at=NULL WHERE id=$1 RETURNING '{}'::text",
            &[&public],
        )
        .await?;
        let pending = spawn(method, path.clone(), access.clone(), body);
        wait_for_waiter(&state, &holder, method).await?;
        hold.commit().await?;
        let (status, v) = pending.await?;
        assert_eq!(status, StatusCode::OK, "{method} {path}: {v}");
    }

    // Another edit advances the revision while this edit waits on the post. With the event still live the
    // edit answers 409 (it can retry with the new revision); if the event expired meanwhile, 403
    // `APP_CONTEXT_EXPIRED` (no retry with this event can work).
    for expire in [false, true] {
        let event =
            delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
        let revision = sql(
            &state,
            "SELECT json_build_object('r',revision)::text FROM messages WHERE id=$1",
            &[&target],
        )
        .await?[0]["r"]
            .as_i64()
            .unwrap();
        let mut hold = db.transaction().await?;
        let holder = backend_pid(&mut hold).await?;
        crate::test_db::query(
            &mut hold,
            "UPDATE messages SET revision=revision+1 WHERE id=$1 RETURNING '{}'::text",
            &[&target],
        )
        .await?;
        let pending = spawn(
            "PATCH",
            format!("/api/apps/v1/messages/{target}"),
            access.clone(),
            json!({"content":"stale","revision":revision+1,"context":{"event_id":event}}),
        );
        wait_for_waiter(&state, &holder, "the edit").await?;
        if expire {
            sql(&state,"UPDATE app_deliveries SET first_delivered_at=now()-interval '16 minutes' WHERE installation_id=$1 AND event_id=$2 RETURNING '{}'::text",&[&installation,&event]).await?;
        }
        hold.commit().await?;
        let (status, v) = pending.await?;
        if expire {
            assert_eq!(
                (status, code(&v)),
                (StatusCode::FORBIDDEN, "APP_CONTEXT_EXPIRED"),
                "{v}"
            );
        } else {
            assert_eq!(status, StatusCode::CONFLICT, "{v}");
        }
    }

    // Another edit advances the revision while this edit waits on the post, and the token is revoked meanwhile.
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    let revision = sql(
        &state,
        "SELECT json_build_object('r',revision)::text FROM messages WHERE id=$1",
        &[&target],
    )
    .await?[0]["r"]
        .as_i64()
        .unwrap();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(
        &mut hold,
        "UPDATE messages SET revision=revision+1 WHERE id=$1 RETURNING '{}'::text",
        &[&target],
    )
    .await?;
    let pending = spawn(
        "PATCH",
        format!("/api/apps/v1/messages/{target}"),
        access.clone(),
        json!({"content":"stale","revision":revision+1,"context":{"event_id":event}}),
    );
    wait_for_waiter(&state, &holder, "the edit").await?;
    sql(&state,"UPDATE app_credentials SET revoked_at=now() WHERE installation_id=$1 AND revoked_at IS NULL RETURNING '{}'::text",&[&installation]).await?;
    hold.commit().await?;
    let (status, v) = pending.await?;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");

    // A revoke of a grant that does not exist waits on the rate-limit row while the token is revoked.
    let (status, token) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/token"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let access = token["access_token"].as_str().unwrap().to_owned();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    // Both this minute's and the next minute's windows, so a minute boundary cannot skip the wait.
    crate::test_db::query(&mut hold,"INSERT INTO app_rate_limits(installation_id,window_start,requests) SELECT $1,w,0 FROM unnest(ARRAY[date_trunc('minute',clock_timestamp()),date_trunc('minute',clock_timestamp())+interval '1 minute']) w ON CONFLICT(installation_id,window_start) DO UPDATE SET requests=app_rate_limits.requests RETURNING '{}'::text",&[&installation]).await?;
    let pending = spawn(
        "DELETE",
        format!("/api/apps/v1/post-grants/{}", Uuid::new_v4()),
        access.clone(),
        Value::Null,
    );
    wait_for_waiter(&state, &holder, "the revoke").await?;
    sql(&state,"UPDATE app_credentials SET revoked_at=now() WHERE installation_id=$1 AND revoked_at IS NULL RETURNING '{}'::text",&[&installation]).await?;
    hold.commit().await?;
    let (status, v) = pending.await?;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{v}");

    // A grant from an expired event in a deleted channel.
    let (status, token) = req(
        &router,
        "POST",
        &format!("/api/apps/{app_id}/actions/token"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{token}");
    let access = token["access_token"].as_str().unwrap().to_owned();
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &public).await?;
    sql(&state,"UPDATE app_deliveries SET first_delivered_at=now()-interval '16 minutes' WHERE installation_id=$1 AND event_id=$2 RETURNING '{}'::text",&[&installation,&event]).await?;
    sql(
        &state,
        "UPDATE channels SET deleted_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&public],
    )
    .await?;
    let (status, v) = req(
        &router,
        "POST",
        "/api/apps/v1/post-grants",
        &access,
        json!({"event_id":event}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    Ok(())
}

/// The first delivery time of an event (the start of its 15 minutes as a write context) is taken after the
/// claim gets the installation's dispatch lock, not when its transaction began.
#[tokio::test]
async fn the_first_delivery_time_is_taken_after_the_dispatch_lock() -> anyhow::Result<()> {
    let (state, router, owner, _stranger, _id, _access, _private) = fixture().await?;
    let (_app_id, installation, _access, public, command) =
        unjoined_app(&router, &state, &owner, "Claim time bot").await?;
    let (status, v) = req(
        &router,
        "POST",
        &format!("/api/apps/commands/{command}"),
        &owner,
        json!({"channel_id":public}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(&mut hold,"SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",&[&format!("app-dispatch:{installation}")]).await?;
    let claim = tokio::spawn({
        let db = state.db.clone();
        let installation = installation.clone();
        async move { delivery_test::claim(&db, &installation).await }
    });
    wait_for_waiter(&state, &holder, "the claim").await?;
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    let released = sql(
        &state,
        "SELECT json_build_object('at',clock_timestamp())::text",
        &[],
    )
    .await?[0]["at"]
        .as_str()
        .unwrap()
        .to_owned();
    hold.commit().await?;
    let claimed = claim.await??.expect("an event to claim");
    let row = sql(&state,"SELECT json_build_object('after',first_delivered_at>=$2::timestamptz)::text FROM app_deliveries WHERE id=$1",&[claimed["delivery_id"].as_str().unwrap(),&released]).await?;
    assert_eq!(
        row[0],
        json!({"after":true}),
        "the first delivery time must not be the claim's start"
    );
    Ok(())
}

/// Holds `row` of app_ui with FOR UPDATE, sends the request, lets the row pass `expires_at` while the request
/// waits on it, and releases the lock without changing the row. Returns the response.
async fn expire_ui_row_while_waiting(
    state: &AppState,
    row: &str,
    send: impl std::future::Future<Output = (StatusCode, Value)> + Send + 'static,
) -> anyhow::Result<(StatusCode, Value)> {
    let at = sql(state,"UPDATE app_ui SET expires_at=clock_timestamp()+interval '3 seconds' WHERE id=$1 RETURNING json_build_object('at',expires_at)::text",&[row]).await?[0]["at"].as_str().unwrap().to_owned();
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM app_ui WHERE id=$1 FOR UPDATE",
        &[row],
    )
    .await?;
    let pending = tokio::spawn(send);
    if let Err(err) = wait_for_waiter(state, &holder, "the request").await {
        pending.abort();
        return Err(err);
    }
    loop {
        let past = sql(
            state,
            "SELECT json_build_object('past',clock_timestamp()>$1::timestamptz)::text",
            &[&at],
        )
        .await?;
        if past[0]["past"] == true {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    hold.rollback().await?;
    Ok(pending.await?)
}

/// An options answer or a surface interaction that waits on its row while the row expires is refused like an
/// expired one (404), even when the lock holder leaves the row unchanged: the options are not stored.
#[tokio::test]
async fn options_and_surface_actions_that_expire_while_they_wait_are_not_found()
-> anyhow::Result<()> {
    let (state, router, owner, _stranger, id, access, channel) = fixture().await?;
    let installation = sql(
        &state,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1",
        &[&id],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // An options request answered by the app.
    let request = Uuid::new_v4().to_string();
    sql(&state,"INSERT INTO app_ui(id,installation_id,user_id,channel_id,kind,expires_at) VALUES($1,$2,$3,$4,'options',now()+interval '1 minute') RETURNING '{}'::text",&[&request,&installation,&owner,&channel]).await?;
    let (status, v) = expire_ui_row_while_waiting(&state, &request, {
        let (router, access, request) = (router.clone(), access.clone(), request.clone());
        async move {
            req(
                &router,
                "POST",
                &format!("/api/apps/v1/options/{request}"),
                &access,
                json!({"options":[{"label":"Late","value":"late"}]}),
            )
            .await
        }
    })
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    let stored = sql(
        &state,
        "SELECT json_build_object('document',document)::text FROM app_ui WHERE id=$1",
        &[&request],
    )
    .await?;
    assert!(
        !stored[0]["document"]
            .as_str()
            .unwrap_or_default()
            .contains("late"),
        "{stored:?}"
    );

    // A modal submitted by the person.
    let (status, invocation) = req(
        &router,
        "POST",
        "/api/apps/commands/echo",
        &owner,
        json!({"channel_id":channel,"text":"hello"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{invocation}");
    let payload = sql(
        &state,
        "SELECT payload::jsonb::text FROM app_deliveries WHERE event_id=$1",
        &[invocation["event_id"].as_str().unwrap()],
    )
    .await?;
    let (status, surface) = req(&router,"POST","/api/apps/v1/surfaces",&access,json!({"kind":"modal","user_id":owner,"channel_id":channel,"trigger_id":payload[0]["data"]["trigger_id"],"blocks":[{"type":"input","action_id":"answer","label":"Answer","required":true}]})).await;
    assert_eq!(status, StatusCode::OK, "{surface}");
    let surface = surface["id"].as_str().unwrap().to_owned();
    let (status, v) = expire_ui_row_while_waiting(&state, &surface, {
        let (router, owner, channel, surface) = (router.clone(), owner.clone(), channel.clone(), surface.clone());
        async move {
            req(&router,"POST",&format!("/api/apps/{id}/invoke"),&owner,json!({"kind":"submit","surface_id":surface,"channel_id":channel,"values":{"answer":"late"}})).await
        }
    })
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{v}");
    Ok(())
}

/// A `context` (or a grant's `event_id`) of the wrong shape answers 400 on every write that takes it, like
/// an ID that is not a UUID, not 422 before the handler.
#[tokio::test]
async fn contexts_of_the_wrong_shape_are_bad_requests() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, _stranger, _id, fixture_access, channel) = fixture().await?;
    let (_app_id, _installation, access, public, _command) =
        unjoined_app(&router, &state, &owner, "Shape bot").await?;
    for (token, path, body) in [
        (
            &access,
            "/api/apps/v1/messages",
            json!({"channel_id":public,"content":"x","context":{"event_id":123}}),
        ),
        (
            &access,
            "/api/apps/v1/messages",
            json!({"channel_id":public,"content":"x","context":"not an object"}),
        ),
        (&access, "/api/apps/v1/post-grants", json!({"event_id":123})),
        (
            &fixture_access,
            "/api/apps/v1/surfaces",
            json!({"kind":"ephemeral","user_id":owner,"channel_id":channel,"components":[{"type":10,"content":"x"}],"context":{"event_id":123}}),
        ),
    ] {
        let (status, v) = req(&router, "POST", path, token, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path} {body}: {v}");
    }
    Ok(())
}

/// Sends a raw body with the given content type (or none) and an app token.
async fn raw(
    app: &Router,
    method: &str,
    path: &str,
    token: &str,
    content_type: Option<&str>,
    body: &str,
) -> (StatusCode, axum::http::HeaderMap, Value) {
    let mut r = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", format!("Bearer {token}"));
    if let Some(content_type) = content_type {
        r = r.header("content-type", content_type);
    }
    let response = app
        .clone()
        .oneshot(r.body(Body::from(body.to_owned())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        headers,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// Requests the App API cannot read (a missing or unknown field, a wrong type, broken JSON, a missing or wrong
/// content type, a bad query) answer 400 with the JSON `Error` body of the OpenAPI document, never axum's
/// 422, 415 or plain-text 400.
#[tokio::test]
async fn unreadable_app_api_requests_are_json_bad_requests() -> anyhow::Result<()> {
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, _stranger, _id, fixture_access, channel) = fixture().await?;
    let (_app_id, _installation, access, _public, _command) =
        unjoined_app(&router, &state, &owner, "Unreadable bot").await?;
    let json = Some("application/json");
    let event = Uuid::new_v4().to_string();
    let grant_unknown = format!(r#"{{"event_id":"{event}","extra":1}}"#);
    let surface_unknown = format!(
        r#"{{"kind":"ephemeral","user_id":"{owner}","channel_id":"{channel}","components":[],"bogus":1}}"#
    );
    let message = Uuid::new_v4();
    let options_path = format!("/api/apps/v1/options/{}", Uuid::new_v4());
    let edit_path = format!("/api/apps/v1/messages/{message}");
    let reaction_path = format!("/api/apps/v1/messages/{message}/reactions");
    for (token, method, path, content_type, body) in [
        (&access, "POST", "/api/apps/v1/post-grants", json, "{}"),
        (
            &access,
            "POST",
            "/api/apps/v1/post-grants",
            json,
            grant_unknown.as_str(),
        ),
        (
            &access,
            "POST",
            "/api/apps/v1/post-grants",
            json,
            r#"{"event_id":123}"#,
        ),
        (&access, "POST", "/api/apps/v1/post-grants", None, "{}"),
        (
            &access,
            "POST",
            "/api/apps/v1/post-grants",
            Some("text/plain"),
            "{}",
        ),
        (&access, "POST", "/api/apps/v1/messages", json, "{"),
        (
            &access,
            "PATCH",
            edit_path.as_str(),
            json,
            r#"{"content":5}"#,
        ),
        (
            &fixture_access,
            "POST",
            "/api/apps/v1/surfaces",
            json,
            surface_unknown.as_str(),
        ),
        (
            &fixture_access,
            "POST",
            options_path.as_str(),
            json,
            r#"{"options":"x"}"#,
        ),
        (&access, "DELETE", reaction_path.as_str(), None, ""),
    ] {
        let (status, headers, v) = raw(&router, method, path, token, content_type, body).await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "{method} {path} {body}: {v}"
        );
        let header = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_owned()
        };
        assert!(
            header("content-type").starts_with("application/json") && v["error"].is_string(),
            "{method} {path} {body}: {headers:?} {v}"
        );
        // Like every App API answer, the converted error is not stored by caches or proxies.
        assert_eq!(
            header("cache-control"),
            "private, no-store",
            "{method} {path} {body}"
        );
    }
    // Answers the middleware does not convert keep their headers; a path no route matches is not stored either.
    let (status, headers, v) = raw(&router, "GET", "/api/apps/v1/auth", &access, None, "").await;
    assert_eq!(status, StatusCode::OK, "{v}");
    // The value the route's own layers set is kept (the middleware adds one only when there is none).
    assert!(
        headers
            .get("cache-control")
            .unwrap()
            .to_str()?
            .contains("no-store"),
        "{headers:?}"
    );
    assert!(
        headers
            .get("content-type")
            .unwrap()
            .to_str()?
            .starts_with("application/json")
    );
    let (status, headers, _) = raw(
        &router,
        "GET",
        "/api/apps/v1/no-such-route",
        &access,
        None,
        "",
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(
        headers
            .get("cache-control")
            .unwrap()
            .to_str()?
            .contains("no-store"),
        "{headers:?}"
    );
    Ok(())
}

#[tokio::test]
async fn zap_separates_preview_publication_and_version_consent() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.web_origin = Some("https://web.example.org:8443".into());
    // Eight contenders, a lock holder and an observer, even with DB_MAX_POOL_SIZE=1.
    let db = backend::db::init_db_with_pool(&config.database_url, 10).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());
    let owner = Uuid::new_v4().to_string();
    let reader = Uuid::new_v4().to_string();
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    for actor in [owner.as_str(), reader.as_str(), admin] {
        let (status, _) = req(&app, "POST", "/api/users", actor, json!({
            "id":actor,"user_name":format!("zap_{}",Uuid::new_v4().simple()),"display_name":"ZAP tester"
        })).await;
        assert!(status.is_success() || actor == admin);
    }

    let (status, created) = req(
        &app,
        "POST",
        "/api/apps",
        &owner,
        json!({
            "name": "ZAP checklist test",
            "manifest": {"scopes":["ui:write"],"events":[],"transport":"websocket"}
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let id = created["id"].as_str().unwrap();
    let public = format!("/api/zap/{id}");
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha256};
    // File content remains base64 through registration, detail lookup and launch, even with NUL.
    let html = "<!doctype html><link rel=stylesheet href=theme.css><h1>ZAP\0</h1>";
    let css = "h1 { color: green }";
    let file_hash = |bytes: &[u8]| {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    let index = format!(
        "index.html\n{}\ntheme.css\n{}\n",
        file_hash(html.as_bytes()),
        file_hash(css.as_bytes())
    );
    let definition = json!({
        "label":"1.0.0",
        "definition": {
            "manifest": {"api":2,"entry":"index.html","sha256":file_hash(index.as_bytes()),"bytes":html.len()+css.len()},
            "files": {"index.html": STANDARD.encode(html), "theme.css": STANDARD.encode(css)}
        }
    });
    let mut invalid_label = definition.clone();
    invalid_label["label"] = json!("a\0b");
    let (status, _) = req(
        &app,
        "POST",
        &format!("{public}/versions"),
        &owner,
        invalid_label,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, first) = req(
        &app,
        "POST",
        &format!("{public}/versions"),
        &owner,
        definition.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    let first = first["id"].as_str().unwrap();
    let version = format!("{public}/versions/{first}");
    for (path, actor, body, expected) in [
        (
            format!("{version}/preview"),
            owner.as_str(),
            Value::Null,
            StatusCode::OK,
        ),
        (
            format!("{version}/preview"),
            reader.as_str(),
            Value::Null,
            StatusCode::FORBIDDEN,
        ),
        (
            format!("{public}/run"),
            reader.as_str(),
            json!({"version":first}),
            StatusCode::NOT_FOUND,
        ),
        (
            format!("{version}/submit"),
            owner.as_str(),
            Value::Null,
            StatusCode::OK,
        ),
        (
            format!("{version}/approve"),
            owner.as_str(),
            Value::Null,
            StatusCode::FORBIDDEN,
        ),
        (
            format!("{version}/approve"),
            admin,
            Value::Null,
            StatusCode::OK,
        ),
        (
            format!("{version}/publish"),
            admin,
            Value::Null,
            StatusCode::CONFLICT,
        ),
        (
            format!("/api/apps/{id}/actions/submit"),
            owner.as_str(),
            Value::Null,
            StatusCode::OK,
        ),
        (
            format!("/api/apps/{id}/actions/install"),
            admin,
            json!({"revision":1}),
            StatusCode::OK,
        ),
        (
            format!("{version}/publish"),
            admin,
            Value::Null,
            StatusCode::OK,
        ),
        (
            format!("{public}/run"),
            reader.as_str(),
            json!({"version":first}),
            StatusCode::NOT_FOUND,
        ),
        (
            format!("{public}/consent"),
            reader.as_str(),
            json!({"version":first}),
            StatusCode::OK,
        ),
        (
            format!("{public}/run"),
            owner.as_str(),
            json!({"version":first}),
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, result) = req(&app, "POST", &path, actor, body).await;
        assert_eq!(status, expected, "{path}: {result}");
    }

    let (status, result) = req(
        &app,
        "POST",
        &format!("{public}/run"),
        &reader,
        json!({"version":first}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(
        result["package"]["files"]["theme.css"],
        STANDARD.encode(css)
    );
    assert_eq!(result["web_origin"], "https://web.example.org:8443");

    let (_, original_versions) = req(
        &app,
        "GET",
        &format!("{public}/versions"),
        admin,
        Value::Null,
    )
    .await;
    let original_release = original_versions["items"][0]["release_id"]
        .as_str()
        .unwrap();

    let mut updated = definition.clone();
    updated["label"] = json!("2.0.0");
    updated["definition"]["manifest"]["scopes"] = json!(["network"]);
    updated["definition"]["manifest"]["origins"] = json!(["https://example.org"]);
    for (key, value) in [
        ("sha256", json!("wrong")),
        ("bytes", json!(0)),
        ("entry", json!("unknown")),
        ("origins", json!(["http://example.org"])),
        ("origins", json!(["https://127.0.0.1"])),
        ("scopes", json!(["undeclared"])),
    ] {
        let mut invalid = updated.clone();
        invalid["definition"]["manifest"][key] = value;
        assert_eq!(
            req(&app, "POST", &format!("{public}/versions"), &owner, invalid)
                .await
                .0,
            StatusCode::BAD_REQUEST,
            "invalid manifest field {key}"
        );
    }
    let (_, candidate) = req(&app, "POST", &format!("{public}/versions"), &owner, updated).await;
    let candidate = candidate["id"].as_str().unwrap();
    let (status, preview) = req(
        &app,
        "POST",
        &format!("{public}/versions/{candidate}/preview"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(preview["web_origin"], "https://web.example.org:8443");
    assert_eq!(
        preview["package"]["files"]["index.html"],
        STANDARD.encode(html)
    );
    for (operation, actor) in [
        ("submit", owner.as_str()),
        ("approve", admin),
        ("publish", admin),
    ] {
        let path = format!("{public}/versions/{candidate}/{operation}");
        let (status, result) = req(&app, "POST", &path, actor, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{path}: {result}");
    }
    for (version, expected) in [
        (first, StatusCode::NOT_FOUND),
        (candidate, StatusCode::NOT_FOUND),
    ] {
        let (status, _) = req(
            &app,
            "POST",
            &format!("{public}/run"),
            &reader,
            json!({"version":version}),
        )
        .await;
        assert_eq!(status, expected);
    }
    let network = json!({"version":candidate,"url":"https://example.net/path","method":"GET"});
    let socket =
        json!({"version":candidate,"url":"wss://example.net/socket","messages":[],"receive":1});
    for (method, path, body, expected) in [
        ("POST", "request", network.clone(), StatusCode::NOT_FOUND),
        (
            "POST",
            "consent",
            json!({"version":candidate}),
            StatusCode::OK,
        ),
        (
            "POST",
            "run",
            json!({"version":candidate,"check":"network"}),
            StatusCode::OK,
        ),
        (
            "POST",
            "run",
            json!({"version":candidate,"check":"clipboard"}),
            StatusCode::FORBIDDEN,
        ),
        ("POST", "request", network.clone(), StatusCode::FORBIDDEN),
        ("POST", "socket", socket.clone(), StatusCode::FORBIDDEN),
        (
            "DELETE",
            "consent",
            json!({"version":candidate}),
            StatusCode::OK,
        ),
        ("POST", "request", network, StatusCode::NOT_FOUND),
        ("POST", "socket", socket, StatusCode::NOT_FOUND),
    ] {
        let (status, result) = req(&app, method, &format!("{public}/{path}"), &reader, body).await;
        assert_eq!(status, expected, "{method} {path}: {result}");
    }
    // The approved origin is checked first. A malformed body then fails before
    // dialing the origin, proving WebP passed the same media type check as PNG.
    let (status, result) = req(
        &app,
        "POST",
        &format!("{public}/consent"),
        &reader,
        json!({"version":candidate}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    // Change each condition independently while keeping the release and consent.
    // An unauthorized network call must stop before even validating its origin.
    for (change, restore) in [
        ("active=false", "active=true"),
        ("revision=revision+1", "revision=revision-1"),
        ("scopes='[]'", r#"scopes='["ui:write"]'"#),
    ] {
        let set = |assignment: &str| {
            format!(
                "UPDATE app_installations SET {assignment} WHERE app_id=$1 RETURNING '{{}}'::text"
            )
        };
        sql(&state, &set(change), &[id]).await?;
        for (route, body) in [
            ("run", json!({"version":candidate,"check":"runtime"})),
            (
                "request",
                json!({"version":candidate,"url":"https://example.net","method":"GET"}),
            ),
            (
                "socket",
                json!({"version":candidate,"url":"wss://example.net","receive":1}),
            ),
        ] {
            assert_eq!(
                req(&app, "POST", &format!("{public}/{route}"), &reader, body)
                    .await
                    .0,
                StatusCode::NOT_FOUND,
                "{change} {route}"
            );
        }
        sql(&state, &set(restore), &[id]).await?;
        assert_eq!(
            req(
                &app,
                "POST",
                &format!("{public}/run"),
                &reader,
                json!({"version":candidate,"check":"runtime"})
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    let (status, result) = req(
        &app,
        "POST",
        &format!("{public}/socket"),
        &reader,
        json!({
            "version": candidate,
            "url": "wss://example.org/socket",
            "messages": vec!["\u{0001}".repeat(32 * 1024); 2],
            "receive": 1
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(result["error"], "ZAP socket message limit exceeded");
    let (status, result) = req(
        &app,
        "POST",
        &format!("{public}/request"),
        &reader,
        json!({
            "version": candidate,
            "url": "https://example.org/upload",
            "method": "POST",
            "content_type": "image/webp",
            "body": "not base64"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(result["error"], "Invalid request body or size");
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("{version}/publish"),
            admin,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("{public}/run"),
            &reader,
            json!({"version":first})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("{public}/stop"),
            admin,
            json!({"version_id":candidate,"release_id":original_release})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("{public}/stop"),
            admin,
            json!({"version_id":first,"release_id":original_release}),
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let settings = format!("/api/apps/{id}");
    let (status, result) = req(
        &app,
        "PATCH",
        &settings,
        &owner,
        json!({
            "name":"Updated ZAP App",
            "manifest":{"scopes":["ui:write","users:write"],"events":[],"transport":"websocket"}
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    for (path, actor, body) in [
        (
            format!("{settings}/actions/submit"),
            owner.as_str(),
            Value::Null,
        ),
        (
            format!("{settings}/actions/install"),
            admin,
            json!({"revision":2}),
        ),
    ] {
        let (status, result) = req(&app, "POST", &path, actor, body).await;
        assert_eq!(status, StatusCode::OK, "{path}: {result}");
    }
    let (status, versions) = req(
        &app,
        "GET",
        &format!("{public}/versions"),
        admin,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{versions}");
    assert!(versions["items"].as_array().unwrap().iter().any(|row| {
        row["id"] == first && row["status"] == "approved" && row["published"] == false
    }));
    assert_eq!(
        req(&app, "GET", &public, &reader, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("{version}/publish"),
            admin,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    let (status, versions) = req(
        &app,
        "GET",
        &format!("{public}/versions"),
        admin,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{versions}");
    assert!(
        versions["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| { row["id"] == first && row["published"] == true })
    );
    let latest_release = versions["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == first)
        .unwrap()["release_id"]
        .as_str()
        .unwrap();
    assert_ne!(latest_release, original_release);
    let (status, manifest) = req(
        &app,
        "GET",
        &format!("{public}/versions/{first}/manifest"),
        admin,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(manifest["sha256"].is_string());
    assert!(!manifest.as_object().unwrap().contains_key("files"));
    assert_eq!(
        req(
            &app,
            "GET",
            &format!("{public}/versions/{first}/manifest"),
            &reader,
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        req(
            &app,
            "POST",
            &format!("{public}/stop"),
            admin,
            json!({"version_id":first,"release_id":latest_release})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        req(&app, "GET", &public, &reader, Value::Null).await.0,
        StatusCode::NOT_FOUND
    );
    let versions_path = format!("{public}/versions");
    // Two versions were registered above. Fill all but the final slot.
    for _ in 2..63 {
        let (status, response) =
            req(&app, "POST", &versions_path, &owner, definition.clone()).await;
        assert_eq!(status, StatusCode::OK, "{response}");
    }
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    crate::test_db::query(
        &mut hold,
        "SELECT '{}'::text FROM apps WHERE id=$1 FOR UPDATE",
        &[id],
    )
    .await?;
    let holder = backend_pid(&mut hold).await?;
    let mut attempts = tokio::task::JoinSet::new();
    for _ in 0..8 {
        let (app, path, owner, body) = (
            app.clone(),
            versions_path.clone(),
            owner.clone(),
            definition.clone(),
        );
        attempts.spawn(async move { req(&app, "POST", &path, &owner, body).await });
    }
    let mut waiting = 0;
    for _ in 0..100 {
        waiting = lock_waiters(&state, &holder, "%FROM apps%FOR NO KEY UPDATE%").await?;
        if waiting >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    hold.commit().await?;
    assert!(waiting >= 2, "registrations must contend on the App row");
    let mut accepted = 0;
    while let Some(attempt) = attempts.join_next().await {
        let (status, response) = attempt?;
        if status == StatusCode::OK {
            accepted += 1;
        } else {
            assert_eq!(status, StatusCode::CONFLICT, "{response}");
            assert!(
                response.to_string().contains("at most 64 versions"),
                "{response}"
            );
        }
    }
    assert_eq!(accepted, 1);
    let (status, response) = req(
        &app,
        "POST",
        &format!("/api/apps/{id}/actions/delete"),
        &owner,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{response}");
    for (method, path, body) in [
        ("GET", versions_path.clone(), Value::Null),
        ("POST", versions_path, definition),
        ("POST", format!("{version}/preview"), Value::Null),
    ] {
        let (status, response) = req(&app, method, &path, &owner, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}: {response}");
    }
    Ok(())
}

#[tokio::test]
#[ignore = "Isolated PostgreSQL with ZOO_NOTIFY_MODE=dedicated"]
async fn unjoined_context_expiring_during_push_enqueue_aborts_post() -> anyhow::Result<()> {
    assert_eq!(std::env::var("ZOO_NOTIFY_MODE")?, "dedicated");
    let _switch = UNJOINED_SWITCH.read().await;
    let (state, router, owner, ..) = fixture().await?;
    let (_, installation, token, channel, command) =
        unjoined_app(&router, &state, &owner, "Outbox bot").await?;
    let event =
        delivered_command(&router, &state, &installation, &owner, &command, &channel).await?;
    sql(&state,"UPDATE user_channel_notification_settings SET notification_level='all' WHERE user_id=$1 AND channel_id=$2 RETURNING '{}'::text",&[&owner,&channel]).await?;
    sql(&state,"INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES($1,$1,'https://example.invalid/'||$1,now()) RETURNING '{}'::text",&[&owner]).await?;
    let control =
        delivered_command(&router, &state, &installation, &owner, &command, &channel).await?;
    let (status, value) = req(
        &router,
        "POST",
        "/api/apps/v1/messages",
        &token,
        json!({"channel_id":channel,"content":"in time","context":{"event_id":control}}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let jobs = "SELECT json_build_object('id',id)::text FROM notify_jobs WHERE job->>'device'=$1";
    let before = sql(&state, jobs, &[&owner]).await?;
    assert_eq!(before.len(), 1);
    let mut db = state.db.clone();
    let mut hold = db.transaction().await?;
    let holder = backend_pid(&mut hold).await?;
    toasty::sql::statement("LOCK notify_jobs IN SHARE MODE")
        .exec(&mut hold)
        .await?;
    let id = Uuid::new_v4().to_string();
    let body =
        json!({"id":id,"channel_id":channel,"content":"outbox wait","context":{"event_id":event}});
    let post =
        tokio::spawn(
            async move { req(&router, "POST", "/api/apps/v1/messages", &token, body).await },
        );
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while lock_waiters(&state, &holder, "%notify_jobs%").await? == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    sql(&state,"UPDATE app_deliveries SET first_delivered_at=first_delivered_at-interval '20 minutes' WHERE installation_id=$1 AND event_id=$2 RETURNING '{}'::text",&[&installation,&event]).await?;
    hold.commit().await?;
    let (status, value) = post.await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");
    assert_eq!(code(&value), "APP_CONTEXT_EXPIRED");
    assert!(
        sql(
            &state,
            "SELECT '{}'::text FROM messages WHERE id=$1",
            &[&id]
        )
        .await?
        .is_empty()
    );
    assert_eq!(sql(&state, jobs, &[&owner]).await?, before);
    Ok(())
}

#[tokio::test]
async fn authorization_rechecks_after_waiting_for_the_rate_limit_row() -> anyhow::Result<()> {
    for pending in [true, false] {
        let (state, app, _, _, id, access, _) = fixture().await?;
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        let holder = backend_pid(&mut tx).await?;
        // Hold both windows so crossing a minute boundary cannot skip the wait.
        toasty::sql::statement(
            "INSERT INTO app_rate_limits(installation_id,window_start,requests)
        SELECT i.id,date_trunc('minute',now())+delta,1 FROM app_installations i
        CROSS JOIN (VALUES(interval '0 minutes'),(interval '1 minute')) AS windows(delta)
        WHERE i.app_id=$1 ON CONFLICT(installation_id,window_start) DO UPDATE SET requests=1",
        )
        .bind(id.as_str())
        .exec(&mut tx)
        .await?;
        let request = tokio::spawn(async move {
            req(&app, "GET", "/api/apps/v1/auth", &access, Value::Null).await
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while lock_waiters(&state, &holder, "%app_rate_limits%").await? == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        if pending {
            sql(
                &state,
                "UPDATE apps SET status='pending' WHERE id=$1 RETURNING '{}'::text",
                &[&id],
            )
            .await?;
        } else {
            sql(&state,"UPDATE app_credentials SET revoked_at=now() WHERE installation_id=(SELECT id FROM app_installations WHERE app_id=$1) RETURNING '{}'::text",&[&id]).await?;
        }
        tx.commit().await?;
        let (status, body) = request.await?;
        if pending {
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
            assert_eq!(body["code"], "APP_PENDING_APPROVAL", "{body}");
        } else {
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }
    }
    Ok(())
}

#[tokio::test]
async fn live_credential_binds_the_token_to_its_installation_and_scopes() -> anyhow::Result<()> {
    let (state, _, _, _, app, _, _) = fixture().await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let row = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('credential',t.id,'installation',i.id)::text
        FROM app_installations i JOIN app_credentials t ON t.installation_id=i.id
        WHERE i.app_id=$1 AND t.user_id IS NULL AND t.revoked_at IS NULL",
        &[&app],
    )
    .await?;
    let credential = row["credential"].as_str().unwrap();
    let installation = row["installation"].as_str().unwrap();
    citadel_apps::test_support::live_credential(
        &mut tx,
        credential,
        installation,
        &["messages:read"],
    )
    .await?;
    for (requested, scope) in [("other", "messages:read"), (installation, "users:read")] {
        assert!(matches!(
            citadel_apps::test_support::live_credential(&mut tx, credential, requested, &[scope])
                .await
                .map_err(backend::error::AppError::from),
            Err(backend::error::AppError::Unauthorized(_))
        ));
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires an isolated DB, an mTLS federation worker and a public HTTPS fixture"]
async fn zap_public_api_uses_dedicated_worker() -> anyhow::Result<()> {
    use anyhow::Context;
    let url = std::env::var("ZAP_RPC_TEST_FIXTURE_URL")?;
    let origin = reqwest::Url::parse(&url)?.origin().ascii_serialization();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let modes = backend::integrations::Modes::for_api(backend::roles::ApiRole::resolve(
        &config.environment,
        &["--local".to_owned()],
    )?);
    assert!(std::env::var("FEDERATION_WORKER_URL")?.starts_with("https://"));
    let worker_db = std::env::var("ZAP_RPC_TEST_WORKER_DATABASE_URL")?;
    let mut role_db = backend::db::init_db_with_pool(&worker_db, 1).await?;
    let mut role_tx = role_db.transaction().await?;
    assert_eq!(
        test_db::one(
            &mut role_tx,
            "SELECT json_build_object('role',current_user)::text",
            &[]
        )
        .await?["role"],
        "zoo_federation_worker"
    );
    drop(role_tx);
    drop(role_db);

    let rpc = reqwest::Url::parse(&std::env::var("FEDERATION_WORKER_URL")?)?;
    let port = rpc.port().expect("explicit test RPC port");
    let probe = std::env::var("ZAP_RPC_TEST_PROBE_PORT")?;
    let mut worker = tokio::process::Command::new(env!("CARGO_BIN_EXE_zoo_federation_worker"))
        .env_remove("FEDERATION_WORKER_URL")
        .env("DATABASE_URL", worker_db)
        .env("DB_MAX_POOL_SIZE", "3")
        .env("FEDERATION_RPC_BIND", format!("127.0.0.1:{port}"))
        .env(
            "FEDERATION_RPC_CERT",
            std::env::var_os("ZAP_RPC_TEST_WORKER_CERT")
                .context("missing worker certificate path")?,
        )
        .env(
            "FEDERATION_RPC_KEY",
            std::env::var_os("ZAP_RPC_TEST_WORKER_KEY").context("missing worker key path")?,
        )
        .env(
            "FEDERATION_RPC_PEER_CA",
            std::env::var_os("ZAP_RPC_TEST_API_CA").context("missing API CA path")?,
        )
        .env("FEDERATION_WORKER_HOST", "127.0.0.1")
        .env("FEDERATION_WORKER_PORT", &probe)
        .kill_on_drop(true)
        .spawn()?;
    let health = reqwest::Client::builder().no_proxy().build()?;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if health
                .get(format!("http://127.0.0.1:{probe}/healthz"))
                .send()
                .await
                .is_ok_and(|response| response.status().is_success())
            {
                return Ok::<(), anyhow::Error>(());
            }
            anyhow::ensure!(
                worker.try_wait()?.is_none(),
                "federation worker exited during startup"
            );
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await??;

    modes.configure_api(&config)?;
    let mut db = init_db(&config.database_url).await?;
    let user = Uuid::new_v4().to_string();
    let mut tx = db.transaction().await?;
    for statement in [
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)",
        "INSERT INTO apps(id,owner_id,bot_user_id,name,status) VALUES($1,$1,$1,$1,'installed')",
        r#"INSERT INTO app_installations(id,app_id,scopes,revision) VALUES($1,$1,'["ui:write"]',1)"#,
    ] {
        toasty::sql::statement(statement)
            .bind(user.as_str())
            .exec(&mut tx)
            .await?;
    }
    let definition = json!({"manifest":{"api":2,"entry":"index.html","bytes":1,
        "sha256":"","scopes":["network"],"origins":[origin]}});
    toasty::sql::statement("INSERT INTO zap_versions(app_id,id,label,definition,status) VALUES($1,$1,$1,$2,'approved')")
        .bind(user.as_str()).bind(definition.to_string()).exec(&mut tx).await?;
    for statement in [
        "INSERT INTO zap_releases(app_id,version_id,installation_revision) VALUES($1,$1,1)",
        "INSERT INTO zap_consents(app_id,version_id,user_id) VALUES($1,$1,$1)",
    ] {
        toasty::sql::statement(statement)
            .bind(user.as_str())
            .exec(&mut tx)
            .await?;
    }
    tx.commit().await?;
    let app = backend::routes::create_router_with_integrations(AppState::new(db, config), modes);
    let path = format!("/api/zap/{user}/request");
    let (ok, body) = req(
        &app,
        "POST",
        &path,
        &user,
        json!({"version":user,"method":"GET","url":url}),
    )
    .await;
    assert_eq!(ok, StatusCode::OK, "{body}");
    assert_eq!(body["status"], 200);
    assert!(
        body["body"]
            .as_str()
            .is_some_and(|encoded| !encoded.is_empty())
    );
    let (denied, body) = req(
        &app,
        "POST",
        &path,
        &user,
        json!({"version":user,"method":"GET","url":"https://not-approved.invalid/"}),
    )
    .await;
    assert_eq!(denied, StatusCode::FORBIDDEN, "{body}");
    worker.kill().await?;
    let (stopped, body) = req(
        &app,
        "POST",
        &path,
        &user,
        json!({"version":user,"method":"GET","url":url}),
    )
    .await;
    assert_eq!(stopped, StatusCode::BAD_GATEWAY, "{body}");

    Ok(())
}
