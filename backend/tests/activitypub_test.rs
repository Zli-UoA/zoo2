//! Isolated migrated PostgreSQL required. See docs/activitypub.md.
#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use base64::{Engine, engine::general_purpose::STANDARD};
use openssl::{hash::MessageDigest, pkey::PKey, rsa::Rsa, sign::Signer};
use serde_json::{Value, json};
use tower::ServiceExt;
static PROTOCOL_SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn request(
    app: &Router,
    method: &str,
    user: Option<&str>,
    path: &str,
    body: Option<Value>,
) -> anyhow::Result<(StatusCode, Value)> {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(user) = user {
        req = req.header("X-Dev-User", user);
    }
    let res = app
        .clone()
        .oneshot(req.body(body.map_or(Body::empty(), |v| Body::from(v.to_string())))?)
        .await?;
    let status = res.status();
    let bytes = to_bytes(res.into_body(), 2 * 1024 * 1024).await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}
async fn inbox(
    app: &Router,
    user: &str,
    activity: &Value,
    key: &PKey<openssl::pkey::Private>,
    key_id: &str,
    tamper: bool,
) -> anyhow::Result<StatusCode> {
    let path = format!("/api/activitypub/users/{user}/inbox");
    let body = activity.to_string();
    let date = httpdate::fmt_http_date(std::time::SystemTime::now());
    let digest = format!(
        "SHA-256={}",
        STANDARD.encode(openssl::sha::sha256(body.as_bytes()))
    );
    let signing = format!(
        "(request-target): post {path}\nhost: zoo.example.com\ndate: {date}\ndigest: {digest}"
    );
    let mut signer = Signer::new(MessageDigest::sha256(), key)?;
    signer.update(signing.as_bytes())?;
    let signature = format!(
        "keyId=\"{key_id}\",algorithm=\"rsa-sha256\",headers=\"(request-target) host date digest\",signature=\"{}\"",
        STANDARD.encode(signer.sign_to_vec()?)
    );
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(path)
                .header("host", "zoo.example.com")
                .header("date", date)
                .header("digest", digest)
                .header("signature", signature)
                .header("content-type", "application/activity+json")
                .body(Body::from(if tamper { format!("{body} ") } else { body }))?,
        )
        .await?;
    Ok(res.status())
}
async fn value(db: &mut toasty::Db, sql: &str, args: &[&str]) -> anyhow::Result<Value> {
    let mut tx = db.transaction().await?;
    Ok(crate::test_db::one(&mut tx, sql, args).await?)
}

