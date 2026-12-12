use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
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
    let installs = backend::apps::query(
        &mut tx,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1",
        &[id],
    )
    .await?;
    let installation = installs[0]["id"].as_str().unwrap();
    drop(tx);
    let event = backend::apps::delivery::claim(&db, installation)
        .await?
        .unwrap();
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
    let state = AppState::new(init_db(&config.database_url).await?, config);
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
        StatusCode::UNPROCESSABLE_ENTITY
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
    let pid = backend::apps::one(&mut exit,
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
                let result = backend::apps::one(&mut observer,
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
    let usage = backend::apps::one(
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
    let row = backend::apps::one(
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
    backend::apps::one(
        &mut tx,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING '{}'::text",
        &[&channel],
    )
    .await?;
    let private = backend::apps::one(&mut tx, check, &[home_event]).await?;
    // The bot stays in the channel through the conversion, which needs an E2EE grant.
    backend::apps::one(&mut tx,"INSERT INTO e2ee_bot_grants(channel_id,bot_user_id,granted_by) SELECT $2,bot_user_id,$3 FROM apps WHERE id=$1 RETURNING '{}'::text",&[&id,&channel,&owner]).await?;
    backend::apps::one(
        &mut tx,
        "UPDATE channels SET encrypted=true WHERE id=$1 RETURNING '{}'::text",
        &[&channel],
    )
    .await?;
    let encrypted = backend::apps::one(&mut tx, check, &[home_event]).await?;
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
    let v=backend::apps::one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM app_deliveries WHERE payload::jsonb->'data'->>'id'=$1",&[&rolled_back]).await?;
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
 loop{let mut db=state.db.clone();let mut tx=db.transaction().await.unwrap();let v=backend::apps::one(&mut tx,"SELECT json_build_object('acked',acked_at IS NOT NULL)::text FROM app_deliveries WHERE id=$1",&[event["delivery_id"].as_str().unwrap()]).await.unwrap();if v["acked"]==true{break;}tokio::time::sleep(std::time::Duration::from_millis(20)).await;}
 }).await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    backend::apps::one(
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
    let row = backend::apps::one(
        &mut tx,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1",
        &[&id],
    )
    .await?;
    drop(tx);
    assert!(
        backend::apps::delivery::claim(&state.db, row["id"].as_str().unwrap())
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
    let bot = backend::apps::one(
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
        backend::apps::one(&mut tx, sql, &[&id]).await?;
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
    let rows = backend::apps::query(&mut tx, statement, params).await?;
    tx.commit().await?;
    Ok(rows)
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
    // The bot is not a member, yet the queued event is claimable.
    let claimed = backend::apps::delivery::claim(&state.db, &installation)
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
