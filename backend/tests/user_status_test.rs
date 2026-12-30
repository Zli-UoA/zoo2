//! Status reads, writes and expiry through the profile API used by every client.
#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{
    config::Config,
    db::{configured_max_pool_size, init_db_with_pool},
    routes::create_router,
    state::AppState,
};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    user: &str,
    body: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .header("x-dev-user", user)
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn setup() -> anyhow::Result<(AppState, Router, String, String)> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // The lock tests hold a row in one connection while a request, a maintenance tick or an
    // observer needs others, whatever DB_MAX_POOL_SIZE says.
    let db = init_db_with_pool(&config.database_url, configured_max_pool_size().max(3)).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());
    let me = Uuid::new_v4().to_string();
    let other = Uuid::new_v4().to_string();
    for id in [&me, &other] {
        let (s, v) = request(
            &app,
            "POST",
            "/api/users",
            id,
            json!({"id":id,"user_name":format!("st_{}",Uuid::new_v4().simple()),"display_name":"Status"}),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{v}");
    }
    Ok((state, app, me, other))
}

#[tokio::test]
async fn saving_a_status_returns_the_whole_saved_profile() -> anyhow::Result<()> {
    let (_, app, me, other) = setup().await?;
    let until = (jiff::Timestamp::now() + jiff::SignedDuration::from_hours(1)).to_string();
    let (s, v) = request(
        &app,
        "PATCH",
        "/api/users/me/profile",
        &me,
        json!({"status_text":"Lunch","status_emoji":":party_parrot:","status_expires_at":until}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status_text"], "Lunch");
    assert_eq!(v["status_emoji"], ":party_parrot:");
    assert!(v["status_expires_at"].is_string(), "{v}");
    assert_eq!(v["presence_override"], "auto");
    assert!(v.get("dnd_until").is_some(), "{v}");

    let (s, seen) = request(
        &app,
        "GET",
        &format!("/api/users/{me}/profile"),
        &other,
        Value::Null,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{seen}");
    assert_eq!(seen["status_text"], "Lunch");
    assert!(seen.get("dnd_until").is_none(), "{seen}");
    assert!(seen.get("presence_override").is_none(), "{seen}");

    // Clearing sends both texts and a null expiry.
    let (s, v) = request(
        &app,
        "PATCH",
        "/api/users/me/profile",
        &me,
        json!({"status_text":"","status_emoji":"","status_expires_at":null}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status_text"], "");
    assert!(v["status_expires_at"].is_null());
    Ok(())
}

#[tokio::test]
async fn a_new_expiry_in_the_past_is_rejected_without_writing() -> anyhow::Result<()> {
    let (_, app, me, _) = setup().await?;
    let (s, v) = request(
        &app,
        "PATCH",
        "/api/users/me/profile",
        &me,
        json!({"status_text":"Old","status_emoji":"","status_expires_at":"2000-01-01T00:00:00Z"}),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    let (_, v) = request(&app, "GET", "/api/users/me/profile", &me, Value::Null).await;
    assert_eq!(v["status_text"], "");
    Ok(())
}

#[tokio::test]
async fn an_expired_status_reads_as_empty_before_maintenance_runs() -> anyhow::Result<()> {
    let (state, app, me, other) = setup().await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    test_db::query(&mut tx, "WITH x AS (UPDATE users SET status_text='Gone',status_emoji='🍱',status_expires_at=now()-interval '1 second' WHERE id=$1 RETURNING id) SELECT json_build_object('id',id)::text FROM x", &[&me]).await?;
    tx.commit().await?;
    for (path, user) in [
        ("/api/users/me/profile".to_owned(), &me),
        (format!("/api/users/{me}/profile"), &other),
    ] {
        let (s, v) = request(&app, "GET", &path, user, Value::Null).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert_eq!(v["status_text"], "", "{path}: {v}");
        assert_eq!(v["status_emoji"], "", "{path}: {v}");
        assert!(v["status_expires_at"].is_null(), "{path}: {v}");
    }
    Ok(())
}

#[tokio::test]
async fn settings_only_changes_leave_the_roster_row_untouched() -> anyhow::Result<()> {
    let (state, app, me, _) = setup().await?;
    let updated_at = async |state: &AppState, me: &str| -> anyhow::Result<Value> {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        Ok(test_db::one(
            &mut tx,
            "SELECT json_build_object('at',updated_at)::text FROM users WHERE id=$1",
            &[me],
        )
        .await?)
    };
    let before = updated_at(&state, &me).await?;
    let (s, v) = request(
        &app,
        "PATCH",
        "/api/users/me/profile",
        &me,
        json!({"presence":"away"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["presence_override"], "away");
    assert_eq!(updated_at(&state, &me).await?, before);
    Ok(())
}

async fn with_token(
    app: &Router,
    method: &str,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// App tokens keep the old PATCH contract (past expiries accepted, the short response), while
/// every GET, App v1 included, already reads an expired status as empty.
/// Creates, submits and installs an App with `scopes` and returns its access token and the id of
/// the bot user it acts as.
async fn app_token(app: &Router, owner: &str, scopes: &[&str]) -> (String, String) {
    let admin = backend::auth::DEFAULT_DEV_USER_ID.to_string();
    let status = request(
        app,
        "POST",
        "/api/users",
        &admin,
        json!({"id":admin,"user_name":format!("st_{}",Uuid::new_v4().simple()),"display_name":"Admin"}),
    )
    .await
    .0;
    assert!(status == StatusCode::OK || status == StatusCode::CONFLICT);
    let manifest = json!({"scopes":scopes,"events":[],"transport":"websocket"});
    let (s, created) = request(
        app,
        "POST",
        "/api/apps",
        owner,
        json!({"name":"Status app","description":"Status","manifest":manifest}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{created}");
    let action = |a: &str| format!("/api/apps/{}/actions/{a}", created["id"].as_str().unwrap());
    for (path, actor, body) in [
        (action("submit"), owner, Value::Null),
        (action("install"), admin.as_str(), json!({"revision":1})),
    ] {
        let (s, v) = request(app, "POST", &path, actor, body).await;
        assert_eq!(s, StatusCode::OK, "{path}: {v}");
    }
    let (s, token) = request(app, "POST", &action("token"), owner, Value::Null).await;
    assert_eq!(s, StatusCode::OK, "{token}");
    let bot = created["bot_user_id"].as_str().unwrap().to_owned();
    (token["access_token"].as_str().unwrap().to_owned(), bot)
}

#[tokio::test]
async fn app_tokens_keep_the_patch_contract_and_read_expired_statuses_as_empty()
-> anyhow::Result<()> {
    let (_, app, owner, _) = setup().await?;
    let (token, _) = &app_token(&app, &owner, &["users:read", "users:write"]).await;

    let path = "/api/apps/v1/users/me/profile";
    let (s, v) = with_token(
        &app,
        "PATCH",
        path,
        token,
        json!({"status_text":"Old","status_emoji":"🍱","status_expires_at":"2000-01-01T00:00:00Z"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let mut keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["fields", "id", "status_emoji", "status_text"], "{v}");
    assert_eq!(v["status_text"], "Old");

    let (s, v) = with_token(&app, "GET", path, token, Value::Null).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status_text"], "", "{v}");
    assert_eq!(v["status_emoji"], "", "{v}");
    assert!(v["status_expires_at"].is_null(), "{v}");
    Ok(())
}

#[tokio::test]
async fn the_app_route_keeps_the_app_rules_for_a_persons_own_sign_in() -> anyhow::Result<()> {
    let (_, app, me, _) = setup().await?;
    let path = "/api/apps/v1/users/me/profile";
    let private = [
        "preferences",
        "presence_override",
        "dnd_until",
        "dnd_resumed_at",
    ];

    // GET: no private settings, which need `preferences:read` on the App API.
    let (s, v) = request(&app, "GET", path, &me, Value::Null).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    for key in private {
        assert!(v.get(key).is_none(), "{key}: {v}");
    }

    // PATCH: the App contract (a past expiry is accepted, the answer is the short one).
    let (s, v) = request(
        &app,
        "PATCH",
        path,
        &me,
        json!({"status_text":"Old","status_emoji":"","status_expires_at":"2000-01-01T00:00:00Z"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let mut keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["fields", "id", "status_emoji", "status_text"], "{v}");

    // Saving manual away and a notification pause there also answers the short App form,
    // without the private settings it just saved.
    let (s, v) = request(
        &app,
        "PATCH",
        path,
        &me,
        json!({"presence":"away","dnd_until":"2099-01-01T00:00:00Z"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    for key in private {
        assert!(v.get(key).is_none(), "{key}: {v}");
    }
    let (s, v) = request(&app, "GET", path, &me, Value::Null).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    for key in private {
        assert!(v.get(key).is_none(), "{key}: {v}");
    }

    // 409: the current profile without the private settings.
    let (s, v) = request(
        &app,
        "PATCH",
        path,
        &me,
        json!({"status_text":"New","status_emoji":"","status_expires_at":null,"base_rev":0}),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(v["profile"].is_object(), "{v}");
    for key in private {
        assert!(v["profile"].get(key).is_none(), "{key}: {v}");
    }

    // The route for people keeps its own rules for the same sign-in, and shows what was saved.
    let (s, v) = request(&app, "GET", "/api/users/me/profile", &me, Value::Null).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    for key in private {
        assert!(v.get(key).is_some(), "{key}: {v}");
    }
    assert_eq!(v["presence_override"], "away", "{v}");
    assert!(v["dnd_until"].is_string(), "{v}");
    let (s, v) = request(
        &app,
        "PATCH",
        "/api/users/me/profile",
        &me,
        json!({"status_text":"Old","status_emoji":"","status_expires_at":"2000-01-01T00:00:00Z"}),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    Ok(())
}

#[tokio::test]
async fn a_conflict_answers_apps_only_what_their_read_scopes_allow() -> anyhow::Result<()> {
    let (state, app, owner, _) = setup().await?;
    let path = "/api/apps/v1/users/me/profile";
    // An App acts as its bot user. It may write private settings but not read them back.
    let (reader, _) = &app_token(
        &app,
        &owner,
        &["users:read", "users:write", "preferences:write"],
    )
    .await;
    let (s, v) = with_token(
        &app,
        "PATCH",
        path,
        reader,
        json!({"status_text":"Now","presence":"away","dnd_until":"2099-01-01T00:00:00Z"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, read) = with_token(&app, "GET", path, reader, Value::Null).await;
    let rev = read["profile_rev"].as_i64().unwrap();
    assert!(rev >= 1, "{read}");
    let (s, v) = with_token(
        &app,
        "PATCH",
        path,
        reader,
        json!({"status_text":"Stale","base_rev":rev - 1}),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"], "profile_conflict", "{v}");
    let profile = &v["profile"];
    assert_eq!(profile["profile_rev"], rev, "{v}");
    assert_eq!(profile["status_text"], "Now", "{v}");
    for key in ["preferences", "presence_override", "dnd_until"] {
        assert!(profile.get(key).is_none(), "{key} leaked: {v}");
    }
    // The same keys GET returns to this App.
    let keys = |v: &Value| {
        let mut k: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        k.sort();
        k
    };
    assert_eq!(keys(profile), keys(&read), "{read}");
    // A pause or presence change from an older revision answers through the same filter.
    let (s, v) = with_token(
        &app,
        "PATCH",
        path,
        reader,
        json!({"dnd_until":null,"presence":"auto","base_rev":rev - 1}),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(keys(&v["profile"]), keys(&read), "{v}");

    // Without `users:read` an App cannot read the profile, so it cannot ask for a conflict answer.
    let (writer, bot) = &app_token(&app, &owner, &["users:write"]).await;
    // `writer` acts as its own bot user, which it cannot read through the API: check its row.
    let own_row = async |state: &AppState, bot: &str| -> anyhow::Result<Value> {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        Ok(test_db::one(
            &mut tx,
            "SELECT json_build_object('text',status_text,'rev',profile_rev)::text FROM users WHERE id=$1",
            &[bot],
        )
        .await?)
    };
    // A save without `base_rev` keeps working and gives the row a value and a revision to keep.
    let (s, v) = with_token(&app, "PATCH", path, writer, json!({"status_text":"Writer"})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let before = own_row(&state, bot).await?;
    assert_eq!(before, json!({"text":"Writer","rev":1}));
    let (s, v) = with_token(
        &app,
        "PATCH",
        path,
        writer,
        json!({"status_text":"Stale","base_rev":rev - 1}),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(own_row(&state, bot).await?, before);
    // The rejected conflict of `reader` did not write either.
    let (_, v) = with_token(&app, "GET", path, reader, Value::Null).await;
    assert_eq!(v["status_text"], "Now", "{v}");
    assert_eq!(v["profile_rev"], rev, "{v}");
    Ok(())
}

async fn save(app: &Router, me: &str, text: &str, base: Option<i64>) -> (StatusCode, Value) {
    let mut body = json!({"status_text":text,"status_emoji":"","status_expires_at":null});
    if let Some(base) = base {
        body["base_rev"] = json!(base);
    }
    request(app, "PATCH", "/api/users/me/profile", me, body).await
}

#[tokio::test]
async fn each_profile_save_bumps_the_revision_but_heartbeats_and_preferences_do_not()
-> anyhow::Result<()> {
    let (_, app, me, _) = setup().await?;
    let (_, v) = request(&app, "GET", "/api/users/me/profile", &me, Value::Null).await;
    assert_eq!(v["profile_rev"], 0, "{v}");
    let (s, v) = save(&app, &me, "A", Some(0)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["profile_rev"], 1, "{v}");
    let (_, v) = save(&app, &me, "B", None).await;
    assert_eq!(v["profile_rev"], 2, "{v}");
    let (s, v) = request(&app, "POST", "/api/presence/heartbeat", &me, json!({})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let patch =
        async |body: Value| request(&app, "PATCH", "/api/users/me/profile", &me, body).await;
    // Presence and the pause are part of the own profile that clients order by revision.
    let (s, v) = patch(json!({"presence":"away"})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["profile_rev"], 3, "{v}");
    let until = (jiff::Timestamp::now() + jiff::SignedDuration::from_hours(1)).to_string();
    let (s, v) = patch(json!({"dnd_until":until,"base_rev":3})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["profile_rev"], 4, "{v}");
    assert!(v["dnd_until"].is_string(), "{v}");
    // Other settings are not.
    let (s, v) = patch(json!({"preferences":{"theme":"dark"}})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["profile_rev"], 4, "{v}");
    // A save of the status together with the pause is one new revision.
    let (s, v) = patch(json!({"status_text":"C","dnd_until":until,"base_rev":4})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["profile_rev"], 5, "{v}");
    // A pause or presence change from an older revision writes nothing.
    let (s, v) = patch(json!({"dnd_until":null,"presence":"auto","base_rev":3})).await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"], "profile_conflict", "{v}");
    assert!(v["profile"]["dnd_until"].is_string(), "{v}");
    assert_eq!(v["profile"]["presence_override"], "away", "{v}");
    let (_, v) = request(&app, "GET", "/api/users/me/profile", &me, Value::Null).await;
    assert_eq!(v["profile_rev"], 5, "{v}");
    assert_eq!(v["status_text"], "C");
    assert_eq!(v["presence_override"], "away");
    Ok(())
}

#[tokio::test]
async fn a_save_from_an_older_revision_is_rejected_with_the_current_profile() -> anyhow::Result<()>
{
    let (_, app, me, _) = setup().await?;
    // B lands first from revision 0; the delayed A from the same revision must not overwrite it.
    let (s, v) = save(&app, &me, "B", Some(0)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = save(&app, &me, "A", Some(0)).await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"], "profile_conflict", "{v}");
    assert_eq!(v["profile"]["status_text"], "B", "{v}");
    assert_eq!(v["profile"]["profile_rev"], 1, "{v}");
    let (_, v) = request(&app, "GET", "/api/users/me/profile", &me, Value::Null).await;
    assert_eq!(v["status_text"], "B");
    assert_eq!(v["profile_rev"], 1);

    // Concurrent saves from the same revision: the row lock lets exactly one through.
    let (first, second) =
        tokio::join!(save(&app, &me, "C", Some(1)), save(&app, &me, "D", Some(1)));
    let mut codes = [first.0, second.0];
    codes.sort();
    assert_eq!(codes, [StatusCode::OK, StatusCode::CONFLICT]);
    let (_, v) = request(&app, "GET", "/api/users/me/profile", &me, Value::Null).await;
    assert_eq!(v["profile_rev"], 2, "{v}");
    let winner = if first.0 == StatusCode::OK { "C" } else { "D" };
    assert_eq!(v["status_text"], winner, "{v}");
    Ok(())
}

#[tokio::test]
async fn resuming_a_running_pause_early_records_the_server_time() -> anyhow::Result<()> {
    let (_, app, me, _) = setup().await?;
    let patch =
        async |body: Value| request(&app, "PATCH", "/api/users/me/profile", &me, body).await;
    let (_, v) = request(&app, "GET", "/api/users/me/profile", &me, Value::Null).await;
    assert!(v["dnd_resumed_at"].is_null(), "{v}");
    let until = (jiff::Timestamp::now() + jiff::SignedDuration::from_hours(1)).to_string();
    let (s, v) = patch(json!({"dnd_until":until})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(v["dnd_resumed_at"].is_null(), "{v}");
    // Ending the running pause early: the server's time of the save, with the bump as before.
    let before = jiff::Timestamp::now();
    let (s, v) = patch(json!({"dnd_until":null})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(v["dnd_until"].is_null(), "{v}");
    let resumed: jiff::Timestamp = v["dnd_resumed_at"].as_str().unwrap().parse()?;
    assert!(
        resumed >= before - jiff::SignedDuration::from_secs(5),
        "{v}"
    );
    assert!(resumed <= jiff::Timestamp::now(), "{v}");
    let (_, read) = request(&app, "GET", "/api/users/me/profile", &me, Value::Null).await;
    assert_eq!(read["dnd_resumed_at"], v["dnd_resumed_at"], "{read}");
    // Resuming again with no pause running keeps the time of the pause it belongs to.
    let (_, again) = patch(json!({"dnd_until":null})).await;
    assert_eq!(again["dnd_resumed_at"], v["dnd_resumed_at"], "{again}");
    // Other saves keep it; a new pause clears it.
    let (_, other) = patch(json!({"presence":"away"})).await;
    assert_eq!(other["dnd_resumed_at"], v["dnd_resumed_at"], "{other}");
    let (_, next) = patch(json!({"dnd_until":until})).await;
    assert!(next["dnd_resumed_at"].is_null(), "{next}");
    Ok(())
}

#[tokio::test]
async fn a_resume_that_waited_past_the_deadline_is_not_an_early_resume() -> anyhow::Result<()> {
    let (state, app, me, _) = setup().await?;
    let until = (jiff::Timestamp::now() + jiff::SignedDuration::from_millis(1500)).to_string();
    let (s, v) = request(
        &app,
        "PATCH",
        "/api/users/me/profile",
        &me,
        json!({"dnd_until":until}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    // Another save holds the user's row; the resume starts before the deadline and waits.
    let mut db = state.db.clone();
    let mut held = db.transaction().await?;
    test_db::one(
        &mut held,
        "SELECT json_build_object('id',id)::text FROM users WHERE id=$1 FOR UPDATE",
        &[&me],
    )
    .await?;
    let holder = test_db::one(&mut held, "SELECT to_json(pg_backend_pid())::text", &[])
        .await?
        .as_i64()
        .expect("holder PID");
    // Whether the sessions blocked by the holder began before the deadline; JSON null while
    // nobody waits yet.
    const BLOCKED_BEFORE: &str =
        "SELECT COALESCE(to_json(bool_and(xact_start<$2::timestamptz))::text,'null')
         FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
           AND $1::text::int=ANY(pg_blocking_pids(pid))";
    let mut watch = state.db.clone();
    let mut observer = watch.transaction().await?;
    let seen = test_db::one(
        &mut observer,
        BLOCKED_BEFORE,
        &[&holder.to_string(), &until],
    )
    .await?;
    observer.rollback().await?;
    assert!(seen.is_null(), "{seen}");
    let resume = tokio::spawn({
        let (app, me) = (app.clone(), me.clone());
        async move {
            request(
                &app,
                "PATCH",
                "/api/users/me/profile",
                &me,
                json!({"dnd_until":null}),
            )
            .await
        }
    });
    // Wait until the resume is blocked by the holder, and check that its transaction began
    // before the deadline (so `now()` would still fall inside the pause).
    let began_before = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let mut observer = watch.transaction().await?;
            let seen = test_db::one(
                &mut observer,
                BLOCKED_BEFORE,
                &[&holder.to_string(), &until],
            )
            .await?;
            observer.rollback().await?;
            if let Some(before) = seen.as_bool() {
                return anyhow::Ok(before);
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await??;
    assert!(began_before, "the resume began after the deadline");
    let left = jiff::Timestamp::now().duration_until(until.parse::<jiff::Timestamp>()?);
    assert!(
        left.is_positive(),
        "the resume was blocked only after the deadline"
    );
    // Release the row only after the deadline has passed.
    tokio::time::sleep(left.unsigned_abs() + std::time::Duration::from_millis(300)).await;
    held.commit().await?;
    let (s, v) = resume.await?;
    assert_eq!(s, StatusCode::OK, "{v}");
    // The pause had run out by the time the save got the row: it ended on its own.
    assert!(v["dnd_resumed_at"].is_null(), "{v}");
    Ok(())
}

#[tokio::test]
async fn apps_without_preferences_read_do_not_get_the_resume_time() -> anyhow::Result<()> {
    let (_, app, owner, _) = setup().await?;
    let path = "/api/apps/v1/users/me/profile";
    let (reader, _) = &app_token(&app, &owner, &["users:read", "preferences:write"]).await;
    let (s, v) = with_token(&app, "PATCH", path, reader, json!({"dnd_until":null})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (_, v) = with_token(&app, "GET", path, reader, Value::Null).await;
    assert!(v.get("dnd_resumed_at").is_none(), "{v}");
    Ok(())
}