#[tokio::test]
async fn channel_crossposting_visibility_and_ltl() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut cfg = Config::from_env();
    cfg.dev_auth_enabled = true;
    let mut db = init_db(&cfg.database_url).await?;
    let app = create_router(AppState::new(db.clone(), cfg));
    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    let channel = uuid::Uuid::new_v4().to_string();
    let private = uuid::Uuid::new_v4().to_string();
    for id in [&alice, &bob] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    for (id, hidden) in [(&channel, false), (&private, true)] {
        toasty::sql::statement("INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,$4::boolean)").bind(id.as_str()).bind(format!("ltl-{id}")).bind(alice.as_str()).bind(hidden.to_string()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO channel_user(channel_id,user_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP)")
            .bind(id.as_str())
            .bind(alice.as_str())
            .exec(&mut db)
            .await?;
    }
    // Posting membership and private-channel boundaries are checked on the server.
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&bob),
            "/api/home",
            Some(json!({"content":"no access","channel_id":channel}))
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&alice),
            "/api/home",
            Some(
                json!({"content":"private","channel_id":private,"apub":true,"visibility":"public"})
            )
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    // Federation-off preserves each selected audience, without a public ActivityPub object.
    for audience in ["public", "unlisted", "followers"] {
        let (status, p) = request(
            &app,
            "POST",
            Some(&alice),
            "/api/home",
            Some(json!({"content":format!("local-{audience}"),"apub":false,"visibility":audience})),
        )
        .await?;
        assert_eq!(status, StatusCode::CREATED, "{p}");
        let id = p["id"].as_str().unwrap();
        assert_eq!(
            request(
                &app,
                "GET",
                None,
                &format!("/api/activitypub/notes/{id}"),
                None
            )
            .await?
            .0,
            StatusCode::NOT_FOUND
        );
        let (_, home) = request(&app, "GET", Some(&bob), "/api/home?timeline=social", None).await?;
        assert_eq!(
            home.as_array().unwrap().iter().any(|p| p["id"] == id),
            audience == "public"
        );
        let (_, ltl) = request(&app, "GET", Some(&alice), "/api/home?timeline=local", None).await?;
        assert_eq!(
            ltl.as_array().unwrap().iter().any(|p| p["id"] == id),
            audience == "public"
        );
    }
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&alice),
            "/api/home",
            Some(json!({"content":"invalid local federation","apub":true,"visibility":"local"}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let(status,post)=request(&app,"POST",Some(&alice),"/api/home",Some(json!({"content":"one original","channel_id":channel,"apub":true,"visibility":"public"}))).await?;
    assert_eq!(status, StatusCode::CREATED, "{post}");
    let id = post["id"].as_str().unwrap();
    let m = value(
        &mut db,
        "SELECT row_to_json(m)::text FROM messages m WHERE id=$1",
        &[id],
    )
    .await?;
    assert_eq!(m["home_post_id"], id);
    assert_eq!(m["apub"], true);
    assert_eq!(m["apub_visibility"], "public");
    let (status, note) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{id}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["content"], "one original");
    // Channel edits update the same public object; Home edits update the channel row.
    assert_eq!(
        request(
            &app,
            "PATCH",
            Some(&alice),
            &format!("/api/messages/{id}"),
            Some(json!({"content":"edited in channel"}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "GET",
            None,
            &format!("/api/activitypub/notes/{id}"),
            None
        )
        .await?
        .1["content"],
        "edited in channel"
    );
    assert_eq!(
        request(
            &app,
            "PATCH",
            Some(&alice),
            &format!("/api/home/{id}"),
            Some(json!({"content":"edited in Home"}))
        )
        .await?
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        value(
            &mut db,
            "SELECT row_to_json(m)::text FROM messages m WHERE id=$1",
            &[id]
        )
        .await?["content"],
        "edited in Home"
    );
    assert_eq!(
        request(&app, "DELETE", Some(&bob), &format!("/api/home/{id}"), None)
            .await?
            .0,
        StatusCode::NOT_FOUND
    );
    // Followers-only and local content must not leak through public routes or other users' Home.
    for visibility in ["local", "unlisted", "followers"] {
        let(_,p)=request(&app,"POST",Some(&alice),"/api/home",Some(json!({"content":format!("audience-{visibility}"),"apub":visibility!="local","visibility":visibility}))).await?;
        let pid = p["id"].as_str().unwrap();
        let status = request(
            &app,
            "GET",
            None,
            &format!("/api/activitypub/notes/{pid}"),
            None,
        )
        .await?
        .0;
        assert_eq!(
            status,
            if visibility == "unlisted" {
                StatusCode::OK
            } else {
                StatusCode::NOT_FOUND
            }
        );
        let (_, feed) = request(&app, "GET", Some(&bob), "/api/home?timeline=social", None).await?;
        assert_eq!(
            feed.as_array().unwrap().iter().any(|p| p["id"] == pid),
            visibility == "local"
        );
    }
    let (_, outbox) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{alice}/outbox?page=true"),
        None,
    )
    .await?;
    assert_eq!(outbox["orderedItems"].as_array().unwrap().len(), 1);
    assert_eq!(
        request(
            &app,
            "PUT",
            Some(&bob),
            "/api/home/settings",
            Some(json!({"ltl_channel_pattern":"%"}))
        )
        .await?
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            "PATCH",
            Some(&alice),
            &format!("/api/channels/{channel}"),
            Some(json!({"is_private":true}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    // Pattern streams new public root messages locally, without enabling federation.
    toasty::sql::statement("UPDATE activitypub_settings SET ltl_channel_pattern='^ltl-.*$'")
        .exec(&mut db)
        .await?;
    let message = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&alice),
            "/api/messages",
            Some(json!({"id":message,"channel_id":channel,"content":"local channel stream"}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let streamed = value(
        &mut db,
        "SELECT row_to_json(p)::text FROM home_posts p WHERE id=$1",
        &[&message],
    )
    .await?;
    assert_eq!(streamed["apub"], false);
    let long_id = uuid::Uuid::new_v4().to_string();
    let (status, error) = request(
        &app,
        "POST",
        Some(&alice),
        "/api/messages",
        Some(json!({"id":long_id,"channel_id":channel,"content":"長".repeat(40000)})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{error}");
    assert_eq!(value(&mut db,"SELECT json_build_object('length',char_length(content))::text FROM home_posts WHERE id=$1",&[&long_id]).await?["length"],40000);
    let private_id = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&alice),
            "/api/messages",
            Some(json!({"id":private_id,"channel_id":private,"content":"never in LTL"}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        value(
            &mut db,
            "SELECT json_build_object('count',count(*))::text FROM home_posts WHERE id=$1",
            &[&private_id]
        )
        .await?["count"],
        0
    );
    let reply_id = uuid::Uuid::new_v4().to_string();
    assert_eq!(request(&app,"POST",Some(&alice),"/api/messages",Some(json!({"id":reply_id,"channel_id":channel,"parent_id":message,"content":"thread reply in local timeline"}))).await?.0,StatusCode::OK);
    assert_eq!(
        value(
            &mut db,
            "SELECT row_to_json(p)::text FROM home_posts p WHERE id=$1",
            &[&reply_id]
        )
        .await?["apub"],
        false
    );
    // Deletion propagates and yields an ActivityStreams tombstone.
    assert_eq!(
        request(
            &app,
            "DELETE",
            Some(&alice),
            &format!("/api/messages/{id}"),
            None
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "GET",
            None,
            &format!("/api/activitypub/notes/{id}"),
            None
        )
        .await?
        .0,
        StatusCode::GONE
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            Some(&alice),
            &format!("/api/home/{message}"),
            None
        )
        .await?
        .0,
        StatusCode::NO_CONTENT
    );
    assert!(
        !value(
            &mut db,
            "SELECT row_to_json(m)::text FROM messages m WHERE id=$1",
            &[&message]
        )
        .await?["deleted_at"]
            .is_null()
    );
    toasty::sql::statement("UPDATE activitypub_settings SET ltl_channel_pattern=''")
        .exec(&mut db)
        .await?;
    toasty::sql::statement("DELETE FROM messages WHERE id=$1")
        .bind(reply_id)
        .exec(&mut db)
        .await?;
    for c in [&channel, &private] {
        toasty::sql::statement("DELETE FROM messages WHERE channel_id=$1")
            .bind(c.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("DELETE FROM channel_user WHERE channel_id=$1")
            .bind(c.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("DELETE FROM channels WHERE id=$1")
            .bind(c.as_str())
            .exec(&mut db)
            .await?;
    }
    for u in [&alice, &bob] {
        toasty::sql::statement("DELETE FROM users WHERE id=$1")
            .bind(u.as_str())
            .exec(&mut db)
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn signed_federation_follow_create_update_delete_replay() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut cfg = Config::from_env();
    cfg.dev_auth_enabled = true;
    let mut db = init_db(&cfg.database_url).await?;
    let state = AppState::new(db.clone(), cfg);
    let app = create_router(state.clone());
    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    for id in [&alice, &bob] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    let remote = format!("https://remote.example/users/{}", uuid::Uuid::new_v4());
    let key_id = format!("{remote}#main-key");
    let key = PKey::from_rsa(Rsa::generate(2048)?)?;
    let pem = String::from_utf8(key.public_key_to_pem()?)?;
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$2,$3,'remote','Remote',$4,$5)").bind(remote.as_str()).bind(format!("{remote}/inbox")).bind(format!("{remote}/followers")).bind(key_id.as_str()).bind(pem).exec(&mut db).await?;
    let encoded =
        percent_encoding::utf8_percent_encode(&remote, percent_encoding::NON_ALPHANUMERIC);
    let (status, found) = request(
        &app,
        "GET",
        Some(&alice),
        &format!("/api/activitypub/search?q={encoded}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(found[0]["id"], remote);
    assert_eq!(found[0]["display_name"], "Remote");
    assert_eq!(found[0]["remote"], true);
    assert!(found[0].get("public_key").is_none());
    assert!(found[0].get("inbox").is_none());
    let local = format!("https://zoo.example.com/api/activitypub/users/{alice}");
    let activity = |kind: &str, object: Value| json!({"@context":"https://www.w3.org/ns/activitystreams","id":format!("{remote}/activities/{}",uuid::Uuid::new_v4()),"actor":remote,"type":kind,"object":object});
    let follow = activity("Follow", json!(local));
    assert_eq!(
        inbox(&app, &alice, &follow, &key, &key_id, true).await?,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        inbox(&app, &alice, &follow, &key, &key_id, false).await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(
        inbox(&app, &alice, &follow, &key, &key_id, false).await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(value(&mut db,"SELECT json_build_object('count',count(*))::text FROM apub_deliveries WHERE user_id=$1",&[&alice]).await?["count"],0);
    let (status, _) = request(
        &app,
        "POST",
        Some(&alice),
        "/api/activitypub/follows/respond",
        Some(json!({"actor":remote,"activity_id":follow["id"],"accept":true})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value(&mut db,"SELECT json_build_object('count',count(*))::text FROM apub_deliveries WHERE user_id=$1",&[&alice]).await?["count"],1);
    let (_, local_post) = request(
        &app,
        "POST",
        Some(&alice),
        "/api/home",
        Some(json!({"content":"never federate this","apub":false,"visibility":"public"})),
    )
    .await?;
    assert!(local_post["id"].is_string());
    assert_eq!(value(&mut db,"SELECT json_build_object('count',count(*))::text FROM apub_deliveries WHERE user_id=$1",&[&alice]).await?["count"],1);
    // Publishing queues a signed Create exactly once for the accepted remote follower.
    let (_, post) = request(
        &app,
        "POST",
        Some(&alice),
        "/api/home",
        Some(json!({"content":"federated","apub":true,"visibility":"public"})),
    )
    .await?;
    let queued=value(&mut db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence DESC LIMIT 1",&[&alice]).await?;
    assert_eq!(
        serde_json::from_str::<Value>(queued["payload"].as_str().unwrap())?["type"],
        "Create"
    );
    assert_eq!(
        request(
            &app,
            "PATCH",
            Some(&alice),
            &format!("/api/home/{}", post["id"].as_str().unwrap()),
            Some(json!({"content":"federated edit"}))
        )
        .await?
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            Some(&alice),
            &format!("/api/home/{}", post["id"].as_str().unwrap()),
            None
        )
        .await?
        .0,
        StatusCode::NO_CONTENT
    );
    let kinds=value(&mut db,"SELECT json_build_object('kinds',json_agg(payload::json->>'type' ORDER BY sequence))::text FROM apub_deliveries WHERE user_id=$1",&[&alice]).await?;
    assert_eq!(
        kinds["kinds"],
        json!(["Accept", "Create", "Update", "Delete"])
    );
    // Follow a cached remote actor through the public API, then receive Accept.
    assert_eq!(
        request(
            &app,
            "POST",
            Some(&alice),
            "/api/activitypub/follows",
            Some(json!({"actor":remote}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let outbound = value(
        &mut db,
        "SELECT row_to_json(f)::text FROM apub_follows f WHERE user_id=$1 AND direction='outgoing'",
        &[&alice],
    )
    .await?;
    assert_eq!(
        inbox(
            &app,
            &alice,
            &activity("Accept", outbound["activity_id"].clone()),
            &key,
            &key_id,
            false
        )
        .await?,
        StatusCode::ACCEPTED
    );
    let note_id = format!("{remote}/notes/1");
    let note = json!({"type":"Note","id":note_id,"attributedTo":remote,"content":"<p>Hello &amp; <b>Zoo</b></p>","published":"2026-01-01T00:00:00Z","to":[format!("{remote}/followers")]});
    let create = activity("Create", note.clone());
    assert_eq!(
        inbox(&app, &alice, &create, &key, &key_id, false).await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(
        inbox(&app, &bob, &create, &key, &key_id, false).await?,
        StatusCode::FORBIDDEN
    );
    let (_, local_feed) =
        request(&app, "GET", Some(&alice), "/api/home?timeline=local", None).await?;
    assert!(
        !local_feed
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == note_id)
    );
    let (_, social_feed) =
        request(&app, "GET", Some(&alice), "/api/home?timeline=social", None).await?;
    assert!(
        social_feed
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == note_id)
    );
    let (_, feed) = request(&app, "GET", Some(&alice), "/api/home", None).await?;
    assert!(
        feed.as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == note_id && p["content"] == "Hello & Zoo\n")
    );
    let (_, feed) = request(&app, "GET", Some(&bob), "/api/home?timeline=social", None).await?;
    assert!(!feed.as_array().unwrap().iter().any(|p| p["id"] == note_id));
    let mut update = note.clone();
    update["content"] = json!("Edited");
    update["updated"] = json!("2026-01-02T00:00:00Z");
    assert_eq!(
        inbox(
            &app,
            &alice,
            &activity("Update", update),
            &key,
            &key_id,
            false
        )
        .await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(
        value(
            &mut db,
            "SELECT row_to_json(p)::text FROM apub_remote_posts p WHERE id=$1",
            &[&note_id]
        )
        .await?["content"],
        "Edited"
    );
    let mut forged = note.clone();
    forged["attributedTo"] = json!("https://other.example/users/x");
    assert_eq!(
        inbox(
            &app,
            &alice,
            &activity("Update", forged),
            &key,
            &key_id,
            false
        )
        .await?,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        inbox(
            &app,
            &alice,
            &activity("Delete", json!(note_id)),
            &key,
            &key_id,
            false
        )
        .await?,
        StatusCode::ACCEPTED
    );
    // Even a new Create activity ID cannot resurrect a deleted remote object.
    assert_eq!(
        inbox(
            &app,
            &alice,
            &activity("Create", note),
            &key,
            &key_id,
            false
        )
        .await?,
        StatusCode::ACCEPTED
    );
    assert!(
        !value(
            &mut db,
            "SELECT row_to_json(p)::text FROM apub_remote_posts p WHERE id=$1",
            &[&note_id]
        )
        .await?["deleted_at"]
            .is_null()
    );
    assert_eq!(
        request(
            &app,
            "DELETE",
            Some(&alice),
            "/api/activitypub/follows",
            Some(json!({"actor":remote}))
        )
        .await?
        .0,
        StatusCode::NO_CONTENT
    );
    // A blocked destination is terminal and cannot stall subsequent delivery records.
    toasty::sql::statement("UPDATE apub_actors SET blocked=true WHERE id=$1")
        .bind(remote.as_str())
        .exec(&mut db)
        .await?;
    assert!(backend::activitypub::deliver_next(&state).await?);
    let failed=value(&mut db,"SELECT json_build_object('count',count(*))::text FROM apub_deliveries WHERE user_id=$1 AND failed AND attempts=1",&[&alice]).await?;
    assert_eq!(failed["count"], 1);
    for u in [&alice, &bob] {
        toasty::sql::statement("DELETE FROM users WHERE id=$1")
            .bind(u.as_str())
            .exec(&mut db)
            .await?;
    }
    toasty::sql::statement("DELETE FROM apub_remote_posts WHERE actor_id=$1")
        .bind(remote.as_str())
        .exec(&mut db)
        .await?;
    toasty::sql::statement("DELETE FROM apub_actors WHERE id=$1")
        .bind(remote)
        .exec(&mut db)
        .await?;
    Ok(())
}

struct ProtocolFixture {
    app: Router,
    db: toasty::Db,
    user: String,
    other: String,
    remote: String,
    key: PKey<openssl::pkey::Private>,
    key_id: String,
}
async fn protocol_fixture() -> anyhow::Result<ProtocolFixture> {
    let mut cfg = Config::from_env();
    cfg.dev_auth_enabled = true;
    let mut db = init_db(&cfg.database_url).await?;
    let user = uuid::Uuid::new_v4().to_string();
    let other = uuid::Uuid::new_v4().to_string();
    for id in [&user, &other] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    let remote = format!("https://remote.example/users/{}", uuid::Uuid::new_v4());
    let key_id = format!("{remote}#key");
    let key = PKey::from_rsa(Rsa::generate(2048)?)?;
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$2,$3,'peer','Peer',$4,$5)")
        .bind(remote.as_str()).bind(format!("{remote}/inbox")).bind(format!("{remote}/followers")).bind(key_id.as_str()).bind(String::from_utf8(key.public_key_to_pem()?)?).exec(&mut db).await?;
    let app = create_router(AppState::new(db.clone(), cfg));
    Ok(ProtocolFixture {
        app,
        db,
        user,
        other,
        remote,
        key,
        key_id,
    })
}
fn peer_activity(f: &ProtocolFixture, kind: &str, object: Value) -> Value {
    json!({"@context":"https://www.w3.org/ns/activitystreams","id":format!("{}/activities/{}",f.remote,uuid::Uuid::new_v4()),"type":kind,"actor":f.remote,"object":object})
}
async fn protocol_post(
    f: &ProtocolFixture,
    visibility: &str,
    apub: bool,
) -> anyhow::Result<String> {
    let (status, body) = request(
        &f.app,
        "POST",
        Some(&f.user),
        "/api/home",
        Some(json!({"content":"protocol test","visibility":visibility,"apub":apub})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    Ok(body["id"].as_str().unwrap().to_string())
}
async fn receive_peer(f: &ProtocolFixture, activity: &Value) -> anyhow::Result<StatusCode> {
    inbox(&f.app, &f.user, activity, &f.key, &f.key_id, false).await
}

#[tokio::test]
async fn protocol_manual_follow_requires_owner_consent_and_preserves_original_activity()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let local = format!("https://zoo.example.com/api/activitypub/users/{}", f.user);
    let (_, actor) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/users/{}", f.user),
        None,
    )
    .await?;
    assert_eq!(actor["manuallyApprovesFollowers"], true);
    assert_eq!(actor["publicKey"]["owner"], local);
    let follow = peer_activity(&f, "Follow", json!(local));
    for _ in 0..2 {
        assert_eq!(receive_peer(&f, &follow).await?, StatusCode::ACCEPTED);
    }
    let (_, notifications) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(notifications["unread_count"], 1);
    assert_eq!(notifications["items"][0]["pending"], true);
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_deliveries WHERE user_id=$1",
            &[&f.user]
        )
        .await?["n"],
        0
    );
    toasty::sql::statement("INSERT INTO apub_notifications(id,user_id,actor_id,activity_id,kind) SELECT gen_random_uuid()::text,$1,$2,gen_random_uuid()::text,'like' FROM generate_series(1,101)").bind(f.user.as_str()).bind(f.remote.as_str()).exec(&mut f.db).await?;
    let (_, page) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(page["items"].as_array().unwrap().len(), 100);
    assert_eq!(
        page["items"][0]["pending"], false,
        "Newer reactions sort before older pending requests"
    );
    let cursor = page["next_cursor"].as_str().unwrap();
    let (_, older) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/activitypub/notifications?before={cursor}"),
        None,
    )
    .await?;
    assert!(
        older["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["activity_id"] == follow["id"] && item["pending"] == true),
        "Pending requests remain actionable in chronological pagination"
    );
    let private = protocol_post(&f, "followers", true).await?;
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_deliveries WHERE user_id=$1",
            &[&f.user]
        )
        .await?["n"],
        0,
        "unapproved follower received private post"
    );
    let decision = json!({"actor":f.remote,"activity_id":follow["id"],"accept":true});
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.other),
            "/api/activitypub/follows/respond",
            Some(decision.clone())
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    let (first, second) = tokio::join!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/follows/respond",
            Some(decision.clone())
        ),
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/follows/respond",
            Some(decision.clone())
        )
    );
    let statuses = [first?.0, second?.0];
    assert_eq!(statuses.iter().filter(|s| **s == StatusCode::OK).count(), 1);
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == StatusCode::NOT_FOUND)
            .count(),
        1
    );
    let queued=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence LIMIT 1",&[&f.user]).await?;
    let accept: Value = serde_json::from_str(queued["payload"].as_str().unwrap())?;
    assert_eq!(accept["type"], "Accept");
    assert_eq!(accept["object"], follow);
    assert_eq!(accept["actor"], local);
    assert_eq!(accept["to"], json!([f.remote]));
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/follows/respond",
            Some(decision)
        )
        .await?
        .0,
        StatusCode::NOT_FOUND,
        "duplicate approval must not queue twice"
    );
    let (_, followers) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/users/{}/followers", f.user),
        None,
    )
    .await?;
    assert_eq!(followers["totalItems"], 1);
    let newer = protocol_post(&f, "followers", true).await?;
    let snapshot=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence DESC LIMIT 1",&[&f.user]).await?;
    let created: Value = serde_json::from_str(snapshot["payload"].as_str().unwrap())?;
    assert_eq!(
        backend::activitypub::note_value(&created["zoo_post"])?["id"],
        format!("https://zoo.example.com/api/activitypub/notes/{newer}")
    );
    assert_eq!(
        backend::activitypub::note_value(&created["zoo_post"])?["to"],
        json!([format!("{local}/followers")])
    );
    assert!(!created.to_string().contains("activitystreams#Public"));
    let undo = peer_activity(&f, "Undo", follow["id"].clone());
    assert_eq!(receive_peer(&f, &undo).await?, StatusCode::ACCEPTED);
    let (_, followers) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/users/{}/followers", f.user),
        None,
    )
    .await?;
    assert_eq!(followers["totalItems"], 0);
    let request2 = peer_activity(&f, "Follow", json!(local));
    assert_eq!(receive_peer(&f, &request2).await?, StatusCode::ACCEPTED);
    let reject = json!({"actor":f.remote,"activity_id":request2["id"],"accept":false});
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/follows/respond",
            Some(reject)
        )
        .await?
        .0,
        StatusCode::OK
    );
    let rejected=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence DESC LIMIT 1",&[&f.user]).await?;
    let rejection: Value = serde_json::from_str(rejected["payload"].as_str().unwrap())?;
    assert_eq!(rejection["type"], "Reject");
    assert_eq!(rejection["object"], request2);
    // Undo arriving before Follow must not resurrect a cancelled relationship.
    let future = peer_activity(&f, "Follow", json!(local));
    let cancel = peer_activity(&f, "Undo", future["id"].clone());
    assert_eq!(receive_peer(&f, &cancel).await?, StatusCode::ACCEPTED);
    assert_eq!(receive_peer(&f, &future).await?, StatusCode::ACCEPTED);
    assert_eq!(value(&mut f.db,"SELECT json_build_object('n',count(*))::text FROM apub_follows WHERE user_id=$1 AND direction='incoming'",&[&f.user]).await?["n"],0);
    assert_eq!(
        request(
            &f.app,
            "GET",
            None,
            &format!("/api/activitypub/notes/{private}"),
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    toasty::sql::statement("DELETE FROM users WHERE id=$1 OR id=$2")
        .bind(f.user.as_str())
        .bind(f.other.as_str())
        .exec(&mut f.db)
        .await?;
    Ok(())
}

#[tokio::test]
async fn protocol_like_undo_enforces_actor_ownership_audience_and_notification_isolation()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let post = protocol_post(&f, "public", true).await?;
    let note = format!("https://zoo.example.com/api/activitypub/notes/{post}");
    let (_, wire_note) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{post}"),
        None,
    )
    .await?;
    assert_eq!(wire_note["type"], "Note");
    assert_eq!(wire_note["likes"], format!("{note}/likes"));
    wire_note["published"]
        .as_str()
        .unwrap()
        .parse::<jiff::Timestamp>()?;
    let like = peer_activity(&f, "Like", json!(note));
    for _ in 0..2 {
        assert_eq!(receive_peer(&f, &like).await?, StatusCode::ACCEPTED);
    }
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    assert_eq!(
        feed.as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == post)
            .unwrap()["likes"],
        1
    );
    let (_, collection) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{post}/likes"),
        None,
    )
    .await?;
    assert_eq!(collection["type"], "Collection");
    assert_eq!(collection["totalItems"], 1);
    let (_, notifications) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(notifications["items"].as_array().unwrap().len(), 1);
    assert_eq!(notifications["items"][0]["kind"], "like");
    let notification = notifications["items"][0]["id"].clone();
    request(
        &f.app,
        "POST",
        Some(&f.other),
        "/api/activitypub/notifications/read",
        Some(json!({"id":notification})),
    )
    .await?;
    let (_, notifications) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(notifications["unread_count"], 1);
    let (_, others) = request(
        &f.app,
        "GET",
        Some(&f.other),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(others["items"], json!([]));
    let mut forged = like.clone();
    forged["actor"] = json!("https://other.example/actor");
    let bad = peer_activity(&f, "Undo", forged);
    assert_eq!(receive_peer(&f, &bad).await?, StatusCode::BAD_REQUEST);
    let undo = peer_activity(&f, "Undo", like["id"].clone());
    assert_eq!(receive_peer(&f, &undo).await?, StatusCode::ACCEPTED);
    assert_eq!(receive_peer(&f, &like).await?, StatusCode::ACCEPTED);
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_reactions WHERE post_id=$1",
            &[&post]
        )
        .await?["n"],
        0
    );
    let first_like = peer_activity(&f, "Like", json!(note));
    let replacement = peer_activity(&f, "Like", json!(note));
    assert_eq!(receive_peer(&f, &first_like).await?, StatusCode::ACCEPTED);
    assert_eq!(receive_peer(&f, &replacement).await?, StatusCode::ACCEPTED);
    let old_undo = peer_activity(&f, "Undo", first_like);
    assert_eq!(receive_peer(&f, &old_undo).await?, StatusCode::ACCEPTED);
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_reactions WHERE post_id=$1",
            &[&post]
        )
        .await?["n"],
        1,
        "old Undo removed the replacement Like"
    );
    let latest_undo = peer_activity(&f, "Undo", replacement);
    assert_eq!(receive_peer(&f, &latest_undo).await?, StatusCode::ACCEPTED);
    let future = peer_activity(&f, "Like", json!(note));
    let cancel = peer_activity(&f, "Undo", future.clone());
    assert_eq!(receive_peer(&f, &cancel).await?, StatusCode::ACCEPTED);
    assert_eq!(receive_peer(&f, &future).await?, StatusCode::ACCEPTED);
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_reactions WHERE post_id=$1",
            &[&post]
        )
        .await?["n"],
        0
    );
    for (visibility, apub) in [("public", false), ("followers", true)] {
        let private = protocol_post(&f, visibility, apub).await?;
        let unauthorized = peer_activity(
            &f,
            "Like",
            json!(format!(
                "https://zoo.example.com/api/activitypub/notes/{private}"
            )),
        );
        assert_eq!(
            receive_peer(&f, &unauthorized).await?,
            StatusCode::NOT_FOUND
        );
        if visibility == "followers" {
            assert_eq!(
                request(
                    &f.app,
                    "POST",
                    Some(&f.other),
                    "/api/activitypub/reactions",
                    Some(json!({"post_id":private}))
                )
                .await?
                .0,
                StatusCode::NOT_FOUND
            );
        }
    }
    let body = json!({"post_id":post});
    for _ in 0..2 {
        assert_eq!(
            request(
                &f.app,
                "POST",
                Some(&f.other),
                "/api/activitypub/reactions",
                Some(body.clone())
            )
            .await?
            .0,
            StatusCode::OK
        );
    }
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_reactions WHERE post_id=$1",
            &[&post]
        )
        .await?["n"],
        1
    );
    for _ in 0..2 {
        assert_eq!(
            request(
                &f.app,
                "DELETE",
                Some(&f.other),
                "/api/activitypub/reactions",
                Some(body.clone())
            )
            .await?
            .0,
            StatusCode::OK
        );
    }
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_reactions WHERE post_id=$1",
            &[&post]
        )
        .await?["n"],
        0
    );
    toasty::sql::statement("DELETE FROM users WHERE id=$1 OR id=$2")
        .bind(f.user.as_str())
        .bind(f.other.as_str())
        .exec(&mut f.db)
        .await?;
    Ok(())
}

