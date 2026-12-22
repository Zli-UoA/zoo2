//! Requires the normal migrated test PostgreSQL database.
#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use serde_json::{Value, json};
use tower::ServiceExt;

static HOME_IMAGE_GC_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn request(
    app: &Router,
    method: &str,
    actor: Option<&str>,
    path: &str,
    body: Option<Value>,
) -> anyhow::Result<(StatusCode, Value)> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(actor) = actor {
        request = request.header("X-Dev-User", actor);
    }
    let response = app
        .clone()
        .oneshot(request.body(body.map_or(Body::empty(), |body| Body::from(body.to_string())))?)
        .await?;
    let status = response.status();
    if method == "GET" && path.starts_with("/api/home/images/") {
        assert_eq!(
            response.headers()["cache-control"],
            "private, no-store",
            "{method} {path}"
        );
    }
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}

#[tokio::test]
async fn public_posts_are_separate_and_owner_deleted() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    for id in [&alice, &bob] {
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $1)",
        )
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    }
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&alice),
            "/api/home",
            Some(json!({"content":" \n"}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&alice),
            "/api/home",
            Some(json!({"content":"あ".repeat(1001)}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let (status, created) = request(
        &app,
        "POST",
        Some(&alice),
        "/api/home",
        Some(json!({"content":"<b>公開の近況</b>","apub":true,"visibility":"public"})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let id = created["id"].as_str().unwrap();
    let (_, home) = request(&app, "GET", Some(&bob), "/api/home?timeline=home", None).await?;
    assert!(!home.as_array().unwrap().iter().any(|post| post["id"] == id));
    let (_, social) = request(&app, "GET", Some(&bob), "/api/home?timeline=social", None).await?;
    assert!(
        social
            .as_array()
            .unwrap()
            .iter()
            .any(|post| post["id"] == id)
    );
    let (_, own) = request(&app, "GET", Some(&alice), "/api/home?timeline=home", None).await?;
    assert!(own.as_array().unwrap().iter().any(|post| post["id"] == id));
    let (_, timeline) = request(&app, "GET", Some(&bob), "/api/home?timeline=local", None).await?;
    assert!(
        timeline
            .as_array()
            .unwrap()
            .iter()
            .any(|post| post["id"] == id && post["content"] == "<b>公開の近況</b>")
    );
    let note_path = format!("/api/activitypub/notes/{id}");
    let (status, note) = request(&app, "GET", None, &note_path, None).await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "Set ACTIVITYPUB_BASE_URL for this test"
    );
    assert_eq!(note["content"], "&lt;b&gt;公開の近況&lt;&#x2F;b&gt;");
    let (_, outbox) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{alice}/outbox?page=true"),
        None,
    )
    .await?;
    assert_eq!(outbox["orderedItems"][0]["object"]["id"], note["id"]);
    // Another user cannot delete the post, even with a known ID.
    assert_eq!(
        request(&app, "DELETE", Some(&bob), &format!("/api/home/{id}"), None)
            .await?
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&app, "GET", None, &note_path, None).await?.0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            Some(&alice),
            &format!("/api/home/{id}"),
            None
        )
        .await?
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", None, &note_path, None).await?.0,
        StatusCode::GONE
    );
    // Cursor pagination never returns the cursor row again.
    for index in 0..51 {
        toasty::sql::statement("INSERT INTO home_posts (id, user_id, content, apub, visibility) VALUES ($1, $2, $1, true, 'public')")
            .bind(format!("{alice}-{index:03}"))
            .bind(alice.as_str())
            .exec(&mut db)
            .await?;
    }
    let (_, page) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{alice}/outbox?page=true"),
        None,
    )
    .await?;
    assert_eq!(page["orderedItems"].as_array().unwrap().len(), 50);
    let next = page["next"].as_str().unwrap();
    let path = reqwest::Url::parse(next)?;
    let (_, older) = request(
        &app,
        "GET",
        None,
        &format!("{}?{}", path.path(), path.query().unwrap()),
        None,
    )
    .await?;
    assert_eq!(older["orderedItems"].as_array().unwrap().len(), 1);
    for id in [&alice, &bob] {
        toasty::sql::statement("DELETE FROM users WHERE id = $1")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn live_updates_follow_committed_database_changes_and_require_authentication()
-> anyhow::Result<()> {
    use futures_util::{SinkExt, StreamExt};
    use std::time::Duration;
    use tokio_tungstenite::tungstenite::Message;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let alice = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO users (id,user_name,display_name) VALUES ($1,$1,'Live profile')",
    )
    .bind(alice.as_str())
    .exec(&mut db)
    .await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let served = app.clone();
    let server = tokio::spawn(async move { axum::serve(listener, served).await.unwrap() });
    let (mut socket, _) =
        tokio_tungstenite::connect_async(format!("ws://{address}/api/home/live")).await?;
    socket
        .send(Message::Text(
            json!({"x-dev-user":alice}).to_string().into(),
        ))
        .await?;
    // First snapshot request, then listener-ready snapshot: closes the LISTEN startup race.
    for _ in 0..2 {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let frame = socket.next().await.unwrap().unwrap();
                if let Message::Text(text) = frame {
                    assert_eq!(text, "refresh");
                    break;
                }
                socket.flush().await.unwrap();
            }
        })
        .await?;
    }
    let post = uuid::Uuid::new_v4().to_string();
    for sql in [
        "INSERT INTO home_posts(id,user_id,content) VALUES($1,$2,'private contents stay out of the socket')",
        "UPDATE home_posts SET content='edited' WHERE id=$1 AND user_id=$2",
        "DELETE FROM home_posts WHERE id=$1 AND user_id=$2",
    ] {
        // Write through a separate DB connection, as another backend or an inbox worker would.
        let (external, connection) =
            tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
        let driver = tokio::spawn(connection);
        external.execute(sql, &[&post, &alice]).await?;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let frame = socket.next().await.unwrap().unwrap();
                if let Message::Text(text) = frame {
                    assert_eq!(text, "refresh");
                    break;
                }
                socket.flush().await.unwrap();
            }
        })
        .await?;
        driver.abort();
    }
    let (status, users) = request(
        &app,
        "GET",
        Some(&alice),
        &format!("/api/activitypub/search?q={alice}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(users[0]["display_name"], "Live profile");
    assert!(users[0].get("public_key").is_none());
    assert_eq!(users[0]["remote"], false);
    socket.close(None).await?;
    server.abort();

    config.dev_auth_enabled = false;
    config.oidc = None;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let denied_app = create_router(AppState::new(db.clone(), config));
    let server = tokio::spawn(async move { axum::serve(listener, denied_app).await.unwrap() });
    let (mut socket, _) =
        tokio_tungstenite::connect_async(format!("ws://{address}/api/home/live")).await?;
    socket
        .send(Message::Text(
            json!({"x-dev-user":alice}).to_string().into(),
        ))
        .await?;
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(Ok(frame)) = socket.next().await {
            assert!(!frame.is_text(), "unauthenticated socket received an event");
        }
    })
    .await?;
    server.abort();
    toasty::sql::statement("DELETE FROM users WHERE id=$1")
        .bind(alice)
        .exec(&mut db)
        .await?;
    Ok(())
}

#[tokio::test]
async fn user_home_invalidations_require_changed_rows() -> anyhow::Result<()> {
    let config = Config::from_env();
    let (mut client, connection) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    let driver = tokio::spawn(connection);
    let tx = client.transaction().await?;
    let id = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'Original')",
        &[&id],
    )
    .await?;
    // Probe actual trigger calls inside a rolled-back transaction. Other sessions
    // continue to see the original function, and no test notification leaks out.
    tx.batch_execute(
        "CREATE TEMP TABLE home_notice_probe(value integer);
        CREATE OR REPLACE FUNCTION notify_home_timeline() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN INSERT INTO pg_temp.home_notice_probe VALUES(1); RETURN NULL; END; $$;",
    )
    .await?;
    tx.execute(
        "UPDATE users SET display_name='No matching row' WHERE id=$1",
        &[&format!("missing-{id}")],
    )
    .await?;
    tx.execute(
        "UPDATE users SET display_name=display_name WHERE id=$1",
        &[&id],
    )
    .await?;
    assert_eq!(
        tx.query_one("SELECT count(*) FROM home_notice_probe", &[])
            .await?
            .get::<_, i64>(0),
        0
    );
    tx.execute(
        "UPDATE users SET display_name='Changed' WHERE id=$1",
        &[&id],
    )
    .await?;
    assert_eq!(
        tx.query_one("SELECT count(*) FROM home_notice_probe", &[])
            .await?
            .get::<_, i64>(0),
        1
    );
    tx.rollback().await?;
    driver.abort();
    Ok(())
}

