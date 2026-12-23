use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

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
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    if path == "/api/channel-read-states" || path.contains("/read-state") {
        assert_eq!(response.headers()["cache-control"], "no-store");
    }
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// Other tests may create channels for the same actor; always pick by id.
fn state_for<'a>(rows: &'a Value, channel: &str) -> &'a Value {
    rows.as_array()
        .unwrap()
        .iter()
        .find(|row| row["channel_id"].as_str() == Some(channel))
        .expect("channel must be in the detailed list")
}

#[tokio::test]
async fn server_read_states_are_private_persistent_and_monotonic() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let owner = Uuid::new_v4().to_string();
    let reader = Uuid::new_v4().to_string();
    for actor in [&owner, &reader] {
        assert_eq!(request(&app, "POST", "/api/users", actor, json!({"id":actor,"user_name":format!("read_{}",Uuid::new_v4().simple()),"display_name":"Reader"})).await.0, StatusCode::OK);
    }
    let channel = Uuid::new_v4().to_string();
    let private = Uuid::new_v4().to_string();
    for (id, private) in [(&channel, false), (&private, true)] {
        assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({"id":id,"channel_name":format!("read_{}",Uuid::new_v4().simple()),"is_private":private})).await.0, StatusCode::OK);
    }
    let path = format!("/api/channels/{channel}/read-state");
    let private_path = format!("/api/channels/{private}/read-state");
    assert_eq!(
        request(&app, "GET", &private_path, &reader, Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &private_path,
            &reader,
            json!({"message_id":Uuid::new_v4().to_string()})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/api/channels/{channel}/join"),
            &reader,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    let first = Uuid::new_v4().to_string();
    let second = Uuid::new_v4().to_string();
    let own = Uuid::new_v4().to_string();
    for (id, actor, seconds) in [
        (&first, &owner, "01"),
        (&second, &owner, "02"),
        (&own, &reader, "03"),
    ] {
        assert_eq!(
            request(
                &app,
                "POST",
                "/api/messages",
                actor,
                json!({"id":id,"channel_id":channel,"content":"hello"})
            )
            .await
            .0,
            StatusCode::OK
        );
        toasty::sql::statement(
            "UPDATE messages SET created_at = $1::text::timestamp WHERE id = $2",
        )
        .bind(format!("2026-01-01 00:00:{seconds}"))
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    }
    let (_, initial) = request(&app, "GET", &path, &reader, Value::Null).await;
    assert_eq!(initial["has_unread"], true);
    assert!(initial["last_read_at"].is_null());
    let (_, listed) = request(
        &app,
        "GET",
        "/api/channel-read-states",
        &reader,
        Value::Null,
    )
    .await;
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["channel_id"], channel);
    assert_eq!(listed[0]["has_unread"], true);
    // The sidebar poll omits the expensive unread breakdown.
    assert!(listed[0]["unread_count"].is_null());
    assert!(listed[0]["first_unread_at"].is_null());
    let (_, detailed) = request(
        &app,
        "GET",
        "/api/channel-read-states?details=1",
        &reader,
        Value::Null,
    )
    .await;
    let detailed = state_for(&detailed, &channel);
    assert_eq!(detailed["channel_id"], channel);
    assert_eq!(detailed["unread_count"], 2); // the reader's own post is excluded
    assert_eq!(detailed["unread_count_truncated"], false);
    assert!(
        detailed["first_unread_at"]
            .as_str()
            .unwrap()
            .contains("00:00:01")
    );
    let (status, saved) = request(&app, "POST", &path, &reader, json!({"message_id":second})).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["data"]["has_unread"], false); // own later message is not unread
    let (_, after_read) = request(
        &app,
        "GET",
        "/api/channel-read-states?details=1",
        &reader,
        Value::Null,
    )
    .await;
    let after_read = state_for(&after_read, &channel);
    assert_eq!(after_read["unread_count"], 0);
    assert!(after_read["first_unread_at"].is_null());
    let (_, older) = request(&app, "POST", &path, &reader, json!({"message_id":first})).await;
    assert_eq!(older["data"]["last_read_at"], saved["data"]["last_read_at"]);
    let another_app = create_router(AppState::new(init_db(&config.database_url).await?, config));
    let (_, persisted) = request(&another_app, "GET", &path, &reader, Value::Null).await;
    assert_eq!(persisted, saved["data"]);
    let (_, other_user) = request(&app, "GET", &path, &owner, Value::Null).await;
    assert!(other_user["last_read_at"].is_null());
    assert_eq!(other_user["has_unread"], true);
    let (_, other_detailed) = request(
        &app,
        "GET",
        "/api/channel-read-states?details=1",
        &owner,
        Value::Null,
    )
    .await;
    let other_detailed = state_for(&other_detailed, &channel);
    assert_eq!(other_detailed["unread_count"], 1);
    assert!(
        other_detailed["first_unread_at"]
            .as_str()
            .unwrap()
            .contains("00:00:03")
    );
    let foreign = Uuid::new_v4().to_string();
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/messages",
            &owner,
            json!({"id":foreign,"channel_id":private,"content":"private"})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(&app, "POST", &path, &reader, json!({"message_id":foreign}))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "POST",
            &path,
            &reader,
            json!({"message_id":"invalid"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let reply = Uuid::new_v4().to_string();
    assert_eq!(
        request(
            &app,
            "POST",
            "/api/messages",
            &owner,
            json!({"id":reply,"channel_id":channel,"content":"reply","parent_id":first})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(&app, "GET", &path, &reader, Value::Null).await.1["has_unread"],
        false
    );
    assert_eq!(
        request(&app, "POST", &path, &reader, json!({"message_id":reply}))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    Ok(())
}

#[tokio::test]
async fn archived_channels_are_left_out_of_the_read_state_list() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config));
    let owner = Uuid::new_v4().to_string();
    let reader = Uuid::new_v4().to_string();
    for actor in [&owner, &reader] {
        assert_eq!(request(&app, "POST", "/api/users", actor, json!({"id":actor,"user_name":format!("read_{}",Uuid::new_v4().simple()),"display_name":"Reader"})).await.0, StatusCode::OK);
    }
    let channel = Uuid::new_v4().to_string();
    assert_eq!(request(&app, "POST", "/api/channels", &owner, json!({"id":channel,"channel_name":format!("read_{}",Uuid::new_v4().simple()),"is_private":false})).await.0, StatusCode::OK);
    for (method, path, actor, body) in [
        (
            "POST",
            format!("/api/channels/{channel}/join"),
            &reader,
            Value::Null,
        ),
        (
            "POST",
            "/api/messages".to_string(),
            &owner,
            json!({"id":Uuid::new_v4().to_string(),"channel_id":channel,"content":"hello"}),
        ),
    ] {
        assert_eq!(
            request(&app, method, &path, actor, body).await.0,
            StatusCode::OK
        );
    }
    for query in ["", "?details=1"] {
        let (_, listed) = request(
            &app,
            "GET",
            &format!("/api/channel-read-states{query}"),
            &reader,
            Value::Null,
        )
        .await;
        assert_eq!(state_for(&listed, &channel)["has_unread"], true);
    }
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
    for query in ["", "?details=1"] {
        let (_, listed) = request(
            &app,
            "GET",
            &format!("/api/channel-read-states{query}"),
            &reader,
            Value::Null,
        )
        .await;
        assert!(
            listed
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["channel_id"].as_str() != Some(channel.as_str())),
            "archived channel must not be listed"
        );
    }
    // The single-channel form still answers so an archived channel can be opened and read.
    let (status, _) = request(
        &app,
        "GET",
        &format!("/api/channels/{channel}/read-state"),
        &reader,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn opt_in_unread_window_uses_bounded_id_pages_after_authorization() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let (client, connection) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(connection);
    let app = create_router(AppState::new(db, config));
    let owner = Uuid::new_v4().to_string();
    let reader = Uuid::new_v4().to_string();
    let channel = Uuid::new_v4().to_string();
    for actor in [&owner, &reader] {
        assert_eq!(request(&app,"POST","/api/users",actor,
            json!({"id":actor,"user_name":format!("read_{}",Uuid::new_v4().simple()),"display_name":"Reader"})).await.0, StatusCode::OK);
    }
    assert_eq!(request(&app,"POST","/api/channels",&owner,
        json!({"id":channel,"channel_name":format!("read_{}",Uuid::new_v4().simple()),"is_private":true})).await.0, StatusCode::OK);
    let path = format!("/api/channels/{channel}/read-state");
    let boundary_path = format!("{path}?boundary=1");
    let window_path = format!("{boundary_path}&window=1");
    let older_path =
        format!("{path}?window=older&cursor_at=2026-01-02T00%3A00%3A00&cursor_id={channel}-070");
    for probe in [&window_path, &older_path] {
        assert_eq!(
            request(&app, "GET", probe, &reader, Value::Null).await.0,
            StatusCode::NOT_FOUND
        );
    }
    client
        .execute(
            r#"INSERT INTO messages (id,channel_id,user_id,content,created_at)
           SELECT $1::text || '-' || lpad(n::text,3,'0'),$1,$2,'fixture','2026-01-02'
           FROM generate_series(1,130) AS n
           ORDER BY n DESC"#,
            &[&channel, &reader],
        )
        .await?;
    client
        .execute(
            r#"INSERT INTO messages (id,channel_id,user_id,content,created_at,parent_id)
           VALUES ($1::text || '-000',$1,$2,'reply','2026-01-02',$1::text || '-001')"#,
            &[&channel, &reader],
        )
        .await?;
    client
        .execute(
            "UPDATE messages SET deleted_at=now() WHERE id=$1",
            &[&format!("{channel}-003")],
        )
        .await?;
    client
        .execute(
            "DELETE FROM channel_read_states WHERE user_id=$1 AND channel_id=$2",
            &[&owner, &channel],
        )
        .await?;
    let (status, legacy) = request(&app, "GET", &boundary_path, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(legacy["unread_boundary"]["id"], format!("{channel}-001"));
    assert!(legacy.get("unread_window").is_none());

    let (status, first) = request(&app, "GET", &window_path, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first["unread_boundary"], legacy["unread_boundary"]);
    let window = &first["unread_window"];
    assert_eq!(window["older"]["ids"], json!([]));
    assert_eq!(window["newer"]["ids"].as_array().unwrap().len(), 25);
    assert_eq!(window["newer"]["edge"]["id"], format!("{channel}-026"));
    assert_eq!(window["newer"]["has_more"], true);

    // Deleting the edge after the first reply does not invalidate its position.
    client
        .execute(
            "UPDATE messages SET deleted_at=now() WHERE id=$1",
            &[&format!("{channel}-026")],
        )
        .await?;
    let newer_path =
        format!("{path}?window=newer&cursor_at=2026-01-02T00%3A00%3A00&cursor_id={channel}-026");
    let (status, next) = request(&app, "GET", &newer_path, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(next["ids"].as_array().unwrap().len(), 50);
    assert_eq!(next["ids"][0], format!("{channel}-027"));
    assert_eq!(next["edge"]["id"], format!("{channel}-076"));
    let (status, older) = request(&app, "GET", &older_path, &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(older["ids"][0], format!("{channel}-069"));
    assert_eq!(older["ids"].as_array().unwrap().len(), 50);
    let invalid = format!("{path}?window=newer&cursor_at=invalid&cursor_id=cursor");
    assert_eq!(
        request(&app, "GET", &invalid, &owner, Value::Null).await.0,
        StatusCode::BAD_REQUEST
    );
    Ok(())
}