#[tokio::test]
async fn protocol_outgoing_like_and_undo_use_stable_object_actor_and_private_recipient()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let follow_id = format!(
        "https://zoo.example.com/api/activitypub/activities/{}",
        uuid::Uuid::new_v4()
    );
    toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id) VALUES($1,$2,'outgoing',$3)").bind(f.user.as_str()).bind(f.remote.as_str()).bind(follow_id.as_str()).exec(&mut f.db).await?;
    let wrong = peer_activity(
        &f,
        "Accept",
        json!({"type":"Follow","id":follow_id,"actor":"https://impostor.example/actor","object":f.remote}),
    );
    assert_eq!(receive_peer(&f, &wrong).await?, StatusCode::BAD_REQUEST);
    let accepted = peer_activity(&f, "Accept", json!(follow_id));
    for _ in 0..2 {
        assert_eq!(receive_peer(&f, &accepted).await?, StatusCode::ACCEPTED);
    }
    let (_, notifications) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(notifications["items"].as_array().unwrap().len(), 1);
    assert_eq!(notifications["items"][0]["kind"], "follow_accepted");
    let post = format!("{}/notes/{}", f.remote, uuid::Uuid::new_v4());
    let note = json!({"type":"Note","id":post,"attributedTo":f.remote,"content":"<p>Private &amp; safe</p>","published":"2026-01-01T00:00:00Z","to":[format!("{}/followers",f.remote)]});
    let create = peer_activity(&f, "Create", note);
    assert_eq!(receive_peer(&f, &create).await?, StatusCode::ACCEPTED);
    let body = json!({"post_id":post});
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.other),
            "/api/activitypub/reactions",
            Some(body.clone())
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    for _ in 0..2 {
        assert_eq!(
            request(
                &f.app,
                "POST",
                Some(&f.user),
                "/api/activitypub/reactions",
                Some(body.clone())
            )
            .await?
            .0,
            StatusCode::OK
        );
    }
    let queued=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence LIMIT 1",&[&f.user]).await?;
    let like: Value = serde_json::from_str(queued["payload"].as_str().unwrap())?;
    assert_eq!(like["type"], "Like");
    assert_eq!(like["object"], post);
    assert_eq!(
        like["actor"],
        format!("https://zoo.example.com/api/activitypub/users/{}", f.user)
    );
    assert_eq!(like["to"], json!([f.remote]));
    assert!(!like.to_string().contains("activitystreams#Public"));
    // Retract remains available after access is lost, and only emits a single Undo.
    toasty::sql::statement("DELETE FROM apub_follows WHERE user_id=$1 AND direction='outgoing'")
        .bind(f.user.as_str())
        .exec(&mut f.db)
        .await?;
    for _ in 0..2 {
        assert_eq!(
            request(
                &f.app,
                "DELETE",
                Some(&f.user),
                "/api/activitypub/reactions",
                Some(body.clone())
            )
            .await?
            .0,
            StatusCode::OK
        );
    }
    let queued=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence DESC LIMIT 1",&[&f.user]).await?;
    let undo: Value = serde_json::from_str(queued["payload"].as_str().unwrap())?;
    assert_eq!(undo["type"], "Undo");
    assert_eq!(undo["object"], like);
    assert_eq!(undo["actor"], like["actor"]);
    assert_eq!(undo["to"], like["to"]);
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_deliveries WHERE user_id=$1",
            &[&f.user]
        )
        .await?["n"],
        2
    );
    toasty::sql::statement("DELETE FROM users WHERE id=$1 OR id=$2")
        .bind(f.user.as_str())
        .bind(f.other.as_str())
        .exec(&mut f.db)
        .await?;
    Ok(())
}

async fn follow_peer(f: &mut ProtocolFixture) -> anyhow::Result<()> {
    toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$3,true) ON CONFLICT(user_id,actor_id,direction) DO UPDATE SET accepted=true")
        .bind(f.user.as_str()).bind(f.remote.as_str()).bind(format!("https://zoo.example.com/activities/{}",uuid::Uuid::new_v4())).exec(&mut f.db).await?;
    Ok(())
}
async fn finish_protocol(f: &mut ProtocolFixture) -> anyhow::Result<()> {
    toasty::sql::statement("DELETE FROM workspace_emojis WHERE created_by=$1 OR created_by=$2")
        .bind(f.user.as_str())
        .bind(f.other.as_str())
        .exec(&mut f.db)
        .await?;
    toasty::sql::statement("DELETE FROM users WHERE id=$1 OR id=$2")
        .bind(f.user.as_str())
        .bind(f.other.as_str())
        .exec(&mut f.db)
        .await?;
    Ok(())
}
#[tokio::test]
async fn signed_qualified_reaction_accepts_exact_emoji_tag_without_an_id() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let post = protocol_post(&f, "public", true).await?;
    let reaction = ":blobcat@emoji.example:";
    let mut like = peer_activity(
        &f,
        "Like",
        json!(format!(
            "https://zoo.example.com/api/activitypub/notes/{post}"
        )),
    );
    like["_misskey_reaction"] = json!(reaction);
    like["tag"] =
        json!([{"type":"Emoji","name":reaction,"icon":{"url":"https://cdn.example/blobcat.png"}}]);
    assert_eq!(receive_peer(&f, &like).await?, StatusCode::ACCEPTED);
    let mut relayed = peer_activity(&f, "Like", like["object"].clone());
    relayed["_misskey_reaction"] = json!(reaction);
    relayed["tag"] = json!([{"type":"Emoji","name":":blobcat:","id":"https://emoji.example/emojis/blobcat",
        "icon":{"url":"https://cdn.example/blobcat.png"}}]);
    assert_eq!(receive_peer(&f, &relayed).await?, StatusCode::ACCEPTED);
    finish_protocol(&mut f).await
}

#[tokio::test]
async fn misskey_registry_keeps_both_image_ids_in_either_order() -> anyhow::Result<()> {
    use citadel_federation::activitypub::emoji;
    let mut db = init_db(&Config::from_env().database_url).await?;
    let mut tx = db.transaction().await?;
    let origin = reqwest::Url::parse("https://remote.example/notes/abc")?;
    for (name, local_first) in [("local_first", true), ("external_first", false)] {
        let local = emoji::misskey_image(&origin, name).unwrap();
        let external =
            emoji::tags(&json!({"type":"Emoji","name":name,"icon":{"url":local["url"]}}))
                .pop()
                .unwrap();
        let pair = if local_first {
            [local, external]
        } else {
            [external, local]
        };
        for image in &pair {
            emoji::remember(&mut tx, std::slice::from_ref(image)).await?;
        }
        let rows = test_db::query(
            &mut tx,
            "SELECT to_json(id)::text FROM apub_emoji_images WHERE id IN ($1,$2)",
            &[
                pair[0]["image_id"].as_str().unwrap(),
                pair[1]["image_id"].as_str().unwrap(),
            ],
        )
        .await?;
        assert_eq!(rows.len(), 2);
    }
    Ok(())
}

#[tokio::test]
async fn advertised_reaction_emoji_is_reusable_without_the_origin_counts_cache()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    follow_peer(&mut f).await?;
    let post = format!("{}/notes/advertised", f.remote);
    let create = peer_activity(
        &f,
        "Create",
        json!({
            "id":post,"type":"Note","attributedTo":f.remote,"content":"Reaction example",
            "published":"2026-01-01T00:00:00Z","to":["https://www.w3.org/ns/activitystreams#Public"]
        }),
    );
    assert_eq!(receive_peer(&f, &create).await?, StatusCode::ACCEPTED);

    // Simulate the observation already committed by a different Home worker.
    use citadel_federation::activitypub::{emoji, emoji_cache};
    let name = ":party@remote.example:";
    let mut descriptor = emoji::misskey_image(&reqwest::Url::parse(&post)?, "party").unwrap();
    descriptor["name"] = json!(name);
    let image_id = descriptor["image_id"].as_str().unwrap().to_owned();
    let emojis = json!([descriptor]);
    toasty::sql::statement(
        "INSERT INTO apub_post_reaction_emojis(post_id,emojis) VALUES($1,$2::jsonb)",
    )
    .bind(post.as_str())
    .bind(emojis.to_string())
    .exec(&mut f.db)
    .await?;
    let encoded = percent_encoding::utf8_percent_encode(&post, percent_encoding::NON_ALPHANUMERIC);
    let (_, options) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/activitypub/reaction-options?post_id={encoded}"),
        None,
    )
    .await?;
    assert!(
        options["emojis"]
            .as_array()
            .unwrap()
            .iter()
            .any(|emoji| emoji["name"] == name)
    );
    let proxied = value(
        &mut f.db,
        "SELECT to_json(url)::text FROM apub_emoji_images WHERE id=$1",
        &[&image_id],
    )
    .await?;
    assert_eq!(
        proxied,
        "misskey-local:https://remote.example/emoji/party.webp"
    );
    // Simulate the proxy hit when Home displayed the reaction before selection.
    let resolved = "https://cdn.remote.example/assets/party.png";
    emoji_cache::get(&format!("emoji:{image_id}"), None, || async {
        Ok(emoji_cache::Image {
            mime: "image/png".into(),
            bytes: vec![7],
            blurhash: None,
            resolved_url: Some(resolved.into()),
        })
    })
    .await?;
    let selection = json!({"post_id":post,"reaction":name,"emoji_id":image_id});
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reactions",
            Some(selection)
        )
        .await?
        .0,
        StatusCode::OK
    );
    let mut tx = f.db.transaction().await?;
    let delivered = crate::test_db::query(
        &mut tx,
        "SELECT payload FROM apub_deliveries WHERE user_id=$1 ORDER BY sequence DESC LIMIT 1",
        &[&f.user],
    )
    .await?;
    drop(tx);
    let expected_wire_name = format!(":zoo_remote_{image_id}:");
    assert_eq!(delivered[0]["_misskey_reaction"], expected_wire_name);
    assert_eq!(delivered[0]["tag"][0]["name"], expected_wire_name);
    assert_eq!(delivered[0]["tag"][0]["icon"]["url"], resolved);
    finish_protocol(&mut f).await
}