#[tokio::test]
async fn channel_posts_share_reactions_replies_and_visible_conversation() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    toasty::sql::statement("UPDATE thread_rollout SET phase='ready'")
        .exec(&mut db)
        .await?;
    let app = create_router(AppState::new(db.clone(), config));
    let user = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    let channel = uuid::Uuid::new_v4().to_string();
    let (status, _) = request(
        &app,
        "POST",
        Some(&user),
        "/api/channels",
        Some(json!({
            "id":channel,"channel_name":format!("conversation-{channel}"),"is_private":false
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let (status, root) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home",
        Some(json!({
            "channel_id":channel,"content":"root"
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let root = root["id"].as_str().unwrap();
    let (status, child) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home",
        Some(json!({
            "in_reply_to":root,"content":"child"
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let child = child["id"].as_str().unwrap();
    let (status, grandchild) = request(
        &app,
        "POST",
        Some(&user),
        "/api/messages",
        Some(json!({
            "channel_id":channel,"parent_id":child,"content":"grandchild"
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let grandchild = grandchild["data"]["id"].as_str().unwrap();
    let (status, _) = request(
        &app,
        "POST",
        Some(&user),
        "/api/activitypub/reactions",
        Some(json!({
            "post_id":root,"reaction":"👍"
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let (_, post) = request(&app, "GET", Some(&user), &format!("/api/home/{root}"), None).await?;
    assert_eq!(post["reactions"][0]["count"], 1);
    assert_eq!(post["reactions"][0]["selected"], true);
    let (status, _) = request(
        &app,
        "DELETE",
        Some(&user),
        &format!("/api/messages/{root}/reactions?emoji=%F0%9F%91%8D"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let (_, post) = request(&app, "GET", Some(&user), &format!("/api/home/{root}"), None).await?;
    assert_eq!(post["likes"], 0);
    let (status, thread) = request(
        &app,
        "GET",
        Some(&user),
        &format!("/api/home/{child}/thread"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let ids: Vec<_> = thread
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![root, child, grandchild]);
    assert_eq!(thread[2]["tree_depth"], 1);
    assert_eq!(thread[2]["parent_id"], root);
    let (_, post) = request(
        &app,
        "GET",
        Some(&user),
        &format!("/api/home/{child}"),
        None,
    )
    .await?;
    assert_eq!(post["parent"]["id"], root);
    let (_, messages) = request(
        &app,
        "GET",
        Some(&user),
        &format!("/api/messages?channel_id={channel}"),
        None,
    )
    .await?;
    assert_eq!(
        messages
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == child)
            .unwrap()["parent_id"],
        root
    );
    // A reply hidden by its audience must not be exposed through the tree or preview.
    let hidden = uuid::Uuid::new_v4().to_string();
    let other = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(other.as_str())
        .exec(&mut db)
        .await?;
    toasty::sql::statement("INSERT INTO home_posts(id,user_id,content,visibility,parent_id) VALUES($1,$2,'hidden','unlisted',$3)")
        .bind(hidden.as_str()).bind(other.as_str()).bind(root).exec(&mut db).await?;
    let (_, thread) = request(
        &app,
        "GET",
        Some(&user),
        &format!("/api/home/{root}/thread"),
        None,
    )
    .await?;
    assert!(!thread.as_array().unwrap().iter().any(|p| p["id"] == hidden));
    assert_eq!(
        request(
            &app,
            "GET",
            Some(&user),
            &format!("/api/home/{hidden}/thread"),
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    Ok(())
}

#[tokio::test]
async fn home_returns_attachment_metadata_for_visible_posts_and_reply_previews()
-> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    let viewer = uuid::Uuid::new_v4().to_string();
    for user in [&owner, &viewer] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(user.as_str())
            .exec(&mut db)
            .await?;
    }
    let channel = uuid::Uuid::new_v4().to_string();
    let private = uuid::Uuid::new_v4().to_string();
    for (id, is_private) in [(&channel, false), (&private, true)] {
        toasty::sql::statement("INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$1,$2,$3::boolean)")
            .bind(id.as_str()).bind(owner.as_str()).bind(is_private.to_string()).exec(&mut db).await?;
    }
    toasty::sql::statement(
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
    )
    .bind(owner.as_str())
    .bind(channel.as_str())
    .exec(&mut db)
    .await?;
    let image_post = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO home_posts(id,user_id,content,channel_id) VALUES($1,$2,'',$3)",
    )
    .bind(image_post.as_str())
    .bind(owner.as_str())
    .bind(channel.as_str())
    .exec(&mut db)
    .await?;
    let private_post = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO messages(id,user_id,content,channel_id) VALUES($1,$2,'',$3)",
    )
    .bind(private_post.as_str())
    .bind(owner.as_str())
    .bind(private.as_str())
    .exec(&mut db)
    .await?;
    let mut attachment_ids = Vec::new();
    for (message, channel_id) in [(&image_post, &channel), (&private_post, &private)] {
        let id = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement("INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key) VALUES($1,$2,$3,$4,'photo.png',1024,'image/png',$5)")
            .bind(id.as_str()).bind(message.as_str()).bind(owner.as_str()).bind(channel_id.as_str()).bind(format!("attachments/{id}")).exec(&mut db).await?;
        attachment_ids.push(id);
    }
    let (status, post) = request(
        &app,
        "GET",
        Some(&viewer),
        &format!("/api/home/{image_post}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(post["content"], "");
    assert_eq!(post["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(
        post["attachments"][0],
        json!({"id":attachment_ids[0],"file_name":"photo.png","file_size":1024,"content_type":"image/png","width":null,"height":null,"blurhash":null,"is_sensitive":false})
    );
    let (status, reply) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":"reply to image","in_reply_to":image_post})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let reply_id = reply["id"].as_str().unwrap();
    let (_, reply) = request(
        &app,
        "GET",
        Some(&viewer),
        &format!("/api/home/{reply_id}"),
        None,
    )
    .await?;
    assert_eq!(reply["parent"]["attachments"], post["attachments"]);
    let (_, feed) = request(
        &app,
        "GET",
        Some(&viewer),
        &format!("/api/home?timeline=social&author={owner}"),
        None,
    )
    .await?;
    assert_eq!(
        feed.as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == image_post)
            .unwrap()["attachments"],
        post["attachments"]
    );
    assert!(!feed.to_string().contains(&attachment_ids[1]));
    let (_, thread) = request(
        &app,
        "GET",
        Some(&viewer),
        &format!("/api/home/{reply_id}/thread"),
        None,
    )
    .await?;
    assert_eq!(thread[0]["attachments"], post["attachments"]);
    assert_eq!(
        request(
            &app,
            "GET",
            Some(&viewer),
            &format!("/api/home/{private_post}"),
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    let (status, _) = request(
        &app,
        "DELETE",
        Some(&owner),
        &format!("/api/messages/{image_post}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let (_, feed) = request(
        &app,
        "GET",
        Some(&viewer),
        "/api/home?timeline=social",
        None,
    )
    .await?;
    assert!(!feed.to_string().contains(&attachment_ids[0]));
    Ok(())
}

#[tokio::test]
async fn replies_derive_the_channel_from_the_parent_and_nonmembers_can_reply_in_home()
-> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    let member = uuid::Uuid::new_v4().to_string();
    let outsider = uuid::Uuid::new_v4().to_string();
    for id in [&owner, &member, &outsider] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    let channel = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$1,$2,false)",
    )
    .bind(channel.as_str())
    .bind(owner.as_str())
    .exec(&mut db)
    .await?;
    for user in [&owner, &member] {
        toasty::sql::statement(
            "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
        )
        .bind(user.as_str())
        .bind(channel.as_str())
        .exec(&mut db)
        .await?;
    }
    let (status, parent) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":"Channel parent","channel_id":channel})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let parent_id = parent["id"].as_str().unwrap();
    for (actor, expected_channel) in [(&member, Some(channel.as_str())), (&outsider, None)] {
        let (status, reply)=request(&app,"POST",Some(actor),"/api/home",Some(json!({"content":"reply","in_reply_to":parent_id,"channel_id":"stale-composer-preference"}))).await?;
        assert_eq!(status, StatusCode::CREATED, "{reply}");
        let reply_id = reply["id"].as_str().unwrap();
        let (_, detail) = request(
            &app,
            "GET",
            Some(actor),
            &format!("/api/home/{reply_id}"),
            None,
        )
        .await?;
        assert_eq!(detail["channel_id"], json!(expected_channel));
        assert_eq!(detail["parent_id"], parent_id);
        let mut tx = db.transaction().await?;
        let rows=crate::test_db::query(&mut tx,"SELECT json_build_object('source',source)::text FROM notification_events WHERE user_id=$1 AND (message_id=$2 OR post_id=$2)",&[&owner,reply_id]).await?;
        assert_eq!(
            rows.len(),
            1,
            "one logical reply must create one notification"
        );
        assert_eq!(
            rows[0]["source"],
            if expected_channel.is_some() {
                "channel"
            } else {
                "activitypub"
            }
        );
    }
    let (_, plain) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":"Home parent"})),
    )
    .await?;
    let (status, reply) = request(
        &app,
        "POST",
        Some(&member),
        "/api/home",
        Some(json!({"content":"Home reply","in_reply_to":plain["id"],"channel_id":channel})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let (_, detail) = request(
        &app,
        "GET",
        Some(&member),
        &format!("/api/home/{}", reply["id"].as_str().unwrap()),
        None,
    )
    .await?;
    assert!(detail["channel_id"].is_null());
    Ok(())
}

#[tokio::test]
async fn reply_link_migration_repairs_legacy_placement_and_missing_descendants()
-> anyhow::Result<()> {
    let config = Config::from_env();
    let (mut client, connection) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    let driver = tokio::spawn(connection);
    let tx = client.transaction().await?;
    // Test the historical migration with its original writer semantics.
    // This transaction rolls the rollout phase back with the fixture.
    tx.batch_execute("UPDATE thread_rollout SET phase='collecting'")
        .await?;
    let owner = uuid::Uuid::new_v4().to_string();
    let channel = uuid::Uuid::new_v4().to_string();
    let ids: Vec<_> = (0..4).map(|_| uuid::Uuid::new_v4().to_string()).collect();
    tx.execute(
        "INSERT INTO users(id,user_name,display_name) VALUES($1::text,$1::text,'Legacy')",
        &[&owner],
    )
    .await?;
    tx.execute(
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1::text,$1::text,$2,false)",
        &[&channel, &owner],
    )
    .await?;
    tx.execute("INSERT INTO home_posts(id,user_id,channel_id,content,visibility) VALUES($1,$2,$3,'parent','unlisted')",&[&ids[0],&owner,&channel]).await?;
    tx.execute("INSERT INTO home_posts(id,user_id,channel_id,content,parent_id,visibility) VALUES($1,$2,$3,'legacy reply',$4,'unlisted')",&[&ids[1],&owner,&channel,&ids[0]]).await?;
    tx.execute("UPDATE messages SET parent_id=NULL WHERE id=$1", &[&ids[1]])
        .await?;
    for index in 2..4 {
        tx.execute("INSERT INTO messages(id,user_id,channel_id,content,parent_id) VALUES($1,$2,$3,'missing descendant',$4)",&[&ids[index],&owner,&channel,&ids[index-1]]).await?;
        tx.execute("DELETE FROM home_posts WHERE id=$1", &[&ids[index]])
            .await?;
        tx.execute(
            "UPDATE messages SET home_post_id=NULL WHERE id=$1",
            &[&ids[index]],
        )
        .await?;
    }
    tx.batch_execute(include_str!(
        "../../infra/db/migrations/20261102150000_repair_reply_links.sql"
    ))
    .await?;
    let parent: String = tx
        .query_one("SELECT parent_id FROM messages WHERE id=$1", &[&ids[1]])
        .await?
        .get(0);
    assert_eq!(parent, ids[0]);
    for index in 2..4 {
        let row = tx
            .query_one(
                "SELECT parent_id,visibility,apub,reply_user_id FROM home_posts WHERE id=$1",
                &[&ids[index]],
            )
            .await?;
        assert_eq!(row.get::<_, String>(0), ids[index - 1]);
        assert_eq!(row.get::<_, String>(1), "unlisted");
        assert!(!row.get::<_, bool>(2));
        assert_eq!(row.get::<_, String>(3), owner);
    }
    // An edit after the migration no longer changes the already-reconciled placement.
    tx.execute(
        "UPDATE messages SET content='edited' WHERE id=$1",
        &[&ids[1]],
    )
    .await?;
    let parent: String = tx
        .query_one("SELECT parent_id FROM messages WHERE id=$1", &[&ids[1]])
        .await?
        .get(0);
    assert_eq!(parent, ids[0]);
    tx.rollback().await?;
    driver.abort();
    Ok(())
}

fn test_home_png(width: u32, height: u32) -> String {
    use base64::Engine;
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(width, height)
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    base64::engine::general_purpose::STANDARD.encode(bytes.into_inner())
}

#[tokio::test]
async fn home_images_are_owned_and_survive_image_only_posts() -> anyhow::Result<()> {
    let storage = wiremock::MockServer::start().await;
    wiremock::Mock::given(wiremock::matchers::method("PUT"))
        .and(wiremock::matchers::header("content-type", "image/png"))
        .respond_with(wiremock::ResponseTemplate::new(200))
        .expect(1)
        .mount(&storage)
        .await;
    let mut config = Config::from_env();
    config.s3.endpoint = storage.uri();
    config.s3.force_path_style = true;
    config.s3.access_key_id = "test-key".into();
    config.s3.secret_access_key = "test-secret".into();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    let other = uuid::Uuid::new_v4().to_string();
    for id in [&owner, &other] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    let (status, uploaded) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home/images",
        Some(json!({"name":"photo.png","content_type":"image/png","data":test_home_png(2,3)})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let image = uploaded["id"].as_str().unwrap().to_owned();
    assert_eq!(uploaded["width"], 2);
    assert_eq!(uploaded["height"], 3);
    let hash = uploaded["blurhash"].as_str().unwrap();
    assert!(blurhash::decode(hash, 2, 2, 1.0).is_ok());
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&owner),
            "/api/home/images",
            Some(json!({"name":"bad.png","content_type":"image/png","data":"bm90IGFuIGltYWdl"}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    for (actor, ids) in [
        (&other, vec![image.clone()]),
        (&owner, vec![image.clone(), image.clone()]),
        (&owner, vec![uuid::Uuid::new_v4().to_string()]),
        (&owner, vec![image.clone(); 11]),
    ] {
        assert_eq!(
            request(
                &app,
                "POST",
                Some(actor),
                "/api/home",
                Some(json!({"content":"","image_ids":ids}))
            )
            .await?
            .0,
            StatusCode::BAD_REQUEST
        );
    }
    let (status, created) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":"","image_ids":[image]})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let path = format!("/api/home/{}", created["id"].as_str().unwrap());
    let (status, post) = request(&app, "GET", Some(&owner), &path, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(post["content"], "");
    assert_eq!(post["media"][0]["name"], "photo.png");
    assert_eq!(post["media"][0]["width"], 2);
    assert_eq!(post["media"][0]["height"], 3);
    assert_eq!(post["media"][0]["blurhash"], hash);
    assert_eq!(post["media"][0]["url"], format!("/api/home/images/{image}"));
    let (status, _) = request(
        &app,
        "PATCH",
        Some(&owner),
        &path,
        Some(json!({"content":"caption"})),
    )
    .await?;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, post) = request(&app, "GET", Some(&owner), &path, None).await?;
    assert_eq!(post["media"].as_array().unwrap().len(), 1);
    let channel = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$1,$2,false)",
    )
    .bind(channel.as_str())
    .bind(owner.as_str())
    .exec(&mut db)
    .await?;
    toasty::sql::statement(
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
    )
    .bind(owner.as_str())
    .bind(channel.as_str())
    .exec(&mut db)
    .await?;
    let (status, crosspost) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":"","image_ids":[image],"channel_id":channel,"sensitive":true})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let attachments = backend::models::Attachment::filter(
        backend::models::Attachment::fields()
            .message_id()
            .eq(crosspost["id"].as_str().unwrap()),
    )
    .exec(&mut db)
    .await?;
    assert_eq!(attachments.len(), 1);
    assert_eq!(attachments[0].storage_key, format!("home-images/{image}"));
    assert!(attachments[0].is_sensitive);
    assert!(attachments[0].file_size > 0);
    // Simulate an existing channel image whose Home row predates media metadata.
    toasty::sql::statement("UPDATE home_posts SET media='[]'::jsonb WHERE id=$1")
        .bind(crosspost["id"].as_str().unwrap())
        .exec(&mut db)
        .await?;
    let (_, restored) = request(
        &app,
        "GET",
        Some(&owner),
        &format!("/api/home/{}", crosspost["id"].as_str().unwrap()),
        None,
    )
    .await?;
    assert_eq!(restored["media"][0]["name"], "photo.png");
    assert_eq!(restored["media"][0]["width"], 2);
    assert_eq!(restored["media"][0]["height"], 3);
    assert_eq!(restored["media"][0]["blurhash"], hash);
    let existing_image_url = format!("/api/home/images/{}", attachments[0].id);
    assert_eq!(restored["media"][0]["url"], existing_image_url);
    assert_eq!(
        request(&app, "GET", None, &existing_image_url, None)
            .await?
            .0,
        StatusCode::TEMPORARY_REDIRECT
    );
    toasty::sql::statement("UPDATE channels SET is_private=true WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut db)
        .await?;
    assert_eq!(
        request(&app, "GET", None, &existing_image_url, None)
            .await?
            .0,
        StatusCode::NOT_FOUND
    );

    assert_eq!(
        request(
            &app,
            "GET",
            None,
            &format!("/api/home/images/{image}"),
            None
        )
        .await?
        .0,
        StatusCode::TEMPORARY_REDIRECT
    );
    let (status, federated) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":"","image_ids":[image],"apub":true,"visibility":"public","sensitive":true})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let (_, note) = request(
        &app,
        "GET",
        None,
        &format!(
            "/api/activitypub/notes/{}",
            federated["id"].as_str().unwrap()
        ),
        None,
    )
    .await?;
    assert_eq!(
        note["attachment"][0]["url"],
        format!(
            "{}/api/home/images/{image}",
            backend::activitypub::base_url()?
        )
    );
    assert_eq!(note["sensitive"], true);
    assert_eq!(note["attachment"][0]["sensitive"], true);
    assert_eq!(note["attachment"][0]["mediaType"], "image/png");
    assert_eq!(note["attachment"][0]["width"], 2);
    assert_eq!(note["attachment"][0]["height"], 3);
    assert_eq!(note["attachment"][0]["blurhash"], hash);
    assert_eq!(
        note["@context"][1]["blurhash"],
        "http://joinmastodon.org/ns#blurhash"
    );
    Ok(())
}

#[tokio::test]
async fn home_image_limits_discard_and_gc_preserve_live_references() -> anyhow::Result<()> {
    let _gc_test = HOME_IMAGE_GC_TESTS.lock().await;
    let storage = wiremock::MockServer::start().await;
    wiremock::Mock::given(wiremock::matchers::method("PUT"))
        .respond_with(wiremock::ResponseTemplate::new(200))
        .mount(&storage)
        .await;
    wiremock::Mock::given(wiremock::matchers::method("DELETE"))
        .respond_with(wiremock::ResponseTemplate::new(204))
        .mount(&storage)
        .await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.s3.endpoint = storage.uri();
    config.s3.force_path_style = true;
    config.s3.access_key_id = "test-key".into();
    config.s3.secret_access_key = "test-secret".into();
    let mut db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config);
    let app = create_router(state.clone());
    let owner = uuid::Uuid::new_v4().to_string();
    let other = uuid::Uuid::new_v4().to_string();
    for id in [&owner, &other] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    let valid = json!({"name":"photo.png","content_type":"image/png","data":test_home_png(2,2)});
    let mut mismatch = valid.clone();
    mismatch["content_type"] = json!("image/jpeg");
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&owner),
            "/api/home/images",
            Some(mismatch)
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let mut oversized = valid.clone();
    {
        use base64::Engine;
        oversized["data"] =
            json!(base64::engine::general_purpose::STANDARD.encode(vec![0u8; 8 * 1024 * 1024 + 1]));
    }
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&owner),
            "/api/home/images",
            Some(oversized)
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let mut dimensions = valid.clone();
    dimensions["data"] = json!(test_home_png(8193, 1));
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&owner),
            "/api/home/images",
            Some(dimensions)
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let mut pixels = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_luma8(5000, 5000).write_to(&mut pixels, image::ImageFormat::Png)?;
    {
        use base64::Engine;
        let mut body = valid.clone();
        body["data"] = json!(base64::engine::general_purpose::STANDARD.encode(pixels.into_inner()));
        assert_eq!(
            request(&app, "POST", Some(&owner), "/api/home/images", Some(body))
                .await?
                .0,
            StatusCode::BAD_REQUEST
        );
    }
    let (_, draft) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home/images",
        Some(valid.clone()),
    )
    .await?;
    let draft_id = draft["id"].as_str().unwrap();
    let draft_url = format!("/api/home/images/{draft_id}");
    assert_eq!(
        request(&app, "GET", None, &draft_url, None).await?.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&app, "DELETE", Some(&other), &draft_url, None)
            .await?
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&app, "DELETE", Some(&owner), &draft_url, None)
            .await?
            .0,
        StatusCode::NO_CONTENT
    );
    // Limit the failure to one call; scoped mocks with different priorities can
    // deactivate the wrong registration in wiremock 0.6.5 after its internal sort.
    wiremock::Mock::given(wiremock::matchers::method("DELETE"))
        .and(wiremock::matchers::path(format!(
            "/{}/home-images/{draft_id}",
            state.config.s3.bucket
        )))
        .respond_with(wiremock::ResponseTemplate::new(403))
        .with_priority(1)
        .up_to_n_times(1)
        .expect(1)
        .mount(&storage)
        .await;
    assert!(
        backend::routes::home_images::collect_garbage(&state)
            .await
            .is_err()
    );
    let rows = crate::test_db::query(
        &mut db.transaction().await?,
        "SELECT json_build_object('id',id)::text FROM home_image_deletion_queue WHERE id=$1",
        &[draft_id],
    )
    .await?;
    assert_eq!(rows.len(), 1, "failed S3 deletion must remain queued");
    backend::routes::home_images::collect_garbage(&state).await?;
    let remaining = crate::test_db::query(
        &mut db.transaction().await?,
        "SELECT json_build_object('id',id)::text FROM home_image_deletion_queue WHERE id=$1",
        &[draft_id],
    )
    .await?;
    assert!(
        remaining.is_empty(),
        "successful retry must remove the queued deletion"
    );
    assert!(
        storage
            .received_requests()
            .await
            .unwrap()
            .iter()
            .any(|r| r.method == "DELETE" && r.url.path().ends_with(draft_id))
    );
    let (_, abandoned) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home/images",
        Some(valid.clone()),
    )
    .await?;
    let abandoned_id = abandoned["id"].as_str().unwrap();
    toasty::sql::statement(
        "UPDATE home_images SET created_at=now()-interval '25 hours' WHERE id=$1",
    )
    .bind(abandoned_id)
    .exec(&mut db)
    .await?;
    backend::routes::home_images::collect_garbage(&state).await?;
    assert_eq!(
        request(
            &app,
            "DELETE",
            Some(&owner),
            &format!("/api/home/images/{abandoned_id}"),
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    let (_, live) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home/images",
        Some(valid.clone()),
    )
    .await?;
    let live_id = live["id"].as_str().unwrap();
    let live_url = format!("/api/home/images/{live_id}");
    let (status, post) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":"","image_ids":[live_id]})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    toasty::sql::statement(
        "UPDATE home_images SET created_at=now()-interval '25 hours' WHERE id=$1",
    )
    .bind(live_id)
    .exec(&mut db)
    .await?;
    backend::routes::home_images::collect_garbage(&state).await?;
    assert_eq!(
        request(&app, "GET", None, &live_url, None).await?.0,
        StatusCode::TEMPORARY_REDIRECT
    );
    assert_eq!(
        request(&app, "DELETE", Some(&owner), &live_url, None)
            .await?
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            Some(&owner),
            &format!("/api/home/{}", post["id"].as_str().unwrap()),
            None
        )
        .await?
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, "GET", None, &live_url, None).await?.0,
        StatusCode::NOT_FOUND
    );
    backend::routes::home_images::collect_garbage(&state).await?;
    assert!(
        storage
            .received_requests()
            .await
            .unwrap()
            .iter()
            .any(|r| r.method == "DELETE" && r.url.path().ends_with(live_id))
    );
    let full = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO home_images(id,uploader_id,name,content_type,file_size) VALUES($1,$2,'quota.png','image/png',1073741824)").bind(full.as_str()).bind(owner.as_str()).exec(&mut db).await?;
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&owner),
            "/api/home/images",
            Some(valid.clone())
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            Some(&owner),
            &format!("/api/home/images/{full}"),
            None
        )
        .await?
        .0,
        StatusCode::NO_CONTENT
    );
    // Pending deletion remains in the quota until object storage confirms removal.
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&owner),
            "/api/home/images",
            Some(valid.clone())
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    backend::routes::home_images::collect_garbage(&state).await?;
    toasty::sql::statement("INSERT INTO home_image_upload_rates(user_id,window_start,requests) SELECT $1,date_trunc('minute',now())+offsets.n*interval '1 minute',30 FROM generate_series(0,1) offsets(n) ON CONFLICT(user_id,window_start) DO UPDATE SET requests=30").bind(owner.as_str()).exec(&mut db).await?;
    assert_eq!(
        request(&app, "POST", Some(&owner), "/api/home/images", Some(valid))
            .await?
            .0,
        StatusCode::TOO_MANY_REQUESTS
    );
    Ok(())
}

#[tokio::test]
async fn home_images_follow_channel_visibility_and_selection_order() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    let channel = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(owner.as_str())
        .exec(&mut db)
        .await?;
    toasty::sql::statement(
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$1,$2,false)",
    )
    .bind(channel.as_str())
    .bind(owner.as_str())
    .exec(&mut db)
    .await?;
    toasty::sql::statement(
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
    )
    .bind(owner.as_str())
    .bind(channel.as_str())
    .exec(&mut db)
    .await?;
    let ids = (0..3)
        .map(|_| uuid::Uuid::new_v4().to_string())
        .collect::<Vec<_>>();
    for (position, id) in ids.iter().enumerate() {
        toasty::sql::statement("INSERT INTO home_images(id,uploader_id,name,content_type,file_size) VALUES($1,$2,$3,'image/png',80)").bind(id.as_str()).bind(owner.as_str()).bind(format!("{position}.png")).exec(&mut db).await?;
    }
    let selected = vec![ids[2].clone(), ids[0].clone(), ids[1].clone()];
    let (status, post) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":"","image_ids":selected,"channel_id":channel,"visibility":"public"})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let post_id = post["id"].as_str().unwrap();
    let (_, detail) = request(
        &app,
        "GET",
        Some(&owner),
        &format!("/api/home/{post_id}"),
        None,
    )
    .await?;
    assert_eq!(
        detail["attachments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["file_name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["2.png", "0.png", "1.png"]
    );
    let image_url = format!("/api/home/images/{}", ids[0]);
    assert_eq!(
        request(&app, "GET", None, &image_url, None).await?.0,
        StatusCode::TEMPORARY_REDIRECT
    );
    toasty::sql::statement("UPDATE channels SET is_private=true WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut db)
        .await?;
    assert_eq!(
        request(&app, "GET", None, &image_url, None).await?.0,
        StatusCode::NOT_FOUND
    );
    // Defensively cover legacy/inconsistent federated records in a private channel.
    // Imported/replicated legacy rows can predate the current write guards.
    let mut imported = db.transaction().await?;
    toasty::sql::statement("SET LOCAL session_replication_role=replica")
        .exec(&mut imported)
        .await?;
    toasty::sql::statement("UPDATE home_posts SET apub=true WHERE id=$1")
        .bind(post_id)
        .exec(&mut imported)
        .await?;
    imported.commit().await?;
    let (status, profile) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{owner}/profile"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert!(
        !profile["posts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == post_id)
    );
    let (_, outbox) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{owner}/outbox?page=true"),
        None,
    )
    .await?;
    assert!(outbox["orderedItems"].as_array().unwrap().is_empty());
    assert_eq!(
        request(
            &app,
            "GET",
            None,
            &format!("/api/activitypub/notes/{post_id}"),
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    Ok(())
}

#[tokio::test]
async fn home_image_upload_failure_and_interruption_leave_durable_cleanup() -> anyhow::Result<()> {
    let _gc_test = HOME_IMAGE_GC_TESTS.lock().await;
    let storage = wiremock::MockServer::start().await;
    wiremock::Mock::given(wiremock::matchers::method("PUT"))
        .and(wiremock::matchers::header("if-none-match", "*"))
        .respond_with(wiremock::ResponseTemplate::new(403))
        .mount(&storage)
        .await;
    wiremock::Mock::given(wiremock::matchers::method("DELETE"))
        .respond_with(wiremock::ResponseTemplate::new(204))
        .mount(&storage)
        .await;
    wiremock::Mock::given(wiremock::matchers::method("PUT"))
        .and(wiremock::matchers::body_bytes(Vec::new()))
        .respond_with(wiremock::ResponseTemplate::new(200))
        .mount(&storage)
        .await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.s3.endpoint = storage.uri();
    config.s3.force_path_style = true;
    config.s3.access_key_id = "test-key".into();
    config.s3.secret_access_key = "test-secret".into();
    let mut db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config);
    let app = create_router(state.clone());
    let owner = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(owner.as_str())
        .exec(&mut db)
        .await?;
    let body = json!({"name":"photo.png","content_type":"image/png","data":test_home_png(2,2)});
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&owner),
            "/api/home/images",
            Some(body.clone())
        )
        .await?
        .0,
        StatusCode::INTERNAL_SERVER_ERROR
    );
    let queued = crate::test_db::query(
        &mut db.transaction().await?,
        "SELECT json_build_object('id',id,'pending',original_write_pending,'file_size',file_size)::text FROM home_image_deletion_queue WHERE uploader_id=$1",
        &[&owner],
    )
    .await?;
    assert_eq!(queued.len(), 1, "even a failed PUT must be durably queued");
    assert_eq!(queued[0]["pending"], true);
    let legacy_quota = crate::test_db::query(
        &mut db.transaction().await?,
        "SELECT json_build_object('bytes',(SELECT COALESCE(sum(file_size),0) FROM home_images WHERE uploader_id=$1)+(SELECT COALESCE(sum(file_size),0) FROM home_image_deletions WHERE uploader_id=$1))::text",
        &[&owner],
    )
    .await?;
    assert_eq!(legacy_quota[0]["bytes"], queued[0]["file_size"]);
    let mut old_worker = db.transaction().await?;
    let old_candidates = crate::test_db::query(
        &mut old_worker,
        "SELECT json_build_object('id',id)::text FROM home_image_deletions ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED",
        &[],
    )
    .await?;
    assert!(
        !old_candidates
            .iter()
            .any(|row| row["id"] == queued[0]["id"])
    );
    old_worker.commit().await?;
    let failed_id = queued[0]["id"].as_str().unwrap().to_owned();
    backend::routes::home_images::collect_garbage(&state).await?;
    let queued = crate::test_db::query(
        &mut db.transaction().await?,
        "SELECT json_build_object('id',id)::text FROM home_image_deletion_queue WHERE uploader_id=$1",
        &[&owner],
    )
    .await?;
    assert!(queued.is_empty());
    wiremock::Mock::given(wiremock::matchers::method("PUT"))
        .respond_with(
            wiremock::ResponseTemplate::new(200).set_delay(std::time::Duration::from_secs(2)),
        )
        .with_priority(1)
        .mount(&storage)
        .await;
    let requests_before = storage.received_requests().await.unwrap().len();
    let mut uploading = Vec::new();
    let mut reserved = Vec::new();
    // Three PUTs must be able to start while the earlier PUTs are still delayed:
    // completed raster validation must not retain either of the two decode permits.
    for expected in 1..=3 {
        uploading.push(tokio::spawn({
            let app = app.clone();
            let owner = owner.clone();
            let body = body.clone();
            async move { request(&app, "POST", Some(&owner), "/api/home/images", Some(body)).await }
        }));
        reserved = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let rows = crate::test_db::query(
                    &mut db.transaction().await?,
                    "SELECT json_build_object('id',id)::text FROM home_images WHERE uploader_id=$1",
                    &[&owner],
                )
                .await?;
                if rows.len() == expected
                    && storage.received_requests().await.unwrap().len()
                        >= requests_before + expected
                {
                    break Ok::<_, anyhow::Error>(
                        rows.into_iter()
                            .map(|r| r["id"].as_str().unwrap().to_owned())
                            .collect::<Vec<_>>(),
                    );
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await??;
    }
    for task in uploading {
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
    // Model stopping while PUT is in progress: committed reservations survive rollback.
    toasty::sql::statement(
        "UPDATE home_images SET created_at=now()-interval '25 hours' WHERE uploader_id=$1",
    )
    .bind(owner.as_str())
    .exec(&mut db)
    .await?;
    backend::routes::home_images::collect_garbage(&state).await?;
    let requests = storage.received_requests().await.unwrap();
    reserved.push(failed_id);
    for id in reserved {
        assert!(
            requests
                .iter()
                .any(|r| r.method == "PUT" && r.body.is_empty() && r.url.path().ends_with(&id))
        );
    }
    let remaining = crate::test_db::query(
        &mut db.transaction().await?,
        "SELECT json_build_object('id',id)::text FROM home_image_deletion_queue WHERE uploader_id=$1",
        &[&owner],
    )
    .await?;
    assert!(
        remaining.is_empty(),
        "successful fencing must clear the queue"
    );
    Ok(())
}

#[tokio::test]
async fn local_home_posts_include_joined_workspace_emoji_dimensions() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let id = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    let name = format!("wide-{}", uuid::Uuid::new_v4().simple());
    let alias = format!("alias-{}", uuid::Uuid::new_v4().simple());
    toasty::sql::statement("INSERT INTO workspace_emojis(name,url,aliases,width,height,created_by) VALUES($1,'/api/emoji-images/test',jsonb_build_array($2::text),120,20,$3)")
        .bind(name.as_str()).bind(alias.as_str()).bind(id.as_str()).exec(&mut db).await?;
    let (status, post) = request(
        &app,
        "POST",
        Some(&id),
        "/api/home",
        Some(json!({"content":format!(":{alias}:"),"visibility":"public"})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let (status, reply) = request(
        &app,
        "POST",
        Some(&id),
        "/api/home",
        Some(json!({"content":format!(":unknown-{}:",uuid::Uuid::new_v4().simple()),"in_reply_to":post["id"],"visibility":"public"})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let (_, rows) = request(&app, "GET", Some(&id), "/api/home?timeline=local", None).await?;
    let row = rows
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == post["id"])
        .unwrap();
    let emoji = &row["emojis"][0];
    assert_eq!(emoji["name"], format!(":{alias}:"));
    assert_eq!(emoji["width"], 120);
    assert_eq!(emoji["height"], 20);
    assert_eq!(emoji["local"], true);
    let reply = rows
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == reply["id"])
        .unwrap();
    assert_eq!(
        reply["emojis"],
        json!([]),
        "page emoji metadata must not leak into another post"
    );
    assert_eq!(
        reply["parent"]["emojis"][0], *emoji,
        "parent aliases retain the same dimensions and identity"
    );
    let local_url = emoji["url"].as_str().unwrap();
    let mut tx = db.transaction().await?;
    let count = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('count',count(*))::text FROM apub_emoji_images WHERE url=$1",
        &[local_url],
    )
    .await?;
    assert_eq!(
        count["count"], 0,
        "local descriptors must not enter the remote proxy registry"
    );
    // Model an invalid row left by the prior backend, then successful startup
    // identity backfill. Both list and detail must keep using the direct URL.
    toasty::sql::statement("INSERT INTO apub_emoji_images(id,url) VALUES('', $1)")
        .bind(local_url)
        .exec(&mut tx)
        .await?;
    toasty::sql::statement("UPDATE workspace_emojis SET image_id=$2 WHERE name=$1")
        .bind(name.as_str())
        .bind("b".repeat(64))
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    for path in [
        "/api/home?timeline=local".to_owned(),
        format!("/api/home/{}", post["id"].as_str().unwrap()),
    ] {
        let (status, _) = request(&app, "GET", Some(&id), &path, None).await?;
        assert_eq!(
            status,
            StatusCode::OK,
            "local emoji identity backfill: {path}"
        );
    }
    let mut tx = db.transaction().await?;
    let count = crate::test_db::one(
        &mut tx,
        "SELECT json_build_object('count',count(*))::text FROM apub_emoji_images WHERE url=$1",
        &[local_url],
    )
    .await?;
    assert_eq!(
        count["count"], 1,
        "backfill must not attempt another proxy registration"
    );
    toasty::sql::statement("DELETE FROM apub_emoji_images WHERE id='' AND url=$1")
        .bind(local_url)
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    toasty::sql::statement("DELETE FROM workspace_emojis WHERE name=$1")
        .bind(name)
        .exec(&mut db)
        .await?;
    Ok(())
}

#[tokio::test]
async fn home_notifications_join_local_content_emoji_aliases_and_dimensions() -> anyhow::Result<()>
{
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    let reactor = uuid::Uuid::new_v4().to_string();
    for user in [&owner, &reactor] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(user.as_str())
            .exec(&mut db)
            .await?;
    }
    let name = format!("wide-{}", uuid::Uuid::new_v4().simple());
    let alias = format!("alias-{}", uuid::Uuid::new_v4().simple());
    let url = format!("/api/emoji-images/{}", uuid::Uuid::new_v4());
    toasty::sql::statement("INSERT INTO workspace_emojis(name,url,aliases,width,height,created_by) VALUES($1,$2,jsonb_build_array($3::text),120,20,$4)")
        .bind(name.as_str()).bind(url.as_str()).bind(alias.as_str()).bind(owner.as_str()).exec(&mut db).await?;
    let (status, post) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/home",
        Some(json!({"content":format!(":{alias}: hello"),"visibility":"public"})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let (status, _) = request(
        &app,
        "POST",
        Some(&reactor),
        "/api/activitypub/reactions",
        Some(json!({"post_id":post["id"],"reaction":"👍"})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    for backfilled in [false, true] {
        if backfilled {
            toasty::sql::statement("UPDATE workspace_emojis SET image_id=$2 WHERE name=$1")
                .bind(name.as_str())
                .bind("c".repeat(64))
                .exec(&mut db)
                .await?;
        }
        let (status, notices) = request(
            &app,
            "GET",
            Some(&owner),
            "/api/activitypub/notifications",
            None,
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let notice = notices["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["post_id"] == post["id"])
            .unwrap();
        assert_eq!(notice["content"], format!(":{alias}: hello"));
        assert_eq!(notice["content_emojis"].as_array().unwrap().len(), 1);
        let emoji = &notice["content_emojis"][0];
        assert_eq!(emoji["name"], format!(":{alias}:"));
        assert_eq!(emoji["url"], url);
        assert_eq!(emoji["local"], true);
        assert_eq!(emoji["width"], 120);
        assert_eq!(emoji["height"], 20);
        let mut tx = db.transaction().await?;
        let count = crate::test_db::one(
            &mut tx,
            "SELECT json_build_object('count',count(*))::text FROM apub_emoji_images WHERE url=$1",
            &[&url],
        )
        .await?;
        assert_eq!(
            count["count"], 0,
            "local notification emojis must not enter the remote proxy registry"
        );
    }
    let (_, hidden) = request(
        &app,
        "GET",
        Some(&reactor),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert!(hidden["items"].as_array().unwrap().is_empty());
    let (status, _) = request(
        &app,
        "DELETE",
        Some(&owner),
        &format!("/api/home/{}", post["id"].as_str().unwrap()),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, notices) = request(
        &app,
        "GET",
        Some(&owner),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    for notice in notices["items"].as_array().unwrap() {
        if notice["post_id"] == post["id"] {
            assert!(notice["content"].is_null());
            assert_eq!(notice["content_emojis"], json!([]));
        }
    }
    Ok(())
}

#[tokio::test]
async fn nsfw_channel_requires_management_and_protects_existing_home_images() -> anyhow::Result<()>
{
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    let other = uuid::Uuid::new_v4().to_string();
    for id in [&owner, &other] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    let channel = uuid::Uuid::new_v4().to_string();
    let (_, created) = request(
        &app,
        "POST",
        Some(&owner),
        "/api/channels",
        Some(json!({"id":channel,"channel_name":channel})),
    )
    .await?;
    assert_eq!(created["data"]["is_nsfw"], false);
    let image = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO home_images(id,uploader_id,file_size,content_type,name) VALUES($1,$2,10,'image/png','photo.png')")
        .bind(image.as_str()).bind(owner.as_str()).exec(&mut db).await?;
    let (status, post) = request(
        &app, "POST", Some(&owner), "/api/home",
        Some(json!({"content":"photo","channel_id":channel,"image_ids":[image],"apub":true,"visibility":"public"})),
    ).await?;
    assert_eq!(status, StatusCode::CREATED);
    let post_id = post["id"].as_str().unwrap();
    let attachment = backend::models::Attachment::filter(
        backend::models::Attachment::fields()
            .message_id()
            .eq(post_id),
    )
    .first()
    .exec(&mut db)
    .await?
    .unwrap()
    .id;
    // A follower receives the warning update; a blocked actor and an unrelated follower do not.
    let actors = [
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
    ];
    for (index, actor) in actors.iter().enumerate() {
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key,blocked) VALUES($1,$1,$1,'peer','Peer',$1,'test',$2::boolean)")
            .bind(actor.as_str()).bind((index==1).to_string()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'incoming',$3,true)")
            .bind(if index==2 {other.as_str()} else {owner.as_str()}).bind(actor.as_str()).bind(uuid::Uuid::new_v4().to_string()).exec(&mut db).await?;
    }
    let profile_path = format!("/api/activitypub/users/{owner}/profile");
    let (_, profile) = request(&app, "GET", None, &profile_path, None).await?;
    assert_eq!(profile["posts"][0]["media"][0]["is_sensitive"], false);
    let path = format!("/api/channels/{channel}");
    assert_eq!(
        request(
            &app,
            "PATCH",
            Some(&other),
            &path,
            Some(json!({"is_nsfw":true}))
        )
        .await?
        .0,
        StatusCode::FORBIDDEN
    );
    let (status, updated) = request(
        &app,
        "PATCH",
        Some(&owner),
        &path,
        Some(json!({"is_nsfw":true})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(updated["data"]["is_nsfw"], true);
    let saved = backend::models::Attachment::get_by_id(&mut db, attachment.as_str()).await?;
    assert!(saved.is_sensitive);
    let (_, detail) = request(
        &app,
        "GET",
        Some(&owner),
        &format!("/api/home/{post_id}"),
        None,
    )
    .await?;
    assert_eq!(detail["attachments"][0]["is_sensitive"], true);
    assert_eq!(detail["media"][0]["is_sensitive"], true);
    let (_, profile) = request(&app, "GET", None, &profile_path, None).await?;
    assert_eq!(profile["posts"][0]["media"][0]["is_sensitive"], true);
    request(
        &app,
        "PATCH",
        Some(&owner),
        &path,
        Some(json!({"is_nsfw":false})),
    )
    .await?;
    assert!(
        backend::models::Attachment::get_by_id(&mut db, attachment.as_str())
            .await?
            .is_sensitive
    );
    // Re-read all public representations after disabling NSFW; labels stay persisted.
    let (_, detail) = request(
        &app,
        "GET",
        Some(&owner),
        &format!("/api/home/{post_id}"),
        None,
    )
    .await?;
    assert_eq!(detail["media"][0]["is_sensitive"], true);
    let (_, profile) = request(&app, "GET", None, &profile_path, None).await?;
    assert_eq!(profile["posts"][0]["media"][0]["is_sensitive"], true);
    let (_, note) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{post_id}"),
        None,
    )
    .await?;
    assert_eq!(note["sensitive"], true);
    assert_eq!(note["attachment"][0]["sensitive"], true);
    let (_, outbox) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{owner}/outbox?page=true"),
        None,
    )
    .await?;
    assert_eq!(outbox["orderedItems"][0]["object"]["sensitive"], true);
    assert_eq!(
        outbox["orderedItems"][0]["object"]["attachment"][0]["sensitive"],
        true
    );
    let deliveries = crate::test_db::query(&mut db.transaction().await?, "SELECT json_build_object('actor_id',actor_id,'user_id',user_id,'payload',payload::jsonb)::text FROM apub_deliveries WHERE payload::jsonb->'zoo_post'->>'id'=$1 AND payload::jsonb->>'type'='Update'", &[post_id]).await?;
    assert_eq!(deliveries.len(), 1);
    assert_eq!(deliveries[0]["actor_id"], actors[0]);
    assert_eq!(deliveries[0]["user_id"], owner);
    assert_eq!(
        deliveries[0]["payload"]["zoo_post"]["media"][0]["is_sensitive"],
        true
    );
    // Reapplying the flag must not enqueue a second Update for unchanged labels.
    request(
        &app,
        "PATCH",
        Some(&owner),
        &path,
        Some(json!({"is_nsfw":true})),
    )
    .await?;
    let deliveries = crate::test_db::query(&mut db.transaction().await?, "SELECT json_build_object('id',id)::text FROM apub_deliveries WHERE payload::jsonb->'zoo_post'->>'id'=$1 AND payload::jsonb->>'type'='Update'", &[post_id]).await?;
    assert_eq!(deliveries.len(), 1);
    for actor in &actors {
        toasty::sql::statement("DELETE FROM apub_deliveries WHERE actor_id=$1")
            .bind(actor.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("DELETE FROM apub_follows WHERE actor_id=$1")
            .bind(actor.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("DELETE FROM apub_actors WHERE id=$1")
            .bind(actor.as_str())
            .exec(&mut db)
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn individual_image_labels_are_preserved_and_nsfw_channels_override_them()
-> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(owner.as_str())
        .exec(&mut db)
        .await?;
    let images = [
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
    ];
    for image in &images {
        toasty::sql::statement("INSERT INTO home_images(id,uploader_id,file_size,content_type,name) VALUES($1,$2,10,'image/png','photo.png')").bind(image.as_str()).bind(owner.as_str()).exec(&mut db).await?;
    }
    for nsfw in [false, true] {
        let channel = uuid::Uuid::new_v4().to_string();
        let (status, _) = request(
            &app,
            "POST",
            Some(&owner),
            "/api/channels",
            Some(json!({"id":channel,"channel_name":channel,"is_nsfw":nsfw})),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let (status, post) = request(&app, "POST", Some(&owner), "/api/home", Some(json!({"content":"mixed images","image_ids":images,"sensitive_image_ids":[images[1]],"image_descriptions":{(images[1].clone()):"北口の地図"},"channel_id":channel,"apub":true,"visibility":"public"}))).await?;
        assert_eq!(status, StatusCode::CREATED);
        let id = post["id"].as_str().unwrap();
        let (_, detail) =
            request(&app, "GET", Some(&owner), &format!("/api/home/{id}"), None).await?;
        for key in ["media", "attachments"] {
            assert_eq!(detail[key][0]["is_sensitive"], nsfw);
            assert_eq!(detail[key][1]["is_sensitive"], true);
        }
        let (_, note) = request(
            &app,
            "GET",
            None,
            &format!("/api/activitypub/notes/{id}"),
            None,
        )
        .await?;
        assert_eq!(detail["media"][1]["name"], "photo.png");
        assert_eq!(detail["media"][1]["description"], "北口の地図");
        assert_eq!(note["attachment"][0]["name"], "photo.png");
        assert_eq!(note["attachment"][1]["name"], "北口の地図");
        assert_eq!(note["sensitive"], true);
        assert_eq!(note["attachment"][0]["sensitive"], nsfw);
        assert_eq!(note["attachment"][1]["sensitive"], true);
    }
    let (status, _) = request(&app, "POST", Some(&owner), "/api/home", Some(json!({"content":"invalid selection","image_ids":[images[0]],"sensitive_image_ids":[images[1]]}))).await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = request(&app, "POST", Some(&owner), "/api/messages", Some(json!({"content":"invalid selection","channel_id":uuid::Uuid::new_v4().to_string(),"sensitive_attachment_ids":[images[0]]}))).await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    Ok(())
}

#[tokio::test]
async fn viewport_refresh_preserves_audience_and_omits_deleted_entries() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    let viewer = uuid::Uuid::new_v4().to_string();
    for id in [&owner, &viewer] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    let public = uuid::Uuid::new_v4().to_string();
    let private = uuid::Uuid::new_v4().to_string();
    let deleted = uuid::Uuid::new_v4().to_string();
    for (id, visibility, removed) in [
        (&public, "public", false),
        (&private, "followers", false),
        (&deleted, "public", true),
    ] {
        toasty::sql::statement("INSERT INTO home_posts(id,user_id,content,visibility,deleted_at) VALUES($1,$2,'viewport',$3,CASE WHEN $4::boolean THEN now() ELSE NULL END)")
            .bind(id.as_str()).bind(owner.as_str()).bind(visibility).bind(removed.to_string()).exec(&mut db).await?;
    }
    let body = json!({"timeline":"social","entries":[public, private, deleted, "missing"]});
    let (status, rows) = request(
        &app,
        "POST",
        Some(&viewer),
        "/api/home/entries",
        Some(body.clone()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["entry_id"], public);
    let (_, own) = request(&app, "POST", Some(&owner), "/api/home/entries", Some(body)).await?;
    assert_eq!(own.as_array().unwrap().len(), 2);
    assert!(
        own.as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == private)
    );
    let mut secured_config = Config::from_env();
    secured_config.dev_auth_enabled = false;
    let secured_app = create_router(AppState::new(db.clone(), secured_config));
    assert_eq!(
        request(
            &secured_app,
            "POST",
            None,
            "/api/home/entries",
            Some(json!({"entries":[public]}))
        )
        .await?
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&viewer),
            "/api/home/entries",
            Some(json!({"entries":[]}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&viewer),
            "/api/home/entries",
            Some(json!({"entries":vec!["x";101]}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    for id in [&owner, &viewer] {
        toasty::sql::statement("DELETE FROM home_posts WHERE user_id=$1")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("DELETE FROM users WHERE id=$1")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn viewport_refresh_filters_reposts_remote_actors_and_private_channels() -> anyhow::Result<()>
{
    use std::collections::BTreeSet;
    async fn entries(app: &Router, user: &str, body: Value) -> anyhow::Result<BTreeSet<String>> {
        let (status, rows) =
            request(app, "POST", Some(user), "/api/home/entries", Some(body)).await?;
        assert_eq!(status, StatusCode::OK, "{rows}");
        Ok(rows
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["entry_id"].as_str().unwrap().to_owned())
            .collect())
    }
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let owner = uuid::Uuid::new_v4().to_string();
    let viewer = uuid::Uuid::new_v4().to_string();
    for id in [&owner, &viewer] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    let public = uuid::Uuid::new_v4().to_string();
    let own = uuid::Uuid::new_v4().to_string();
    for (id, user) in [(&public, &owner), (&own, &viewer)] {
        toasty::sql::statement("INSERT INTO home_posts(id,user_id,content,visibility) VALUES($1,$2,'viewport fixture','public')").bind(id.as_str()).bind(user.as_str()).exec(&mut db).await?;
    }
    let channel = uuid::Uuid::new_v4().to_string();
    let hidden = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$1,$2,false)",
    )
    .bind(channel.as_str())
    .bind(owner.as_str())
    .exec(&mut db)
    .await?;
    toasty::sql::statement("INSERT INTO home_posts(id,user_id,channel_id,content) VALUES($1,$2,$3,'private channel fixture')").bind(hidden.as_str()).bind(owner.as_str()).bind(channel.as_str()).exec(&mut db).await?;
    // Home posts can only be created in public channels. Test a later privacy change.
    toasty::sql::statement("UPDATE channels SET is_private=true WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut db)
        .await?;
    let activity = format!("urn:uuid:{}", uuid::Uuid::new_v4());
    toasty::sql::statement("INSERT INTO apub_reposts(post_id,actor_id,user_id,activity_id,activity_json,visibility) VALUES($1,$2,$3,$4,'{}','local')").bind(public.as_str()).bind(format!("local:{viewer}")).bind(viewer.as_str()).bind(activity.as_str()).exec(&mut db).await?;
    let repost = format!("repost:{activity}");
    let mut remote = Vec::new();
    for blocked in [false, true] {
        let actor = format!("https://viewport.example/users/{}", uuid::Uuid::new_v4());
        let post = format!("https://viewport.example/notes/{}", uuid::Uuid::new_v4());
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key,blocked) VALUES($1,$1,$1,'peer','Peer',$1,'test',$2::boolean)").bind(actor.as_str()).bind(blocked.to_string()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$3,true)").bind(viewer.as_str()).bind(actor.as_str()).bind(uuid::Uuid::new_v4().to_string()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at) VALUES($1,$2,'remote fixture','public',now(),now())").bind(post.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($1,$2)")
            .bind(post.as_str())
            .bind(viewer.as_str())
            .exec(&mut db)
            .await?;
        remote.push(post);
    }
    let ids = vec![
        public.clone(),
        public.clone(),
        own.clone(),
        hidden,
        remote[0].clone(),
        remote[1].clone(),
        repost.clone(),
    ];
    assert_eq!(
        entries(&app, &viewer, json!({"entries":ids,"timeline":"social"})).await?,
        BTreeSet::from([
            public.clone(),
            own.clone(),
            remote[0].clone(),
            repost.clone()
        ])
    );
    assert_eq!(
        entries(&app, &viewer, json!({"entries":ids,"timeline":"home"})).await?,
        BTreeSet::from([own.clone(), remote[0].clone(), repost.clone()])
    );
    assert_eq!(
        entries(&app, &viewer, json!({"entries":ids,"timeline":"local"})).await?,
        BTreeSet::from([public.clone(), own.clone(), repost])
    );
    assert_eq!(
        entries(
            &app,
            &viewer,
            json!({"entries":ids,"timeline":"social","author":owner})
        )
        .await?,
        BTreeSet::from([public.clone()])
    );
    assert_eq!(
        entries(
            &app,
            &viewer,
            json!({"entries":ids,"timeline":"social","author":viewer})
        )
        .await?,
        BTreeSet::from([own])
    );
    assert_eq!(
        entries(
            &app,
            &viewer,
            json!({"entries":vec![public.clone();100],"timeline":"social"})
        )
        .await?,
        BTreeSet::from([public])
    );
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&viewer),
            "/api/home/entries",
            Some(json!({"entries":["x".repeat(2049)]}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    Ok(())
}

#[tokio::test]
async fn remote_thread_scope_preserves_audiences_previews_and_cycles() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let user = uuid::Uuid::new_v4().to_string();
    let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
        .bind(actor.as_str()).exec(&mut db).await?;
    toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$2,true)")
        .bind(user.as_str()).bind(actor.as_str()).exec(&mut db).await?;
    let ids: Vec<_> = (0..7).map(|n| format!("{actor}/posts/{n}")).collect();
    // A visible chain, an undelivered private ancestor, a hidden reply, a cycle,
    // and a deleted reply. The scope must not act as an audience grant.
    for (n, parent, visibility, delivered) in [
        (0, Some(3), "public", true),
        (1, Some(0), "public", true),
        (2, Some(1), "public", true),
        (3, None, "followers", false),
        (4, Some(0), "followers", false),
        (5, Some(5), "public", true),
        (6, Some(0), "public", true),
    ] {
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,parent_id,deleted_at) VALUES($1,$2,'remote',$3,now(),now(),NULLIF($4,''),CASE WHEN $5='true' THEN now() END)")
            .bind(ids[n].as_str()).bind(actor.as_str()).bind(visibility)
            .bind(parent.map(|p| ids[p].as_str()).unwrap_or(""))
            .bind(if n == 6 { "true" } else { "false" }).exec(&mut db).await?;
        if delivered {
            toasty::sql::statement(
                "INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($1,$2)",
            )
            .bind(ids[n].as_str())
            .bind(user.as_str())
            .exec(&mut db)
            .await?;
        }
    }
    let path = |n: usize, suffix: &str| {
        format!(
            "/api/home/{}{suffix}",
            percent_encoding::utf8_percent_encode(&ids[n], percent_encoding::NON_ALPHANUMERIC)
        )
    };
    let (status, thread) = request(&app, "GET", Some(&user), &path(1, "/thread"), None).await?;
    assert_eq!(status, StatusCode::OK);
    let posts = thread.as_array().unwrap();
    assert_eq!(
        posts
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec![ids[0].as_str(), ids[1].as_str(), ids[2].as_str()]
    );
    assert!(posts[0]["parent"].is_null());
    assert_eq!(posts[0]["replies"], 1);
    assert_eq!(posts[1]["parent"]["id"], ids[0]);
    let (status, detail) = request(&app, "GET", Some(&user), &path(1, ""), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["parent"]["id"], ids[0]);
    assert_eq!(detail["replies"], 1);
    for n in [3, 4, 6] {
        assert_eq!(
            request(&app, "GET", Some(&user), &path(n, "/thread"), None)
                .await?
                .0,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        request(&app, "GET", Some(&user), "/api/home/missing/thread", None)
            .await?
            .0,
        StatusCode::NOT_FOUND
    );
    let (status, cycle) = request(&app, "GET", Some(&user), &path(5, "/thread"), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cycle.as_array().unwrap().len(), 1);
    Ok(())
}

#[tokio::test]
async fn quote_renote_roundtrips_home_and_federated_note() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let user = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    let publish = |content: &str, visibility: &str| json!({"content":content,"apub":true,"visibility":visibility});
    let (status, original) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home",
        Some(publish("展示のお知らせ", "public")),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let mut body = publish("行きます！", "public");
    body["quote_post_id"] = original["id"].clone();
    let (status, quoted) =
        request(&app, "POST", Some(&user), "/api/home", Some(body.clone())).await?;
    assert_eq!(status, StatusCode::CREATED);
    let (_, timeline) = request(&app, "GET", Some(&user), "/api/home?timeline=home", None).await?;
    let post = timeline
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == quoted["id"])
        .unwrap();
    assert_eq!(post["quote"]["post"]["id"], original["id"]);
    let (_, note) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{}", quoted["id"].as_str().unwrap()),
        None,
    )
    .await?;
    assert_eq!(note["quoteUrl"], post["quote"]["uri"]);
    assert_eq!(note["_misskey_quote"], note["quoteUrl"]);
    let uri = post["quote"]["uri"].as_str().unwrap();
    assert!(
        note["content"]
            .as_str()
            .unwrap()
            .contains(&format!("href=\"{uri}\""))
    );
    assert_eq!(
        note["source"]["content"],
        format!("行きます！\n\nRE: <{uri}>")
    );
    let (status, profile) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{user}/profile"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let public_quote = profile["posts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == quoted["id"])
        .unwrap();
    assert_eq!(public_quote["content"], note["source"]["content"]);
    let (status, _) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home",
        Some(json!({"content":"コメント","apub":true,"visibility":"public","quote_post_id":""})),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let quoted_id = quoted["id"].as_str().unwrap();
    let (status, _) = request(
        &app,
        "PATCH",
        Some(&user),
        &format!("/api/home/{quoted_id}"),
        Some(json!({"content":"編集したコメント"})),
    )
    .await?;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, edited) = request(
        &app,
        "GET",
        Some(&user),
        &format!("/api/home/{quoted_id}"),
        None,
    )
    .await?;
    assert_eq!(edited["quote"]["post"]["id"], original["id"]);
    assert_eq!(edited["content"], "編集したコメント");
    let (_, literal) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home",
        Some(publish(
            &format!("RE: <{}>", note["quoteUrl"].as_str().unwrap()),
            "public",
        )),
    )
    .await?;
    let (_, literal_note) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{}", literal["id"].as_str().unwrap()),
        None,
    )
    .await?;
    assert!(literal_note.get("quoteUrl").is_none());
    let (_, unlisted) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home",
        Some(publish("未収載", "unlisted")),
    )
    .await?;
    let other = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(other.as_str())
        .exec(&mut db)
        .await?;
    let (status, linked) = request(
        &app,
        "POST",
        Some(&other),
        "/api/home/entries",
        Some(json!({"entries":[unlisted["id"]],"timeline":"social","linked_posts":true})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(linked[0]["id"], unlisted["id"]);
    let quote = |visibility| json!({"content":"引用","quote_post_id":unlisted["id"],"visibility":visibility,"apub":visibility!="local"});
    for visibility in ["local", "public"] {
        assert_eq!(
            request(
                &app,
                "POST",
                Some(&other),
                "/api/home",
                Some(quote(visibility))
            )
            .await?
            .0,
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&other),
            "/api/home",
            Some(quote("unlisted"))
        )
        .await?
        .0,
        StatusCode::CREATED
    );
    // Guests cannot read this author's original by ID, even inside an otherwise visible card.
    toasty::sql::statement("UPDATE users SET is_guest=true WHERE id=$1")
        .bind(other.as_str())
        .exec(&mut db)
        .await?;
    toasty::sql::statement("UPDATE home_posts SET reply_user_id=$1 WHERE id=$2")
        .bind(other.as_str())
        .bind(quoted_id)
        .exec(&mut db)
        .await?;
    let (status, card) = request(
        &app,
        "GET",
        Some(&other),
        &format!("/api/home/{quoted_id}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(card["quote"]["uri"], note["quoteUrl"]);
    assert!(card["quote"]["post"].is_null());
    let (_, private) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home",
        Some(publish("限定", "followers")),
    )
    .await?;
    body["quote_post_id"] = private["id"].clone();
    assert_eq!(
        request(&app, "POST", Some(&user), "/api/home", Some(body))
            .await?
            .0,
        StatusCode::FORBIDDEN
    );
    Ok(())
}

#[tokio::test]
async fn remote_public_history_is_visible_on_the_author_page_and_by_id() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let user = uuid::Uuid::new_v4().to_string();
    let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
        .bind(actor.as_str()).exec(&mut db).await?;
    let ids: Vec<_> = (0..6).map(|n| format!("{actor}/posts/{n}")).collect();
    for (n, visibility, verified, deleted) in [
        (0, "public", true, false),
        (1, "public", true, false),
        (2, "public", false, false),
        (3, "followers", true, false),
        (4, "unlisted", true, false),
        (5, "public", true, true),
    ] {
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified,deleted_at) VALUES($1,$2,'history',$3,'2026-01-01',now(),$4::boolean,CASE WHEN $5::boolean THEN now() END)")
            .bind(ids[n].as_str()).bind(actor.as_str()).bind(visibility)
            .bind(verified.to_string()).bind(deleted.to_string()).exec(&mut db).await?;
    }
    let encode = |id: &str| {
        percent_encoding::utf8_percent_encode(id, percent_encoding::NON_ALPHANUMERIC).to_string()
    };
    let profile = format!(
        "/api/home?timeline=social&limit=1&author={}",
        encode(&actor)
    );
    let (status, first) = request(&app, "GET", Some(&user), &profile, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first[0]["id"], ids[1]);
    let second = format!("{profile}&before={}", encode(&ids[1]));
    let (status, next) = request(&app, "GET", Some(&user), &second, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(next[0]["id"], ids[0]);
    let end = format!("{profile}&before={}", encode(&ids[0]));
    let (status, next) = request(&app, "GET", Some(&user), &end, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(next, json!([]));
    for (n, id) in ids.iter().enumerate() {
        let path = format!("/api/home/{}/thread", encode(id));
        let (status, _) = request(&app, "GET", Some(&user), &path, None).await?;
        assert_eq!(
            status,
            if n < 2 {
                StatusCode::OK
            } else {
                StatusCode::NOT_FOUND
            }
        );
    }
    toasty::sql::statement("UPDATE apub_remote_posts SET parent_id=$2 WHERE id=$1")
        .bind(ids[1].as_str())
        .bind(ids[0].as_str())
        .exec(&mut db)
        .await?;
    let root = format!("/api/home/{}/thread", encode(&ids[0]));
    let child = format!("/api/home/{}/thread", encode(&ids[1]));
    for path in [&root, &child] {
        let (status, thread) = request(&app, "GET", Some(&user), path, None).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(thread[0]["id"], ids[0]);
        assert_eq!(thread[0]["replies"], 1);
        assert_eq!(thread[1]["id"], ids[1]);
        assert_eq!(thread[1]["parent"]["id"], ids[0]);
    }
    let linked = json!({"entries":ids,"linked_posts":true});
    let (status, cards) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home/entries",
        Some(linked.clone()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cards.as_array().unwrap().len(), 2);
    let (status, viewport) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home/entries",
        Some(json!({"entries":ids})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(viewport, json!([]));

    toasty::sql::statement("INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($1,$2)")
        .bind(ids[1].as_str())
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    toasty::sql::statement("INSERT INTO apub_quote_originals(id,actor_id,content,published,updated_at,observed_audience,emojis,media) SELECT id,actor_id,content,published,updated_at,'followers','[]','[]' FROM apub_remote_posts WHERE id=$1")
        .bind(ids[1].as_str()).exec(&mut db).await?;
    let (status, first) = request(&app, "GET", Some(&user), &profile, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(first[0]["id"], ids[0]);
    assert_eq!(
        request(&app, "GET", Some(&user), &child, None).await?.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&user),
            "/api/activitypub/reactions",
            Some(json!({"post_id":ids[1]})),
        )
        .await?
        .0,
        StatusCode::NOT_FOUND,
    );
    let (_, thread) = request(&app, "GET", Some(&user), &root, None).await?;
    assert_eq!(thread.as_array().unwrap().len(), 1);
    assert_eq!(thread[0]["replies"], 0);
    let (_, cards) = request(&app, "POST", Some(&user), "/api/home/entries", Some(linked)).await?;
    assert_eq!(cards.as_array().unwrap().len(), 1);
    assert_eq!(cards[0]["id"], ids[0]);
    toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,parent_id,origin_verified) SELECT $1 || '/reply/' || n,$1,'reply','public','2026-01-01',now(),$2,true FROM generate_series(1,26) n")
        .bind(actor.as_str()).bind(ids[0].as_str()).exec(&mut db).await?;
    let (status, thread) = request(&app, "GET", Some(&user), &root, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(thread.as_array().unwrap().len(), 27);
    assert_eq!(thread[0]["replies"], 26);
    let (status, linked_preview) = request(
        &app,
        "POST",
        Some(&user),
        "/api/home/entries",
        Some(json!({"entries":[ids[0]],"linked_posts":true})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(linked_preview[0]["replies"], 26);

    let (status, feed) = request(&app, "GET", Some(&user), "/api/home?timeline=home", None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(feed, json!([]));
    toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$2,true)")
        .bind(user.as_str()).bind(actor.as_str()).exec(&mut db).await?;
    toasty::sql::statement(
        "INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($1,$2),($3,$2)",
    )
    .bind(ids[0].as_str())
    .bind(user.as_str())
    .bind(format!("{actor}/reply/1"))
    .exec(&mut db)
    .await?;
    let (_, thread) = request(&app, "GET", Some(&user), &root, None).await?;
    assert_eq!(thread[0]["replies"], 26);
    let (status, feed) = request(
        &app,
        "GET",
        Some(&user),
        "/api/home?timeline=home&limit=2",
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(feed.as_array().unwrap().len(), 2);
    assert!(
        feed.as_array()
            .unwrap()
            .iter()
            .all(|row| row["id"] != ids[1])
    );
    toasty::sql::statement("UPDATE apub_actors SET blocked=true WHERE id=$1")
        .bind(actor.as_str())
        .exec(&mut db)
        .await?;
    let (status, blocked) = request(&app, "GET", Some(&user), &profile, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(blocked, json!([]));
    Ok(())
}
