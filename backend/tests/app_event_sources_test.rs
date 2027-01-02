//! Exercise mutations through the public API and inspect the resulting durable deliveries.
#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{apps, config::Config, db::init_db, routes::create_router, state::AppState};
use citadel_apps::test_support::delivery as delivery_test;
use delivery_test::DeliveryTarget;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;
static HTTP_WORKER_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test]
async fn malformed_delivery_is_rejected_without_waiting_for_a_connection() -> anyhow::Result<()> {
    let db = backend::db::init_db_with_pool(&Config::from_env().database_url, 1).await?;
    let mut held = db.clone();
    let _transaction = held.transaction().await?;
    for event in [
        json!({"ack_token":"lease","event":{}}),
        json!({"delivery_id":"delivery","ack_token":17,"event":{}}),
        json!({"delivery_id":"delivery","ack_token":"lease","event":null}),
    ] {
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            delivery_test::can_send(&db, &event, DeliveryTarget::Terminal),
        )
        .await?;
        assert!(matches!(result, Err(citadel_apps::AppError::BadRequest(_))));
    }
    Ok(())
}

#[tokio::test]
async fn display_cache_updates_do_not_emit_message_updates() -> anyhow::Result<()> {
    let f = fixture_with_events(json!(["message.created", "message.updated"])).await?;
    let message = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":"Original text"}),
    )
    .await;
    let id = message["data"]["id"].as_str().unwrap();
    ok(
        &f.app,
        "POST",
        &format!("/api/messages/{id}/reactions"),
        &f.owner,
        json!({"emoji":"👍"}),
    )
    .await;
    let before = payloads(&f, &f.channel).await?;
    assert!(
        !before
            .iter()
            .any(|event| event["type"] == "message.updated"),
        "Display cache updates must not look like edits: {before:?}"
    );
    ok(
        &f.app,
        "PATCH",
        &format!("/api/messages/{id}"),
        &f.owner,
        json!({"content":"Edited text"}),
    )
    .await;
    let after = payloads(&f, &f.channel).await?;
    assert_eq!(
        after
            .iter()
            .filter(|event| event["type"] == "message.updated")
            .count(),
        1
    );
    assert!(
        after
            .iter()
            .all(|event| !event.to_string().contains("display_data"))
    );
    Ok(())
}

#[tokio::test]
async fn app_message_shapes_exclude_display_data_with_and_without_metadata_scope()
-> anyhow::Result<()> {
    let f = fixture().await?;
    let message = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":"Shape projection boundary","metadata":{"event_type":"shape_scope_marker","event_payload":{}}}),
    )
    .await;
    let mid = message["data"]["id"].as_str().unwrap();
    for metadata_allowed in [false, true] {
        let mut scopes = vec!["messages:read"];
        if metadata_allowed {
            scopes.push("metadata:read");
        }
        let token = reconfigure(
            &f,
            json!({"scopes":scopes,"events":[],"transport":"websocket"}),
        )
        .await?;
        let response = f.app.clone().oneshot(
            Request::builder()
                .uri(format!("/api/apps/v1/shapes/messages?channel_id={}&offset=-1&columns=display_data,metadata&_app_metadata_allowed=true", f.channel))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())?,
        ).await?;
        let status = response.status();
        if !status.is_success() {
            let bytes = to_bytes(response.into_body(), usize::MAX).await?;
            panic!(
                "App Shape returned {status}: {}",
                String::from_utf8_lossy(&bytes)
            );
        }
        let schema: Value = serde_json::from_str(
            response
                .headers()
                .get("electric-schema")
                .unwrap()
                .to_str()?,
        )?;
        assert!(schema.get("content").is_some());
        assert!(schema.get("display_data").is_none());
        assert_eq!(schema.get("metadata").is_some(), metadata_allowed);
        let bytes = to_bytes(response.into_body(), usize::MAX).await?;
        let rows: Value = serde_json::from_slice(&bytes)?;
        let row = rows
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["value"]["id"] == mid)
            .expect("message in initial snapshot");
        assert_eq!(row["value"]["content"], "Shape projection boundary");
        assert!(row["value"].get("display_data").is_none());
        assert_eq!(row["value"].get("metadata").is_some(), metadata_allowed);
    }
    // Revoke after obtaining the response but before polling its first chunk.
    let token = reconfigure(
        &f,
        json!({"scopes":["messages:read"],"events":[],"transport":"websocket"}),
    )
    .await?;
    let pending = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/apps/v1/shapes/messages?channel_id={}&offset=-1",
                    f.channel
                ))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())?,
        )
        .await?;
    assert!(pending.status().is_success());
    let mut db = f.state.db.clone();
    toasty::sql::statement("UPDATE app_credentials SET revoked_at=now() WHERE installation_id=$1")
        .bind(f.installation.as_str())
        .exec(&mut db)
        .await?;
    assert!(to_bytes(pending.into_body(), usize::MAX).await?.is_empty());
    // The user-facing Shape still needs the joined projection to render.
    let response = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/shapes/messages?channel_id={}&offset=-1",
                    f.channel
                ))
                .header("x-dev-user", &f.owner)
                .body(Body::empty())?,
        )
        .await?;
    assert!(response.status().is_success());
    let schema: Value = serde_json::from_str(
        response
            .headers()
            .get("electric-schema")
            .unwrap()
            .to_str()?,
    )?;
    assert!(schema.get("display_data").is_some());
    Ok(())
}

#[tokio::test]
async fn special_message_events_exclude_the_joined_display_projection() -> anyhow::Result<()> {
    let f = fixture().await?;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let bot = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('name',user_name)::text FROM users WHERE id=$1",
        &[&f.bot],
    )
    .await?;
    drop(tx);
    let message = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":format!("@{} https://example.com/item",bot["name"].as_str().unwrap())}),
    ).await;
    let mid = message["data"]["id"].as_str().unwrap();
    let mut tx = db.transaction().await?;
    let cached = crate::test_db::one(
        &mut tx,
        "SELECT display_data::text FROM messages WHERE id=$1",
        &[mid],
    )
    .await?;
    assert_eq!(cached["author"]["id"], f.owner);
    drop(tx);
    // Inspect the durable payload for both special paths.
    let events = payloads(&f, &f.channel).await?;
    for kind in ["app.mentioned", "link.shared"] {
        let event = events
            .iter()
            .find(|event| event["type"] == kind)
            .expect(kind);
        assert_eq!(event["data"]["id"], mid);
        if kind == "app.mentioned" {
            assert_eq!(event["data"]["content"], message["data"]["content"]);
        } else {
            assert_eq!(event["data"]["links"], json!(["https://example.com/item"]));
            assert!(event["data"].get("content").is_none());
        }
        assert!(
            event["data"].get("display_data").is_none(),
            "{kind}: {event}"
        );
    }
    // The current event source already strips the projection. Exercise the
    // retained legacy trigger function too, using a transaction-local table
    // so the global messages triggers and other tests remain untouched.
    let mut tx = db.transaction().await?;
    toasty::sql::statement(
        "CREATE TEMP TABLE legacy_special_messages (LIKE messages INCLUDING DEFAULTS) ON COMMIT DROP",
    )
    .exec(&mut tx)
    .await?;
    toasty::sql::statement("CREATE TRIGGER legacy_special_events AFTER INSERT ON legacy_special_messages FOR EACH ROW EXECUTE FUNCTION enqueue_app_special_message()")
        .exec(&mut tx).await?;
    toasty::sql::statement(
        "INSERT INTO legacy_special_messages SELECT * FROM messages WHERE id=$1",
    )
    .bind(mid)
    .exec(&mut tx)
    .await?;
    let events = crate::test_db::query(&mut tx,
        "SELECT payload::text FROM app_deliveries WHERE installation_id=$1 AND event_type IN ('app.mentioned','link.shared') AND payload::jsonb->'data'->>'id'=$2",
        &[&f.installation, mid],
    ).await?;
    assert_eq!(
        events.len(),
        4,
        "Both sources must emit both special events"
    );
    assert!(
        events
            .iter()
            .all(|event| event["data"].get("display_data").is_none())
    );
    Ok(())
}