#[tokio::test]
async fn misskey_custom_reactions_preserve_tags_replace_with_undo_and_proxy_only_known_images()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    follow_peer(&mut f).await?;
    let post = format!("{}/notes/custom", f.remote);
    let tag = json!({"id":format!("{}/emojis/blobcat",f.remote),"type":"Emoji","name":":blobcat:","icon":{"type":"Image","url":"https://cdn.remote.example/blobcat.png"}});
    let note = json!({"id":post,"type":"Note","attributedTo":f.remote,"content":"<p>Hello <img src=\"https://cdn.remote.example/blobcat.png\" alt=\":blobcat:\"></p>","published":"2026-01-01T00:00:00Z","to":["https://www.w3.org/ns/activitystreams#Public"],"tag":[tag]});
    let create = peer_activity(&f, "Create", note);
    assert_eq!(receive_peer(&f, &create).await?, StatusCode::ACCEPTED);
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    let remote = feed
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == post)
        .unwrap();
    assert!(remote["content"].as_str().unwrap().contains(":blobcat:"));
    let emoji = remote["emojis"][0].clone();
    let remote_emoji = emoji.clone();
    assert_eq!(emoji["name"], ":blobcat:");
    assert_eq!(emoji["image_id"].as_str().unwrap().len(), 64);
    toasty::sql::statement("INSERT INTO apub_emoji_catalog(origin,software,emojis) VALUES('https://remote.example','misskey',$1::jsonb) ON CONFLICT(origin) DO UPDATE SET emojis=EXCLUDED.emojis,software='misskey',fetched_at=now()")
        .bind(json!([emoji]).to_string()).exec(&mut f.db).await?;
    let image_url = format!("/api/emoji-images/{}", uuid::Uuid::new_v4());
    toasty::sql::statement("INSERT INTO workspace_emojis(name,url,created_by,category,aliases) VALUES('blobcat',$1,$2,'cats','[\"cat_alias\"]'::jsonb)").bind(image_url.as_str()).bind(f.user.as_str()).exec(&mut f.db).await?;
    let encoded = percent_encoding::utf8_percent_encode(&post, percent_encoding::NON_ALPHANUMERIC);
    let (status, options) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/activitypub/reaction-options?post_id={encoded}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let emoji = options["emojis"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == ":blobcat:")
        .unwrap()
        .clone();
    assert_eq!(emoji["local"], true);
    assert_eq!(emoji["category"], "cats");
    assert_eq!(emoji["aliases"], json!(["cat_alias"]));
    assert_ne!(emoji["url"], tag["icon"]["url"]);
    assert_eq!(
        request(
            &f.app,
            "GET",
            Some(&f.other),
            &format!("/api/activitypub/reaction-options?post_id={encoded}"),
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    let body = json!({"post_id":post,"reaction":":blobcat:","emoji_id":emoji["image_id"]});
    for _ in 0..2 {
        assert_eq!(
            request(
                &f.app,
                "POST",
                Some(&f.user),
                "/api/activitypub/reactions",
                Some(body.clone())
            )
            .await?
            .0,
            StatusCode::OK
        );
    }
    let row=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence LIMIT 1",&[&f.user]).await?;
    let like: Value = serde_json::from_str(row["payload"].as_str().unwrap())?;
    assert_eq!(like["type"], "Like");
    assert_eq!(like["_misskey_reaction"], ":blobcat:");
    assert_eq!(like["content"], ":blobcat:");
    assert_eq!(like["tag"][0]["icon"]["url"], emoji["url"]);
    assert_eq!(like["object"], post);
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reactions",
            Some(json!({"post_id":post,"reaction":"👍"}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let mut tx = f.db.transaction().await?;
    let queued = crate::test_db::query(
        &mut tx,
        "SELECT payload FROM apub_deliveries WHERE user_id=$1 ORDER BY sequence",
        &[&f.user],
    )
    .await?;
    drop(tx);
    assert_eq!(queued.len(), 3);
    assert_eq!(queued[1]["type"], "Undo");
    assert_eq!(queued[1]["object"], like);
    assert_eq!(queued[2]["_misskey_reaction"], "👍");
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reactions",
            Some(json!({"post_id":post,"reaction":":blobcat:","emoji_id":"unknown"}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let local = protocol_post(&f, "public", true).await?;
    let mut incoming = peer_activity(
        &f,
        "Like",
        json!(format!(
            "https://zoo.example.com/api/activitypub/notes/{local}"
        )),
    );
    incoming["_misskey_reaction"] = json!(":blobcat:");
    incoming["content"] = json!(":blobcat:");
    incoming["tag"] = json!([tag]);
    assert_eq!(receive_peer(&f, &incoming).await?, StatusCode::ACCEPTED);
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    let local_row = feed
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == local)
        .unwrap();
    assert_eq!(local_row["reactions"][0]["reaction"], ":blobcat:");
    assert_eq!(
        local_row["reactions"][0]["emoji"]["image_id"],
        remote_emoji["image_id"]
    );
    // A received descriptor is reusable without being imported into the registry.
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reactions",
            Some(
                json!({"post_id":post,"reaction":":blobcat:","emoji_id":remote_emoji["image_id"]})
            )
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, received_options) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/activitypub/reaction-options?post_id={encoded}"),
        None,
    )
    .await?;
    assert!(
        received_options["emojis"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["image_id"] == remote_emoji["image_id"])
    );
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reactions",
            Some(
                json!({"post_id":local,"reaction":":blobcat:","emoji_id":remote_emoji["image_id"]})
            )
        )
        .await?
        .0,
        StatusCode::OK
    );
    let undo = peer_activity(&f, "Undo", incoming["id"].clone());
    assert_eq!(receive_peer(&f, &undo).await?, StatusCode::ACCEPTED);
    toasty::sql::statement("INSERT INTO apub_emoji_images(id,url) VALUES('private-test','https://127.0.0.1/secret') ON CONFLICT DO NOTHING").exec(&mut f.db).await?;
    assert_eq!(
        request(
            &f.app,
            "GET",
            None,
            "/api/activitypub/emoji-images/private-test",
            None
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &f.app,
            "GET",
            None,
            "/api/activitypub/emoji-images/unregistered?url=https://example.com",
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn explicit_kitchen_named_custom_image_wins_over_bundled_catalog() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    follow_peer(&mut f).await?;
    let post = format!("{}/notes/kitchen-name-collision", f.remote);
    let name = ":kitchen_1f431_1f600:";
    let selected_url = "https://cdn.remote.example/different-cat.png";
    let note = json!({
        "id":post, "type":"Note", "attributedTo":f.remote,
        "content":name, "published":"2026-01-01T00:00:00Z",
        "to":["https://www.w3.org/ns/activitystreams#Public"],
        "tag":[{"type":"Emoji", "name":name, "icon":{"type":"Image", "url":selected_url}}]
    });
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", note)).await?,
        StatusCode::ACCEPTED
    );
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    let received = feed
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == post)
        .unwrap();
    let image_id = received["emojis"][0]["image_id"].clone();
    for (selection, expected_status, expected_url) in [
        (
            json!({"post_id":post,"reaction":name,"emoji_id":image_id}),
            StatusCode::OK,
            selected_url,
        ),
        (
            json!({"post_id":post,"reaction":name,"emoji_id":"unknown"}),
            StatusCode::BAD_REQUEST,
            selected_url,
        ),
        (
            json!({"post_id":post,"reaction":name}),
            StatusCode::OK,
            "https://www.gstatic.com/android/keyboard/emojikitchen/20230301/u1f600/u1f600_u1f431.png",
        ),
        (
            json!({"post_id":post,"reaction":"kitchen:1f431_1f600"}),
            StatusCode::OK,
            "https://www.gstatic.com/android/keyboard/emojikitchen/20230301/u1f600/u1f600_u1f431.png",
        ),
    ] {
        let (status, _) = request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reactions",
            Some(selection),
        )
        .await?;
        assert_eq!(status, expected_status);
        let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
        let post = feed
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == post)
            .unwrap();
        let reaction = post["reactions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["selected"] == true)
            .unwrap();
        assert_eq!(reaction["emoji"]["url"], expected_url);
    }
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn reply_preserves_parent_recipient_and_audience_including_nonfollowed_author()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let parent = protocol_post(&f, "public", true).await?;
    let local_actor = format!("https://zoo.example.com/api/activitypub/users/{}", f.user);
    let remote_reply = format!("{}/notes/reply", f.remote);
    let note = json!({"id":remote_reply,"type":"Note","attributedTo":f.remote,"inReplyTo":format!("https://zoo.example.com/api/activitypub/notes/{parent}"),"content":"<p>Reply from an actor not followed</p>","published":"2026-01-01T00:00:00Z","to":["https://www.w3.org/ns/activitystreams#Public"],"cc":[local_actor]});
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", note)).await?,
        StatusCode::ACCEPTED
    );
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    assert!(
        feed.as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == remote_reply)
    );
    assert_eq!(
        feed.as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == parent)
            .unwrap()["replies"],
        1
    );
    let (_, other) = request(
        &f.app,
        "GET",
        Some(&f.other),
        "/api/home?timeline=social",
        None,
    )
    .await?;
    assert!(
        !other
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == remote_reply)
    );
    let(status,response)=request(&f.app,"POST",Some(&f.user),"/api/home",Some(json!({"content":"Reply back","visibility":"public","apub":true,"in_reply_to":remote_reply}))).await?;
    assert_eq!(status, StatusCode::CREATED);
    let reply = response["id"].as_str().unwrap();
    let (_, wire) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{reply}"),
        None,
    )
    .await?;
    assert_eq!(wire["inReplyTo"], remote_reply);
    assert!(wire["cc"].as_array().unwrap().contains(&json!(f.remote)));
    assert_eq!(wire["tag"][0]["href"], f.remote);
    let queued=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence LIMIT 1",&[&f.user]).await?;
    assert_eq!(queued["actor_id"], f.remote);
    request(
        &f.app,
        "PATCH",
        Some(&f.user),
        &format!("/api/home/{reply}"),
        Some(json!({"content":"Edited reply"})),
    )
    .await?;
    request(
        &f.app,
        "DELETE",
        Some(&f.user),
        &format!("/api/home/{reply}"),
        None,
    )
    .await?;
    let mut tx = f.db.transaction().await?;
    let deliveries = crate::test_db::query(
        &mut tx,
        "SELECT payload FROM apub_deliveries WHERE user_id=$1 ORDER BY sequence",
        &[&f.user],
    )
    .await?;
    drop(tx);
    assert_eq!(
        deliveries
            .iter()
            .map(|d| d["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["Create", "Update", "Delete"]
    );
    let private = protocol_post(&f, "followers", true).await?;
    assert_eq!(request(&f.app,"POST",Some(&f.user),"/api/home",Some(json!({"content":"Public leak","visibility":"public","apub":true,"in_reply_to":private}))).await?.0,StatusCode::BAD_REQUEST);
    let plain = protocol_post(&f, "public", false).await?;
    assert_eq!(request(&f.app,"POST",Some(&f.user),"/api/home",Some(json!({"content":"Federated local-only reply","visibility":"public","apub":true,"in_reply_to":plain}))).await?.0,StatusCode::BAD_REQUEST);
    let(status,other_reply)=request(&f.app,"POST",Some(&f.other),"/api/home",Some(json!({"content":"Local response","visibility":"unlisted","apub":false,"in_reply_to":plain}))).await?;
    assert_eq!(status, StatusCode::CREATED);
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    assert!(
        feed.as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == other_reply["id"])
    );
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn reposts_create_distinct_feed_entries_cursor_and_announces_but_never_private_objects()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let parent = protocol_post(&f, "public", false).await?;
    let body = json!({"post_id":parent});
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.other),
            "/api/activitypub/reposts",
            Some(body.clone())
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, feed) = request(&f.app, "GET", Some(&f.other), "/api/home", None).await?;
    let share = feed
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == parent)
        .unwrap();
    assert!(share["entry_id"].as_str().unwrap().starts_with("repost:"));
    assert!(share["reposted_by"].is_string());
    assert_eq!(share["reposted"], true);
    let (_, first) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/home?timeline=local&limit=1",
        None,
    )
    .await?;
    let cursor = percent_encoding::utf8_percent_encode(
        first[0]["entry_id"].as_str().unwrap(),
        percent_encoding::NON_ALPHANUMERIC,
    );
    let (_, second) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/home?timeline=local&limit=1&before={cursor}"),
        None,
    )
    .await?;
    assert_ne!(first[0]["entry_id"], second[0]["entry_id"]);
    for _ in 0..2 {
        assert_eq!(
            request(
                &f.app,
                "DELETE",
                Some(&f.other),
                "/api/activitypub/reposts",
                Some(body.clone())
            )
            .await?
            .0,
            StatusCode::OK
        );
    }
    let private = protocol_post(&f, "followers", true).await?;
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reposts",
            Some(json!({"post_id":private}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    follow_peer(&mut f).await?;
    let remote_post = format!("{}/notes/public-repost", f.remote);
    let create = peer_activity(
        &f,
        "Create",
        json!({"type":"Note","id":remote_post,"attributedTo":f.remote,"content":"<p>Public original</p>","published":"2026-01-01T00:00:00Z","to":["https://www.w3.org/ns/activitystreams#Public"]}),
    );
    assert_eq!(receive_peer(&f, &create).await?, StatusCode::ACCEPTED);
    let body = json!({"post_id":remote_post});
    for _ in 0..2 {
        assert_eq!(
            request(
                &f.app,
                "POST",
                Some(&f.user),
                "/api/activitypub/reposts",
                Some(body.clone())
            )
            .await?
            .0,
            StatusCode::OK
        );
    }
    let remote_author =
        percent_encoding::utf8_percent_encode(&f.remote, percent_encoding::NON_ALPHANUMERIC);
    let (_, remote_profile) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/home?timeline=social&author={remote_author}"),
        None,
    )
    .await?;
    let originals: Vec<_> = remote_profile
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p["id"] == remote_post)
        .collect();
    assert_eq!(
        originals.len(),
        1,
        "remote profile duplicated the locally reposted original"
    );
    assert_eq!(originals[0]["entry_id"], remote_post);
    assert!(
        remote_profile
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p.get("reposted_by").is_none())
    );
    let row=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence LIMIT 1",&[&f.user]).await?;
    let announce: Value = serde_json::from_str(row["payload"].as_str().unwrap())?;
    assert_eq!(announce["type"], "Announce");
    assert_eq!(announce["object"], remote_post);
    assert_eq!(
        announce["to"],
        json!(["https://www.w3.org/ns/activitystreams#Public"])
    );
    let (_, social) = request(
        &f.app,
        "GET",
        Some(&f.other),
        "/api/home?timeline=social",
        None,
    )
    .await?;
    assert!(
        social
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == remote_post && p["reposted_by"].is_string())
    );
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.other),
            "/api/activitypub/reactions",
            Some(json!({"post_id":remote_post}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &f.app,
            "DELETE",
            Some(&f.user),
            "/api/activitypub/reposts",
            Some(body)
        )
        .await?
        .0,
        StatusCode::OK
    );
    let row=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence DESC LIMIT 1",&[&f.user]).await?;
    let undo: Value = serde_json::from_str(row["payload"].as_str().unwrap())?;
    assert_eq!(undo["type"], "Undo");
    assert_eq!(undo["object"], announce);
    assert_eq!(undo["to"], announce["to"]);
    // The old public delivery remains visible, but a newer private origin cannot be redistributed.
    toasty::sql::statement("INSERT INTO apub_quote_originals(id,actor_id,content,published,updated_at,emojis,media) VALUES($1,$2,'Private origin','2026-01-01','2026-01-02','[]','[]')")
        .bind(remote_post.as_str()).bind(f.remote.as_str()).exec(&mut f.db).await?;
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reposts",
            Some(json!({"post_id":remote_post}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let real_author = format!("{}/canonical-author", f.remote);
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) SELECT $2,inbox,followers_url,user_name,display_name,$2,public_key FROM apub_actors WHERE id=$1")
        .bind(f.remote.as_str()).bind(real_author.as_str()).exec(&mut f.db).await?;
    toasty::sql::statement("UPDATE apub_quote_originals SET actor_id=$2 WHERE id=$1")
        .bind(remote_post.as_str())
        .bind(real_author.as_str())
        .exec(&mut f.db)
        .await?;
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reposts",
            Some(json!({"post_id":remote_post}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let last=value(&mut f.db,"SELECT row_to_json(d)::text FROM apub_deliveries d WHERE user_id=$1 ORDER BY sequence DESC LIMIT 1",&[&f.user]).await?;
    assert_eq!(last["id"], row["id"]);
    toasty::sql::statement("DELETE FROM apub_quote_originals WHERE id=$1")
        .bind(remote_post.as_str())
        .exec(&mut f.db)
        .await?;
    toasty::sql::statement("DELETE FROM apub_actors WHERE id=$1")
        .bind(real_author.as_str())
        .exec(&mut f.db)
        .await?;
    let own = protocol_post(&f, "public", true).await?;
    let mut incoming = peer_activity(
        &f,
        "Announce",
        json!(format!(
            "https://zoo.example.com/api/activitypub/notes/{own}"
        )),
    );
    incoming["to"] = json!(["https://www.w3.org/ns/activitystreams#Public"]);
    assert_eq!(receive_peer(&f, &incoming).await?, StatusCode::ACCEPTED);
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    assert_eq!(
        feed.as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == own)
            .unwrap()["reposts"],
        1
    );
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.other),
            "/api/activitypub/reposts",
            Some(json!({"post_id":own}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, author_posts) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/home?timeline=social&author={}", f.user),
        None,
    )
    .await?;
    let originals: Vec<_> = author_posts
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p["id"] == own)
        .collect();
    assert_eq!(
        originals.len(),
        1,
        "profile duplicated an original for local/remote reposters"
    );
    assert_eq!(originals[0]["entry_id"], own);
    assert!(
        author_posts
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p.get("reposted_by").is_none())
    );
    assert_eq!(
        request(
            &f.app,
            "DELETE",
            Some(&f.other),
            "/api/activitypub/reposts",
            Some(json!({"post_id":own}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let cancel = peer_activity(&f, "Undo", incoming["id"].clone());
    assert_eq!(receive_peer(&f, &cancel).await?, StatusCode::ACCEPTED);
    assert_eq!(receive_peer(&f, &incoming).await?, StatusCode::ACCEPTED);
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_reposts WHERE post_id=$1",
            &[&own]
        )
        .await?["n"],
        0
    );
    toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$3,true)").bind(f.other.as_str()).bind(f.remote.as_str()).bind(format!("https://zoo.example.com/follows/{}",uuid::Uuid::new_v4())).exec(&mut f.db).await?;
    assert_eq!(
        inbox(&f.app, &f.other, &incoming, &f.key, &f.key_id, false).await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_reposts WHERE post_id=$1",
            &[&own]
        )
        .await?["n"],
        0,
        "delivery to another inbox resurrected an undone Announce"
    );
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn remote_reply_notifications_include_content_only_for_recipient_until_deleted()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let parent = protocol_post(&f, "public", true).await?;
    let remote_reply = format!("{}/notes/notification-reply", f.remote);
    let note = json!({"id":remote_reply,"type":"Note","attributedTo":f.remote,"inReplyTo":format!("https://zoo.example.com/api/activitypub/notes/{parent}"),"content":"<p>Reply notification content</p>","published":"2026-01-01T00:00:00Z","to":["https://www.w3.org/ns/activitystreams#Public"]});
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", note)).await?,
        StatusCode::ACCEPTED
    );
    let (status, notices) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(notices["items"][0]["kind"], "reply");
    assert_eq!(notices["items"][0]["post_id"], remote_reply);
    let actual = notices["items"][0]["content"].clone();
    assert_eq!(actual, "Reply notification content\n");
    let (_, other) = request(
        &f.app,
        "GET",
        Some(&f.other),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert!(other["items"].as_array().unwrap().is_empty());
    toasty::sql::statement("UPDATE apub_remote_posts SET origin_verified=true,origin_narrowed_at=updated_at WHERE id=$1")
        .bind(remote_reply.as_str()).exec(&mut f.db).await?;
    let (_, hidden) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert!(hidden["items"][0]["content"].is_null());
    toasty::sql::statement("UPDATE apub_remote_posts SET origin_narrowed_at=NULL WHERE id=$1")
        .bind(remote_reply.as_str())
        .exec(&mut f.db)
        .await?;
    let (_, restored) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(restored["items"][0]["content"], actual);

    assert_eq!(
        receive_peer(
            &f,
            &peer_activity(&f, "Delete", json!({"id":remote_reply,"type":"Tombstone"}))
        )
        .await?,
        StatusCode::ACCEPTED
    );
    let (_, notices) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(notices["items"][0]["kind"], "reply");
    assert!(notices["items"][0]["content"].is_null());
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn same_origin_actor_cannot_reserve_another_actors_activity_or_deleted_note()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let parent = protocol_post(&f, "public", true).await?;
    let victim = format!("https://remote.example/users/{}", uuid::Uuid::new_v4());
    let key_id = format!("{victim}#key");
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'victim','Victim',$2,$3)").bind(victim.as_str()).bind(key_id.as_str()).bind(String::from_utf8(f.key.public_key_to_pem()?)?).exec(&mut f.db).await?;
    let activity_id = format!("{victim}/activities/create");
    let note_id = format!("{victim}/notes/real");
    let mut forged = peer_activity(&f, "Add", json!("ignored"));
    forged["id"] = json!(activity_id);
    assert_eq!(receive_peer(&f, &forged).await?, StatusCode::ACCEPTED);
    assert_eq!(
        receive_peer(
            &f,
            &peer_activity(&f, "Delete", json!({"id":note_id,"type":"Tombstone"}))
        )
        .await?,
        StatusCode::ACCEPTED
    );
    let note = json!({"id":note_id,"type":"Note","attributedTo":victim,"content":"<p>Real author</p>","published":"2026-01-01T00:00:00Z","inReplyTo":format!("https://zoo.example.com/api/activitypub/notes/{parent}"),"to":["https://www.w3.org/ns/activitystreams#Public"]});
    let activity = json!({"id":activity_id,"type":"Create","actor":victim,"object":note});
    assert_eq!(
        inbox(&f.app, &f.user, &activity, &f.key, &key_id, false).await?,
        StatusCode::ACCEPTED
    );
    let stored = value(
        &mut f.db,
        "SELECT row_to_json(p)::text FROM apub_remote_posts p WHERE id=$1",
        &[&note_id],
    )
    .await?;
    assert_eq!(stored["actor_id"], victim);
    assert!(stored["deleted_at"].is_null());
    let deletion = json!({"id":format!("{victim}/activities/delete"),"type":"Delete","actor":victim,"object":note_id});
    assert_eq!(
        inbox(&f.app, &f.user, &deletion, &f.key, &key_id, false).await?,
        StatusCode::ACCEPTED
    );
    let mut recreate = activity.clone();
    recreate["id"] = json!(format!("{victim}/activities/recreate"));
    assert_eq!(
        inbox(&f.app, &f.user, &recreate, &f.key, &key_id, false).await?,
        StatusCode::ACCEPTED
    );
    assert!(
        !value(
            &mut f.db,
            "SELECT row_to_json(p)::text FROM apub_remote_posts p WHERE id=$1",
            &[&note_id]
        )
        .await?["deleted_at"]
            .is_null()
    );
    let early = format!("{}/notes/early", f.remote);
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Delete", json!(early))).await?,
        StatusCode::ACCEPTED
    );
    let mut early_note = note;
    early_note["id"] = json!(early);
    early_note["attributedTo"] = json!(f.remote);
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", early_note)).await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(
        value(
            &mut f.db,
            "SELECT json_build_object('n',count(*))::text FROM apub_remote_posts WHERE id=$1",
            &[&early]
        )
        .await?["n"],
        0
    );
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn more_than_one_page_of_pending_follows_remains_actionable_after_mark_all_read()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) SELECT $1||'/pending/'||n,$1,$1,'pending','Pending',$1,$2 FROM generate_series(1,105) n").bind(f.remote.as_str()).bind(String::from_utf8(f.key.public_key_to_pem()?)?).exec(&mut f.db).await?;
    toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id) SELECT $1,$2||'/pending/'||n,'incoming',$2||'/follow/'||n FROM generate_series(1,105) n").bind(f.user.as_str()).bind(f.remote.as_str()).exec(&mut f.db).await?;
    toasty::sql::statement("INSERT INTO apub_notifications(id,user_id,actor_id,activity_id,kind) SELECT gen_random_uuid()::text,user_id,actor_id,activity_id,'follow_request' FROM apub_follows WHERE user_id=$1").bind(f.user.as_str()).exec(&mut f.db).await?;
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/notifications/read",
            Some(json!({}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, first) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(first["items"].as_array().unwrap().len(), 100);
    let cursor = first["next_cursor"].as_str().unwrap();
    let path = format!("/api/activitypub/notifications?before={cursor}");
    let (_, second) = request(&f.app, "GET", Some(&f.user), &path, None).await?;
    assert_eq!(second["items"].as_array().unwrap().len(), 5);
    assert!(second["next_cursor"].is_null());
    for item in second["items"].as_array().unwrap() {
        assert_eq!(item["pending"], true);
        assert!(
            !first["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["id"] == item["id"])
        );
    }
    let target = &second["items"][4];
    assert_eq!(request(&f.app,"POST",Some(&f.user),"/api/activitypub/follows/respond",Some(json!({"actor":target["actor_id"],"activity_id":target["activity_id"],"accept":true}))).await?.0,StatusCode::OK);
    let (_, other) = request(&f.app, "GET", Some(&f.other), &path, None).await?;
    assert!(other["items"].as_array().unwrap().is_empty());
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn timeline_sort_keys_preserve_microseconds_inside_a_single_millisecond() -> anyhow::Result<()>
{
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let older = protocol_post(&f, "public", false).await?;
    let newer = protocol_post(&f, "public", false).await?;
    for (id, time) in [
        (&older, "2026-01-01T00:00:00.000001Z"),
        (&newer, "2026-01-01T00:00:00.000002Z"),
    ] {
        toasty::sql::statement("UPDATE home_posts SET created_at=$2::timestamptz WHERE id=$1")
            .bind(id.as_str())
            .bind(time)
            .exec(&mut f.db)
            .await?;
    }
    let (status, posts) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(posts[0]["id"], newer);
    assert_eq!(posts[0]["sort_key"], "1767225600000002");
    assert_eq!(posts[1]["id"], older);
    assert_eq!(posts[1]["sort_key"], "1767225600000001");
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn apub_profile_is_independent_updates_followers_and_detail_respects_audience()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut cfg = Config::from_env();
    cfg.dev_auth_enabled = true;
    let mut db = init_db(&cfg.database_url).await?;
    let app = create_router(AppState::new(db.clone(), cfg.clone()));
    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    for id in [&alice, &bob] {
        toasty::sql::statement(
            "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'Chat name')",
        )
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    }
    let remote = format!("https://peer.example/users/{alice}");
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key,avatar,summary) VALUES($1,$1,$1,'peer','Peer',$1,'test',$2::jsonb,'Remote bio')")
        .bind(remote.as_str()).bind(json!({"image_id":"b".repeat(64),"url":"https://cdn.peer.example/avatar.png"}).to_string()).exec(&mut db).await?;
    toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,accepted,activity_id) VALUES($1,$2,'incoming',true,$3)").bind(alice.as_str()).bind(remote.as_str()).bind(uuid::Uuid::new_v4().to_string()).exec(&mut db).await?;
    toasty::sql::statement("INSERT INTO user_role(user_id,role_id) VALUES($1,'role_admin')")
        .bind(alice.as_str())
        .exec(&mut db)
        .await?;
    let pattern = "^(public|ltl)-[a-z]+$";
    assert_eq!(
        request(
            &app,
            "PUT",
            Some(&alice),
            "/api/home/settings",
            Some(json!({"ltl_channel_pattern":pattern}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            "PUT",
            Some(&alice),
            "/api/home/settings",
            Some(json!({"ltl_channel_pattern":"["}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    let setting = request(&app, "GET", Some(&alice), "/api/home/settings", None)
        .await?
        .1;
    assert_eq!(setting["ltl_channel_pattern"], pattern);
    let matches=value(&mut db,"SELECT json_build_object('yes',channel_matches_ltl('public-news',$1),'no',channel_matches_ltl('private-news',$1),'literal',channel_matches_ltl('public-news','public-%'),'invalid',channel_matches_ltl('public-news','['),'disabled',channel_matches_ltl('public-news',''))::text",&[pattern]).await?;
    assert_eq!(
        matches,
        json!({"yes":true,"no":false,"literal":false,"invalid":false,"disabled":false})
    );
    toasty::sql::statement("UPDATE activitypub_settings SET ltl_channel_pattern=''")
        .exec(&mut db)
        .await?;
    let path = "/api/activitypub/profile";
    assert_eq!(
        request(&app, "GET", Some(&alice), path, None).await?.1["display_name"],
        ""
    );
    let (status,profile) = request(&app,"PUT",Some(&alice),path,Some(json!({"display_name":"  Federation name  ","summary":"Bio <safe>\nnext line","user_id":bob}))).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(profile["federation_enabled"], true);
    assert_eq!(profile["display_name"], "Federation name");
    assert_eq!(
        request(&app, "GET", Some(&bob), path, None).await?.1["display_name"],
        ""
    );
    assert_eq!(
        value(
            &mut db,
            "SELECT json_build_object('name',display_name)::text FROM users WHERE id=$1",
            &[&alice]
        )
        .await?["name"],
        "Chat name"
    );
    let actor = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{alice}"),
        None,
    )
    .await?
    .1;
    assert_eq!(actor["name"], "Federation name");
    assert_eq!(actor["preferredUsername"], alice);
    assert_eq!(actor["summary"], "Bio &lt;safe&gt;<br>next line");
    assert!(actor["url"].as_str().unwrap().contains("/public/users/"));
    let public_profile = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/activitypub/users/{alice}"))
                .header("accept", "text/html,application/xhtml+xml,*/*;q=0.8")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(public_profile.status(), StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(
        public_profile.headers()["location"],
        actor["url"].as_str().unwrap()
    );
    assert_eq!(public_profile.headers()["vary"], "Accept");
    let (_, public_data) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{alice}/profile"),
        None,
    )
    .await?;
    assert!(public_data["account"]["avatar_url"].is_null());
    let avatar_url = "https://avater.zliusercontent.com/test-avatar.png";
    toasty::sql::statement("UPDATE users SET avatar_url=$2 WHERE id=$1")
        .bind(alice.as_str())
        .bind(avatar_url)
        .exec(&mut db)
        .await?;
    let (_, updated_profile) = request(
        &app,
        "GET",
        None,
        &format!("/api/activitypub/users/{alice}/profile"),
        None,
    )
    .await?;
    assert_eq!(updated_profile["account"]["avatar_url"], avatar_url);
    let (_, local_account) = request(
        &app,
        "GET",
        Some(&alice),
        &format!("/api/activitypub/accounts?actor={alice}"),
        None,
    )
    .await?;
    assert_eq!(local_account["avatar_url"], avatar_url);
    assert_eq!(public_data["account"]["display_name"], "Federation name");
    assert_eq!(public_data["account"]["summary"], "Bio <safe>\nnext line");
    let missing = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/activitypub/users/nonexistent-public-profile")
                .header("accept", "text/html")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let (_, webfinger) = request(
        &app,
        "GET",
        None,
        &format!("/.well-known/webfinger?resource=acct:{alice}@zoo.example.com"),
        None,
    )
    .await?;
    assert!(
        webfinger["links"]
            .as_array()
            .unwrap()
            .iter()
            .any(
                |link| link["rel"] == "http://webfinger.net/rel/profile-page"
                    && link["type"] == "text/html"
                    && link["href"] == actor["url"]
            )
    );
    assert_eq!(profile["summary"], "Bio <safe>\nnext line");
    let state = AppState::new(db.clone(), cfg.clone());
    while backend::activitypub::queue_next_actor_update(&state).await? {}
    let delivery = value(&mut db,"SELECT payload::jsonb::text FROM apub_deliveries WHERE user_id=$1 AND actor_id=$2 ORDER BY created_at DESC LIMIT 1",&[&alice,&remote]).await?;
    assert_eq!(delivery["type"], "Update");
    assert_eq!(delivery["object"]["name"], "Federation name");
    assert_eq!(delivery["object"]["icon"]["url"], avatar_url);
    assert_eq!(delivery["object"]["summary"], actor["summary"]);
    assert_eq!(delivery["object"]["id"], actor["id"]);
    assert_eq!(delivery["object"]["publicKey"], actor["publicKey"]);
    assert_eq!(
        delivery["to"][0],
        format!("{}/followers", actor["id"].as_str().unwrap())
    );
    let (_, post) = request(
        &app,
        "POST",
        Some(&alice),
        "/api/home",
        Some(json!({"content":"Profile test","apub":true,"visibility":"public"})),
    )
    .await?;
    let id = post["id"].as_str().unwrap();
    let detail = request(&app, "GET", Some(&bob), &format!("/api/home/{id}"), None).await?;
    assert_eq!(detail.0, StatusCode::OK);
    assert_eq!(detail.1["display_name"], "Federation name");
    assert_eq!(detail.1["avatar_url"], avatar_url);
    let own = request(
        &app,
        "GET",
        Some(&alice),
        &format!("/api/home?timeline=social&author={alice}"),
        None,
    )
    .await?
    .1;
    assert!(
        own.as_array()
            .unwrap()
            .iter()
            .all(|p| p["user_id"] == alice)
    );
    let (_, private) = request(
        &app,
        "POST",
        Some(&alice),
        "/api/home",
        Some(json!({"content":"private","apub":true,"visibility":"followers"})),
    )
    .await?;
    let private_id = private["id"].as_str().unwrap();
    assert_eq!(
        request(
            &app,
            "GET",
            Some(&bob),
            &format!("/api/home/{private_id}"),
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            "GET",
            Some(&alice),
            &format!("/api/home/{private_id}"),
            None
        )
        .await?
        .0,
        StatusCode::OK
    );
    // An expired signing-key cache must not turn a known profile read into a
    // network request (the fixture's remote server is deliberately unavailable).
    toasty::sql::statement("UPDATE apub_actors SET fetched_at=now()-interval '1 day' WHERE id=$1")
        .bind(remote.as_str())
        .exec(&mut db)
        .await?;
    let account = request(
        &app,
        "GET",
        Some(&alice),
        &format!(
            "/api/activitypub/accounts?actor={}",
            percent_encoding::utf8_percent_encode(&remote, percent_encoding::NON_ALPHANUMERIC)
        ),
        None,
    )
    .await?
    .1;
    assert_eq!(account["avatar"]["image_id"], "b".repeat(64));
    assert_eq!(account["summary"], "Remote bio");
    for body in [
        json!({"display_name":"a".repeat(101)}),
        json!({"display_name":"bad\nname"}),
        json!({"display_name":"ok","summary":"a".repeat(1001)}),
    ] {
        assert_eq!(
            request(&app, "PUT", Some(&alice), path, Some(body))
                .await?
                .0,
            StatusCode::BAD_REQUEST
        );
    }
    request(
        &app,
        "PUT",
        Some(&alice),
        path,
        Some(json!({"display_name":"","summary":""})),
    )
    .await?;
    assert_eq!(
        request(
            &app,
            "GET",
            None,
            &format!("/api/activitypub/users/{alice}"),
            None
        )
        .await?
        .1["name"],
        "Chat name"
    );
    cfg.dev_auth_enabled = false;
    let protected = create_router(AppState::new(db.clone(), cfg));
    assert_eq!(
        request(
            &protected,
            "PUT",
            None,
            path,
            Some(json!({"display_name":"intruder"}))
        )
        .await?
        .0,
        StatusCode::UNAUTHORIZED
    );
    toasty::sql::statement("DELETE FROM user_role WHERE user_id=$1")
        .bind(alice.as_str())
        .exec(&mut db)
        .await?;
    for id in [&alice, &bob] {
        toasty::sql::statement("DELETE FROM home_posts WHERE user_id=$1")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("DELETE FROM users WHERE id=$1")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    toasty::sql::statement("DELETE FROM apub_actors WHERE id=$1")
        .bind(remote.as_str())
        .exec(&mut db)
        .await?;
    Ok(())
}

#[tokio::test]
async fn misskey_mfm_sources_survive_create_update_and_local_note_export() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    follow_peer(&mut f).await?;
    let id = format!("{}/notes/mfm", f.remote);
    let mfm = "**太字** $[ruby 漢字 かんじ] :blobcat:\n`literal`";
    let mut note = json!({"id":id,"type":"Note","attributedTo":f.remote,"content":"<p>HTML fallback</p>","source":{"mediaType":"text/x.misskeymarkdown","content":mfm},"published":"2026-01-01T00:00:00Z","to":["https://www.w3.org/ns/activitystreams#Public"]});
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", note.clone())).await?,
        StatusCode::ACCEPTED
    );
    let path = format!(
        "/api/home/{}",
        percent_encoding::utf8_percent_encode(&id, percent_encoding::NON_ALPHANUMERIC)
    );
    assert_eq!(
        request(&f.app, "GET", Some(&f.user), &path, None).await?.1["content"],
        mfm
    );
    note.as_object_mut().unwrap().remove("source");
    note["_misskey_content"] = json!("~~更新~~ $[fg.color=ff0000 赤]");
    note["updated"] = json!("2026-01-02T00:00:00Z");
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Update", note.clone())).await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(
        request(&f.app, "GET", Some(&f.user), &path, None).await?.1["content"],
        note["_misskey_content"]
    );
    let (_, local) = request(
        &f.app,
        "POST",
        Some(&f.user),
        "/api/home",
        Some(json!({"content":mfm,"apub":true,"visibility":"public"})),
    )
    .await?;
    let (_, export) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{}", local["id"].as_str().unwrap()),
        None,
    )
    .await?;
    assert_eq!(export["source"]["mediaType"], "text/x.misskeymarkdown");
    assert_eq!(export["source"]["content"], mfm);
    assert_eq!(export["_misskey_content"], mfm);
    assert!(export["content"].as_str().unwrap().contains("<br>"));
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn anonymous_profile_only_lists_public_federated_posts_with_stable_pagination()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let cfg = Config::from_env();
    let mut db = init_db(&cfg.database_url).await?;
    let app = create_router(AppState::new(db.clone(), cfg));
    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    for id in [&alice, &bob] {
        toasty::sql::statement(
            "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'Public profile')",
        )
        .bind(id.as_str())
        .exec(&mut db)
        .await?;
    }
    // Equal timestamps exercise the ID tie breaker across the page boundary.
    for i in 0..21 {
        toasty::sql::statement("INSERT INTO home_posts(id,user_id,content,apub,visibility,created_at) VALUES($1,$2,$3,true,'public','2026-11-02T12:34:56Z')")
            .bind(format!("{alice}-{i:02}" )).bind(alice.as_str()).bind(format!("visible-public-{i:02}")).exec(&mut db).await?;
    }
    for (name, author, apub, visibility, deleted) in [
        ("unlisted", &alice, "true", "unlisted", "false"),
        ("followers", &alice, "true", "followers", "false"),
        ("nonfederated", &alice, "false", "public", "false"),
        ("deleted", &alice, "true", "public", "true"),
        ("otherauthor", &bob, "true", "public", "false"),
    ] {
        toasty::sql::statement("INSERT INTO home_posts(id,user_id,content,apub,visibility,deleted_at) VALUES($1,$2,$3,$4::boolean,$5,CASE WHEN $6::boolean THEN now() END)")
            .bind(format!("{alice}-{name}")).bind(author.as_str()).bind(format!("hidden-{name}")).bind(apub).bind(visibility).bind(deleted).exec(&mut db).await?;
    }
    let profile_path = format!("/api/activitypub/users/{alice}/profile");
    let (status, data) = request(&app, "GET", None, &profile_path, None).await?;
    assert_eq!(status, StatusCode::OK);
    let posts = data["posts"].as_array().unwrap();
    assert_eq!(posts.len(), 20);
    assert_eq!(posts[0]["content"], "visible-public-20");
    assert_eq!(posts[19]["content"], "visible-public-01");
    assert!(!data.to_string().contains("hidden-"));
    let cursor = format!("{alice}-01");
    assert_eq!(data["next_cursor"], cursor);
    let encoded =
        percent_encoding::utf8_percent_encode(&cursor, percent_encoding::NON_ALPHANUMERIC);
    let (_, older) = request(
        &app,
        "GET",
        None,
        &format!("{profile_path}?before={encoded}"),
        None,
    )
    .await?;
    let posts = older["posts"].as_array().unwrap();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0]["content"], "visible-public-00");
    assert!(older["next_cursor"].is_null());
    let (_, invalid_cursor) = request(
        &app,
        "GET",
        None,
        &format!("{profile_path}?before={alice}-followers"),
        None,
    )
    .await?;
    assert!(invalid_cursor["posts"].as_array().unwrap().is_empty());
    let (status, _) = request(
        &app,
        "GET",
        None,
        "/api/activitypub/users/nonexistent-public-profile/profile",
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    Ok(())
}

#[tokio::test]
async fn outbound_notes_include_misskey_emoji_tags_for_names_and_aliases() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let image = format!("/api/emoji-images/{}", uuid::Uuid::new_v4());
    toasty::sql::statement("INSERT INTO workspace_emojis(name,url,created_by,category,aliases) VALUES('zoo_wave',$1,$2,'Greetings','[\"zoo_hello\"]'::jsonb)").bind(image.as_str()).bind(f.user.as_str()).exec(&mut f.db).await?;
    let id = protocol_post(&f, "public", true).await?;
    toasty::sql::statement(
        "UPDATE home_posts SET content='Hello :zoo_wave: :zoo_hello:' WHERE id=$1",
    )
    .bind(id.as_str())
    .exec(&mut f.db)
    .await?;
    let (status, note) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{id}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(note["source"]["mediaType"], "text/x.misskeymarkdown");
    for name in [":zoo_wave:", ":zoo_hello:"] {
        let tag = note["tag"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tag| tag["name"] == name)
            .unwrap();
        assert_eq!(tag["type"], "Emoji");
        assert_eq!(tag["icon"]["type"], "Image");
        assert_eq!(
            tag["icon"]["url"],
            format!("https://zoo.example.com{image}")
        );
    }
    finish_protocol(&mut f).await
}

