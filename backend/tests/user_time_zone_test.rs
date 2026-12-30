//! Time zones through the profile API: public to every signed-in person, set only by the person,
//! never shown to Apps (docs/user-status.md).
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

const ME: &str = "/api/users/me/profile";

async fn patch(app: &Router, me: &str, body: Value) -> (StatusCode, Value) {
    request(app, "PATCH", ME, me, body).await
}

async fn seen_by(app: &Router, viewer: &str, user: &str) -> Value {
    let (s, v) = request(
        app,
        "GET",
        &format!("/api/users/{user}/profile"),
        viewer,
        Value::Null,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    v
}

/// `profile_rev` and `updated_at` of the user's roster row.
async fn roster_row(state: &AppState, user: &str) -> anyhow::Result<Value> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    Ok(test_db::one(
        &mut tx,
        "SELECT json_build_object('rev',profile_rev,'at',updated_at)::text FROM users WHERE id=$1",
        &[user],
    )
    .await?)
}

#[tokio::test]
async fn an_unset_time_zone_is_automatic_and_shown_to_nobody() -> anyhow::Result<()> {
    let (_, app, me, other) = setup().await?;
    let (s, v) = request(&app, "GET", ME, &me, Value::Null).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(v["time_zone"].is_null(), "{v}");
    assert_eq!(v["time_zone_automatic"], true, "{v}");
    assert!(seen_by(&app, &other, &me).await["time_zone"].is_null());
    Ok(())
}