async fn request(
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
    r = if actor.starts_with("zoo_at_") {
        r.header("authorization", format!("Bearer {actor}"))
    } else {
        r.header("x-dev-user", actor)
    };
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
async fn ok(app: &Router, method: &str, path: &str, actor: &str, body: Value) -> Value {
    let (s, v) = request(app, method, path, actor, body).await;
    assert_eq!(s, StatusCode::OK, "{method} {path}: {v}");
    v
}
struct Fixture {
    state: AppState,
    app: Router,
    owner: String,
    other: String,
    id: String,
    bot: String,
    installation: String,
    token: String,
    grant: String,
    grant_refresh: String,
    channel: String,
}
async fn fixture() -> anyhow::Result<Fixture> {
    fixture_with_events(json!(apps::EVENTS)).await
}

async fn fixture_with_events(events: Value) -> anyhow::Result<Fixture> {
    fixture_with_pool(events, backend::db::configured_max_pool_size()).await
}

async fn fixture_with_pool(events: Value, pool: usize) -> anyhow::Result<Fixture> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let state = AppState::new(
        backend::db::init_db_with_pool(&config.database_url, pool).await?,
        config,
    );
    let app = create_router(state.clone());
    let owner = Uuid::new_v4().to_string();
    let other = Uuid::new_v4().to_string();
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    for actor in [&owner, &other, &admin.to_owned()] {
        let(s,v)=request(&app,"POST","/api/users",actor,json!({"id":actor,"user_name":format!("evt_{}",Uuid::new_v4().simple()),"display_name":"Events"})).await;
        assert!(s == StatusCode::OK || s == StatusCode::CONFLICT, "{v}");
    }
    let manifest = json!({"scopes":apps::SCOPES,"events":events,"transport":"websocket","include_bot_events":true,"user_connections":true,"functions":["echo"],"commands":["event"],"shortcuts":["event"],"message_shortcuts":["event"],"link_domains":["example.com"],"dm_enabled":true,"redirect_uris":["https://example.com/callback"]});
    let created = ok(
        &app,
        "POST",
        "/api/apps",
        &owner,
        json!({"name":"Event coverage","manifest":manifest}),
    )
    .await;
    let id = created["id"].as_str().unwrap().to_owned();
    let bot = created["bot_user_id"].as_str().unwrap().to_owned();
    ok(
        &app,
        "POST",
        &format!("/api/apps/{id}/actions/submit"),
        &owner,
        Value::Null,
    )
    .await;
    ok(
        &app,
        "POST",
        &format!("/api/apps/{id}/actions/install"),
        admin,
        json!({"revision":1}),
    )
    .await;
    let t = ok(
        &app,
        "POST",
        &format!("/api/apps/{id}/actions/token"),
        &owner,
        Value::Null,
    )
    .await;
    let token = t["access_token"].as_str().unwrap().to_owned();
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let i = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('id',id)::text FROM app_installations WHERE app_id=$1",
        &[&id],
    )
    .await?;
    let installation = i["id"].as_str().unwrap().to_owned();
    // Seed the user's explicit consent using the same credential minting code as OAuth.
    let credentials = citadel_apps::test_support::mint(
        &mut tx,
        &installation,
        Some(&owner),
        &json!(apps::SCOPES),
    )
    .await?;
    let grant = credentials["access_token"].as_str().unwrap().to_owned();
    let grant_refresh = credentials["refresh_token"].as_str().unwrap().to_owned();
    tx.commit().await?;
    let c = ok(
        &app,
        "POST",
        "/api/channels",
        &owner,
        json!({"channel_name":format!("evt_{}",Uuid::new_v4().simple()),"is_private":false}),
    )
    .await;
    let channel = c["data"]["id"].as_str().unwrap().to_owned();
    ok(
        &app,
        "POST",
        &format!("/api/apps/{id}/channels/{channel}"),
        &owner,
        Value::Null,
    )
    .await;
    Ok(Fixture {
        state,
        app,
        owner,
        other,
        id,
        bot,
        installation,
        token,
        grant,
        grant_refresh,
        channel,
    })
}
async fn event_types(f: &Fixture) -> anyhow::Result<std::collections::BTreeSet<String>> {
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    Ok(crate::test_db::query(
        &mut tx,
        "SELECT to_json(event_type)::text FROM app_deliveries WHERE installation_id=$1",
        &[&f.installation],
    )
    .await?
    .iter()
    .map(|v| v.as_str().unwrap().to_owned())
    .collect())
}
#[tokio::test]
async fn mutations_produce_authorized_events_and_private_state_requires_consent()
-> anyhow::Result<()> {
    let f = fixture().await?;
    let a = &f.app;
    let u = &f.owner;
    let c = &f.channel;
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    ok(a,"PATCH","/api/users/me/profile",u,json!({"display_name":"Updated","status_text":"Working","status_emoji":"💻","preferences":{"theme":"dark"},"presence":"away","dnd_until":"2099-01-01T00:00:00Z"})).await;
    ok(
        a,
        "PATCH",
        "/api/users/me/profile",
        u,
        json!({"presence":"auto","dnd_until":null}),
    )
    .await;
    ok(a, "POST", "/api/presence/heartbeat", u, json!({})).await;
    ok(
        a,
        "PATCH",
        &format!("/api/users/{}/guest", f.other),
        admin,
        json!({"kind":"multi"}),
    )
    .await;
    ok(
        a,
        "PATCH",
        &format!("/api/channels/{c}/settings"),
        u,
        json!({"topic":"Topic","purpose":"Purpose","posting_policy":"managers"}),
    )
    .await;
    ok(
        a,
        "PATCH",
        &format!("/api/channels/{c}/settings"),
        u,
        json!({"posting_policy":"members"}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/channels/{c}/view"),
        u,
        json!({"open":true}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/channels/{c}/view"),
        u,
        json!({"open":false}),
    )
    .await;
    let m=ok(a,"POST","/api/messages",u,json!({"channel_id":c,"content":"https://example.com/object","metadata":{"event_type":"issue","event_payload":{"id":1}}})).await;
    let mid = m["data"]["id"].as_str().unwrap();
    ok(
        a,
        "POST",
        "/api/messages",
        u,
        json!({"channel_id":c,"content":"reply","parent_id":mid,"broadcast":true,"kind":"emote"}),
    )
    .await;
    ok(
        a,
        "PATCH",
        &format!("/api/messages/{mid}/metadata"),
        u,
        json!({"event_type":"issue","event_payload":{"id":2}}),
    )
    .await;
    ok(
        a,
        "DELETE",
        &format!("/api/messages/{mid}/metadata"),
        u,
        Value::Null,
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/channels/{c}/pins"),
        u,
        json!({"item_type":"message","item_id":mid}),
    )
    .await;
    ok(
        a,
        "DELETE",
        &format!("/api/channels/{c}/pins/message/{mid}"),
        u,
        Value::Null,
    )
    .await;
    ok(
        a,
        "POST",
        "/api/stars",
        u,
        json!({"item_type":"message","item_id":mid}),
    )
    .await;
    ok(
        a,
        "DELETE",
        &format!("/api/stars/message/{mid}"),
        u,
        Value::Null,
    )
    .await;
    let ename = format!("evt-party-parrot-{}", Uuid::new_v4().simple());
    ok(
        a,
        "POST",
        "/api/emojis",
        u,
        json!({"name":ename,"url":format!("/api/emoji-images/{}",Uuid::new_v4())}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/messages/{mid}/reactions"),
        u,
        json!({"emoji":format!(":{ename}:")}),
    )
    .await;
    ok(
        a,
        "DELETE",
        &format!("/api/messages/{mid}/reactions?emoji=%3A{ename}%3A"),
        u,
        Value::Null,
    )
    .await;
    ok(a, "DELETE", &format!("/api/emojis/{ename}"), u, Value::Null).await;
    let group = ok(
        a,
        "POST",
        "/api/usergroups",
        admin,
        json!({"name":"On call","handle":format!("g_{}",Uuid::new_v4().simple())}),
    )
    .await;
    let gid = group["id"].as_str().unwrap();
    ok(
        a,
        "PATCH",
        &format!("/api/usergroups/{gid}"),
        admin,
        json!({"name":"Support","handle":group["handle"]}),
    )
    .await;
    ok(
        a,
        "PUT",
        &format!("/api/usergroups/{gid}/members"),
        admin,
        json!([u]),
    )
    .await;
    ok(
        a,
        "PUT",
        &format!("/api/usergroups/{gid}/members"),
        admin,
        json!([]),
    )
    .await;
    ok(a,"PATCH","/api/workspace",admin,json!({"name":format!("Workspace {}",Uuid::new_v4()),"preferences":{"locale":"ja","revision":Uuid::new_v4().to_string()},"profile_fields":[{"id":"a","label":"A","type":"text"},{"id":"b","label":"B","type":"text"}]})).await;
    ok(a,"PATCH","/api/workspace",admin,json!({"profile_fields":[{"id":"b","label":"B","type":"text"},{"id":"a","label":"A","type":"text"}]})).await;
    ok(
        a,
        "PATCH",
        "/api/workspace",
        admin,
        json!({"profile_fields":[]}),
    )
    .await;
    ok(
        a,
        "POST",
        "/api/invite-requests",
        u,
        json!({"email":"new@example.com","channel_id":c}),
    )
    .await;
    ok(
        a,
        "POST",
        "/api/reminders",
        u,
        json!({"content":"remember","due_at":"2020-01-01T00:00:00Z","channel_id":c}),
    )
    .await;
    apps::events::maintain(&f.state.db).await?;
    let session = ok(
        a,
        "POST",
        "/api/assistant-sessions",
        u,
        json!({"app_id":f.id,"user_id":u,"channel_id":c,"context":{"kind":"channel"}}),
    )
    .await;
    ok(
        a,
        "PATCH",
        &format!(
            "/api/assistant-sessions/{}",
            session["id"].as_str().unwrap()
        ),
        u,
        json!({"title":"Summary","context":{"kind":"thread"},"state":"stopped"}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/apps/{}/context", f.id),
        u,
        json!({"channel_id":c,"context":{"view":"channel"}}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/apps/{}/connection", f.id),
        u,
        json!({"channel_id":c,"connect":true}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/apps/v1/user-connections/{u}"),
        &f.token,
        json!({"connected":true}),
    )
    .await;
    let function = ok(
        a,
        "POST",
        &format!("/api/apps/{}/functions/echo/invoke", f.id),
        u,
        json!({"channel_id":c,"inputs":{"text":"hello"}}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!(
            "/api/apps/v1/function-executions/{}/complete",
            function["id"].as_str().unwrap()
        ),
        &f.token,
        json!({"outputs":{"text":"hello"}}),
    )
    .await;
    ok(
        a,
        "DELETE",
        &format!("/api/channels/{c}/history"),
        u,
        Value::Null,
    )
    .await;
    let types = event_types(&f).await?;
    for name in [
        "user.changed",
        "user.profile_changed",
        "user.status_changed",
        "user.preferences_changed",
        "user.presence_changed",
        "user.manual_presence_changed",
        "user.dnd_changed",
        "user.dnd_changed_public",
        "user.guest_status_changed",
        "channel.created",
        "member.joined",
        "channel.updated",
        "channel.topic_changed",
        "channel.purpose_changed",
        "channel.posting_permissions_changed",
        "conversation.opened",
        "conversation.closed",
        "message.created",
        "message.updated",
        "message.deleted",
        "message.replied",
        "message.thread_broadcast",
        "message.emote",
        "message.metadata_posted",
        "message.metadata_updated",
        "message.metadata_deleted",
        "pin.added",
        "pin.removed",
        "star.added",
        "star.removed",
        "emoji.changed",
        "reaction.added",
        "reaction.removed",
        "usergroup.created",
        "usergroup.updated",
        "usergroup.members_changed",
        "usergroup.self_added",
        "usergroup.self_removed",
        "workspace.renamed",
        "workspace.preferences_changed",
        "workspace.profile_changed",
        "workspace.profile_deleted",
        "workspace.profile_reordered",
        "invite.requested",
        "reminder.created",
        "reminder.fired",
        "assistant.started",
        "assistant.title_changed",
        "assistant.context_changed",
        "assistant.stopped",
        "app.context_changed",
        "user.connection_requested",
        "function.executed",
        "link.shared",
        "channel.history_changed",
    ] {
        assert!(
            types.contains(name),
            "Missing real source event {name}; observed {types:?}"
        );
    }
    // The queued personal events become undeliverable when the user withdraws consent.
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let private=crate::test_db::query(&mut tx,"SELECT json_build_object('type',event_type,'allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE installation_id=$1 AND subject_user_id=$2",&[&f.installation,u]).await?;
    assert!(!private.is_empty());
    assert!(private.iter().all(|v| v["allowed"] == true));
    drop(tx);
    ok(
        a,
        "DELETE",
        &format!("/api/apps/{}/authorization", f.id),
        u,
        Value::Null,
    )
    .await;
    let mut tx = db.transaction().await?;
    let private=crate::test_db::query(&mut tx,"SELECT json_build_object('allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE installation_id=$1 AND subject_user_id=$2",&[&f.installation,u]).await?;
    assert!(private.iter().all(|v| v["allowed"] == false));
    Ok(())
}

#[tokio::test]
async fn channel_aliases_guest_restrictions_and_delivery_reauthorization() -> anyhow::Result<()> {
    let f = fixture().await?;
    let a = &f.app;
    let u = &f.owner;
    let c = &f.channel;
    let admin = backend::auth::DEFAULT_DEV_USER_ID;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    for (name, actor, identity, expected) in [
        ("channel_joined", f.other.as_str(), f.bot.as_str(), false),
        ("channel_joined", f.bot.as_str(), f.bot.as_str(), true),
        (
            "member_joined_channel",
            f.other.as_str(),
            f.bot.as_str(),
            true,
        ),
        ("group_joined", f.bot.as_str(), f.bot.as_str(), false),
    ] {
        let v=crate::test_db::one(&mut tx,"SELECT json_build_object('matches',app_event_matches($1,'member.joined',$2,$3,$4))::text",&[&json!({"events":[name]}).to_string(),c,actor,identity]).await?;
        assert_eq!(v["matches"], expected, "{name}");
    }
    drop(tx);
    ok(
        a,
        "PATCH",
        &format!("/api/users/{}/guest", f.other),
        admin,
        json!({"kind":"single"}),
    )
    .await;
    assert_eq!(
        request(
            a,
            "POST",
            &format!("/api/channels/{c}/join"),
            &f.other,
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            a,
            "GET",
            &format!("/api/channels/{c}"),
            &f.other,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    ok(
        a,
        "PATCH",
        &format!("/api/channels/{c}"),
        u,
        json!({"channel_name":format!("renamed_{}",Uuid::new_v4().simple()),"is_private":true}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/channels/{c}/archive"),
        u,
        Value::Null,
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/channels/{c}/unarchive"),
        u,
        Value::Null,
    )
    .await;
    ok(
        a,
        "POST",
        "/api/apps/v1/dms",
        &f.token,
        json!({"target_user_ids":[u]}),
    )
    .await;
    ok(
        a,
        "POST",
        "/api/messages",
        u,
        json!({"channel_id":c,"content":"pending permission check"}),
    )
    .await;
    let mut tx = db.transaction().await?;
    let pending=crate::test_db::one(&mut tx,"SELECT json_build_object('id',id,'allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE installation_id=$1 AND channel_id=$2 AND event_type='message.created' ORDER BY created_at DESC LIMIT 1",&[&f.installation,c]).await?;
    assert_eq!(pending["allowed"], true);
    drop(tx);
    ok(
        a,
        "DELETE",
        &format!("/api/apps/{}/authorization", f.id),
        u,
        Value::Null,
    )
    .await;
    ok(
        a,
        "DELETE",
        &format!("/api/apps/{}/channels/{c}", f.id),
        u,
        Value::Null,
    )
    .await;
    let mut tx = db.transaction().await?;
    let v=crate::test_db::one(&mut tx,"SELECT json_build_object('allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE id=$1",&[pending["id"].as_str().unwrap()]).await?;
    assert_eq!(v["allowed"], false);
    drop(tx);
    let types = event_types(&f).await?;
    for name in [
        "channel.renamed",
        "channel.privacy_changed",
        "channel.archived",
        "channel.unarchived",
        "conversation.created",
        "member.left",
    ] {
        assert!(types.contains(name), "{name}");
    }
    ok(
        a,
        "PATCH",
        &format!("/api/users/{}/guest", f.other),
        admin,
        json!({"kind":"deactivated"}),
    )
    .await;
    assert_eq!(
        request(a, "GET", "/api/users/me/profile", &f.other, Value::Null)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    // A revoked delegated identity cannot be used even if its opaque token is cached.
    ok(
        a,
        "DELETE",
        &format!("/api/apps/{}/authorization", f.id),
        u,
        Value::Null,
    )
    .await;
    assert_eq!(
        request(a, "GET", "/api/apps/v1/auth", &f.grant, Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    Ok(())
}

#[tokio::test]
async fn file_lifecycle_rate_limit_and_app_administration_have_real_sources() -> anyhow::Result<()>
{
    let f = fixture().await?;
    let a = &f.app;
    let u = &f.owner;
    let c = &f.channel;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let file = Uuid::new_v4().to_string();
    // Completed object storage upload state; no network or fabricated event insertion.
    crate::test_db::one(&mut tx,"INSERT INTO app_files(id,installation_id,user_id,channel_id,object_key,name,content_type,size_bytes,completed) VALUES($1,$2,$3,$4,'private/object/'||$1,'test.txt','text/plain',5,false) RETURNING '{}'::text",&[&file,&f.installation,u,c]).await?;
    crate::test_db::one(
        &mut tx,
        "UPDATE app_files SET completed=true WHERE id=$1 RETURNING '{}'::text",
        &[&file],
    )
    .await?;
    tx.commit().await?;
    ok(
        a,
        "PATCH",
        &format!("/api/apps/v1/files/{file}"),
        &f.token,
        json!({"name":"renamed.txt","description":"A real file"}),
    )
    .await;
    let public = ok(
        a,
        "POST",
        &format!("/api/apps/v1/files/{file}/public-link"),
        &f.token,
        json!({"public":true}),
    )
    .await;
    assert!(
        public["path"]
            .as_str()
            .unwrap()
            .starts_with("/api/public-files/zoo_file_")
    );
    ok(
        a,
        "POST",
        &format!("/api/apps/v1/files/{file}/public-link"),
        &f.token,
        json!({"public":false}),
    )
    .await;
    ok(
        a,
        "DELETE",
        &format!("/api/apps/v1/files/{file}"),
        &f.token,
        Value::Null,
    )
    .await;
    assert_eq!(
        request(
            a,
            "GET",
            &format!("/api/apps/v1/files/{file}"),
            &f.token,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let mut tx = db.transaction().await?;
    let payloads=crate::test_db::query(&mut tx,"SELECT payload::text FROM app_deliveries WHERE installation_id=$1 AND event_type LIKE 'file.%'",&[&f.installation]).await?;
    for p in payloads {
        let text = p.to_string();
        for secret in ["object_key", "public_token_hash", "private/object/key"] {
            assert!(!text.contains(secret), "Leaked {secret}");
        }
    }
    // Cross the documented hourly limit with normal mutations, then check one warning.
    crate::test_db::one(&mut tx,"INSERT INTO app_event_limits VALUES($1,date_trunc('hour',now()),30000) ON CONFLICT(installation_id,window_start) DO UPDATE SET events=30000 RETURNING '{}'::text",&[&f.installation]).await?;
    tx.commit().await?;
    for _ in 0..2 {
        ok(
            a,
            "POST",
            "/api/messages",
            u,
            json!({"channel_id":c,"content":"rate limited"}),
        )
        .await;
    }
    let mut tx = db.transaction().await?;
    let limits=crate::test_db::one(&mut tx,"SELECT json_build_object('warnings',count(*) FILTER(WHERE event_type='app.rate_limited'),'messages',count(*) FILTER(WHERE event_type='message.created'))::text FROM app_deliveries WHERE installation_id=$1",&[&f.installation]).await?;
    assert_eq!(limits["warnings"], 1);
    assert_eq!(limits["messages"], 0);
    crate::test_db::one(
        &mut tx,
        "UPDATE app_event_limits SET events=0 WHERE installation_id=$1 RETURNING '{}'::text",
        &[&f.installation],
    )
    .await?;
    tx.commit().await?;
    let unrelated = ok(
        a,
        "POST",
        "/api/apps",
        u,
        json!({"name":"Another app","manifest":{"scopes":[],"events":[],"transport":"websocket"}}),
    )
    .await;
    let id = unrelated["id"].as_str().unwrap();
    ok(
        a,
        "POST",
        &format!("/api/apps/{id}/actions/submit"),
        u,
        Value::Null,
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/apps/{id}/actions/install"),
        backend::auth::DEFAULT_DEV_USER_ID,
        json!({"revision":1}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/apps/{id}/actions/delete"),
        u,
        Value::Null,
    )
    .await;
    let types = event_types(&f).await?;
    for name in [
        "file.created",
        "file.changed",
        "file.public",
        "file.shared",
        "file.unshared",
        "file.deleted",
        "app.rate_limited",
        "app.requested",
        "app.deleted",
        "app.installed_workspace",
        "app.uninstalled_workspace",
        "bot.added",
    ] {
        assert!(types.contains(name), "Missing {name}: {types:?}");
    }
    assert_eq!(
        request(
            a,
            "POST",
            &format!("/api/apps/{id}/actions/submit"),
            u,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    Ok(())
}

async fn backend_pid(tx: &mut toasty::Transaction<'_>) -> anyhow::Result<i64> {
    let pid = crate::test_db::one(tx, "SELECT to_json(pg_backend_pid())::text", &[]).await?;
    pid.as_i64()
        .ok_or_else(|| anyhow::anyhow!("PostgreSQL backend PID"))
}

async fn wait_for_blocked_session(state: &AppState, blocker: i64) -> anyhow::Result<i64> {
    let mut db = state.db.clone();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let mut observer = db.transaction().await?;
            let blocked = crate::test_db::one(
                &mut observer,
                "SELECT COALESCE(json_agg(pid),'[]'::json)::text FROM pg_stat_activity
                 WHERE datname=current_database() AND wait_event_type='Lock'
                   AND $1::text::int=ANY(pg_blocking_pids(pid))",
                &[&blocker.to_string()],
            )
            .await?;
            observer.rollback().await?;
            let sessions = blocked.as_array().expect("blocked sessions");
            anyhow::ensure!(
                sessions.len() <= 1,
                "multiple sessions blocked by {blocker}: {blocked}"
            );
            if let [session] = sessions.as_slice() {
                return Ok(session.as_i64().expect("blocked backend PID"));
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await?
}

#[tokio::test]
async fn unfurl_rechecks_membership_and_token_after_waiting_for_an_edited_post()
-> anyhow::Result<()> {
    for (change, status) in [
        ("removed", StatusCode::BAD_REQUEST),
        ("membership", StatusCode::NOT_FOUND),
        ("revocation", StatusCode::UNAUTHORIZED),
        ("scope", StatusCode::UNAUTHORIZED),
        ("draft", StatusCode::FORBIDDEN),
        ("pending", StatusCode::FORBIDDEN),
        ("expired_draft", StatusCode::UNAUTHORIZED),
        ("revoked_pending", StatusCode::UNAUTHORIZED),
        ("scope_pending", StatusCode::UNAUTHORIZED),
    ] {
        let f = fixture_with_pool(json!([]), 8).await?;
        let (initial_content, edited_content) = if change == "removed" {
            ("https://example.com/new", "After the link was removed")
        } else {
            ("Before the link was added", "https://example.com/new")
        };
        let message = ok(
            &f.app,
            "POST",
            "/api/messages",
            &f.owner,
            json!({"channel_id":f.channel,"content":initial_content}),
        )
        .await;
        let id = message["data"]["id"].as_str().unwrap();
        let mut db = f.state.db.clone();
        let mut holder = db.transaction().await?;
        crate::test_db::one(
            &mut holder,
            "UPDATE messages SET content=$2 WHERE id=$1 RETURNING '{}'::text",
            &[id, edited_content],
        )
        .await?;
        let router = f.app.clone();
        let path = format!("/api/apps/v1/messages/{id}/unfurls");
        let token = f.token.clone();
        let request = tokio::spawn(async move {
            request(
                &router,
                "POST",
                &path,
                &token,
                json!({"url":"https://example.com/new","card":{"title":"New"}}),
            )
            .await
        });
        wait_for_blocked_session(&f.state, backend_pid(&mut holder).await?).await?;
        match change {
            "membership" => {
                crate::test_db::one(&mut holder,"DELETE FROM channel_user WHERE channel_id=$1 AND user_id=$2 RETURNING '{}'::text",&[&f.channel,&f.bot]).await?;
            }
            "revocation" | "revoked_pending" => {
                crate::test_db::one(&mut holder,"UPDATE app_credentials SET revoked_at=now() WHERE installation_id=$1 AND user_id IS NULL RETURNING '{}'::text",&[&f.installation]).await?;
            }
            "scope" | "scope_pending" => {
                crate::test_db::one(&mut holder,"UPDATE app_credentials SET scopes=(scopes::jsonb-'links:write')::text WHERE installation_id=$1 AND user_id IS NULL RETURNING '{}'::text",&[&f.installation]).await?;
            }
            "expired_draft" => {
                crate::test_db::one(&mut holder,"UPDATE app_credentials SET expires_at=now() WHERE installation_id=$1 AND user_id IS NULL RETURNING '{}'::text",&[&f.installation]).await?;
            }
            "removed" | "draft" | "pending" => {}
            _ => unreachable!(),
        }
        let app_status = match change {
            "draft" | "expired_draft" => Some("draft"),
            "pending" | "revoked_pending" | "scope_pending" => Some("pending"),
            _ => None,
        };
        if let Some(app_status) = app_status {
            crate::test_db::one(
                &mut holder,
                "UPDATE apps SET status=$2 WHERE id=$1 RETURNING '{}'::text",
                &[&f.id, app_status],
            )
            .await?;
        }
        holder.commit().await?;
        let (actual, body) = request.await?;
        assert_eq!(actual, status, "{change}: {body}");
        if change == "removed" {
            assert_eq!(body["error"], "Link is not present in this message");
        }
        if status == StatusCode::FORBIDDEN {
            assert_eq!(body["code"], "APP_PENDING_APPROVAL", "{change}: {body}");
        }
        let mut check = db.transaction().await?;
        let unchanged = crate::test_db::one(&mut check, "SELECT to_json(app_unfurls IS NULL AND NOT EXISTS(SELECT 1 FROM app_link_unfurls WHERE message_id=$1))::text FROM messages WHERE id=$1", &[id]).await?;
        assert_eq!(unchanged, true);
    }
    Ok(())
}

#[tokio::test]
async fn oversized_unfurl_url_is_rejected_without_writing() -> anyhow::Result<()> {
    let f = fixture().await?;
    let compressible_url = format!("https://example.com/object?q={}", "a".repeat(32_768));
    let message = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":compressible_url}),
    )
    .await;
    let id = message["data"]["id"].as_str().unwrap();
    let path = format!("/api/apps/v1/messages/{id}/unfurls");
    // These keys exceed the B-tree page limit and the index tuple format limit, respectively.
    for chunks in [160, 1_024] {
        let query: String = (0..chunks)
            .map(|_| Uuid::new_v4().simple().to_string())
            .collect();
        let url = format!("https://example.com/object?q={query}");
        let message = ok(
            &f.app,
            "POST",
            "/api/messages",
            &f.owner,
            json!({"channel_id":f.channel,"content":url}),
        )
        .await;
        let id = message["data"]["id"].as_str().unwrap();
        let (status, body) = request(
            &f.app,
            "POST",
            &format!("/api/apps/v1/messages/{id}/unfurls"),
            &f.token,
            json!({"url":url,"card":{"title":"Preview"}}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{chunks} chunks: {body}");

        assert_eq!(body["error"], "Link is too long for a preview");

        let mut db = f.state.db.clone();
        let mut tx = db.transaction().await?;
        let unchanged = crate::test_db::one(
            &mut tx,
            "SELECT to_json(app_unfurls IS NULL AND NOT EXISTS(SELECT 1 FROM app_link_unfurls WHERE message_id=$1))::text FROM messages WHERE id=$1",
            &[id],
        )
        .await?;
        assert_eq!(unchanged, true);
    }

    ok(
        &f.app,
        "POST",
        &path,
        &f.token,
        json!({"url":compressible_url,"card":{"title":"Preview"}}),
    )
    .await;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let projection = crate::test_db::one(
        &mut tx,
        "SELECT app_unfurls FROM messages WHERE id=$1",
        &[id],
    )
    .await?;
    assert_eq!(projection[0]["url"], compressible_url);
    Ok(())
}

#[tokio::test]
async fn unfurl_same_key_waits_for_the_unfurl_row_before_locking_the_post() -> anyhow::Result<()> {
    let f = fixture_with_pool(json!([]), 8).await?;
    let message = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":"https://example.com/object"}),
    )
    .await;
    let id = message["data"]["id"].as_str().unwrap();
    let path = format!("/api/apps/v1/messages/{id}/unfurls");
    let original = json!({"url":"https://example.com/object","card":{"title":"Original"}});
    tokio::join!(
        ok(&f.app, "POST", &path, &f.token, original.clone()),
        ok(&f.app, "POST", &path, &f.token, original),
    );
    let mut db = f.state.db.clone();
    let mut legacy = db.transaction().await?;
    crate::test_db::one(&mut legacy,"UPDATE app_link_unfurls SET card='{\"title\":\"Legacy\"}' WHERE message_id=$1 AND installation_id=$2 AND url='https://example.com/object' RETURNING '{}'::text", &[id,&f.installation]).await?;
    let router = f.app.clone();
    let token = f.token.clone();
    let request = tokio::spawn(async move {
        request(
            &router,
            "POST",
            &path,
            &token,
            json!({"url":"https://example.com/object","card":{"title":"Current"}}),
        )
        .await
    });
    wait_for_blocked_session(&f.state, backend_pid(&mut legacy).await?).await?;
    // The legacy writer can still update the message while the request waits on the same unfurl key.
    crate::test_db::one(
        &mut legacy,
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR NO KEY UPDATE NOWAIT",
        &[id],
    )
    .await?;
    crate::test_db::one(&mut legacy,"UPDATE messages SET app_unfurls='[{\"card\":{\"title\":\"Legacy\"}}]' WHERE id=$1 RETURNING '{}'::text",&[id]).await?;
    legacy.commit().await?;
    let (status, body) = request.await?;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mut check = db.transaction().await?;
    let projection = crate::test_db::one(
        &mut check,
        "SELECT app_unfurls FROM messages WHERE id=$1",
        &[id],
    )
    .await?;
    assert_eq!(projection.as_array().unwrap().len(), 1);
    assert_eq!(projection[0]["card"]["title"], "Current");
    let card = crate::test_db::one(&mut check,"SELECT card FROM app_link_unfurls WHERE message_id=$1 AND installation_id=$2 AND url='https://example.com/object'",&[id,&f.installation]).await?;
    assert_eq!(card["title"], "Current");
    Ok(())
}

#[tokio::test]
async fn message_extensions_discard_writes_when_authorization_changes_during_a_post_lock()
-> anyhow::Result<()> {
    let routes = [
        ("files", "POST", json!([])),
        (
            "components",
            "POST",
            json!({"flags":32768,"components":[{"type":10,"content":"changed"}]}),
        ),
        ("metadata", "PATCH", json!({"flag":"changed"})),
    ];
    for (awaits_approval, (suffix, method, payload)) in
        [false, true].into_iter().flat_map(|awaits_approval| {
            routes
                .iter()
                .cloned()
                .map(move |route| (awaits_approval, route))
        })
    {
        let f = fixture_with_pool(json!([]), 8).await?;
        let token = f.token.clone();
        let message = ok(
            &f.app,
            "POST",
            "/api/apps/v1/messages",
            &token,
            json!({"channel_id":f.channel,"content":"Original"}),
        )
        .await;
        let id = message["data"]["id"].as_str().unwrap();
        let mut db = f.state.db.clone();
        let mut holder = db.transaction().await?;
        let snapshot = "SELECT json_build_array(app_attachments,components,metadata,updated_at)::text FROM messages WHERE id=$1";
        let before =
            crate::test_db::one(&mut holder, &format!("{snapshot} FOR NO KEY UPDATE"), &[id])
                .await?;
        let router = f.app.clone();
        let path = format!("/api/apps/v1/messages/{id}/{suffix}");
        let pending =
            tokio::spawn(async move { request(&router, method, &path, &token, payload).await });
        wait_for_blocked_session(&f.state, backend_pid(&mut holder).await?).await?;
        if awaits_approval {
            crate::test_db::one(
                &mut holder,
                "UPDATE apps SET status='pending' WHERE id=$1 RETURNING '{}'::text",
                &[&f.id],
            )
            .await?;
        } else {
            crate::test_db::one(&mut holder,"UPDATE app_credentials SET revoked_at=now() WHERE installation_id=$1 AND user_id IS NULL RETURNING '{}'::text",&[&f.installation]).await?;
        }
        holder.commit().await?;
        let (status, body) = pending.await?;
        if awaits_approval {
            assert_eq!(status, StatusCode::FORBIDDEN, "{suffix}: {body}");
            assert_eq!(body["code"], "APP_PENDING_APPROVAL", "{suffix}: {body}");
        } else {
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{suffix}: {body}");
        }
        let mut after = db.transaction().await?;
        assert_eq!(
            crate::test_db::one(&mut after, snapshot, &[id]).await?,
            before
        );
    }
    Ok(())
}

#[tokio::test]
async fn restoring_unfurls_is_atomic_across_cancellation_and_resend() -> anyhow::Result<()> {
    use backend::components::backfill::{Change, restore};

    let f = fixture_with_pool(json!([]), 8).await?;
    let url = "https://example.com/object";
    let message = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":url}),
    )
    .await;
    let id = message["data"]["id"].as_str().unwrap();
    let path = format!("/api/apps/v1/messages/{id}/unfurls");
    ok(
        &f.app,
        "POST",
        &path,
        &f.token,
        json!({"url":url,"card":{"title":"Backfilled"}}),
    )
    .await;
    let mut db = f.state.db.clone();
    let mut read = db.transaction().await?;
    let snapshot = "SELECT json_build_object('components',u.components,'projection',m.app_unfurls)::text FROM app_link_unfurls u JOIN messages m ON m.id=u.message_id WHERE u.message_id=$1 AND u.installation_id=$2 AND u.url=$3";
    let args = [id, f.installation.as_str(), url];
    let previous = crate::test_db::one(&mut read, snapshot, &args).await?;
    read.rollback().await?;
    let changes = vec![
        Change {
            table: "messages.app_unfurls".into(),
            id: id.into(),
            old: json!("[]"),
            new: previous["projection"].as_str().unwrap().to_owned(),
        },
        Change {
            table: "app_link_unfurls".into(),
            id: json!([id, f.installation, url]).to_string(),
            old: Value::Null,
            new: previous["components"].as_str().unwrap().to_owned(),
        },
    ];
    for cancel in [true, false] {
        let mut holder = db.transaction().await?;
        crate::test_db::one(
            &mut holder,
            "SELECT '{}'::text FROM messages WHERE id=$1 FOR NO KEY UPDATE",
            &[id],
        )
        .await?;
        let restore_db = f.state.db.clone();
        let changes = changes.clone();
        let pending = tokio::spawn(async move { restore(&restore_db, &changes).await });
        let restore_pid =
            wait_for_blocked_session(&f.state, backend_pid(&mut holder).await?).await?;
        assert_eq!(
            crate::test_db::one(&mut holder, snapshot, &args).await?,
            previous
        );
        if cancel {
            pending.abort();
            assert!(pending.await.unwrap_err().is_cancelled());
            holder.commit().await?;
        } else {
            let router = f.app.clone();
            let token = f.token.clone();
            let path = path.clone();
            let resend = tokio::spawn(async move {
                ok(
                    &router,
                    "POST",
                    &path,
                    &token,
                    json!({"url":url,"card":{"title":"Backfilled"}}),
                )
                .await
            });
            wait_for_blocked_session(&f.state, restore_pid).await?;
            holder.commit().await?;
            assert_eq!(pending.await??, 2);
            resend.await?;
        }
        let mut read = db.transaction().await?;
        assert_eq!(
            crate::test_db::one(&mut read, snapshot, &args).await?,
            previous
        );
        read.rollback().await?;
    }
    // A newer projection must prevent reverting the corresponding unfurl.
    let mut changed = changes;
    changed[0].new = "[]".into();
    assert_eq!(restore(&db, &changed).await?, 0);
    let mut read = db.transaction().await?;
    assert_eq!(
        crate::test_db::one(&mut read, snapshot, &args).await?,
        previous
    );
    Ok(())
}

#[tokio::test]
async fn interaction_callbacks_and_remaining_lifecycle_events() -> anyhow::Result<()> {
    let f = fixture().await?;
    let a = &f.app;
    let u = &f.owner;
    let c = &f.channel;
    let created = Uuid::new_v4().to_string();
    ok(a,"POST","/api/users",&created,json!({"id":created,"user_name":format!("new_{}",Uuid::new_v4().simple()),"display_name":"New member"})).await;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let bot = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('name',user_name)::text FROM users WHERE id=$1",
        &[&f.bot],
    )
    .await?;
    drop(tx);
    let m=ok(a,"POST","/api/messages",u,json!({"channel_id":c,"content":format!("@{} https://example.com/object https://example.com/other",bot["name"].as_str().unwrap())})).await;
    let mid = m["data"]["id"].as_str().unwrap();
    ok(
        a,
        "POST",
        &format!("/api/channels/{c}/typing"),
        u,
        json!({"session_id":Uuid::new_v4(),"active":true}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/channels/{c}/read-state"),
        u,
        json!({"message_id":mid}),
    )
    .await;
    let unfurls = format!("/api/apps/v1/messages/{mid}/unfurls");
    let object = json!({"url":"https://example.com/object","card":{"title":"Object"}});
    let other = json!({"url":"https://example.com/other","card":{"title":"Other"}});
    tokio::join!(
        ok(a, "POST", &unfurls, &f.token, object.clone()),
        ok(a, "POST", &unfurls, &f.token, other),
    );
    let mut tx = db.transaction().await?;
    let previews = crate::test_db::one(
        &mut tx,
        "SELECT app_unfurls FROM messages WHERE id=$1",
        &[mid],
    )
    .await?;
    let previews = previews.as_array().expect("unfurls projection");
    assert_eq!(previews.len(), 2);
    for url in ["https://example.com/object", "https://example.com/other"] {
        assert!(previews.iter().any(|preview| preview["url"] == url));
    }
    tx.rollback().await?;
    ok(a, "POST", &unfurls, &f.token, object).await;
    let mut tx = db.transaction().await?;
    let after_retry = crate::test_db::one(
        &mut tx,
        "SELECT app_unfurls FROM messages WHERE id=$1",
        &[mid],
    )
    .await?;
    tx.rollback().await?;
    assert_eq!(after_retry.as_array().expect("unfurls projection").len(), 2);

    for kind in ["details", "comments"] {
        ok(
            a,
            "POST",
            &format!("/api/apps/{}/entities/requests", f.id),
            u,
            json!({"kind":kind,"url":"https://example.com/object","message_id":mid,"channel_id":c}),
        )
        .await;
    }
    ok(
        a,
        "POST",
        &format!("/api/apps/{}/invoke", f.id),
        u,
        json!({"kind":"command","name":"event","channel_id":c}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/apps/{}/invoke", f.id),
        u,
        json!({"kind":"shortcut","name":"event","channel_id":c}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/apps/{}/invoke", f.id),
        u,
        json!({"kind":"home"}),
    )
    .await;
    let post = ok(
        a,
        "POST",
        "/api/apps/v1/messages",
        &f.token,
        json!({"channel_id":c,"content":"Action"}),
    )
    .await;
    let action_mid = post["data"]["id"].as_str().unwrap();
    ok(
        a,
        "POST",
        &format!("/api/apps/v1/messages/{action_mid}/blocks"),
        &f.token,
        json!([{"type":"button","action_id":"inspect","label":"Inspect"}]),
    )
    .await;
    let invocation = ok(
        a,
        "POST",
        &format!("/api/apps/{}/invoke", f.id),
        u,
        json!({"kind":"action","channel_id":c,"message_id":action_mid,"action_id":"inspect"}),
    )
    .await;
    let mut tx = db.transaction().await?;
    let callback = crate::test_db::one(
        &mut tx,
        "SELECT payload::jsonb::text FROM app_deliveries WHERE event_id=$1",
        &[invocation["event_id"].as_str().unwrap()],
    )
    .await?;
    drop(tx);
    let surface=ok(a,"POST","/api/apps/v1/surfaces",&f.token,json!({"kind":"modal","user_id":u,"channel_id":c,"trigger_id":callback["data"]["trigger_id"],"blocks":[{"type":"input","action_id":"answer","label":"Answer"}]})).await;
    ok(a,"POST",&format!("/api/apps/{}/invoke",f.id),u,json!({"kind":"submit","surface_id":surface["id"],"channel_id":c,"values":{"answer":"yes"}})).await;
    // Approval of a changed command registry is the source of commands.changed.
    let mut tx = db.transaction().await?;
    let original = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('manifest',manifest::jsonb)::text FROM apps WHERE id=$1",
        &[&f.id],
    )
    .await?;
    drop(tx);
    let mut manifest = original["manifest"].clone();
    manifest["commands"] = json!(["event", "another"]);
    let _changed = ok(
        a,
        "PATCH",
        &format!("/api/apps/{}", f.id),
        u,
        json!({"name":"Changed bot","manifest":manifest}),
    )
    .await;
    ok(
        a,
        "POST",
        &format!("/api/apps/{}/actions/submit", f.id),
        u,
        Value::Null,
    )
    .await;
    ok(a,"POST",&format!("/api/apps/{}/actions/install",f.id),backend::auth::DEFAULT_DEV_USER_ID,json!({"revision":ok(a,"GET",&format!("/api/apps/{}",f.id),u,Value::Null).await["revision"]})).await;
    ok(a, "DELETE", &format!("/api/channels/{c}"), u, Value::Null).await;
    ok(
        a,
        "POST",
        &format!("/api/apps/{}/actions/disable", f.id),
        u,
        Value::Null,
    )
    .await;
    let types = event_types(&f).await?;
    for name in [
        "user.joined",
        "user.typing",
        "conversation.marked",
        "app.mentioned",
        "entity.details_requested",
        "entity.comments_requested",
        "command.invoked",
        "shortcut.invoked",
        "home.opened",
        "action.invoked",
        "view.submitted",
        "bot.changed",
        "commands.changed",
        "channel.deleted",
        "tokens.revoked",
        "app.installed",
        "app.uninstalled",
    ] {
        assert!(types.contains(name), "Missing {name}: {types:?}");
    }
    Ok(())
}

#[tokio::test]
async fn presence_is_withheld_when_revoked_during_lookup() -> anyhow::Result<()> {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    let f = fixture_with_pool(json!(["app.uninstalled"]), 4).await?;
    let ticket = ok(
        &f.app,
        "POST",
        "/api/apps/v1/socket-ticket",
        &f.token,
        Value::Null,
    )
    .await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let app = f.app.clone();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = format!(
        "ws://{address}/api/apps/v1/socket?ticket={}",
        ticket["ticket"].as_str().unwrap()
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await?;
    let hello: Value = serde_json::from_str(ws.next().await.unwrap()?.to_text()?)?;
    assert_eq!(hello["type"], "hello");

    let mut db = f.state.db.clone();
    let mut holder = db.transaction().await?;
    toasty::sql::statement("LOCK TABLE user_event_settings IN ACCESS EXCLUSIVE MODE")
        .exec(&mut holder)
        .await?;
    ws.send(Message::Text(
        json!({"type":"presence_query","id":"blocked","users":[f.owner]})
            .to_string()
            .into(),
    ))
    .await?;
    tokio::time::timeout(std::time::Duration::from_secs(8),async {
        loop {
            let mut observer=f.state.db.clone();
            let mut tx=observer.transaction().await?;
            let waiting=crate::test_db::one(&mut tx,"SELECT to_json(EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%LEFT JOIN user_event_settings e%'))::text",&[]).await?;
            if waiting==true {break;}
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        anyhow::Ok(())
    }).await??;
    toasty::sql::statement("UPDATE app_credentials SET revoked_at=now() WHERE installation_id=$1")
        .bind(f.installation.as_str())
        .exec(&mut holder)
        .await?;
    holder.commit().await?;
    let response = tokio::time::timeout(std::time::Duration::from_secs(8), ws.next())
        .await?
        .unwrap()?;
    let frame: Value = serde_json::from_str(response.to_text()?)?;
    assert_eq!(frame["request_id"], "blocked", "{frame}");
    assert_eq!(frame["type"], "error", "{frame}");
    assert!(frame.get("users").is_none());
    server.abort();
    Ok(())
}

#[tokio::test]
async fn websocket_control_frames_and_scoped_presence_commands() -> anyhow::Result<()> {
    use anyhow::Context;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    // Avoid unrelated events from other parallel fixtures occupying the socket.
    // ロック保持、claim の待機、無効化の要求が同時に接続を使う。
    let f = fixture_with_pool(
        json!(["app.uninstalled", "tokens.revoked", "app.rate_limited"]),
        backend::db::configured_max_pool_size().max(3),
    )
    .await?;
    let ticket = ok(
        &f.app,
        "POST",
        "/api/apps/v1/socket-ticket",
        &f.token,
        Value::Null,
    )
    .await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let app = f.app.clone();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = format!(
        "ws://{address}/api/apps/v1/socket?ticket={}",
        ticket["ticket"].as_str().unwrap()
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await?;
    let hello: Value = serde_json::from_str(ws.next().await.unwrap()?.to_text()?)?;
    assert_eq!(hello["type"], "hello");
    for kind in ["presence_query", "presence_sub"] {
        ws.send(Message::Text(
            // 重複した ID と存在しない ID を含めても、対象の1人だけを1行で返す。
            json!({"type":kind,"id":kind,"users":[f.owner,"no-such-user",f.owner]})
                .to_string()
                .into(),
        ))
        .await?;
        let snapshot = tokio::time::timeout(std::time::Duration::from_secs(8), async {
            loop {
                let frame = ws.next().await.unwrap().unwrap();
                let v: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                if v["request_id"] == kind {
                    break v;
                }
            }
        })
        .await
        .with_context(|| format!("waiting for {kind} response"))?;
        assert_eq!(snapshot["type"], "presence_snapshot");
        assert_eq!(snapshot["users"][0]["user_id"], f.owner);
        assert_eq!(snapshot["users"].as_array().unwrap().len(), 1, "{snapshot}");
    }
    // Presence is refreshed when a real lease changes.
    ok(
        &f.app,
        "POST",
        "/api/presence/heartbeat",
        &f.owner,
        json!({}),
    )
    .await;
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            let frame = ws.next().await.unwrap().unwrap();
            let v: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if v["type"] == "presence_snapshot" && v["users"][0]["presence"] == "active" {
                break;
            }
        }
    })
    .await
    .context("waiting for active presence subscription update")?;
    exhaust_event_quota(&f).await?;
    // 通常の claim が active の確認を終え、ロック待ちになった時点で無効化する。
    let mut db = f.state.db.clone();
    let mut holder = db.transaction().await?;
    crate::test_db::one(&mut holder,"SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",&[&format!("app-dispatch:{}",f.installation)]).await?;
    tokio::time::timeout(std::time::Duration::from_secs(8),async {
        loop {
            let waiting=crate::test_db::one(&mut holder,"SELECT to_json(EXISTS(SELECT 1 FROM pg_locks l JOIN pg_locks w USING(locktype,database,classid,objid,objsubid) WHERE l.pid=pg_backend_pid() AND l.locktype='advisory' AND NOT w.granted))::text",&[]).await?;
            if waiting==true {break;}
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        anyhow::Ok(())
    }).await??;
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/actions/disable", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    holder.commit().await?;
    let mut terminal_types = Vec::new();
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let Some(Ok(frame)) = ws.next().await else {
                panic!("No goodbye")
            };
            if let Ok(text) = frame.to_text() {
                let v: Value = serde_json::from_str(text).unwrap();
                if v["type"] == "goodbye" {
                    break;
                }
                if v["delivery_id"].is_string() {
                    if matches!(
                        v["event"]["type"].as_str(),
                        Some("app.uninstalled" | "tokens.revoked" | "app.deleted")
                    ) {
                        terminal_types.push(v["event"]["type"].as_str().unwrap().to_owned());
                    }
                    ws.send(Message::Text(
                        json!({"ack":v["delivery_id"],"ack_token":v["ack_token"]})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
                }
            }
        }
    })
    .await
    .context("waiting for terminal events and goodbye")?;
    assert_eq!(
        terminal_types.first().map(String::as_str),
        Some("app.uninstalled")
    );
    assert!(terminal_types.iter().any(|s| s == "tokens.revoked"));
    server.abort();
    Ok(())
}

#[tokio::test]
async fn dispatcher_enforces_quota_without_charging_retries() -> anyhow::Result<()> {
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created","app.rate_limited"],"transport":"websocket"})).await?;
    let mut db = f.state.db.clone();
    // Pin synthetic, acknowledged history inside the quota's lower-bounded window.
    // A transaction's now() is fixed at BEGIN: seeding 30,000 rows can cross the
    // wall-clock hour before claim() starts, which otherwise resets the quota.
    // Moving these rows to the previous window below still verifies expiry.
    let mut tx = db.transaction().await?;
    toasty::sql::statement("UPDATE app_deliveries SET acked_at=now() WHERE installation_id=$1")
        .bind(f.installation.as_str())
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":"queued before the boundary"}),
    )
    .await;
    let mut tx = db.transaction().await?;
    toasty::sql::statement("INSERT INTO app_deliveries(id,event_id,installation_id,event_type,payload,first_delivered_at,acked_at) SELECT gen_random_uuid()::text,gen_random_uuid()::text,$1,'message.created','{}',now()+interval '1 hour',now() FROM generate_series(1,30000)").bind(f.installation.as_str()).exec(&mut tx).await?;
    tx.commit().await?;
    let warning = delivery_test::claim(&f.state.db, &f.installation)
        .await?
        .unwrap();
    assert_eq!(warning["event"]["type"], "app.rate_limited");
    assert!(
        delivery_test::claim(&f.state.db, &f.installation)
            .await?
            .is_none()
    );
    let mut tx = db.transaction().await?;
    toasty::sql::statement("UPDATE app_deliveries SET first_delivered_at=date_trunc('hour',now())-interval '1 second' WHERE installation_id=$1 AND acked_at IS NOT NULL").bind(f.installation.as_str()).exec(&mut tx).await?;
    tx.commit().await?;
    let mut found = false;
    for _ in 0..1000 {
        let Some(delivery) = delivery_test::claim(&f.state.db, &f.installation).await? else {
            break;
        };
        if delivery["event"]["data"]["content"] == "queued before the boundary" {
            found = true;
            break;
        }
    }
    assert!(
        found,
        "Queued source event should resume in the next window"
    );
    Ok(())
}

#[tokio::test]
async fn deployed_registry_and_contracts_match_the_reference_snapshot() -> anyhow::Result<()> {
    let config = Config::from_env();
    let mut db = init_db(&config.database_url).await?;
    let mut tx = db.transaction().await?;
    let mut actual=crate::test_db::query(&mut tx,"SELECT json_build_object('name',name,'scope',required_scope,'audience',audience)::text FROM app_event_types",&[]).await?;
    let mut expected = apps::events::coverage()["native_events"]
        .as_array()
        .unwrap()
        .clone();
    actual.sort_by_key(Value::to_string);
    expected.sort_by_key(Value::to_string);
    assert_eq!(actual, expected);
    let mut actual=crate::test_db::query(&mut tx,"SELECT json_build_object('alias',alias,'event',event,'conversation_kind',conversation_kind)::text FROM app_event_aliases",&[]).await?;
    let mut expected = apps::events::coverage()["aliases"]
        .as_array()
        .unwrap()
        .clone();
    actual.sort_by_key(Value::to_string);
    expected.sort_by_key(Value::to_string);
    assert_eq!(actual, expected);
    let schema: Value = serde_json::from_str(include_str!("../../docs/app-events.schema.json"))?;
    assert_eq!(
        schema["properties"]["event"]["properties"]["type"]["enum"],
        json!(apps::EVENTS)
    );
    Ok(())
}

async fn reconfigure(f: &Fixture, manifest: Value) -> anyhow::Result<String> {
    ok(
        &f.app,
        "PATCH",
        &format!("/api/apps/{}", f.id),
        &f.owner,
        json!({"name":"Review fixture","manifest":manifest}),
    )
    .await;
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/actions/submit", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    let detail = ok(
        &f.app,
        "GET",
        &format!("/api/apps/{}", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/actions/install", f.id),
        backend::auth::DEFAULT_DEV_USER_ID,
        json!({"revision":detail["revision"]}),
    )
    .await;
    Ok(ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/actions/token", f.id),
        &f.owner,
        Value::Null,
    )
    .await["access_token"]
        .as_str()
        .unwrap()
        .to_owned())
}
async fn payloads(f: &Fixture, channel: &str) -> anyhow::Result<Vec<Value>> {
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    Ok(crate::test_db::query(&mut tx,"SELECT payload::text FROM app_deliveries WHERE installation_id=$1 AND channel_id=$2 AND acked_at IS NULL AND expires_at>now()",&[&f.installation,channel]).await?)
}

#[tokio::test]
async fn delegated_consent_never_subscribes_the_app_to_unjoined_private_conversations()
-> anyhow::Result<()> {
    let f = fixture().await?;
    let private = ok(
        &f.app,
        "POST",
        "/api/channels",
        &f.owner,
        json!({"channel_name":format!("private_{}",Uuid::new_v4().simple()),"is_private":true}),
    )
    .await["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let dm = ok(
        &f.app,
        "POST",
        "/api/dms",
        &f.owner,
        json!({"target_user_ids":[f.other]}),
    )
    .await["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    for channel in [&private, &dm] {
        ok(
            &f.app,
            "POST",
            "/api/messages",
            &f.owner,
            json!({"channel_id":channel,"content":"not for this app"}),
        )
        .await;
        assert!(
            payloads(&f, channel).await?.is_empty(),
            "Unjoined private conversation leaked"
        );
    }
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/channels/{private}", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":private,"content":"joined"}),
    )
    .await;
    assert!(
        payloads(&f, &private)
            .await?
            .iter()
            .any(|p| p["type"] == "message.created")
    );
    ok(
        &f.app,
        "DELETE",
        &format!("/api/apps/{}/channels/{private}", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let allowed=crate::test_db::one(&mut tx,"SELECT json_build_object('allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE installation_id=$1 AND channel_id=$2 AND event_type='message.created' LIMIT 1",&[&f.installation,&private]).await?;
    assert_eq!(
        allowed["allowed"], false,
        "Delegated consent must not replace Bot membership at dispatch"
    );
    Ok(())
}

#[tokio::test]
async fn link_callbacks_and_message_streams_obey_their_distinct_read_scopes() -> anyhow::Result<()>
{
    let f = fixture().await?;
    let link_token=reconfigure(&f,json!({"scopes":["links:write"],"events":["link.shared"],"transport":"websocket","link_domains":["example.com"]})).await?;
    let m=ok(&f.app,"POST","/api/messages",&f.owner,json!({"channel_id":f.channel,"content":"secret surrounding text https://example.com/item https://unregistered.example/private"})).await;
    let data = payloads(&f, &f.channel).await?;
    let link = data.iter().find(|p| p["type"] == "link.shared").unwrap();
    assert_eq!(link["data"]["id"], m["data"]["id"]);
    assert_eq!(link["data"]["links"], json!(["https://example.com/item"]));
    assert!(link["data"]["content"].is_null());
    assert!(!link.to_string().contains("secret surrounding"));
    let claimed = delivery_test::claim(&f.state.db, &f.installation)
        .await?
        .unwrap();
    assert_eq!(claimed["event"]["data"]["links"], link["data"]["links"]);
    let credential = socket_credential(&f).await?;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    crate::test_db::query(&mut tx,"UPDATE app_installations SET manifest=(manifest::jsonb-'link_domains')::text WHERE id=$1 RETURNING '{}'::text",&[&f.installation]).await?;
    tx.commit().await?;
    assert!(
        !delivery_test::can_send(&db, &claimed, DeliveryTarget::Session(&credential, "")).await?
    );
    assert_eq!(
        request(
            &f.app,
            "GET",
            &format!(
                "/api/apps/v1/shapes/messages?channel_id={}&offset=-1",
                f.channel
            ),
            &link_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let token=reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created","message.updated","message.replied"],"transport":"websocket"})).await?;
    let m=ok(&f.app,"POST","/api/messages",&f.owner,json!({"channel_id":f.channel,"content":"visible text","metadata":{"event_type":"secret_review_metadata","event_payload":{"ticket":"confidential"}}})).await;
    let mid = m["data"]["id"].as_str().unwrap();
    ok(
        &f.app,
        "PATCH",
        &format!("/api/messages/{mid}"),
        &f.owner,
        json!({"content":"visible edit"}),
    )
    .await;
    ok(&f.app,"POST","/api/messages",&f.owner,json!({"channel_id":f.channel,"content":"reply","parent_id":mid,"metadata":{"event_type":"secret_review_metadata","event_payload":{}}})).await;
    for p in payloads(&f, &f.channel).await? {
        assert!(
            !p.to_string().contains("secret_review_metadata"),
            "Metadata escaped through current/previous/reply data"
        );
    }
    // A real Electric response must use a shape whose selected columns exclude metadata.
    let response = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/api/apps/v1/shapes/messages?channel_id={}&offset=-1",
                    f.channel
                ))
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())?,
        )
        .await?;
    assert!(response.status().is_success());
    let schema = response
        .headers()
        .get("electric-schema")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(!schema.contains("metadata"));
    let bytes = to_bytes(response.into_body(), usize::MAX).await?;
    assert!(!String::from_utf8_lossy(&bytes).contains("secret_review_metadata"));
    Ok(())
}

#[tokio::test]
async fn token_refresh_and_consent_revocation_serialize_on_the_installation() -> anyhow::Result<()>
{
    for authorization_code in [false, true] {
        let f = fixture().await?;
        let grant_body = if authorization_code {
            let code = apps::secret("zoo_code_");
            let verifier = "a".repeat(43);
            use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
            use sha2::{Digest, Sha256};
            let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
            let mut db = f.state.db.clone();
            let mut tx = db.transaction().await?;
            crate::test_db::one(&mut tx,"INSERT INTO app_oauth_codes(code_hash,installation_id,user_id,redirect_uri,code_challenge,scopes,expires_at) SELECT $1,id,$3,'https://example.com/callback',$4,scopes,now()+interval '5 minutes' FROM app_installations WHERE id=$2 RETURNING '{}'::text",&[&apps::hash(&code),&f.installation,&f.owner,&challenge]).await?;
            tx.commit().await?;
            json!({"grant_type":"authorization_code","code":code,"redirect_uri":"https://example.com/callback","code_verifier":verifier})
        } else {
            json!({"grant_type":"refresh_token","refresh_token":f.grant_refresh})
        };
        let mut db = f.state.db.clone();
        let mut barrier = db.transaction().await?;
        citadel_apps::test_support::lock_installation(&mut barrier, &f.installation).await?;
        let router = f.app.clone();
        let mut exchange = tokio::spawn(async move {
            request(&router, "POST", "/api/apps/oauth/token", "", grant_body).await
        });
        let router = f.app.clone();
        let owner = f.owner.clone();
        let path = format!("/api/apps/{}/authorization", f.id);
        let mut revoke =
            tokio::spawn(
                async move { request(&router, "DELETE", &path, &owner, Value::Null).await },
            );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), &mut exchange)
                .await
                .is_err()
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), &mut revoke)
                .await
                .is_err()
        );
        barrier.commit().await?;
        let refreshed = exchange.await?;
        assert_eq!(revoke.await?.0, StatusCode::OK);
        assert!(
            refreshed.0 == StatusCode::OK || refreshed.0 == StatusCode::UNAUTHORIZED,
            "{refreshed:?}"
        );
        if refreshed.0 == StatusCode::OK {
            let token = refreshed.1["access_token"].as_str().unwrap();
            assert_eq!(
                request(&f.app, "GET", "/api/apps/v1/auth", token, Value::Null)
                    .await
                    .0,
                StatusCode::UNAUTHORIZED
            );
            let rt = refreshed.1["refresh_token"].as_str().unwrap();
            assert_eq!(
                request(
                    &f.app,
                    "POST",
                    "/api/apps/oauth/token",
                    "",
                    json!({"grant_type":"refresh_token","refresh_token":rt})
                )
                .await
                .0,
                StatusCode::UNAUTHORIZED
            );
        }
        assert_eq!(
            request(&f.app, "GET", "/api/apps/v1/auth", &f.grant, Value::Null)
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }
    Ok(())
}

#[tokio::test]
async fn delegated_resources_remain_bound_to_the_user_and_the_issuing_app() -> anyhow::Result<()> {
    let f = fixture().await?;
    let owner_invite = ok(
        &f.app,
        "POST",
        "/api/invite-requests",
        &f.owner,
        json!({"email":"owner-review@example.com"}),
    )
    .await;
    let other_invite = ok(
        &f.app,
        "POST",
        "/api/invite-requests",
        &f.other,
        json!({"email":"other-review@example.com"}),
    )
    .await;
    let invites = ok(
        &f.app,
        "GET",
        "/api/apps/v1/invite-requests",
        &f.grant,
        Value::Null,
    )
    .await;
    assert!(
        invites
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["id"] == owner_invite["id"])
    );
    assert!(
        !invites
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["id"] == other_invite["id"])
    );
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/connection", f.id),
        &f.other,
        json!({"connect":true}),
    )
    .await;
    assert_eq!(
        request(
            &f.app,
            "POST",
            &format!("/api/apps/v1/user-connections/{}", f.other),
            &f.grant,
            json!({"connected":true})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        ok(
            &f.app,
            "GET",
            &format!("/api/apps/{}/connection", f.id),
            &f.other,
            Value::Null
        )
        .await["state"],
        "requested"
    );
    let created=ok(&f.app,"POST","/api/apps",&f.owner,json!({"name":"Other review assistant","manifest":{"scopes":["assistant:write"],"events":["assistant.started"],"transport":"websocket"}})).await;
    let id = created["id"].as_str().unwrap();
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{id}/actions/submit"),
        &f.owner,
        Value::Null,
    )
    .await;
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{id}/actions/install"),
        backend::auth::DEFAULT_DEV_USER_ID,
        json!({"revision":1}),
    )
    .await;
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{id}/channels/{}", f.channel),
        &f.owner,
        Value::Null,
    )
    .await;
    let session = ok(
        &f.app,
        "POST",
        "/api/assistant-sessions",
        &f.owner,
        json!({"app_id":id,"user_id":f.owner,"channel_id":f.channel}),
    )
    .await;
    let session_id = session["id"].as_str().unwrap();
    let rows = ok(
        &f.app,
        "GET",
        "/api/apps/v1/assistant-sessions",
        &f.grant,
        Value::Null,
    )
    .await;
    assert!(
        !rows
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["id"] == session["id"])
    );
    assert_eq!(
        request(
            &f.app,
            "PATCH",
            &format!("/api/apps/v1/assistant-sessions/{session_id}"),
            &f.grant,
            json!({"title":"tampered"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    ok(
        &f.app,
        "PATCH",
        &format!("/api/assistant-sessions/{session_id}"),
        &f.owner,
        json!({"title":"owner still controls it"}),
    )
    .await;
    Ok(())
}

#[tokio::test]
async fn group_dm_creation_uses_the_committed_participant_set() -> anyhow::Result<()> {
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read","channels:read","dm:write"],"events":["im_created","message.mpim"],"transport":"websocket","dm_enabled":true})).await?;
    let channel = ok(
        &f.app,
        "POST",
        "/api/dms",
        &f.owner,
        json!({"target_user_ids":[f.bot,f.other]}),
    )
    .await["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        !payloads(&f, &channel)
            .await?
            .iter()
            .any(|p| p["type"] == "conversation.created"),
        "Group DM was transiently classified as a two-person DM"
    );
    ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":channel,"content":"group DM"}),
    )
    .await;
    assert!(
        payloads(&f, &channel)
            .await?
            .iter()
            .any(|p| p["type"] == "message.created")
    );
    Ok(())
}

#[tokio::test]
async fn reapproval_invalidates_private_ui_response_capabilities_and_unapproved_interactions()
-> anyhow::Result<()> {
    let f = fixture().await?;
    let invocation = ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/invoke", f.id),
        &f.owner,
        json!({"kind":"command","name":"event","channel_id":f.channel}),
    )
    .await;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let event = crate::test_db::one(
        &mut tx,
        "SELECT payload::text FROM app_deliveries WHERE event_id=$1",
        &[invocation["event_id"].as_str().unwrap()],
    )
    .await?;
    drop(tx);
    let surface=ok(&f.app,"POST","/api/apps/v1/surfaces",&f.token,json!({"kind":"modal","user_id":f.owner,"channel_id":f.channel,"trigger_id":event["data"]["trigger_id"],"blocks":[{"type":"input","action_id":"draft","label":"Draft"}]})).await;
    assert!(
        ok(
            &f.app,
            "GET",
            &format!("/api/apps/{}/surfaces", f.id),
            &f.owner,
            Value::Null
        )
        .await
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["id"] == surface["id"])
    );
    let narrow_token = reconfigure(
        &f,
        json!({"scopes":["messages:read"],"events":["message.created"],"transport":"websocket"}),
    )
    .await?;
    assert!(
        ok(
            &f.app,
            "GET",
            &format!("/api/apps/{}/surfaces", f.id),
            &f.owner,
            Value::Null
        )
        .await
        .as_array()
        .unwrap()
        .is_empty()
    );
    assert_eq!(
        request(
            &f.app,
            "POST",
            event["data"]["response_path"].as_str().unwrap(),
            &f.owner,
            json!([{"type":"text","text":"stale"}])
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &f.app,
            "POST",
            &format!("/api/apps/{}/invoke", f.id),
            &f.owner,
            json!({"kind":"home"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    // A credential with more scopes than the approved installation is rejected, even if active.
    let mut tx = db.transaction().await?;
    crate::test_db::one(&mut tx,"UPDATE app_credentials SET scopes='[\"messages:read\",\"messages:write\"]' WHERE installation_id=$1 AND revoked_at IS NULL RETURNING '{}'::text",&[&f.installation]).await?;
    tx.commit().await?;
    assert_eq!(
        request(
            &f.app,
            "GET",
            "/api/apps/v1/auth",
            &narrow_token,
            Value::Null
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    let mut tx = db.transaction().await?;
    assert!(
        citadel_apps::test_support::mint(
            &mut tx,
            &f.installation,
            Some(&f.owner),
            &json!(["messages:write"])
        )
        .await
        .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn public_file_capabilities_expire_when_the_app_is_disabled() -> anyhow::Result<()> {
    let f = fixture().await?;
    let id = Uuid::new_v4().to_string();
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    crate::test_db::one(&mut tx,"INSERT INTO app_files(id,installation_id,user_id,channel_id,object_key,name,content_type,size_bytes,completed) VALUES($1,$2,$3,$4,$1,'review.txt','text/plain',1,false) RETURNING '{}'::text",&[&id,&f.installation,&f.owner,&f.channel]).await?;
    crate::test_db::one(
        &mut tx,
        "UPDATE app_files SET completed=true WHERE id=$1 RETURNING '{}'::text",
        &[&id],
    )
    .await?;
    tx.commit().await?;
    let public = ok(
        &f.app,
        "POST",
        &format!("/api/apps/v1/files/{id}/public-link"),
        &f.token,
        json!({"public":true}),
    )
    .await;
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/actions/disable", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    assert_eq!(
        request(
            &f.app,
            "GET",
            public["path"].as_str().unwrap(),
            &f.owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let mut tx = db.transaction().await?;
    assert_eq!(crate::test_db::one(&mut tx,"SELECT json_build_object('revoked',public_token_hash IS NULL)::text FROM app_files WHERE id=$1",&[&id]).await?["revoked"],true);
    Ok(())
}

#[tokio::test]
async fn retention_uses_bounded_batches_and_keeps_fresh_deliveries() -> anyhow::Result<()> {
    let f = fixture().await?;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement("INSERT INTO app_deliveries(id,event_id,installation_id,event_type,payload,created_at) SELECT gen_random_uuid()::text,gen_random_uuid()::text,$1,'message.created','{}',now()-interval '31 days' FROM generate_series(1,2100)").bind(f.installation.as_str()).exec(&mut tx).await?;
    tx.commit().await?;
    let before = event_types(&f).await?.len();
    delivery_test::cleanup(&f.state.db).await?;
    let mut tx = db.transaction().await?;
    let count=crate::test_db::one(&mut tx,"SELECT json_build_object('old',count(*) FILTER(WHERE created_at<now()-interval '30 days'),'fresh',count(*) FILTER(WHERE created_at>=now()-interval '30 days'))::text FROM app_deliveries WHERE installation_id=$1",&[&f.installation]).await?;
    assert_eq!(count["old"], 0);
    assert!(count["fresh"].as_u64().unwrap() > 0);
    assert!(before > 0);
    Ok(())
}

#[tokio::test]
async fn http_dispatch_batches_messages_and_keeps_revocation_only_apps_eligible()
-> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    // A non-public destination is rejected before network I/O. Attempts still exercise the real batch scheduler.
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created","tokens.revoked"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    for _ in 0..12 {
        ok(
            &f.app,
            "POST",
            "/api/messages",
            &f.owner,
            json!({"channel_id":f.channel,"content":"HTTP batch review"}),
        )
        .await;
    }
    // Exercise a complete batch directly. Counting twelve attempts after one pass
    // detects a one-event-per-tick regression without relying on CI finishing in 2s.
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        delivery_test::http_pass(&f.state.db),
    )
    .await??;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let count = crate::test_db::one(&mut tx, "SELECT json_build_object('attempted',count(*))::text FROM app_deliveries WHERE installation_id=$1 AND event_type='message.created' AND attempts>0", &[&f.installation]).await?;
    assert_eq!(count["attempted"], 12);
    drop(tx);
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/actions/disable", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        delivery_test::http_pass(&f.state.db),
    )
    .await??;
    let mut tx = db.transaction().await?;
    let count = crate::test_db::one(&mut tx, "SELECT json_build_object('attempted',count(*))::text FROM app_deliveries WHERE installation_id=$1 AND event_type='tokens.revoked' AND attempts>0", &[&f.installation]).await?;
    assert_eq!(
        count["attempted"], 1,
        "disabled Apps must still dispatch revocation events"
    );
    Ok(())
}

#[tokio::test]
async fn websocket_slots_and_presence_requests_have_distributed_limits() -> anyhow::Result<()> {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;
    // This test exercises control requests, not the event delivery queue.
    let f = fixture_with_events(json!([])).await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let app = f.app.clone();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut sockets = Vec::new();
    for _ in 0..4 {
        let ticket = ok(
            &f.app,
            "POST",
            "/api/apps/v1/socket-ticket",
            &f.token,
            Value::Null,
        )
        .await;
        let (mut socket, _) = tokio_tungstenite::connect_async(format!(
            "ws://{address}/api/apps/v1/socket?ticket={}",
            ticket["ticket"].as_str().unwrap()
        ))
        .await?;
        let frame = socket.next().await.unwrap()?;
        assert_eq!(
            serde_json::from_str::<Value>(frame.to_text()?)?["type"],
            "hello"
        );
        sockets.push(socket);
    }
    let ticket = ok(
        &f.app,
        "POST",
        "/api/apps/v1/socket-ticket",
        &f.token,
        Value::Null,
    )
    .await;
    let denied = tokio_tungstenite::connect_async(format!(
        "ws://{address}/api/apps/v1/socket?ticket={}",
        ticket["ticket"].as_str().unwrap()
    ))
    .await;
    assert!(
        matches!(denied,Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status()==StatusCode::TOO_MANY_REQUESTS)
    );
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    crate::test_db::one(&mut tx,"INSERT INTO app_socket_presence_limits VALUES($1,date_trunc('minute',now()),30) ON CONFLICT(installation_id,window_start) DO UPDATE SET requests=30 RETURNING '{}'::text",&[&f.installation]).await?;
    tx.commit().await?;
    sockets[0]
        .send(Message::Text(
            json!({"type":"presence_query","users":[f.owner]})
                .to_string()
                .into(),
        ))
        .await?;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            let frame = sockets[0].next().await.unwrap().unwrap();
            let v: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if v["type"] == "error" {
                assert_eq!(v["error"], "presence_rate_limited");
                break;
            }
        }
    })
    .await?;
    server.abort();
    Ok(())
}

#[tokio::test]
async fn reapproval_cannot_leave_a_concurrently_refreshed_overscoped_token() -> anyhow::Result<()> {
    let f = fixture().await?;
    let mut db = f.state.db.clone();
    let mut barrier = db.transaction().await?;
    citadel_apps::test_support::lock_installation(&mut barrier, &f.installation).await?;
    let router = f.app.clone();
    let refresh = f.grant_refresh.clone();
    let mut exchange = tokio::spawn(async move {
        request(
            &router,
            "POST",
            "/api/apps/oauth/token",
            "",
            json!({"grant_type":"refresh_token","refresh_token":refresh}),
        )
        .await
    });
    let narrow = reconfigure(
        &f,
        json!({"scopes":["messages:read"],"events":["message.created"],"transport":"websocket"}),
    );
    tokio::pin!(narrow);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut exchange)
            .await
            .is_err()
    );
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut narrow)
            .await
            .is_err()
    );
    barrier.commit().await?;
    let (refreshed, current) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        tokio::join!(exchange, narrow)
    })
    .await?;
    let refreshed = refreshed?;
    let current = current?;
    assert!(matches!(
        refreshed.0,
        StatusCode::OK | StatusCode::UNAUTHORIZED
    ));
    if refreshed.0 == StatusCode::OK {
        assert_eq!(
            request(
                &f.app,
                "GET",
                "/api/apps/v1/auth",
                refreshed.1["access_token"].as_str().unwrap(),
                Value::Null
            )
            .await
            .0,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        request(&f.app, "GET", "/api/apps/v1/auth", &current, Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    let mut tx = db.transaction().await?;
    assert_eq!(crate::test_db::one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM app_credentials t JOIN app_installations i ON i.id=t.installation_id WHERE i.id=$1 AND t.revoked_at IS NULL AND NOT(t.scopes::jsonb <@ i.scopes::jsonb)",&[&f.installation]).await?["count"],0);
    Ok(())
}

#[tokio::test]
async fn concurrent_bot_profile_changes_do_not_lock_other_event_recipients() -> anyhow::Result<()> {
    let first = fixture().await?;
    let second = fixture().await?;
    let mut db_a = first.state.db.clone();
    let mut db_b = second.state.db.clone();
    let mut a = db_a.transaction().await?;
    let mut b = db_b.transaction().await?;
    crate::test_db::one(
        &mut a,
        "SELECT '{}'::text FROM users WHERE id=$1 FOR UPDATE",
        &[&first.bot],
    )
    .await?;
    crate::test_db::one(
        &mut b,
        "SELECT '{}'::text FROM users WHERE id=$1 FOR UPDATE",
        &[&second.bot],
    )
    .await?;
    let (left,right)=tokio::time::timeout(std::time::Duration::from_secs(5),async {
        tokio::join!(
            async {crate::test_db::one(&mut a,"UPDATE users SET display_name='Concurrent first' WHERE id=$1 RETURNING '{}'::text",&[&first.bot]).await},
            async {crate::test_db::one(&mut b,"UPDATE users SET display_name='Concurrent second' WHERE id=$1 RETURNING '{}'::text",&[&second.bot]).await}
        )
    }).await?;
    left?;
    right?;
    a.commit().await?;
    b.commit().await?;
    Ok(())
}

async fn exhaust_event_quota(f: &Fixture) -> anyhow::Result<()> {
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    crate::test_db::one(&mut tx,"INSERT INTO app_event_limits VALUES($1,date_trunc('hour',now()),30000) ON CONFLICT(installation_id,window_start) DO UPDATE SET events=30000 RETURNING '{}'::text",&[&f.installation]).await?;
    toasty::sql::statement("INSERT INTO app_deliveries(id,event_id,installation_id,event_type,payload,first_delivered_at,acked_at) SELECT gen_random_uuid()::text,gen_random_uuid()::text,$1,'message.created','{}',now(),now() FROM generate_series(1,30000)").bind(f.installation.as_str()).exec(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}

#[tokio::test]
async fn terminal_events_survive_source_and_http_dispatch_quotas() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created","app.uninstalled","tokens.revoked"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    let observer = fixture().await?;
    reconfigure(
        &observer,
        json!({"scopes":["apps:read"],"events":["app.deleted"],"transport":"websocket"}),
    )
    .await?;
    exhaust_event_quota(&observer).await?;
    exhaust_event_quota(&f).await?;
    ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":"must be limited"}),
    )
    .await;
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/actions/delete", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    let types = event_types(&f).await?;
    for event in ["app.uninstalled", "tokens.revoked"] {
        assert!(types.iter().any(|t| t == event), "Missing {event} at quota");
    }
    let candidates = citadel_apps::test_support::http_candidate_ids(&f.state.db).await?;
    assert!(candidates.iter().any(|i| i == &f.installation));
    let mut delivered = Vec::new();
    while let Some(event) = delivery_test::claim(&f.state.db, &f.installation).await? {
        delivered.push(event["event"]["type"].as_str().unwrap().to_owned());
    }
    for event in ["app.uninstalled", "tokens.revoked"] {
        assert!(
            delivered.iter().any(|t| t == event),
            "Cannot dispatch {event} at quota"
        );
    }
    assert!(!delivered.iter().any(|t| t == "message.created"));
    let deletion = delivery_test::claim(&observer.state.db, &observer.installation)
        .await?
        .expect("Workspace deletion event must survive the observer quota");
    assert_eq!(deletion["event"]["type"], "app.deleted");
    Ok(())
}

async fn seed_http_candidates(f: &Fixture, count: i64, joined: bool) -> anyhow::Result<String> {
    let message = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":"candidate"}),
    )
    .await;
    let prefix = format!("review-http-{}-", Uuid::new_v4());
    let manifest=json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"}).to_string();
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    crate::test_db::one(&mut tx,"WITH rows AS(INSERT INTO users(id,user_name,display_name,is_bot) SELECT $1||n,$1||n,'HTTP candidate',true FROM generate_series(1,$2::integer) n RETURNING id) SELECT '{}'::text FROM rows LIMIT 1",&[&prefix,&count.to_string()]).await?;
    crate::test_db::one(&mut tx,"WITH rows AS(INSERT INTO apps(id,bot_user_id,owner_id,name,manifest,status) SELECT $1||n,$1||n,$3,'HTTP candidate',$4,'installed' FROM generate_series(1,$2::integer) n RETURNING id) SELECT '{}'::text FROM rows LIMIT 1",&[&prefix,&count.to_string(),&f.owner,&manifest]).await?;
    crate::test_db::one(&mut tx,"WITH rows AS(INSERT INTO app_installations(id,app_id,scopes,manifest,revision) SELECT $1||n,$1||n,'[\"messages:read\"]',$3,1 FROM generate_series(1,$2::integer) n RETURNING id) SELECT '{}'::text FROM rows LIMIT 1",&[&prefix,&count.to_string(),&manifest]).await?;
    if joined {
        crate::test_db::one(&mut tx,"WITH rows AS(INSERT INTO channel_user(channel_id,user_id,joined_at) SELECT $3,$1||n,now() FROM generate_series(1,$2::integer) n RETURNING user_id) SELECT '{}'::text FROM rows LIMIT 1",&[&prefix,&count.to_string(),&f.channel]).await?;
    }
    crate::test_db::one(&mut tx,"WITH rows AS(INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,required_scope,access_user_id) SELECT gen_random_uuid()::text,gen_random_uuid()::text,$1||n,$3,'message.created',$4,'messages:read',$1||n FROM generate_series(1,$2::integer) n RETURNING id) SELECT '{}'::text FROM rows LIMIT 1",&[&prefix,&count.to_string(),&f.channel,&json!({"data":{"id":message["data"]["id"]}}).to_string()]).await?;
    tx.commit().await?;
    Ok(prefix)
}

#[tokio::test]
async fn http_selection_skips_inaccessible_events_and_rotates_beyond_one_page() -> anyhow::Result<()>
{
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    let blocked = seed_http_candidates(&f, 101, false).await?;
    let eligible = seed_http_candidates(&f, 101, true).await?;
    let leased = seed_http_candidates(&f, 1, true).await?;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    crate::test_db::one(&mut tx,"UPDATE app_deliveries SET lease_until=now()+interval '1 hour' WHERE installation_id=$1 RETURNING '{}'::text",&[&format!("{leased}1")]).await?;
    tx.commit().await?;
    for _ in 0..2 {
        let page = citadel_apps::test_support::http_candidate_ids(&f.state.db).await?;
        assert!(page.len() <= 100);
        assert!(
            page.iter()
                .all(|i| !i.starts_with(&blocked) && !i.starts_with(&leased))
        );
    }
    let mut tx = db.transaction().await?;
    let visited=crate::test_db::one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM app_installations WHERE starts_with(id,$1) AND last_http_dispatch_at IS NOT NULL",&[&eligible]).await?;
    assert_eq!(
        visited["count"], 101,
        "Every eligible App must get a turn beyond LIMIT 100"
    );
    for prefix in [&blocked, &eligible, &leased] {
        for statement in [
            "DELETE FROM app_deliveries WHERE starts_with(installation_id,$1)",
            "DELETE FROM app_installations WHERE starts_with(id,$1)",
            "DELETE FROM app_versions WHERE starts_with(app_id,$1)",
            "DELETE FROM apps WHERE starts_with(id,$1)",
            "DELETE FROM channel_user WHERE starts_with(user_id,$1)",
            "DELETE FROM users WHERE starts_with(id,$1)",
        ] {
            toasty::sql::statement(statement)
                .bind(prefix.as_str())
                .exec(&mut tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

#[tokio::test]
async fn custom_emoji_storage_metadata_aliases_and_permissions() -> anyhow::Result<()> {
    let f = fixture().await?;
    backend::storage::ensure_bucket_exists(&f.state.s3_client, &f.state.config.s3.bucket).await;
    let name = format!("custom_{}", Uuid::new_v4().simple());
    let alias = format!("alias_{}", Uuid::new_v4().simple());
    let payload = json!({"name":name,"category":"Greetings","aliases":[alias,"挨拶"],"content_type":"image/png","data":"iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAADklEQVR4nGP438DwH4YBMWYHe7X3S+QAAAAASUVORK5CYII="});
    let emoji = ok(
        &f.app,
        "POST",
        "/api/emojis/upload",
        &f.owner,
        payload.clone(),
    )
    .await;
    assert_eq!(emoji["category"], "Greetings");
    assert_eq!(emoji["width"], 3);
    assert_eq!(emoji["height"], 1);
    // Existing uploads acquire dimensions without being re-uploaded.
    let mut db = f.state.db.clone();
    toasty::sql::statement("UPDATE workspace_emojis SET width=NULL,height=NULL WHERE name=$1")
        .bind(name.as_str())
        .exec(&mut db)
        .await?;
    backend::storage::image_dimensions::backfill_emojis(&f.state).await?;
    let restored = ok(
        &f.app,
        "GET",
        &format!("/api/emojis/{name}"),
        &f.owner,
        json!(null),
    )
    .await;
    assert_eq!(restored["width"], 3);
    assert_eq!(restored["height"], 1);
    assert_eq!(
        request(
            &f.app,
            "POST",
            "/api/emojis",
            &f.owner,
            json!({"name":name,"url":"https://example.com/external.png"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );

    assert_eq!(emoji["aliases"], json!([alias, "挨拶"]));
    let url = emoji["url"].as_str().unwrap();
    let id = url.strip_prefix("/api/emoji-images/").unwrap();
    assert!(Uuid::parse_str(id).is_ok());
    let stored = f
        .state
        .s3_client
        .get_object()
        .bucket(&f.state.config.s3.bucket)
        .key(format!("custom-emojis/{id}"))
        .send()
        .await?;
    assert_eq!(stored.content_type(), Some("image/png"));
    let bytes = stored.body.collect().await?.into_bytes();
    assert_eq!(&bytes[16..24], &[0, 0, 0, 3, 0, 0, 0, 1]); // 3:1 is preserved.
    // A valid non-hyphenated UUID still reads the canonical storage key.
    let simple = Uuid::parse_str(id)?.simple();
    let image = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/emoji-images/{simple}"))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(image.status(), StatusCode::OK);
    assert_eq!(
        image.headers()["cache-control"],
        "public, max-age=31536000, immutable"
    );
    assert_eq!(image.headers().get_all("cache-control").iter().count(), 1);
    assert_eq!(image.headers()["content-type"], "image/png");
    assert_eq!(to_bytes(image.into_body(), usize::MAX).await?, bytes);
    // The public route must serve a hot image without another object-store read.
    f.state
        .s3_client
        .delete_object()
        .bucket(&f.state.config.s3.bucket)
        .key(format!("custom-emojis/{id}"))
        .send()
        .await?;
    let cached = f
        .app
        .clone()
        .oneshot(Request::builder().uri(url).body(Body::empty())?)
        .await?;
    assert_eq!(cached.status(), StatusCode::OK);
    assert_eq!(to_bytes(cached.into_body(), usize::MAX).await?, bytes);
    f.state
        .s3_client
        .put_object()
        .bucket(&f.state.config.s3.bucket)
        .key(format!("custom-emojis/{id}"))
        .content_type("image/png")
        .body(bytes.to_vec().into())
        .send()
        .await?;
    let missing = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/emoji-images/{}", Uuid::new_v4()))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(missing.headers()["cache-control"], "private, no-store");

    assert_eq!(
        request(
            &f.app,
            "POST",
            "/api/emojis/upload",
            &f.other,
            payload.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let mut invalid = payload.clone();
    invalid["data"] = json!("aGVsbG8=");
    assert_eq!(
        request(&f.app, "POST", "/api/emojis/upload", &f.owner, invalid)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let mut collision = payload.clone();
    collision["name"] = json!(format!("other_{}", Uuid::new_v4().simple()));
    assert_eq!(
        request(&f.app, "POST", "/api/emojis/upload", &f.owner, collision)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let message = ok(&f.app,"POST","/api/messages",&f.owner,json!({"id":Uuid::new_v4().to_string(),"channel_id":f.channel,"content":format!(":{alias}:")})).await;
    let mid = message["data"]["id"].as_str().unwrap();
    let reaction = ok(
        &f.app,
        "POST",
        &format!("/api/messages/{mid}/reactions"),
        &f.owner,
        json!({"emoji":format!(":{alias}:")}),
    )
    .await;
    assert_eq!(reaction["data"]["emoji"], format!(":{name}:"));
    let renamed = format!("renamed_{}", Uuid::new_v4().simple());
    let updated = ok(
        &f.app,
        "POST",
        "/api/emojis",
        &f.owner,
        json!({"name":renamed,"previous_name":name,"url":url,"category":"Zoo","aliases":[alias]}),
    )
    .await;
    assert_eq!(updated["name"], renamed);
    assert_eq!(updated["url"], url);
    assert_eq!(updated["category"], "Zoo");
    assert!(
        updated["aliases"]
            .as_array()
            .unwrap()
            .contains(&json!(name))
    );
    assert_eq!(
        ok(
            &f.app,
            "GET",
            &format!("/api/emojis/{name}"),
            &f.owner,
            Value::Null
        )
        .await["name"],
        renamed
    );
    // Both an old chip and the renamed picker entry must join the existing group.
    for spelling in [&name, &renamed] {
        let joined = ok(
            &f.app,
            "POST",
            &format!("/api/messages/{mid}/reactions"),
            &f.other,
            json!({"emoji":format!(":{spelling}:")}),
        )
        .await;
        assert_eq!(joined["data"]["emoji"], format!(":{name}:"));
    }
    let joined = ok(
        &f.app,
        "POST",
        &format!("/api/messages/{mid}/reactions"),
        &f.owner,
        json!({"emoji":format!(":{renamed}:")}),
    )
    .await;
    assert!(
        joined["txid"].is_null(),
        "renamed selection must not add another chip"
    );
    ok(
        &f.app,
        "DELETE",
        &format!("/api/messages/{mid}/reactions?emoji=%3A{renamed}%3A"),
        &f.owner,
        Value::Null,
    )
    .await;

    assert_eq!(
        request(
            &f.app,
            "DELETE",
            &format!("/api/emojis/{renamed}"),
            &f.other,
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let mut db = f.state.db.clone();
    toasty::sql::statement("UPDATE users SET guest_kind='multi' WHERE id=$1")
        .bind(f.owner.as_str())
        .exec(&mut db)
        .await?;
    assert_eq!(
        request(
            &f.app,
            "DELETE",
            &format!("/api/emojis/{renamed}"),
            &f.owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    toasty::sql::statement("UPDATE users SET guest_kind='none' WHERE id=$1")
        .bind(f.owner.as_str())
        .exec(&mut db)
        .await?;
    ok(
        &f.app,
        "DELETE",
        &format!("/api/emojis/{renamed}"),
        &f.owner,
        Value::Null,
    )
    .await;
    assert_eq!(
        request(
            &f.app,
            "GET",
            &format!("/api/emojis/{renamed}"),
            &f.owner,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    f.state
        .s3_client
        .delete_object()
        .bucket(&f.state.config.s3.bucket)
        .key(format!("custom-emojis/{id}"))
        .send()
        .await?;
    Ok(())
}

#[tokio::test]
async fn emoji_catalog_supports_etag_revalidation_and_sync() -> anyhow::Result<()> {
    let f = fixture().await?;
    let get = |if_none_match: Option<String>| {
        let mut r = Request::builder()
            .method("GET")
            .uri("/api/emojis")
            .header("x-dev-user", &f.owner)
            .header("Origin", "https://example.com");
        if let Some(value) = if_none_match {
            r = r.header("if-none-match", value);
        }
        let app = f.app.clone();
        async move { app.oneshot(r.body(Body::empty()).unwrap()).await.unwrap() }
    };
    // 他のテストが同じDBの一覧を変えると、ETagが途中で変わる。一覧が落ち着くまで取り直す。
    let mut stable = None;
    for _ in 0..20 {
        let first = get(None).await;
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(first.headers()["cache-control"], "private, no-cache");
        assert_eq!(first.headers().get_all("cache-control").iter().count(), 1);
        let vary = first.headers().get_all("vary");
        let varies_on = |expected: &str| {
            vary.iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .any(|name| name.trim().eq_ignore_ascii_case(expected))
        };
        for name in ["Origin", "Authorization", "X-Dev-User"] {
            assert!(varies_on(name), "Missing Vary on {name}");
        }
        let etag = first.headers()["etag"].to_str()?.to_owned();
        let mut matched = true;
        // 弱いETagと複数値でも一致し、本文なしの304になる。
        for header in [etag.clone(), format!("\"other\", W/{etag}"), "*".into()] {
            let cached = get(Some(header)).await;
            if cached.status() != StatusCode::NOT_MODIFIED {
                matched = false;
                break;
            }
            assert_eq!(cached.headers()["cache-control"], "private, no-cache");
            assert_eq!(cached.headers().get_all("vary"), vary);
            if cached.headers()["etag"] != etag.as_str() {
                matched = false;
                break;
            }
        }
        if matched {
            stable = Some(etag);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    let etag = stable.expect("the emoji catalog never settled");
    let changed = get(Some("\"stale\"".into())).await;
    assert_eq!(changed.status(), StatusCode::OK);
    // 同期は現在のETagを返し、共有カタログがない環境でも成功する。
    // 他のテストが一覧を変えても落ちないよう、同期の直後に取り直した値と一致するまで繰り返す。
    let mut agreed = false;
    for _ in 0..20 {
        let synced = f
            .app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/emojis/sync")
                    .header("x-dev-user", &f.owner)
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(synced.status(), StatusCode::OK);
        assert_eq!(synced.headers()["cache-control"], "private, no-store");
        let synced: Value = serde_json::from_slice(&to_bytes(synced.into_body(), 4096).await?)?;
        let current = get(None).await;
        if current.headers()["etag"] == synced["etag"].as_str().unwrap_or_default() {
            agreed = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert!(agreed, "sync never returned the current etag");
    let _ = etag;
    // 登録可能な名前 `sync` は、固定の同期ルートがあっても取得・削除できる（405にならない）。
    for method in ["GET", "DELETE"] {
        let (status, _) = request(&f.app, method, "/api/emojis/sync", &f.owner, Value::Null).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
    }
    Ok(())
}

#[tokio::test]
async fn upload_shortcode_remains_readable_and_removable() -> anyhow::Result<()> {
    let f = fixture().await?;
    backend::storage::ensure_bucket_exists(&f.state.s3_client, &f.state.config.s3.bucket).await;
    for prefix in ["/api/emojis", "/api/apps/v1/emojis"] {
        ok(&f.app, "POST", &format!("{prefix}/upload"), &f.owner, json!({"name":"upload","content_type":"image/png","data":"iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAADklEQVR4nGP438DwH4YBMWYHe7X3S+QAAAAASUVORK5CYII="})).await;
        let emoji = ok(
            &f.app,
            "GET",
            &format!("{prefix}/upload"),
            &f.owner,
            Value::Null,
        )
        .await;
        assert_eq!(emoji["name"], "upload");
        ok(
            &f.app,
            "DELETE",
            &format!("{prefix}/upload"),
            &f.owner,
            Value::Null,
        )
        .await;
    }
    Ok(())
}

#[tokio::test]
async fn delayed_emoji_storage_does_not_block_message_writes() -> anyhow::Result<()> {
    use base64::Engine;
    let f = fixture_with_events(json!([])).await?;
    let storage = wiremock::MockServer::start().await;
    wiremock::Mock::given(wiremock::matchers::method("PUT"))
        .respond_with(
            wiremock::ResponseTemplate::new(200).set_delay(std::time::Duration::from_secs(10)),
        )
        .mount(&storage)
        .await;
    let mut state = f.state.clone();
    let mut config = state.config.s3.clone();
    config.endpoint = storage.uri();
    state.s3_client = backend::storage::create_s3_client(&config);
    let app = create_router(state);
    let name = format!("gate_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let body = json!({"name":name,"category":"","aliases":[],"content_type":"image/gif","data":base64::engine::general_purpose::STANDARD.encode(b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff\x21\xf9\x04\x01\x00\x00\x00\x00\x2c\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02\x44\x01\x00\x3b")});
    let uploading = tokio::spawn({
        let app = app.clone();
        let owner = f.owner.clone();
        async move { request(&app, "POST", "/api/emojis/upload", &owner, body).await }
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while storage.received_requests().await.unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await?;
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        ok(
            &app,
            "POST",
            "/api/messages",
            &f.owner,
            json!({"channel_id":f.channel,"content":"Not blocked by emoji storage"}),
        ),
    )
    .await?;
    let (status, _) = uploading.await?;
    assert_eq!(status, StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn emoji_backfill_commits_successes_before_the_startup_deadline() -> anyhow::Result<()> {
    use base64::Engine;
    let f = fixture_with_events(json!([])).await?;
    let storage = wiremock::MockServer::start().await;
    let fast = Uuid::new_v4().to_string();
    let slow: Vec<String> = (0..17).map(|_| Uuid::new_v4().to_string()).collect();
    let bytes=base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAYAAAAb4BS0AAAADklEQVR4nGP438DwH4YBMWYHe7X3S+QAAAAASUVORK5CYII=")?;
    wiremock::Mock::given(wiremock::matchers::method("GET"))
        .and(wiremock::matchers::path_regex(format!(
            "/custom-emojis/{fast}$"
        )))
        .respond_with(wiremock::ResponseTemplate::new(200).set_body_bytes(bytes))
        .mount(&storage)
        .await;
    wiremock::Mock::given(wiremock::matchers::method("GET"))
        .and(wiremock::matchers::path_regex(format!(
            "/custom-emojis/({})$",
            slow.join("|")
        )))
        .respond_with(
            wiremock::ResponseTemplate::new(200)
                .set_body_bytes(vec![0])
                .set_delay(std::time::Duration::from_secs(11)),
        )
        .mount(&storage)
        .await;
    let mut state = f.state.clone();
    let mut config = state.config.s3.clone();
    config.endpoint = storage.uri();
    state.s3_client = backend::storage::create_s3_client(&config);
    let mut db = state.db.clone();
    for id in std::iter::once(&fast).chain(slow.iter()) {
        toasty::sql::statement(
            "INSERT INTO workspace_emojis(name,url,created_by) VALUES($1,$2,$3)",
        )
        .bind(format!("budget_{id}"))
        .bind(format!("/api/emoji-images/{id}"))
        .bind(f.owner.as_str())
        .exec(&mut db)
        .await?;
    }
    // Seventeen slow reads need three waves at concurrency eight. The former
    // collect-all implementation cannot commit the fast result within 25s.
    tokio::time::timeout(
        std::time::Duration::from_secs(25),
        backend::storage::image_dimensions::backfill_emojis(&state),
    )
    .await??;
    let mut tx = db.transaction().await?;
    let restored=crate::test_db::one(&mut tx,"SELECT json_build_object('width',width,'height',height)::text FROM workspace_emojis WHERE name=$1",&[&format!("budget_{fast}")]).await?;
    assert_eq!(restored, json!({"width":3,"height":1}));
    toasty::sql::statement(
        "DELETE FROM workspace_emojis WHERE created_by=$1 AND name LIKE 'budget_%'",
    )
    .bind(f.owner)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

#[tokio::test]
async fn api_maintenance_leaves_deliveries_queued_until_dispatcher_runs() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    for _ in 0..3 {
        ok(
            &f.app,
            "POST",
            "/api/messages",
            &f.owner,
            json!({"channel_id":f.channel,"content":"queued while disabled"}),
        )
        .await;
    }
    // API の保守処理は、ポーリング間隔を十分超えて待っても送らない。
    let worker = tokio::spawn(apps::delivery::maintenance_loop(f.state.db.clone()));
    tokio::time::sleep(std::time::Duration::from_millis(1800)).await;
    let count = |f: &Fixture| {
        let mut db = f.state.db.clone();
        let installation = f.installation.clone();
        async move {
            let mut tx = db.transaction().await?;
            let row = crate::test_db::one(&mut tx, "SELECT json_build_object('queued',count(*),'attempted',count(*) FILTER(WHERE attempts>0),'acked',count(*) FILTER(WHERE acked_at IS NOT NULL))::text FROM app_deliveries WHERE installation_id=$1 AND event_type='message.created'", &[&installation]).await?;
            anyhow::Ok(row)
        }
    };
    let row = count(&f).await?;
    assert!(row["queued"].as_u64().unwrap() >= 3);
    assert_eq!(
        row["attempted"], 0,
        "disabled worker must not attempt delivery"
    );
    assert_eq!(row["acked"], 0);
    // 別のワーカー（dispatcher 相当）が動けば、溜まっていた配信が失われず再開する。
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        delivery_test::http_pass(&f.state.db),
    )
    .await??;
    let row = count(&f).await?;
    assert_eq!(row["attempted"], row["queued"], "queued deliveries resume");
    worker.abort();
    Ok(())
}

async fn message_delivery_attempts(f: &Fixture) -> anyhow::Result<Vec<u64>> {
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = crate::test_db::query(&mut tx, "SELECT json_build_object('attempts',attempts)::text FROM app_deliveries WHERE installation_id=$1 AND event_type='message.created' ORDER BY id", &[&f.installation]).await?;
    Ok(rows
        .iter()
        .map(|r| r["attempts"].as_u64().unwrap())
        .collect())
}

async fn post_messages(f: &Fixture, n: usize) {
    for _ in 0..n {
        ok(
            &f.app,
            "POST",
            "/api/messages",
            &f.owner,
            json!({"channel_id":f.channel,"content":"concurrent worker check"}),
        )
        .await;
    }
}

#[tokio::test]
async fn concurrent_workers_never_claim_or_send_a_delivery_twice() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    post_messages(&f, 24).await;
    // 複数の dispatcherが同じ行を取り合う状況を、claim の並行実行で作る。
    let claimers: Vec<_> = (0..8)
        .map(|_| {
            let db = f.state.db.clone();
            let installation = f.installation.clone();
            tokio::spawn(async move {
                let mut ids = Vec::new();
                while let Some(event) = delivery_test::claim(&db, &installation).await? {
                    ids.push(event["delivery_id"].as_str().unwrap().to_string());
                }
                anyhow::Ok(ids)
            })
        })
        .collect();
    let mut all = Vec::new();
    for claimer in claimers {
        all.extend(claimer.await??);
    }
    let unique: std::collections::HashSet<_> = all.iter().collect();
    assert_eq!(unique.len(), all.len(), "a delivery was leased twice");
    assert!(all.len() >= 24);
    // 配信パスそのものを複数同時に回しても、リース中の行は再送されない。
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    post_messages(&f, 24).await;
    let started = std::time::Instant::now();
    let passes: Vec<_> = (0..6)
        .map(|_| {
            let db = f.state.db.clone();
            tokio::spawn(async move { delivery_test::http_pass(&db).await })
        })
        .collect();
    for pass in passes {
        tokio::time::timeout(std::time::Duration::from_secs(120), pass).await???;
    }
    // 失敗した配信はリース（HTTP は 5 秒）が切れるまで再取得されない。したがって試行回数は、
    // 経過時間から許される回数（最初の 1 回 + 5 秒ごとに 1 回）を超えない。
    // 同時に回した 6 本が同じ行を取り合って重複送信していれば、この上限を超える。
    let allowed = 1 + (started.elapsed().as_secs() / 5);
    let attempts = message_delivery_attempts(&f).await?;
    assert!(attempts.len() >= 24);
    assert!(
        attempts.iter().all(|a| (1..=allowed).contains(a)),
        "a delivery was sent more often than its lease allows ({allowed} max): {attempts:?}"
    );
    Ok(())
}

#[tokio::test]
async fn http_loop_resumes_queued_deliveries_and_stops_on_shutdown() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    // dispatcher が居ない間に溜まった配信。
    post_messages(&f, 5).await;
    assert!(message_delivery_attempts(&f).await?.iter().all(|a| *a == 0));
    let (stop, shutdown) = tokio::sync::watch::channel(false);
    let dispatcher = tokio::spawn(delivery_test::http_loop(f.state.db.clone(), shutdown));
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        if message_delivery_attempts(&f).await?.iter().all(|a| *a >= 1) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "queued deliveries were not resumed"
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    stop.send(true)?;
    tokio::time::timeout(std::time::Duration::from_secs(5), dispatcher).await??;
    // 停止後に届いた配信は取らない（溜まるだけ）。
    post_messages(&f, 2).await;
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    let attempts = message_delivery_attempts(&f).await?;
    assert_eq!(attempts.iter().filter(|a| **a == 0).count(), 2);
    Ok(())
}

#[tokio::test]
async fn lease_is_measured_from_the_claim_not_from_the_start_of_a_blocked_transaction()
-> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    post_messages(&f, 1).await;
    // 別の配信プロセスが advisory lock を持っている間、claim はロック待ちで止まる。
    let mut holder_db = f.state.db.clone();
    let mut holder = holder_db.transaction().await?;
    crate::test_db::one(&mut holder,"SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",&[&format!("app-dispatch:{}",f.installation)]).await?;
    let db = f.state.db.clone();
    let installation = f.installation.clone();
    let (_keep, never_stops) = tokio::sync::watch::channel(false);
    let claim =
        tokio::spawn(
            async move { delivery_test::claim_http(&db, &installation, &never_stops).await },
        );
    tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
    holder.commit().await?;
    let claimed = claim.await??.expect("a delivery is claimable");
    // now()（トランザクション開始）を起点にすると、残りは約 2.5 秒しかなくなり、送信中に再取得される。
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let row = crate::test_db::one(&mut tx,"SELECT json_build_object('left',extract(epoch from lease_until-clock_timestamp()))::text FROM app_deliveries WHERE id=$1",&[claimed["delivery_id"].as_str().unwrap()]).await?;
    let left = row["left"].as_f64().unwrap();
    assert!(
        left > 4.0,
        "the lease must last ~5s after the claim, got {left}s"
    );
    Ok(())
}

async fn listen_app_delivery() -> anyhow::Result<backend::db::PgNotificationListener> {
    let listener =
        backend::db::connect_raw_listener(&backend::config::database_url_from_env()).await?;
    listener.client.batch_execute("LISTEN app_delivery").await?;
    Ok(listener)
}

async fn next_notification(
    listener: &mut backend::db::PgNotificationListener,
    wait: std::time::Duration,
) -> bool {
    matches!(
        tokio::time::timeout(wait, listener.notifications.recv()).await,
        Ok(Some(n)) if n.channel() == "app_delivery"
    )
}

#[tokio::test]
async fn new_deliveries_and_manual_retries_notify_the_dispatcher() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    let mut listener = listen_app_delivery().await?;
    while next_notification(&mut listener, std::time::Duration::from_millis(300)).await {}
    post_messages(&f, 1).await;
    assert!(
        next_notification(&mut listener, std::time::Duration::from_secs(5)).await,
        "an INSERT into app_deliveries must NOTIFY app_delivery"
    );
    // 手動再送は UPDATE なので、トリガーではなく再送ハンドラの pg_notify で起こす。
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let row = crate::test_db::one(&mut tx, "SELECT json_build_object('id',id)::text FROM app_deliveries WHERE installation_id=$1 AND event_type='message.created' AND acked_at IS NULL LIMIT 1", &[&f.installation]).await?;
    drop(tx);
    while next_notification(&mut listener, std::time::Duration::from_millis(300)).await {}
    ok(
        &f.app,
        "POST",
        &format!(
            "/api/apps/{}/deliveries/{}/retry",
            f.id,
            row["id"].as_str().unwrap()
        ),
        &f.owner,
        Value::Null,
    )
    .await;
    assert!(
        next_notification(&mut listener, std::time::Duration::from_secs(5)).await,
        "a manual retry must NOTIFY app_delivery"
    );
    Ok(())
}

#[tokio::test]
async fn a_notification_wakes_the_dispatcher_without_waiting_for_the_poll() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    let wake = std::sync::Arc::new(tokio::sync::Notify::new());
    let ready = std::sync::Arc::new(tokio::sync::Notify::new());
    let listener = apps::delivery::listen_for_deliveries_with(
        backend::config::database_url_from_env(),
        wake.clone(),
        Some(ready.clone()),
    );
    let (stop, shutdown) = tokio::sync::watch::channel(false);
    // ポーリングは 1 時間後なので、配信されるなら通知で起きたとき以外にない。
    let dispatcher = tokio::spawn(apps::delivery::http_loop_with(
        f.state.db.clone(),
        shutdown,
        wake,
        std::time::Duration::from_secs(3600),
    ));
    // LISTEN が成立するまで待つ。成立直後の「接続したので 1 回起こす」pass が終わってから投稿し、
    // 配信が始まるのが通知の転送によるものだけになるようにする。
    tokio::time::timeout(std::time::Duration::from_secs(30), ready.notified()).await?;
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    post_messages(&f, 3).await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        let attempts = message_delivery_attempts(&f).await?;
        if attempts.len() >= 3 && attempts.iter().all(|a| *a >= 1) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the dispatcher was not woken by NOTIFY: {attempts:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    stop.send(true)?;
    tokio::time::timeout(std::time::Duration::from_secs(5), dispatcher).await??;
    listener.abort();
    Ok(())
}

#[tokio::test]
async fn open_circuit_defers_deliveries_without_consuming_attempts() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    let host = format!("down-{}.example.com", Uuid::new_v4().simple());
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":format!("https://{host}/events")})).await?;
    post_messages(&f, 3).await;
    apps::circuit::global().force_open(&host, std::time::Duration::from_secs(120));
    assert!(
        apps::dispatch_metrics::global()
            .render()
            .contains(&format!("zoo_dispatch_circuit_open{{host=\"{host}\"}} 1"))
    );
    delivery_test::http_pass(&f.state.db).await?;
    // 取っていない（attempts は 0 のまま）。配信は開放時刻まで先送りされ、候補から外れる。
    assert!(message_delivery_attempts(&f).await?.iter().all(|a| *a == 0));
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = crate::test_db::query(&mut tx, "SELECT json_build_object('wait',extract(epoch from available_at-now()))::text FROM app_deliveries WHERE installation_id=$1 AND event_type='message.created'", &[&f.installation]).await?;
    tx.commit().await?;
    assert_eq!(rows.len(), 3);
    assert!(
        rows.iter().all(|r| r["wait"].as_f64().unwrap() > 60.0),
        "{rows:?}"
    );
    let candidates = citadel_apps::test_support::http_candidate_ids(&f.state.db).await?;
    assert!(
        !candidates.iter().any(|c| c == &f.installation),
        "deferred deliveries must not be candidates"
    );
    apps::circuit::global().reset(&host);
    Ok(())
}

#[tokio::test]
async fn a_pass_started_after_the_stop_signal_takes_no_new_leases() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    post_messages(&f, 3).await;
    let (stop, stopped) = tokio::sync::watch::channel(false);
    stop.send(true)?;
    delivery_test::http_pass_until(&f.state.db, &stopped).await?;
    assert!(message_delivery_attempts(&f).await?.iter().all(|a| *a == 0));
    Ok(())
}

#[tokio::test]
async fn a_backlog_is_drained_without_waiting_for_the_next_poll() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    post_messages(&f, 3).await;
    let (_stop, stopped) = tokio::sync::watch::channel(false);
    // 取れた分があれば true（続けて pass を回す合図）。取れなければ false。
    assert!(delivery_test::http_pass_until(&f.state.db, &stopped).await?);
    // 取った配信はバックオフ中なので、すぐ次の pass では取るものがない。
    let mut more = true;
    for _ in 0..20 {
        more = delivery_test::http_pass_until(&f.state.db, &stopped).await?;
        if !more {
            break;
        }
    }
    assert!(!more, "a pass with nothing left to claim must report false");
    Ok(())
}

#[tokio::test]
async fn the_loop_keeps_draining_a_backlog_without_waiting_for_the_poll() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    // 1 回の pass が 1 インストールに送るのは最大 32 件。それを超える分も、poll（1 時間）を待たずに進む。
    post_messages(&f, 40).await;
    let wake = std::sync::Arc::new(tokio::sync::Notify::new());
    let (stop, shutdown) = tokio::sync::watch::channel(false);
    let dispatcher = tokio::spawn(apps::delivery::http_loop_with(
        f.state.db.clone(),
        shutdown,
        wake,
        std::time::Duration::from_secs(3600),
    ));
    // interval の最初の tick で 1 回目の pass が走る。残りは「取れたので続けて回す」で進まなければならない。
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(240);
    loop {
        let attempts = message_delivery_attempts(&f).await?;
        if attempts.len() >= 40 && attempts.iter().all(|a| *a >= 1) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the backlog stalled after one pass: {attempts:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    stop.send(true)?;
    tokio::time::timeout(std::time::Duration::from_secs(5), dispatcher).await??;
    Ok(())
}

#[tokio::test]
async fn websocket_deliveries_do_not_wake_the_http_dispatcher() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    // 既定の fixture は WebSocket。HTTP の配信先が無い INSERT では通知しない。
    let f = fixture().await?;
    let mut listener = listen_app_delivery().await?;
    while next_notification(&mut listener, std::time::Duration::from_millis(300)).await {}
    post_messages(&f, 1).await;
    assert!(
        !next_notification(&mut listener, std::time::Duration::from_millis(1500)).await,
        "a WebSocket-only delivery must not NOTIFY the HTTP dispatcher"
    );
    // 同じ App を HTTP にすると通知される。
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    while next_notification(&mut listener, std::time::Duration::from_millis(300)).await {}
    post_messages(&f, 1).await;
    assert!(
        next_notification(&mut listener, std::time::Duration::from_secs(5)).await,
        "an HTTP delivery must NOTIFY"
    );
    Ok(())
}

#[tokio::test]
async fn deferring_a_large_backlog_is_batched_and_keeps_attempts() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement("INSERT INTO app_deliveries(id,event_id,installation_id,event_type,payload,available_at) SELECT gen_random_uuid()::text,gen_random_uuid()::text,$1,'message.created','{}',now()-interval '1 minute' FROM generate_series(1,2500)").bind(f.installation.as_str()).exec(&mut tx).await?;
    tx.commit().await?;
    delivery_test::defer_install(
        &f.state.db,
        &f.installation,
        std::time::Duration::from_secs(120),
    )
    .await?;
    let mut tx = db.transaction().await?;
    let row = crate::test_db::one(&mut tx,"SELECT json_build_object('due',count(*) FILTER(WHERE available_at<=now()),'deferred',count(*) FILTER(WHERE available_at>now()+interval '60 seconds'),'attempted',count(*) FILTER(WHERE attempts>0))::text FROM app_deliveries WHERE installation_id=$1 AND event_type='message.created' AND acked_at IS NULL",&[&f.installation]).await?;
    assert_eq!(row["due"], 0, "{row}");
    assert!(row["deferred"].as_u64().unwrap() >= 2500, "{row}");
    assert_eq!(row["attempted"], 0, "{row}");
    Ok(())
}

#[tokio::test]
async fn a_claim_waiting_for_the_lock_takes_no_lease_after_the_stop_signal() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    post_messages(&f, 2).await;
    // 別の配信プロセスが advisory lock を持っている間、claim はロック待ちで止まる。
    let mut holder_db = f.state.db.clone();
    let mut holder = holder_db.transaction().await?;
    crate::test_db::one(&mut holder,"SELECT json_build_object('locked',pg_advisory_xact_lock(hashtextextended($1,0)) IS NULL)::text",&[&format!("app-dispatch:{}",f.installation)]).await?;
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let db = f.state.db.clone();
    let installation = f.installation.clone();
    let claim =
        tokio::spawn(async move { delivery_test::claim_http(&db, &installation, &stopped).await });
    // 待っている間に停止通知。そのあとロックが空く。
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    stop.send(true)?;
    holder.commit().await?;
    assert!(
        claim.await??.is_none(),
        "a claim that started before the stop signal must not lease after it"
    );
    assert!(message_delivery_attempts(&f).await?.iter().all(|a| *a == 0));
    Ok(())
}

#[tokio::test]
async fn delivery_role_runs_the_dispatch_path_but_cannot_read_messages_or_credentials()
-> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    // messages:read.addressed と command_availability: workspace は、Bot が参加していないチャンネルへの
    // 配信の判定（app_addressed_access）を、このロールで確かめるため。
    reconfigure(&f,json!({"scopes":["messages:read","messages:read.addressed","commands:read"],"command_availability":"workspace","events":["message.created","app.rate_limited","command.invoked"],"transport":"http","event_url":"https://127.0.0.1:1/events"})).await?;
    post_messages(&f, 3).await;
    // zoo_dispatcher 自体は NOLOGIN のまま。接続のため、そのロールのメンバーである使い捨てのロールを作る。
    // パスワードは短時間で失効させる（テストが途中で落ちても、既知のパスワードのログインが残らない）。
    let login = format!("zoo_dispatcher_t_{}", Uuid::new_v4().simple());
    let mut admin = f.state.db.clone();
    // 以前のテストが途中で落ちて残した使い捨てロール（パスワードは失効済み）を先に掃除する。
    let mut tx = admin.transaction().await?;
    let stale = crate::test_db::query(&mut tx,"SELECT json_build_object('name',rolname)::text FROM pg_roles WHERE rolname LIKE 'zoo\\_dispatcher\\_t\\_%' AND rolvaliduntil < now()",&[]).await?;
    tx.commit().await?;
    for role in stale {
        let name = role["name"].as_str().unwrap();
        let mut tx = admin.transaction().await?;
        // ほかのテストが使っていて消せない場合は無視する。
        let _ = toasty::sql::statement(format!("DROP ROLE IF EXISTS {name}"))
            .exec(&mut tx)
            .await;
        let _ = tx.commit().await;
    }
    let mut tx = admin.transaction().await?;
    let valid_until = jiff::Timestamp::now()
        .checked_add(jiff::SignedDuration::from_secs(600))?
        .to_string();
    toasty::sql::statement(format!("CREATE ROLE {login} LOGIN PASSWORD 'dispatcher-test' VALID UNTIL '{valid_until}' IN ROLE zoo_dispatcher"))
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    let result = delivery_role_checks(&f, &login).await;
    let mut tx = admin.transaction().await?;
    if let Err(e) = toasty::sql::statement(format!("DROP ROLE IF EXISTS {login}"))
        .exec(&mut tx)
        .await
    {
        eprintln!("could not drop the temporary role {login}: {e}");
    }
    if let Err(e) = tx.commit().await {
        eprintln!("could not commit dropping {login}: {e}");
    }
    result
}

async fn delivery_role_checks(f: &Fixture, login: &str) -> anyhow::Result<()> {
    let mut url = reqwest::Url::parse(&Config::from_env().database_url)?;
    url.set_username(login).unwrap();
    url.set_password(Some("dispatcher-test")).unwrap();
    let db = init_db(url.as_str()).await?;

    // 配信パス一式: 候補取得 → claim → 送信失敗の記録、掃除、メトリクス。
    // 共有 DB には同じホスト（127.0.0.1）宛ての他のテストの滞留があり、1 回の pass の予算（1 ホスト 32 件）
    // を使い切ることがある。見送られたインストールは次の pass で先に回るので、数回回して確かめる。
    for _ in 0..30 {
        delivery_test::http_pass(&db).await?;
        if message_delivery_attempts(f).await?.iter().all(|a| *a >= 1) {
            break;
        }
    }
    let attempts_now = message_delivery_attempts(f).await?;
    assert!(
        attempts_now.iter().all(|a| *a >= 1),
        "attempts: {attempts_now:?}"
    );
    delivery_test::cleanup_deliveries(&db).await?;
    // 権限の確認が目的。滞留が多い DB では 3 秒の時間制限に当たりうるので、それは許す。
    if let Err(e) = apps::delivery::refresh_queue_metrics(&db).await {
        assert!(
            e.to_string().contains("statement timeout"),
            "unexpected error: {e}"
        );
    }
    // ACK（新しい配信を取って確定する）。
    post_messages(f, 1).await;
    let event = delivery_test::claim(&db, &f.installation)
        .await?
        .expect("a fresh delivery is claimable");
    // ループバック宛ては DNS 検査で止まるので、再認可も配送ロールで直接実行する。
    let mut role_db = db.clone();
    let mut tx = role_db.transaction().await?;
    let key = crate::test_db::one(
        &mut tx,
        "SELECT to_json(signing_secret)::text FROM app_installations WHERE id=$1",
        &[&f.installation],
    )
    .await?;
    tx.commit().await?;
    let target = DeliveryTarget::Http("https://127.0.0.1:1/events", key.as_str().unwrap());
    assert!(delivery_test::can_send(&db, &event, target).await?);
    assert!(
        delivery_test::ack(
            &db,
            &f.installation,
            event["delivery_id"].as_str().unwrap(),
            event["ack_token"].as_str().unwrap()
        )
        .await?
        .is_some()
    );
    // 配信上限の通知（claim から呼ばれる app_emit）。購読済みなので app_deliveries への INSERT まで届く。
    let rate_limited_rows = |f: &Fixture| {
        let mut db = f.state.db.clone();
        let installation = f.installation.clone();
        async move {
            let mut tx = db.transaction().await?;
            let row = crate::test_db::one(&mut tx,"SELECT json_build_object('n',count(*))::text FROM app_deliveries WHERE installation_id=$1 AND event_type='app.rate_limited'",&[&installation]).await?;
            anyhow::Ok(row["n"].as_u64().unwrap())
        }
    };
    let before = rate_limited_rows(f).await?;
    let mut role_db = db.clone();
    let mut tx = role_db.transaction().await?;
    crate::test_db::one(&mut tx,"SELECT json_build_object('ok',app_emit('app.rate_limited','{}'::jsonb,NULL,NULL,NULL,$1) IS NULL)::text",&[&f.installation]).await?;
    tx.commit().await?;
    assert_eq!(
        rate_limited_rows(f).await?,
        before + 1,
        "app_emit must INSERT into app_deliveries as the delivery role"
    );
    // 汎用の実行計画（plan_cache_mode=force_generic_plan）でも、app_emit の共通の INSERT が、このロールの読めない列
    // （users.user_name など）を参照しないこと。カスタム計画では定数畳み込みで消える分岐も、汎用計画には残る。
    // app.rate_limited は 1 時間に 1 件へまとめられるので、前の行を消してから INSERT まで届かせる。
    {
        let mut admin = f.state.db.clone();
        let mut tx = admin.transaction().await?;
        crate::test_db::query(&mut tx,"DELETE FROM app_deliveries WHERE installation_id=$1 AND event_type='app.rate_limited' RETURNING '{}'::text",&[&f.installation]).await?;
        tx.commit().await?;
    }
    let mut tx = role_db.transaction().await?;
    crate::test_db::one(&mut tx,"SELECT json_build_object('ok',set_config('plan_cache_mode','force_generic_plan',true) IS NOT NULL)::text",&[]).await?;
    crate::test_db::one(&mut tx,"SELECT json_build_object('ok',app_emit('app.rate_limited','{}'::jsonb,NULL,NULL,NULL,$1) IS NULL)::text",&[&f.installation]).await?;
    tx.commit().await?;
    assert_eq!(
        rate_limited_rows(f).await?,
        1,
        "app_emit must INSERT as the delivery role even with a generic plan"
    );

    // Bot が参加していない公開チャンネルへの、利用者の操作（自分宛てのイベント）の配信行。判定は
    // app_addressed_access が channels の encrypted・archive_at などを読む（20261212000001 の権限）。
    // 配信の取り出しに混ざらないよう、行は ACK 済みにしておき、判定だけをこのロールで呼ぶ。
    let unjoined = ok(
        &f.app,
        "POST",
        "/api/channels",
        &f.owner,
        json!({"channel_name":format!("unjoined_{}",Uuid::new_v4().simple()),"is_private":false}),
    )
    .await["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let addressed = Uuid::new_v4().to_string();
    {
        let mut admin = f.state.db.clone();
        let mut tx = admin.transaction().await?;
        let row = crate::test_db::one(&mut tx,"SELECT json_build_object('bot',EXISTS(SELECT 1 FROM channel_user WHERE channel_id=$1 AND user_id=$2))::text",&[&unjoined,&f.bot]).await?;
        assert_eq!(row["bot"], false, "the bot must not be a member");
        crate::test_db::one(&mut tx,"INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,actor_id,required_scope,acked_at) VALUES($1,$1,$2,$3,'command.invoked','{}',$4,'commands:read',now()) RETURNING '{}'::text",&[&addressed,&f.installation,&unjoined,&f.owner]).await?;
        tx.commit().await?;
    }
    let mut role_db = db.clone();
    let mut tx = role_db.transaction().await?;
    let row = crate::test_db::one(&mut tx,"SELECT json_build_object('allowed',app_delivery_allowed(d))::text FROM app_deliveries d WHERE id=$1",&[&addressed]).await?;
    tx.commit().await?;
    assert_eq!(
        row["allowed"], true,
        "the delivery role must reach addressed deliveries in channels the bot has not joined"
    );

    // 配信に要らないものは読み書きできない。存在しない列などで失敗していないことも確かめる。
    for sql in [
        "SELECT content FROM messages LIMIT 1",
        "SELECT token_hash FROM app_credentials LIMIT 1",
        "SELECT user_name FROM users LIMIT 1",
        "SELECT display_name FROM users LIMIT 1",
        "SELECT channel_name FROM channels LIMIT 1",
        "UPDATE users SET is_bot=true WHERE false",
        "UPDATE app_installations SET signing_secret='x' WHERE false",
        "UPDATE app_deliveries SET payload='x' WHERE false",
        "DELETE FROM app_installations WHERE false",
        "DELETE FROM app_rate_limits WHERE false",
        "DELETE FROM app_oauth_codes WHERE false",
    ] {
        let mut db = db.clone();
        let mut tx = db.transaction().await?;
        let err = toasty::sql::statement(sql)
            .exec(&mut tx)
            .await
            .expect_err(sql);
        assert!(
            err.to_string().contains("permission denied")
                || format!("{err:?}").contains("permission denied"),
            "the delivery role must be denied (not fail for another reason): {sql}: {err:?}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn deleted_message_delivery_is_suppressed_after_rejoin() -> anyhow::Result<()> {
    let f = fixture_with_events(json!([
        "message.created",
        "message.updated",
        "message.deleted"
    ]))
    .await?;
    let credential = socket_credential(&f).await?;
    let mut db = f.state.db.clone();
    let message = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":"original fixture"}),
    )
    .await;
    let id = message["data"]["id"].as_str().unwrap();
    let path = format!("/api/messages/{id}");
    let first = delivery_test::claim(&db, &f.installation).await?.unwrap();
    assert!(delivery_test::can_send(&db, &first, DeliveryTarget::Session(&credential, "")).await?);
    assert_eq!(first["event"]["data"]["content"], "original fixture");
    ok(
        &f.app,
        "PATCH",
        &path,
        &f.owner,
        json!({"content":"edited fixture"}),
    )
    .await;
    ok(&f.app, "DELETE", &path, &f.owner, Value::Null).await;
    assert!(!delivery_test::can_send(&db, &first, DeliveryTarget::Session(&credential, "")).await?);
    let mut tx = db.transaction().await?;
    crate::test_db::query(&mut tx,"UPDATE app_deliveries SET lease_until=NULL,available_at=now() WHERE installation_id=$1 RETURNING '{}'::text",&[&f.installation]).await?;
    crate::test_db::query(
        &mut tx,
        "DELETE FROM channel_user WHERE channel_id=$1 AND user_id=$2 RETURNING '{}'::text",
        &[&f.channel, &f.bot],
    )
    .await?;
    tx.commit().await?;
    assert!(delivery_test::claim(&db, &f.installation).await?.is_none());
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/channels/{}", f.id, f.channel),
        &f.owner,
        Value::Null,
    )
    .await;
    let deletion = delivery_test::claim(&db, &f.installation).await?.unwrap();
    assert!(
        delivery_test::can_send(&db, &deletion, DeliveryTarget::Session(&credential, "")).await?
    );
    assert_eq!(deletion["event"]["type"], "message.deleted");
    assert_eq!(deletion["event"]["data"]["id"], id);
    assert!(!deletion.to_string().contains("fixture"));
    let mut cursor = None;
    loop {
        cursor = delivery_test::prune_delivery_queue(&db, cursor).await?;
        if cursor.is_none() {
            break;
        }
    }
    let mut tx = db.transaction().await?;
    let expired=crate::test_db::one(&mut tx,"SELECT to_json(count(*))::text FROM app_deliveries WHERE installation_id=$1 AND expires_at<=now() AND available_at='infinity' AND acked_at IS NULL",&[&f.installation]).await?;
    assert_eq!(expired, 2);
    tx.commit().await?;
    assert!(delivery_test::claim(&db, &f.installation).await?.is_none());
    // 回収は再取得だけを止める。送出済みの試行への 2xx / ACK は一度だけ受理する。
    let delivery = first["delivery_id"].as_str().unwrap();
    let lease = first["ack_token"].as_str().unwrap();
    assert!(
        delivery_test::ack(&db, &f.installation, delivery, "wrong")
            .await?
            .is_none()
    );
    assert!(
        delivery_test::ack(&db, &f.installation, delivery, lease)
            .await?
            .is_some()
    );
    assert!(
        delivery_test::ack(&db, &f.installation, delivery, lease)
            .await?
            .is_none()
    );
    Ok(())
}

#[tokio::test]
async fn http_delivery_rechecks_access_on_each_attempt() -> anyhow::Result<()> {
    let _guard = HTTP_WORKER_TEST_LOCK.lock().await;
    let f = fixture().await?;
    let url = "https://127.0.0.1:1/events";
    reconfigure(&f,json!({"scopes":["messages:read"],"events":["message.created"],"transport":"http","event_url":url})).await?;
    post_messages(&f, 1).await;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let key = crate::test_db::one(
        &mut tx,
        "SELECT to_json(signing_secret)::text FROM app_installations WHERE id=$1",
        &[&f.installation],
    )
    .await?;
    tx.commit().await?;
    let target = DeliveryTarget::Http(url, key.as_str().unwrap());
    let (_, stop) = tokio::sync::watch::channel(false);
    let first = delivery_test::claim_http(&db, &f.installation, &stop)
        .await?
        .unwrap();
    assert!(delivery_test::can_send(&db, &first, target).await?);
    let mut tx = db.transaction().await?;
    crate::test_db::query(&mut tx,"UPDATE app_deliveries SET lease_until=NULL,available_at=now() WHERE id=$1 RETURNING '{}'::text",&[first["delivery_id"].as_str().unwrap()]).await?;
    tx.commit().await?;
    let retry = delivery_test::claim_http(&db, &f.installation, &stop)
        .await?
        .unwrap();
    assert_eq!(retry["attempt"], 2);
    assert!(!delivery_test::can_send(&db, &first, target).await?);
    assert!(delivery_test::can_send(&db, &retry, target).await?);
    let mut tx = db.transaction().await?;
    crate::test_db::query(
        &mut tx,
        "DELETE FROM channel_user WHERE channel_id=$1 AND user_id=$2 RETURNING '{}'::text",
        &[&f.channel, &f.bot],
    )
    .await?;
    tx.commit().await?;
    assert!(!delivery_test::can_send(&db, &retry, target).await?);
    Ok(())
}

#[tokio::test]
async fn encrypted_delivery_requires_current_channel_mode_scope_and_grant() -> anyhow::Result<()> {
    let f = fixture_with_events(json!(["message.created", "message.deleted"])).await?;
    post_messages(&f, 1).await;
    let credential = socket_credential(&f).await?;
    let mut db = f.state.db.clone();
    let first = delivery_test::claim(&db, &f.installation).await?.unwrap();
    let mut tx = db.transaction().await?;
    crate::test_db::query(
        &mut tx,
        "INSERT INTO e2ee_bot_grants(channel_id,bot_user_id) VALUES($1,$2) RETURNING '{}'::text",
        &[&f.channel, &f.bot],
    )
    .await?;
    crate::test_db::query(
        &mut tx,
        "UPDATE channels SET is_private=true,encrypted=true WHERE id=$1 RETURNING '{}'::text",
        &[&f.channel],
    )
    .await?;
    let data = json!({"id":first["event"]["data"]["id"],"channel_id":f.channel,"parent_id":null,"user_id":f.owner,"encrypted":true,"epoch":7,"revision":3,"message_kind":"message","created_at":"a","updated_at":"b","deleted_at":"c","ciphertext":null});
    let mut raw = data.clone();
    raw["ciphertext"] = json!("omit");
    raw["previous"] = json!({"content":"omit"});
    crate::test_db::query(&mut tx,"INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload) VALUES($1,$1,$2,$3,'message.deleted',$4) RETURNING '{}'::text",&[&Uuid::new_v4().to_string(),&f.installation,&f.channel,&json!({"type":"message.deleted","data":raw}).to_string()]).await?;
    tx.commit().await?;
    assert!(!delivery_test::can_send(&db, &first, DeliveryTarget::Session(&credential, "")).await?);
    let deletion = delivery_test::claim(&db, &f.installation).await?.unwrap();
    assert_eq!(deletion["event"]["data"], data);
    assert!(
        delivery_test::can_send(&db, &deletion, DeliveryTarget::Session(&credential, "")).await?
    );
    let mut tx = db.transaction().await?;
    crate::test_db::query(&mut tx,"UPDATE app_installations SET scopes=(scopes::jsonb-'e2ee:device')::text WHERE id=$1 RETURNING '{}'::text",&[&f.installation]).await?;
    tx.commit().await?;
    assert!(
        !delivery_test::can_send(&db, &deletion, DeliveryTarget::Session(&credential, "")).await?
    );
    let mut tx = db.transaction().await?;
    crate::test_db::query(
        &mut tx,
        "UPDATE app_installations SET scopes=$2 WHERE id=$1 RETURNING '{}'::text",
        &[&f.installation, &json!(apps::SCOPES).to_string()],
    )
    .await?;
    crate::test_db::query(
        &mut tx,
        "DELETE FROM e2ee_bot_grants WHERE channel_id=$1 AND bot_user_id=$2 RETURNING '{}'::text",
        &[&f.channel, &f.bot],
    )
    .await?;
    tx.commit().await?;
    assert!(
        !delivery_test::can_send(&db, &deletion, DeliveryTarget::Session(&credential, "")).await?
    );
    Ok(())
}

#[tokio::test]
async fn metadata_deletion_only_carries_old_values_while_authorized_and_live() -> anyhow::Result<()>
{
    let f = fixture_with_events(json!(["message.metadata_deleted"])).await?;
    let credential = socket_credential(&f).await?;
    let mut db = f.state.db.clone();
    let metadata = json!({"event_type":"issue","event_payload":{"id":42}});
    let posted = ok(
        &f.app,
        "POST",
        "/api/messages",
        &f.owner,
        json!({"channel_id":f.channel,"content":"fixture body","metadata":metadata}),
    )
    .await;
    let id = posted["data"]["id"].as_str().unwrap();
    ok(
        &f.app,
        "DELETE",
        &format!("/api/messages/{id}/metadata"),
        &f.owner,
        Value::Null,
    )
    .await;
    let event = delivery_test::claim(&db, &f.installation).await?.unwrap();
    assert_eq!(
        event["event"]["data"],
        json!({"id":id,"previous_metadata":metadata})
    );
    assert!(delivery_test::can_send(&db, &event, DeliveryTarget::Session(&credential, "")).await?);
    let delivery = event["delivery_id"].as_str().unwrap();
    let inspect = "SELECT json_build_object('allowed',app_delivery_allowed(d),'data',app_delivery_payload(d)->'data')::text FROM app_deliveries d WHERE id=$1";
    let mut tx = db.transaction().await?;
    crate::test_db::query(&mut tx,"UPDATE app_installations SET scopes=(scopes::jsonb-'metadata:read')::text WHERE id=$1 RETURNING '{}'::text",&[&f.installation]).await?;
    let revoked = crate::test_db::one(&mut tx, inspect, &[delivery]).await?;
    assert_eq!(revoked, json!({"allowed":false,"data":{"id":id}}));
    tx.commit().await?;
    assert!(!delivery_test::can_send(&db, &event, DeliveryTarget::Session(&credential, "")).await?);
    let mut tx = db.transaction().await?;
    crate::test_db::query(
        &mut tx,
        "UPDATE app_installations SET scopes=$2 WHERE id=$1 RETURNING '{}'::text",
        &[&f.installation, &json!(apps::SCOPES).to_string()],
    )
    .await?;
    tx.commit().await?;
    assert!(delivery_test::can_send(&db, &event, DeliveryTarget::Session(&credential, "")).await?);
    ok(
        &f.app,
        "DELETE",
        &format!("/api/messages/{id}"),
        &f.owner,
        Value::Null,
    )
    .await;
    assert!(!delivery_test::can_send(&db, &event, DeliveryTarget::Session(&credential, "")).await?);
    let mut tx = db.transaction().await?;
    let deleted = crate::test_db::one(&mut tx, inspect, &[delivery]).await?;
    assert_eq!(deleted, json!({"allowed":true,"data":{"id":id}}));
    tx.commit().await?;
    Ok(())
}

#[tokio::test]
async fn claim_preserves_priority_and_order_beyond_inaccessible_rows() -> anyhow::Result<()> {
    let f = fixture_with_events(json!(["message.created"])).await?;
    post_messages(&f, 1).await;
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    // 同じ投稿に対する権限のない候補を先頭に置く。日時が同じ場合の順序も固定する。
    crate::test_db::one(
        &mut tx,
        r#"WITH seeded AS (INSERT INTO app_deliveries
        (id,event_id,installation_id,event_type,channel_id,payload,subject_user_id,created_at)
        SELECT $1||'-'||n,$1||'-'||n,$1,event_type,channel_id,payload,
               CASE WHEN n<=300 THEN $2 END,created_at-CASE WHEN n<=300 THEN interval '2 seconds' ELSE interval '1 second' END
        FROM app_deliveries CROSS JOIN generate_series(1,302) n
        WHERE installation_id=$1 AND event_type='message.created' RETURNING id) SELECT to_json(count(*))::text FROM seeded"#,
        &[&f.installation, &f.other],
    )
    .await?;
    crate::test_db::one(&mut tx,"INSERT INTO app_deliveries(id,event_id,installation_id,event_type,payload) VALUES($1,$1,$1,'app.uninstalled','{}') RETURNING '{}'::text",&[&f.installation]).await?;
    tx.commit().await?;
    for expected in [
        f.installation.clone(),
        format!("{}-301", f.installation),
        format!("{}-302", f.installation),
    ] {
        let event = delivery_test::claim(&db, &f.installation).await?.unwrap();
        assert_eq!(event["delivery_id"], expected);
        delivery_test::ack(
            &db,
            &f.installation,
            &expected,
            event["ack_token"].as_str().unwrap(),
        )
        .await?;
    }
    let original = delivery_test::claim(&db, &f.installation).await?.unwrap();
    assert_eq!(original["attempt"], 1);
    assert!(delivery_test::claim(&db, &f.installation).await?.is_none());
    Ok(())
}

#[tokio::test]
async fn expired_delivery_leaves_the_queue_until_manual_retry() -> anyhow::Result<()> {
    let f = fixture_with_events(json!(["message.created"])).await?;
    post_messages(&f, 1).await;
    let credential = socket_credential(&f).await?;
    let mut db = f.state.db.clone();
    let first = delivery_test::claim(&db, &f.installation).await?.unwrap();
    let id = first["delivery_id"].as_str().unwrap();
    let mut tx = db.transaction().await?;
    let before=crate::test_db::one(&mut tx,"UPDATE app_deliveries SET expires_at=now()-interval '1 hour',available_at=now()-interval '2 hours',last_error='fixture' WHERE id=$1 RETURNING to_json(expires_at)::text",&[id]).await?;
    tx.commit().await?;
    let mut cursor = None;
    loop {
        cursor = delivery_test::prune_delivery_queue(&db, cursor).await?;
        if cursor.is_none() {
            break;
        }
    }
    let mut tx = db.transaction().await?;
    let history=crate::test_db::one(&mut tx,"SELECT json_build_object('expiry',expires_at,'removed',available_at='infinity','error',last_error,'attempts',attempts,'ack',acked_at,'token',lease_token)::text FROM app_deliveries WHERE id=$1",&[id]).await?;
    assert_eq!(
        history,
        json!({"expiry":before,"removed":true,"error":"fixture","attempts":1,"ack":null,"token":first["ack_token"]})
    );
    tx.commit().await?;
    assert!(!delivery_test::can_send(&db, &first, DeliveryTarget::Session(&credential, "")).await?);
    assert!(delivery_test::claim(&db, &f.installation).await?.is_none());
    ok(
        &f.app,
        "POST",
        &format!("/api/apps/{}/deliveries/{id}/retry", f.id),
        &f.owner,
        Value::Null,
    )
    .await;
    let retry = delivery_test::claim(&db, &f.installation).await?.unwrap();
    assert_eq!(retry["delivery_id"], id);
    assert_eq!(retry["attempt"], 2);
    assert_ne!(retry["ack_token"], first["ack_token"]);
    assert!(delivery_test::can_send(&db, &retry, DeliveryTarget::Session(&credential, "")).await?);
    Ok(())
}

async fn socket_credential(f: &Fixture) -> anyhow::Result<String> {
    let mut db = f.state.db.clone();
    let mut tx = db.transaction().await?;
    let id = crate::test_db::one(&mut tx, "SELECT to_json(id)::text FROM app_credentials WHERE installation_id=$1 AND user_id IS NULL AND revoked_at IS NULL", &[&f.installation]).await?;
    Ok(id.as_str().unwrap().to_owned())
}

#[tokio::test]
async fn websocket_delivery_rechecks_the_connected_credential_on_every_attempt()
-> anyhow::Result<()> {
    let f = fixture_with_events(json!(["message.created"])).await?;
    let credential = socket_credential(&f).await?;
    let other = socket_credential(&fixture_with_events(json!(["message.created"])).await?).await?;
    post_messages(&f, 1).await;
    let mut db = f.state.db.clone();
    let first = delivery_test::claim(&db, &f.installation).await?.unwrap();
    assert!(delivery_test::can_send(&db, &first, DeliveryTarget::Session(&credential, "")).await?);
    assert!(!delivery_test::can_send(&db, &first, DeliveryTarget::Terminal).await?);
    assert!(!delivery_test::can_send(&db, &first, DeliveryTarget::Session(&other, "")).await?);
    assert!(delivery_test::can_send(&db, &first, DeliveryTarget::Session(&credential, "1")).await?);
    assert!(
        !delivery_test::can_send(&db, &first, DeliveryTarget::Session(&credential, "0")).await?
    );
    let mut tx = db.transaction().await?;
    crate::test_db::one(
        &mut tx,
        "UPDATE app_credentials SET expires_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&credential],
    )
    .await?;
    tx.commit().await?;
    assert!(!delivery_test::can_send(&db, &first, DeliveryTarget::Session(&credential, "")).await?);
    let mut tx = db.transaction().await?;
    crate::test_db::one(&mut tx,"UPDATE app_credentials SET expires_at=now()+interval '1 hour' WHERE id=$1 RETURNING '{}'::text",&[&credential]).await?;
    crate::test_db::one(&mut tx,"UPDATE app_deliveries SET lease_until=NULL,available_at=now() WHERE id=$1 RETURNING '{}'::text",&[first["delivery_id"].as_str().unwrap()]).await?;
    tx.commit().await?;
    let retry = delivery_test::claim(&db, &f.installation).await?.unwrap();
    assert_eq!(retry["attempt"], 2);
    assert!(delivery_test::can_send(&db, &retry, DeliveryTarget::Session(&credential, "")).await?);
    let mut tx = db.transaction().await?;
    crate::test_db::one(
        &mut tx,
        "UPDATE app_credentials SET revoked_at=now() WHERE id=$1 RETURNING '{}'::text",
        &[&credential],
    )
    .await?;
    tx.commit().await?;
    assert!(!delivery_test::can_send(&db, &retry, DeliveryTarget::Session(&credential, "")).await?);
    Ok(())
}