#[tokio::test]
async fn channel_linked_posts_share_local_and_remote_reactions() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let channel = uuid::Uuid::new_v4().to_string();
    let (status, _) = request(
        &f.app,
        "POST",
        Some(&f.user),
        "/api/channels",
        Some(json!({"id":channel,"channel_name":format!("shared-{}",channel),"is_private":false})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let (status,post) = request(&f.app,"POST",Some(&f.user),"/api/home",Some(json!({"content":"shared reactions","apub":true,"visibility":"public","channel_id":channel}))).await?;
    assert_eq!(status, StatusCode::CREATED);
    let id = post["id"].as_str().unwrap();
    let native = format!("/api/messages/{id}/reactions");
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            &native,
            Some(json!({"emoji":"👍"}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    for reaction in ["🎉", "👍", "👍"] {
        assert_eq!(
            request(
                &f.app,
                "POST",
                Some(&f.user),
                "/api/activitypub/reactions",
                Some(json!({"post_id":id,"reaction":reaction}))
            )
            .await?
            .0,
            StatusCode::OK
        );
    }
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.other),
            &native,
            Some(json!({"emoji":"👍"}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, home) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/home/{id}"),
        None,
    )
    .await?;
    assert_eq!(home["likes"], 3);
    let groups = home["reactions"].as_array().unwrap();
    assert_eq!(
        groups.iter().find(|r| r["reaction"] == "👍").unwrap()["count"],
        2
    );
    assert!(groups.iter().all(|r| r["selected"] == true));
    assert_eq!(
        request(
            &f.app,
            "DELETE",
            Some(&f.user),
            "/api/activitypub/reactions",
            Some(json!({"post_id":id,"reaction":"👍"}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let count=value(&mut f.db,"SELECT json_build_object('count',count(*))::text FROM message_reactions WHERE message_id=$1",&[id]).await?;
    assert_eq!(count["count"], 2);
    let object = format!("https://zoo.example.com/api/activitypub/notes/{id}");
    let mut incoming = peer_activity(&f, "Like", json!(object));
    incoming["_misskey_reaction"] = json!("👍");
    assert_eq!(receive_peer(&f, &incoming).await?, StatusCode::ACCEPTED);
    let (status, remote) = request(
        &f.app,
        "GET",
        Some(&f.other),
        &format!("/api/channels/{channel}/federated-reactions"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(remote.as_array().unwrap().len(), 1);
    assert_eq!(remote[0]["message_id"], id);
    assert_eq!(remote[0]["emoji"], "👍");
    assert_eq!(remote[0]["user_id"], f.remote);
    let (_, home) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/home/{id}"),
        None,
    )
    .await?;
    assert_eq!(home["likes"], 3);
    assert_eq!(
        home["reactions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["reaction"] == "👍")
            .unwrap()["count"],
        2
    );
    let (_, likes) = request(
        &f.app,
        "GET",
        None,
        &format!("/api/activitypub/notes/{id}/likes"),
        None,
    )
    .await?;
    assert_eq!(likes["totalItems"], 3);
    let (_, options) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/activitypub/reaction-options?post_id={id}"),
        None,
    )
    .await?;
    assert!(
        options["emojis"]
            .as_array()
            .unwrap()
            .iter()
            .all(Value::is_object)
    );
    let undo = peer_activity(&f, "Undo", incoming);
    assert_eq!(receive_peer(&f, &undo).await?, StatusCode::ACCEPTED);
    assert_eq!(
        request(
            &f.app,
            "GET",
            Some(&f.user),
            &format!("/api/channels/{channel}/federated-reactions"),
            None
        )
        .await?
        .1,
        json!([])
    );
    let mut custom = peer_activity(&f, "Like", json!(object));
    custom["_misskey_reaction"] = json!(":remote_cat:");
    custom["tag"] = json!([{"type":"Emoji","name":":remote_cat:","icon":{"url":"https://cdn.remote.example/cat.png"}}]);
    assert_eq!(receive_peer(&f, &custom).await?, StatusCode::ACCEPTED);
    let (_, overlay) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/channels/{channel}/federated-reactions"),
        None,
    )
    .await?;
    assert!(overlay[0]["emoji"].as_str().unwrap().starts_with("apub:"));
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    let linked = feed
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == id)
        .unwrap();
    let foreign = linked["reactions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["reaction"] == ":remote_cat:")
        .unwrap();
    toasty::sql::statement("UPDATE apub_actors SET blocked=true WHERE id=$1")
        .bind(f.remote.as_str())
        .exec(&mut f.db)
        .await?;
    assert_eq!(
        request(
            &f.app,
            "GET",
            Some(&f.user),
            &format!("/api/channels/{channel}/federated-reactions"),
            None
        )
        .await?
        .1,
        json!([])
    );
    toasty::sql::statement("UPDATE apub_actors SET blocked=false WHERE id=$1")
        .bind(f.remote.as_str())
        .exec(&mut f.db)
        .await?;
    let selection =
        json!({"post_id":id,"reaction":":remote_cat:","emoji_id":foreign["emoji"]["image_id"]});
    let route = "/api/activitypub/reactions";
    let (_, options) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/activitypub/reaction-options?post_id={id}"),
        None,
    )
    .await?;
    assert!(
        options["emojis"]
            .as_array()
            .unwrap()
            .iter()
            .all(Value::is_object)
    );
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            route,
            Some(selection.clone())
        )
        .await?
        .0,
        StatusCode::OK
    );
    let undo = peer_activity(&f, "Undo", custom);
    assert_eq!(receive_peer(&f, &undo).await?, StatusCode::ACCEPTED);
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.other),
            route,
            Some(selection.clone())
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    let group = feed
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == id)
        .unwrap()["reactions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["reaction"] == ":remote_cat:")
        .unwrap();
    assert_eq!(group["count"], 2);
    assert_eq!(group["selected"], true);
    assert_eq!(
        request(
            &f.app,
            "DELETE",
            Some(&f.user),
            route,
            Some(selection.clone())
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    let group = feed
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == id)
        .unwrap()["reactions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["reaction"] == ":remote_cat:")
        .unwrap();
    assert_eq!(group["count"], 1);
    assert_eq!(group["selected"], false);

    let suffix = uuid::Uuid::new_v4().simple();
    let name = format!("registered_cat_{suffix}");
    let alias = format!("cat_alias_{suffix}");
    toasty::sql::statement(
        "INSERT INTO workspace_emojis(name,url,created_by,aliases) VALUES($1,$2,$3,$4::jsonb)",
    )
    .bind(name.as_str())
    .bind("https://cdn.remote.example/cat.png")
    .bind(f.user.as_str())
    .bind(json!([alias]).to_string())
    .exec(&mut f.db)
    .await?;
    let registered =
        json!({"post_id":id,"reaction":format!(":{name}:"),"emoji_id":selection["emoji_id"]});
    assert_eq!(
        request(&f.app, "DELETE", Some(&f.other), route, Some(registered))
            .await?
            .0,
        StatusCode::OK
    );
    let owner = value(&mut f.db, "SELECT to_json(count(*))::text FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji LIKE 'apub:%'", &[id, &f.other]).await?;
    assert_eq!(owner, 0);

    let alias_selection =
        json!({"post_id":id,"reaction":format!(":{alias}:"),"emoji_id":selection["emoji_id"]});
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            route,
            Some(alias_selection.clone())
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &f.app,
            "DELETE",
            Some(&f.user),
            route,
            Some(alias_selection)
        )
        .await?
        .0,
        StatusCode::OK
    );
    let canonical_count = value(&mut f.db, "SELECT to_json(count(*))::text FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3", &[id,&f.user,&format!(":{name}:")]).await?;
    assert_eq!(canonical_count, 0);

    let mut custom = peer_activity(&f, "Like", json!(object));
    custom["_misskey_reaction"] = json!(":remote_cat:");
    custom["tag"] = json!([{"type":"Emoji","name":":remote_cat:","icon":{"url":"https://cdn.remote.example/cat.png"}}]);
    assert_eq!(receive_peer(&f, &custom).await?, StatusCode::ACCEPTED);
    let canonical_code = format!(":{name}:");
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            route,
            Some(selection.clone())
        )
        .await?
        .0,
        StatusCode::OK
    );
    let count_for_canonical = "SELECT to_json(count(*))::text FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3";
    assert_eq!(
        value(
            &mut f.db,
            count_for_canonical,
            &[id, &f.user, &canonical_code]
        )
        .await?,
        1
    );
    let undo = peer_activity(&f, "Undo", custom);
    assert_eq!(receive_peer(&f, &undo).await?, StatusCode::ACCEPTED);
    assert_eq!(
        request(
            &f.app,
            "DELETE",
            Some(&f.user),
            route,
            Some(selection.clone())
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        value(
            &mut f.db,
            count_for_canonical,
            &[id, &f.user, &canonical_code]
        )
        .await?,
        0
    );

    let variant = format!("variant_cat_{suffix}");
    toasty::sql::statement("INSERT INTO workspace_emojis(name,url,created_by) VALUES($1,$2,$3)")
        .bind(variant.as_str())
        .bind("https://cdn.remote.example/cat.png")
        .bind(f.user.as_str())
        .exec(&mut f.db)
        .await?;
    let variant_code = format!(":{variant}:");
    let variant_selection =
        json!({"post_id":id,"reaction":variant_code,"emoji_id":selection["emoji_id"]});
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            route,
            Some(variant_selection)
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, home) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/home/{id}"),
        None,
    )
    .await?;
    assert!(
        home["reactions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["reaction"] == canonical_code && r["selected"] == true)
    );
    let canonical_selection =
        json!({"post_id":id,"reaction":canonical_code,"emoji_id":selection["emoji_id"]});
    assert_eq!(
        request(
            &f.app,
            "DELETE",
            Some(&f.user),
            route,
            Some(canonical_selection)
        )
        .await?
        .0,
        StatusCode::OK
    );
    let variant_count = value(&mut f.db, "SELECT to_json(count(*))::text FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3",
        &[id, &f.user, &variant_code]).await?;
    assert_eq!(variant_count, 0);
    let mut unavailable = selection;
    unavailable["emoji_id"] = json!("f".repeat(64));
    assert_eq!(
        request(&f.app, "POST", Some(&f.user), route, Some(unavailable))
            .await?
            .0,
        StatusCode::BAD_REQUEST
    );

    assert!(
        overlay[0]["emoji"]
            .as_str()
            .unwrap()
            .ends_with(":remote_cat:")
    );
    toasty::sql::statement("UPDATE users SET guest_kind='multi' WHERE id=$1")
        .bind(f.other.as_str())
        .exec(&mut f.db)
        .await?;
    assert_eq!(
        request(
            &f.app,
            "GET",
            Some(&f.other),
            &format!("/api/channels/{channel}/federated-reactions"),
            None
        )
        .await?
        .0,
        StatusCode::NOT_FOUND
    );
    toasty::sql::statement("UPDATE users SET guest_kind='none' WHERE id=$1")
        .bind(f.other.as_str())
        .exec(&mut f.db)
        .await?;
    // Legacy Home writes during a rolling deployment mirror into the native table.
    let activity = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO apub_reactions(post_id,actor_id,user_id,activity_id,activity_json,reaction) VALUES($1,$2,$3,$4,'{}','😊')").bind(id).bind(format!("local:{}",f.user)).bind(f.user.as_str()).bind(activity.as_str()).exec(&mut f.db).await?;
    let (_, home) = request(
        &f.app,
        "GET",
        Some(&f.user),
        &format!("/api/home/{id}"),
        None,
    )
    .await?;
    assert_eq!(
        home["likes"], 3,
        "Legacy and native copies must not be counted twice"
    );
    toasty::sql::statement("DELETE FROM apub_reactions WHERE activity_id=$1")
        .bind(activity)
        .exec(&mut f.db)
        .await?;
    // Both entry points obey the channel's archive restriction.
    toasty::sql::statement("UPDATE channels SET archive_at=CURRENT_TIMESTAMP WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut f.db)
        .await?;
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/reactions",
            Some(json!({"post_id":id,"reaction":"😊"}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    toasty::sql::statement("DELETE FROM messages WHERE channel_id=$1")
        .bind(channel.as_str())
        .exec(&mut f.db)
        .await?;
    toasty::sql::statement("DELETE FROM home_posts WHERE channel_id=$1")
        .bind(channel.as_str())
        .exec(&mut f.db)
        .await?;
    toasty::sql::statement("DELETE FROM channel_user WHERE channel_id=$1")
        .bind(channel.as_str())
        .exec(&mut f.db)
        .await?;
    toasty::sql::statement("DELETE FROM channels WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut f.db)
        .await?;
    finish_protocol(&mut f).await
}

#[tokio::test]
async fn notification_batch_reads_only_selected_owned_ids_and_preserves_cursor_order()
-> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    let one = uuid::Uuid::new_v4().to_string();
    let two = uuid::Uuid::new_v4().to_string();
    let foreign = uuid::Uuid::new_v4().to_string();
    for (id, user) in [(&one, &f.user), (&two, &f.user), (&foreign, &f.other)] {
        toasty::sql::statement("INSERT INTO apub_notifications(id,user_id,actor_id,activity_id,kind) VALUES($1,$2,$3,$1,'like')")
            .bind(id.as_str()).bind(user.as_str()).bind(f.remote.as_str()).exec(&mut f.db).await?;
    }
    let (_, before) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/notifications/read",
            Some(json!({"ids":[one,foreign]}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/notifications/read",
            Some(json!({"ids":[]}))
        )
        .await?
        .0,
        StatusCode::OK
    );
    let (_, after) = request(
        &f.app,
        "GET",
        Some(&f.user),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(
        before["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| &v["id"])
            .collect::<Vec<_>>(),
        after["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| &v["id"])
            .collect::<Vec<_>>()
    );
    assert_eq!(after["unread_count"], 1);
    assert_eq!(
        after["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["id"] == one)
            .unwrap()["is_read"],
        true
    );
    assert_eq!(
        after["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["id"] == two)
            .unwrap()["is_read"],
        false
    );
    let (_, other) = request(
        &f.app,
        "GET",
        Some(&f.other),
        "/api/activitypub/notifications",
        None,
    )
    .await?;
    assert_eq!(other["items"][0]["is_read"], false);
    assert_eq!(
        request(
            &f.app,
            "POST",
            Some(&f.user),
            "/api/activitypub/notifications/read",
            Some(json!({"id":one,"ids":[two]}))
        )
        .await?
        .0,
        StatusCode::BAD_REQUEST
    );
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn avatar_changes_queue_current_actor_for_accepted_followers_atomically() -> anyhow::Result<()>
{
    let _serial = PROTOCOL_SERIAL.lock().await;
    let cfg = Config::from_env();
    let mut db = init_db(&cfg.database_url).await?;
    let state = AppState::new(db.clone(), cfg);
    let user = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'Chat name')",
    )
    .bind(user.as_str())
    .exec(&mut db)
    .await?;
    let mut recipients = Vec::new();
    for (kind, direction, accepted, blocked) in [
        ("accepted", "incoming", true, false),
        ("second", "incoming", true, false),
        ("pending", "incoming", false, false),
        ("outgoing", "outgoing", true, false),
        ("blocked", "incoming", true, true),
    ] {
        let remote = format!("https://peer.example/{kind}/{user}");
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key,blocked) VALUES($1,$1,$1,$1,$1,$1,'test',$2)")
            .bind(remote.as_str()).bind(blocked).exec(&mut db).await?;
        toasty::sql::statement(
            "INSERT INTO apub_follows(user_id,actor_id,direction,accepted,activity_id) VALUES($1,$2,$3,$4,$2)",
        )
        .bind(user.as_str())
        .bind(remote.as_str())
        .bind(direction)
        .bind(accepted)
        .exec(&mut db)
        .await?;
        if accepted && direction == "incoming" && !blocked {
            recipients.push(remote);
        }
    }
    let first = "https://avater.zliusercontent.com/avatars/first.png";
    let latest = "https://avater.zliusercontent.com/avatars/latest.png";
    // Rolled-back avatar changes also roll back their durable update intent.
    let mut tx = db.transaction().await?;
    toasty::sql::statement("UPDATE users SET avatar_url=$2 WHERE id=$1")
        .bind(user.as_str())
        .bind(first)
        .exec(&mut tx)
        .await?;
    tx.rollback().await?;
    assert_eq!(value(&mut db,"SELECT json_build_object('count',count(*))::text FROM apub_actor_updates WHERE user_id=$1",&[&user]).await?["count"],0);
    for url in [first, latest] {
        toasty::sql::statement("UPDATE users SET avatar_url=$2 WHERE id=$1")
            .bind(user.as_str())
            .bind(url)
            .exec(&mut db)
            .await?;
    }
    assert_eq!(value(&mut db,"SELECT json_build_object('count',count(*))::text FROM apub_actor_updates WHERE user_id=$1",&[&user]).await?["count"],1);
    // The same pending row also coalesces a concurrent name/bio change.
    toasty::sql::statement("INSERT INTO apub_profiles(user_id,display_name,summary) VALUES($1,'Federation name','Current bio')").bind(user.as_str()).exec(&mut db).await?;
    while backend::activitypub::queue_next_actor_update(&state).await? {}
    let deliveries = toasty::sql::query(
        "SELECT actor_id,payload FROM apub_deliveries WHERE user_id=$1 ORDER BY sequence",
    )
    .bind(user.as_str())
    .exec(&mut db)
    .await?;
    assert_eq!(deliveries.len(), 2);
    let mut activity_id = None;
    for row in deliveries {
        let toasty::stmt::Value::Record(row) = row else {
            panic!("expected record")
        };
        let toasty::stmt::Value::String(actor) = &row.fields[0] else {
            panic!("expected actor")
        };
        assert!(recipients.contains(actor));
        let toasty::stmt::Value::String(payload) = &row.fields[1] else {
            panic!("expected payload")
        };
        let payload: Value = serde_json::from_str(payload)?;
        assert_eq!(payload["type"], "Update");
        assert_eq!(payload["object"]["type"], "Person");
        assert_eq!(payload["object"]["name"], "Federation name");
        assert_eq!(payload["object"]["summary"], "Current bio");
        assert_eq!(
            payload["object"]["icon"],
            json!({"type":"Image","url":latest})
        );
        assert_eq!(payload["actor"], payload["object"]["id"]);
        assert_eq!(
            payload["to"],
            json!([format!("{}/followers", payload["actor"].as_str().unwrap())])
        );
        if let Some(id) = &activity_id {
            assert_eq!(&payload["id"], id);
        }
        activity_id = Some(payload["id"].clone());
    }
    // The same URL produces no second Update. Removal explicitly clears the remote icon.
    toasty::sql::statement("UPDATE users SET avatar_url=$2 WHERE id=$1")
        .bind(user.as_str())
        .bind(latest)
        .exec(&mut db)
        .await?;
    assert_eq!(value(&mut db,"SELECT json_build_object('count',count(*))::text FROM apub_actor_updates WHERE user_id=$1",&[&user]).await?["count"],0);
    toasty::sql::statement("UPDATE users SET avatar_url=NULL WHERE id=$1")
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    while backend::activitypub::queue_next_actor_update(&state).await? {}
    let removal = value(&mut db,"SELECT payload::jsonb::text FROM apub_deliveries WHERE user_id=$1 ORDER BY sequence DESC LIMIT 1",&[&user]).await?;
    assert!(removal["object"].get("icon").unwrap().is_null());
    toasty::sql::statement("UPDATE users SET avatar_url=$2 WHERE id=$1")
        .bind(user.as_str())
        .bind(first)
        .exec(&mut db)
        .await?;
    let (left, right) = tokio::join!(
        backend::activitypub::queue_next_actor_update(&state),
        backend::activitypub::queue_next_actor_update(&state)
    );
    left?;
    right?;
    assert_eq!(value(&mut db,"SELECT json_build_object('count',count(*))::text FROM apub_deliveries WHERE user_id=$1",&[&user]).await?["count"],6);
    toasty::sql::statement("UPDATE users SET avatar_url=NULL WHERE id=$1")
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    while backend::activitypub::queue_next_actor_update(&state).await? {}
    let actor = request(
        &create_router(state),
        "GET",
        None,
        &format!("/api/activitypub/users/{user}"),
        None,
    )
    .await?
    .1;
    assert!(actor.get("icon").unwrap().is_null());
    toasty::sql::statement("DELETE FROM users WHERE id=$1")
        .bind(user)
        .exec(&mut db)
        .await?;
    Ok(())
}

#[tokio::test]
async fn federated_image_metadata_survives_create_and_update() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    follow_peer(&mut f).await?;
    let id = format!("{}/notes/image-metadata", f.remote);
    let hash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
    let mut note = json!({"id":id,"type":"Note","attributedTo":f.remote,
        "content":"<p>photo</p>","published":"2026-01-01T00:00:00Z",
        "to":["https://www.w3.org/ns/activitystreams#Public"],
        "attachment":[{"type":"Document","mediaType":"image/png","url":"https://peer.example/photo.png",
            "width":640,"height":480,"blurhash":hash}]});
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", note.clone())).await?,
        StatusCode::ACCEPTED
    );
    let path = format!(
        "/api/home/{}",
        percent_encoding::utf8_percent_encode(&id, percent_encoding::NON_ALPHANUMERIC)
    );
    let (status, post) = request(&f.app, "GET", Some(&f.user), &path, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(post["media"][0]["width"], 640);
    assert_eq!(post["media"][0]["height"], 480);
    assert_eq!(post["media"][0]["blurhash"], hash);
    note["updated"] = json!("2026-01-02T00:00:00Z");
    note["attachment"][0]["width"] = json!(1280);
    note["attachment"][0]["height"] = json!(960);
    note["attachment"][0]
        .as_object_mut()
        .unwrap()
        .remove("blurhash");
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Update", note)).await?,
        StatusCode::ACCEPTED
    );
    let (_, post) = request(&f.app, "GET", Some(&f.user), &path, None).await?;
    assert_eq!(post["media"][0]["width"], 1280);
    assert_eq!(post["media"][0]["height"], 960);
    assert!(post["media"][0]["blurhash"].is_null());
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn renotes_accept_cc_followers_and_quote_links_survive_create_update() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    follow_peer(&mut f).await?;
    let own = protocol_post(&f, "public", true).await?;
    let mut announce = peer_activity(
        &f,
        "Announce",
        json!(format!(
            "https://zoo.example.com/api/activitypub/notes/{own}"
        )),
    );
    announce["to"] = json!([]);
    announce["cc"] = json!([format!("{}/followers", f.remote)]);
    assert_eq!(receive_peer(&f, &announce).await?, StatusCode::ACCEPTED);
    assert_eq!(receive_peer(&f, &announce).await?, StatusCode::ACCEPTED);
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    assert_eq!(
        feed.as_array()
            .unwrap()
            .iter()
            .filter(|p| p["entry_id"] == format!("repost:{}", announce["id"].as_str().unwrap()))
            .count(),
        1
    );
    let (_, other_feed) = request(
        &f.app,
        "GET",
        Some(&f.other),
        "/api/home?timeline=social",
        None,
    )
    .await?;
    assert!(
        other_feed
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["entry_id"] != format!("repost:{}", announce["id"].as_str().unwrap()))
    );
    let undo = peer_activity(&f, "Undo", announce.clone());
    assert_eq!(receive_peer(&f, &undo).await?, StatusCode::ACCEPTED);
    let (_, feed) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    assert!(
        feed.as_array()
            .unwrap()
            .iter()
            .all(|p| p["reposted_by"].is_null())
    );

    let id = format!("{}/notes/quote", f.remote);
    let quote = "https://third-party.example/notes/original";
    let mut note = json!({"id":id,"type":"Note","attributedTo":f.remote,"content":"<p>Comment</p>","source":{"mediaType":"text/x.misskeymarkdown","content":"**Comment**"},"quoteUrl":quote,"_misskey_quote":quote,"to":["https://www.w3.org/ns/activitystreams#Public"],"published":"2026-01-01T00:00:00Z"});
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", note.clone())).await?,
        StatusCode::ACCEPTED
    );
    let path = format!(
        "/api/home/{}",
        percent_encoding::utf8_percent_encode(&id, percent_encoding::NON_ALPHANUMERIC)
    );
    assert_eq!(
        request(&f.app, "GET", Some(&f.user), &path, None).await?.1["content"],
        format!("**Comment**\n\n<{quote}>")
    );
    note["quoteUrl"] = json!("https://third-party.example/notes/updated");
    note["updated"] = json!("2026-01-02T00:00:00Z");
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Update", note)).await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(
        request(&f.app, "GET", Some(&f.user), &path, None).await?.1["content"],
        "**Comment**\n\n<https://third-party.example/notes/updated>"
    );
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn quote_cards_are_batched_public_verified_and_follow_updates() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    follow_peer(&mut f).await?;
    let author = format!("https://quoted.example/users/{}", uuid::Uuid::new_v4());
    let original = format!("{author}/notes/original");
    toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'quoted','Quoted author',$1,'cached')").bind(author.as_str()).exec(&mut f.db).await?;
    toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'Original body','public',now(),now(),true)").bind(original.as_str()).bind(author.as_str()).exec(&mut f.db).await?;
    let id = format!("{}/notes/native-quote", f.remote);
    let mut note = json!({"id":id,"type":"Note","attributedTo":f.remote,"content":"Comment","quoteUri":original,"to":["https://www.w3.org/ns/activitystreams#Public"],"published":"2026-01-01T00:00:00Z"});
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", note.clone())).await?,
        StatusCode::ACCEPTED
    );
    let path = format!(
        "/api/home/{}",
        percent_encoding::utf8_percent_encode(&id, percent_encoding::NON_ALPHANUMERIC)
    );
    let (status, body) = request(&f.app, "GET", Some(&f.user), &path, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["quote"]["uri"], original);
    assert_eq!(body["quote"]["post"]["content"], "Original body");
    assert_eq!(body["quote"]["post"]["user_name"], "quoted@quoted.example");
    // Verified public originals can be opened directly. Resolving a quote does
    // not grant a receipt or publish the original to the reader's Home feed.
    assert_eq!(
        request(&f.app, "GET", Some(&f.other), &path, None).await?.0,
        StatusCode::NOT_FOUND
    );
    let original_path = format!(
        "/api/home/{}",
        percent_encoding::utf8_percent_encode(&original, percent_encoding::NON_ALPHANUMERIC)
    );
    let (status, original_post) =
        request(&f.app, "GET", Some(&f.user), &original_path, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(original_post["content"], "Original body");
    let (_, home) = request(&f.app, "GET", Some(&f.user), "/api/home", None).await?;
    assert!(home.as_array().unwrap().iter().all(|p| p["id"] != original));
    for sql in [
        "UPDATE apub_remote_posts SET visibility='followers' WHERE id=$1",
        "UPDATE apub_remote_posts SET visibility='public',deleted_at=now() WHERE id=$1",
        "UPDATE apub_remote_posts SET deleted_at=NULL,origin_verified=false WHERE id=$1",
    ] {
        toasty::sql::statement(sql)
            .bind(original.as_str())
            .exec(&mut f.db)
            .await?;
        let (_, body) = request(&f.app, "GET", Some(&f.user), &path, None).await?;
        assert_eq!(body["quote"]["uri"], original);
        assert!(body["quote"]["post"].is_null());
    }
    toasty::sql::statement(
        "UPDATE apub_remote_posts SET origin_verified=true,content='Edited original' WHERE id=$1",
    )
    .bind(original.as_str())
    .exec(&mut f.db)
    .await?;
    toasty::sql::statement("UPDATE apub_actors SET blocked=true WHERE id=$1")
        .bind(author.as_str())
        .exec(&mut f.db)
        .await?;
    assert!(request(&f.app, "GET", Some(&f.user), &path, None).await?.1["quote"]["post"].is_null());
    toasty::sql::statement("UPDATE apub_actors SET blocked=false WHERE id=$1")
        .bind(author.as_str())
        .exec(&mut f.db)
        .await?;
    assert_eq!(
        request(&f.app, "GET", Some(&f.user), &path, None).await?.1["quote"]["post"]["content"],
        "Edited original"
    );
    // Local public originals use the same card DTO; followers-only originals never do.
    let local = protocol_post(&f, "public", true).await?;
    note["quoteUri"] = json!(format!(
        "https://zoo.example.com/api/activitypub/notes/{local}"
    ));
    note["updated"] = json!("2026-01-02T00:00:00Z");
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Update", note.clone())).await?,
        StatusCode::ACCEPTED
    );
    assert_eq!(
        request(&f.app, "GET", Some(&f.user), &path, None).await?.1["quote"]["post"]["id"],
        local
    );
    toasty::sql::statement("UPDATE home_posts SET visibility='followers' WHERE id=$1")
        .bind(local.as_str())
        .exec(&mut f.db)
        .await?;
    assert!(request(&f.app, "GET", Some(&f.user), &path, None).await?.1["quote"]["post"].is_null());
    note.as_object_mut().unwrap().remove("quoteUri");
    note["updated"] = json!("2026-01-03T00:00:00Z");
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Update", note)).await?,
        StatusCode::ACCEPTED
    );
    let (_, body) = request(&f.app, "GET", Some(&f.user), &path, None).await?;
    assert!(body["quote"].is_null());
    assert_eq!(body["content"], "Comment");
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn local_unlisted_quotes_open_by_id_without_entering_timelines() -> anyhow::Result<()> {
    let _serial = PROTOCOL_SERIAL.lock().await;
    let mut f = protocol_fixture().await?;
    follow_peer(&mut f).await?;
    let (status, original) = request(
        &f.app,
        "POST",
        Some(&f.other),
        "/api/home",
        Some(json!({"content":"Unlisted original","visibility":"unlisted","apub":true})),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let original_id = original["id"].as_str().unwrap();
    let original_path = format!("/api/home/{original_id}");
    let quoted_id = format!("{}/notes/unlisted-quote", f.remote);
    let uri = format!("https://zoo.example.com/api/activitypub/notes/{original_id}");
    let note = json!({"id":quoted_id,"type":"Note","attributedTo":f.remote,"content":"Comment","quoteUri":uri,"to":["https://www.w3.org/ns/activitystreams#Public"],"published":"2026-01-01T00:00:00Z"});
    assert_eq!(
        receive_peer(&f, &peer_activity(&f, "Create", note)).await?,
        StatusCode::ACCEPTED
    );
    let quote_path = format!(
        "/api/home/{}",
        percent_encoding::utf8_percent_encode(&quoted_id, percent_encoding::NON_ALPHANUMERIC)
    );
    let (_, quoted) = request(&f.app, "GET", Some(&f.user), &quote_path, None).await?;
    assert_eq!(quoted["quote"]["post"]["id"], original_id);
    assert_eq!(quoted["quote"]["local"], true);
    let (status, detail) = request(&f.app, "GET", Some(&f.user), &original_path, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["content"], "Unlisted original");
    assert_eq!(
        request(
            &f.app,
            "GET",
            Some(&f.user),
            &format!("{original_path}/thread"),
            None
        )
        .await?
        .0,
        StatusCode::OK
    );
    for timeline in ["home", "local", "social"] {
        let (_, rows) = request(
            &f.app,
            "GET",
            Some(&f.user),
            &format!("/api/home?timeline={timeline}"),
            None,
        )
        .await?;
        assert!(
            rows.as_array()
                .unwrap()
                .iter()
                .all(|row| row["id"] != original_id)
        );
    }
    // ID access does not broaden local-only, followers-only, or deleted objects.
    for sql in [
        "UPDATE home_posts SET apub=false WHERE id=$1",
        "UPDATE home_posts SET apub=true,visibility='followers' WHERE id=$1",
        "UPDATE home_posts SET visibility='unlisted',deleted_at=now() WHERE id=$1",
    ] {
        toasty::sql::statement(sql)
            .bind(original_id)
            .exec(&mut f.db)
            .await?;
        assert_eq!(
            request(&f.app, "GET", Some(&f.user), &original_path, None)
                .await?
                .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            request(
                &f.app,
                "GET",
                Some(&f.user),
                &format!("{original_path}/thread"),
                None
            )
            .await?
            .0,
            StatusCode::NOT_FOUND
        );
        let (_, quoted) = request(&f.app, "GET", Some(&f.user), &quote_path, None).await?;
        assert!(quoted["quote"]["post"].is_null());
        assert_eq!(quoted["quote"]["local"], true);
    }
    finish_protocol(&mut f).await?;
    Ok(())
}

#[tokio::test]
async fn notification_viewport_is_bounded_and_does_not_expose_another_account() -> anyhow::Result<()>
{
    let mut cfg = Config::from_env();
    cfg.dev_auth_enabled = true;
    let mut db = init_db(&cfg.database_url).await?;
    let app = create_router(AppState::new(db.clone(), cfg));
    let users: Vec<_> = (0..2).map(|_| uuid::Uuid::new_v4().to_string()).collect();
    let ids: Vec<_> = (0..2).map(|_| uuid::Uuid::new_v4().to_string()).collect();
    for (user, id) in users.iter().zip(&ids) {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(user.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("INSERT INTO apub_notifications(id,user_id,actor_id,activity_id,kind) VALUES($1,$2,'peer',$1,'like')").bind(id.as_str()).bind(user.as_str()).exec(&mut db).await?;
    }
    let path = "/api/activitypub/notifications/entries";
    let (status, page) = request(
        &app,
        "POST",
        Some(&users[0]),
        path,
        Some(json!({"entries":ids})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["items"][0]["id"], ids[0]);
    for entries in [json!([]), json!([""]), json!(vec!["id"; 101])] {
        assert_eq!(
            request(
                &app,
                "POST",
                Some(&users[0]),
                path,
                Some(json!({"entries":entries}))
            )
            .await?
            .0,
            StatusCode::BAD_REQUEST
        );
    }
    Ok(())
}