#[tokio::test]
async fn a_detected_time_zone_is_public_to_people_without_a_shared_channel() -> anyhow::Result<()> {
    let (state, app, me, other) = setup().await?;
    let before = roster_row(&state, &me).await?;
    let (s, v) = patch(&app, &me, json!({"time_zone":"Asia/Kathmandu"})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["time_zone"], "Asia/Kathmandu");
    assert_eq!(v["time_zone_automatic"], true);
    // A setting: the roster row (replicated by every users Shape) and its revision stay.
    assert_eq!(roster_row(&state, &me).await?, before);
    assert_eq!(v["profile_rev"], before["rev"]);
    // `other` shares no channel with `me`; regular users still see the same value.
    assert_eq!(
        seen_by(&app, &other, &me).await["time_zone"],
        "Asia/Kathmandu"
    );
    // A later detection on another device wins.
    let (s, v) = patch(&app, &me, json!({"time_zone":"Australia/Eucla"})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(
        seen_by(&app, &other, &me).await["time_zone"],
        "Australia/Eucla"
    );
    Ok(())
}

#[tokio::test]
async fn a_manual_time_zone_is_kept_until_switched_back_to_automatic() -> anyhow::Result<()> {
    let (_, app, me, other) = setup().await?;
    patch(&app, &me, json!({"time_zone":"Asia/Tokyo"})).await;
    let (s, v) = patch(
        &app,
        &me,
        json!({"time_zone_automatic":false,"time_zone":"Pacific/Kiritimati"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["time_zone"], "Pacific/Kiritimati");
    assert_eq!(v["time_zone_automatic"], false);
    // A detection that arrives late (or from a device still in automatic mode) is ignored.
    let (s, v) = patch(&app, &me, json!({"time_zone":"Asia/Tokyo"})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["time_zone"], "Pacific/Kiritimati");
    assert_eq!(v["time_zone_automatic"], false);
    // Choosing another zone by hand.
    let (_, v) = patch(
        &app,
        &me,
        json!({"time_zone_automatic":false,"time_zone":"America/New_York"}),
    )
    .await;
    assert_eq!(v["time_zone"], "America/New_York");
    // Back to automatic applies the device's zone at once.
    let (s, v) = patch(
        &app,
        &me,
        json!({"time_zone_automatic":true,"time_zone":"Europe/London"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["time_zone"], "Europe/London");
    assert_eq!(v["time_zone_automatic"], true);
    let (_, v) = patch(&app, &me, json!({"time_zone":"Asia/Tokyo"})).await;
    assert_eq!(v["time_zone"], "Asia/Tokyo");
    assert_eq!(seen_by(&app, &other, &me).await["time_zone"], "Asia/Tokyo");
    Ok(())
}

#[tokio::test]
async fn unknown_names_and_fixed_offsets_are_rejected_without_writing() -> anyhow::Result<()> {
    let (_, app, me, _) = setup().await?;
    patch(&app, &me, json!({"time_zone":"Asia/Tokyo"})).await;
    for name in [
        "",
        "Mars/Olympus_Mons",
        "+09:00",
        "UTC+9",
        "GMT-5",
        "Etc/GMT-9",
        "etc/gmt+5",
        "posix/Asia/Tokyo",
        "right/Asia/Tokyo",
        "localtime",
        "../../etc/passwd",
        "Asia/../Asia/Tokyo",
        "/usr/share/zoneinfo/Asia/Tokyo",
        &"A".repeat(65),
    ] {
        let (s, v) = patch(
            &app,
            &me,
            json!({"time_zone":name,"status_text":"x","status_emoji":"","status_expires_at":null}),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{name}: {v}");
        let (s, v) = patch(
            &app,
            &me,
            json!({"time_zone_automatic":false,"time_zone":name}),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{name}: {v}");
    }
    // The mode cannot change without the zone to switch with.
    let (s, v) = patch(&app, &me, json!({"time_zone_automatic":false})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    let (s, v) = patch(&app, &me, json!({"time_zone":9})).await;
    assert!(s.is_client_error(), "{v}");
    let (_, v) = request(&app, "GET", ME, &me, Value::Null).await;
    assert_eq!(v["time_zone"], "Asia/Tokyo");
    assert_eq!(v["time_zone_automatic"], true);
    // Nothing else of a rejected save was written either.
    assert_eq!(v["status_text"], "");
    // UTC is a zone, not an offset written as a name; names are kept as the tzdb spells them.
    for (name, saved) in [
        ("UTC", "UTC"),
        ("Etc/UTC", "Etc/UTC"),
        ("asia/kolkata", "Asia/Kolkata"),
    ] {
        let (s, v) = patch(&app, &me, json!({"time_zone":name})).await;
        assert_eq!(s, StatusCode::OK, "{name}: {v}");
        assert_eq!(v["time_zone"], saved, "{v}");
    }
    Ok(())
}

#[tokio::test]
async fn a_time_zone_saves_with_the_status_in_one_transaction() -> anyhow::Result<()> {
    let (state, app, me, _) = setup().await?;
    let rev = roster_row(&state, &me).await?["rev"].as_i64().unwrap();
    // A conflict writes nothing, the time zone included.
    let (s, v) = patch(
        &app,
        &me,
        json!({"status_text":"Trip","status_emoji":"","status_expires_at":null,"time_zone_automatic":false,"time_zone":"Asia/Taipei","base_rev":rev - 1}),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(v["profile"]["time_zone"].is_null(), "{v}");
    assert_eq!(v["profile"]["time_zone_automatic"], true, "{v}");
    let (s, v) = patch(
        &app,
        &me,
        json!({"status_text":"Trip","status_emoji":"","status_expires_at":null,"time_zone_automatic":false,"time_zone":"Asia/Taipei","base_rev":rev}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["status_text"], "Trip");
    assert_eq!(v["time_zone"], "Asia/Taipei");
    // The status moved the revision once; the time zone did not move it again.
    assert_eq!(v["profile_rev"], rev + 1);
    Ok(())
}

#[tokio::test]
async fn profiles_with_time_zones_are_not_stored_in_caches() -> anyhow::Result<()> {
    let (_, app, me, other) = setup().await?;
    for (path, user) in [
        (ME.to_owned(), &me),
        (format!("/api/users/{me}/profile"), &other),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&path)
                    .header("x-dev-user", user.as_str())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()["cache-control"],
            "private, no-store",
            "{path}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn the_app_api_leaves_time_zones_out_even_for_a_person_signed_in() -> anyhow::Result<()> {
    let (_state, app, me, other) = setup().await?;
    patch(&app, &me, json!({"time_zone":"Asia/Tokyo"})).await;
    patch(&app, &other, json!({"time_zone":"Europe/Paris"})).await;
    // A person's own sign-in on the App API: the handlers are shared with the routes for people.
    for path in [
        "/api/apps/v1/users/me/profile".to_owned(),
        format!("/api/apps/v1/users/{other}/profile"),
    ] {
        let (s, v) = request(&app, "GET", &path, &me, Value::Null).await;
        assert_eq!(s, StatusCode::OK, "{path}: {v}");
        assert!(v.get("time_zone").is_none(), "{path}: {v}");
        assert!(v.get("time_zone_automatic").is_none(), "{path}: {v}");
    }
    for body in [
        json!({"time_zone":"America/Chicago"}),
        json!({"time_zone_automatic":false,"time_zone":"America/Chicago"}),
    ] {
        let (s, v) = request(&app, "PATCH", "/api/apps/v1/users/me/profile", &me, body).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{v}");
    }
    // Other changes there answer without it, and a 409 too.
    let (s, v) = request(
        &app,
        "PATCH",
        "/api/apps/v1/users/me/profile",
        &me,
        json!({"status_text":"x"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert!(v.get("time_zone").is_none(), "{v}");
    let (s, v) = request(
        &app,
        "PATCH",
        "/api/apps/v1/users/me/profile",
        &me,
        json!({"status_text":"y","base_rev":-1}),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(v["profile"].get("time_zone").is_none(), "{v}");
    // The routes for people still carry it, unchanged.
    let (_, v) = request(&app, "GET", ME, &me, Value::Null).await;
    assert_eq!(v["time_zone"], "Asia/Tokyo", "{v}");
    assert_eq!(
        seen_by(&app, &me, &other).await["time_zone"],
        "Europe/Paris"
    );
    Ok(())
}

#[tokio::test]
async fn time_zones_are_not_shown_to_apps_or_without_signing_in() -> anyhow::Result<()> {
    let (state, app, me, other) = setup().await?;
    patch(&app, &me, json!({"time_zone":"Asia/Tokyo"})).await;
    let (token, _) = &app_token(
        &app,
        &other,
        &[
            "users:read",
            "users:write",
            "preferences:read",
            "preferences:write",
        ],
    )
    .await;
    for path in [
        "/api/apps/v1/users/me/profile".to_owned(),
        "/api/users/me/profile".to_owned(),
        format!("/api/apps/v1/users/{me}/profile"),
        format!("/api/users/{me}/profile"),
    ] {
        let (s, v) = with_token(&app, "GET", &path, token, Value::Null).await;
        assert_eq!(s, StatusCode::OK, "{path}: {v}");
        assert!(v.get("time_zone").is_none(), "{path}: {v}");
        assert!(v.get("time_zone_automatic").is_none(), "{path}: {v}");
    }
    // Apps cannot set one for their bot either, on either route.
    for path in ["/api/apps/v1/users/me/profile", "/api/users/me/profile"] {
        for body in [
            json!({"time_zone":"Asia/Tokyo"}),
            json!({"time_zone_automatic":false,"time_zone":"Asia/Tokyo"}),
        ] {
            let (s, v) = with_token(&app, "PATCH", path, token, body).await;
            assert_eq!(s, StatusCode::FORBIDDEN, "{path}: {v}");
        }
    }
    // A 409 sent to an App leaves it out as well.
    let (s, v) = with_token(
        &app,
        "PATCH",
        "/api/apps/v1/users/me/profile",
        token,
        json!({"status_text":"x","base_rev":-1}),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{v}");
    assert!(v["profile"].get("time_zone").is_none(), "{v}");
    // Without signing in there is no profile at all.
    let mut config = Config::from_env();
    config.dev_auth_enabled = false;
    let signed_out = create_router(AppState::new(state.db.clone(), config));
    for path in [ME.to_owned(), format!("/api/users/{me}/profile")] {
        let response = signed_out
            .clone()
            .oneshot(Request::builder().uri(&path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
    }
    Ok(())
}
