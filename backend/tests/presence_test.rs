//! Presence heartbeats, manual away and the batched presence query used by interactive clients.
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
    body: &str,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .header("x-dev-user", user)
                .body(Body::from(body.to_owned()))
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

async fn ok(app: &Router, method: &str, path: &str, user: &str, body: Value) -> Value {
    let (s, v) = request(app, method, path, user, &body.to_string()).await;
    assert_eq!(s, StatusCode::OK, "{method} {path}: {v}");
    v
}

async fn sql(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<()> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    test_db::query(
        &mut tx,
        &format!("WITH x AS ({statement} RETURNING 1) SELECT '{{}}'::text FROM x"),
        params,
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn setup(users: usize) -> anyhow::Result<(AppState, Router, Vec<String>)> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // The lock tests hold a row in one connection while a request, a maintenance tick or an
    // observer needs others, whatever DB_MAX_POOL_SIZE says.
    let db = init_db_with_pool(&config.database_url, configured_max_pool_size().max(3)).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());
    let mut ids = Vec::new();
    for _ in 0..users {
        let id = Uuid::new_v4().to_string();
        ok(
            &app,
            "POST",
            "/api/users",
            &id,
            json!({"id":id,"user_name":format!("pr_{}",Uuid::new_v4().simple()),"display_name":"Presence"}),
        )
        .await;
        ids.push(id);
    }
    Ok((state, app, ids))
}

async fn presence_of(app: &Router, viewer: &str, targets: Value) -> Value {
    ok(
        app,
        "POST",
        "/api/presence/query",
        viewer,
        json!({ "users": targets }),
    )
    .await["users"]
        .clone()
}

#[tokio::test]
async fn heartbeat_keeps_the_latest_deadline_and_expiry_reads_as_away() -> anyhow::Result<()> {
    let (state, app, ids) = setup(2).await?;
    let (me, other) = (&ids[0], &ids[1]);
    // Older clients send an empty object or no body at all.
    for body in ["", "{}"] {
        let (s, v) = request(&app, "POST", "/api/presence/heartbeat", me, body).await;
        assert_eq!(s, StatusCode::OK, "{body}: {v}");
        assert_eq!(v["presence"], "active");
        assert_eq!(v["effective_presence"], "active");
    }
    // A device close to its idle limit must not shorten another device's deadline.
    ok(
        &app,
        "POST",
        "/api/presence/heartbeat",
        me,
        json!({"remaining_seconds":5}),
    )
    .await;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let left = test_db::one(&mut tx, "SELECT json_build_object('s',EXTRACT(EPOCH FROM active_until-now())::int)::text FROM user_event_settings WHERE user_id=$1", &[me]).await?;
    drop(tx);
    assert!(left["s"].as_i64().unwrap() > 60, "{left}");
    let seen = presence_of(&app, other, json!([{"user_id":me}])).await;
    assert_eq!(seen, json!([{"user_id":me,"presence":"active"}]));

    // Reads judge the deadline before maintenance flips the stored value.
    sql(
        &state,
        "UPDATE user_event_settings SET active_until=now()-interval '1 second' WHERE user_id=$1",
        &[me],
    )
    .await?;
    let seen = presence_of(&app, other, json!([{"user_id":me}])).await;
    assert_eq!(seen[0]["presence"], "away");
    let profile = ok(
        &app,
        "GET",
        &format!("/api/users/{me}/profile"),
        other,
        Value::Null,
    )
    .await;
    assert_eq!(profile["presence"], "away");

    // The idle limit caps the extension below the usual 90 seconds.
    ok(
        &app,
        "POST",
        "/api/presence/heartbeat",
        me,
        json!({"remaining_seconds":5}),
    )
    .await;
    let mut tx = db.transaction().await?;
    let left = test_db::one(&mut tx, "SELECT json_build_object('s',EXTRACT(EPOCH FROM active_until-now())::int)::text FROM user_event_settings WHERE user_id=$1", &[me]).await?;
    drop(tx);
    assert!(left["s"].as_i64().unwrap() <= 5, "{left}");
    for bad in [
        json!({"remaining_seconds":0}),
        json!({"remaining_seconds":3601}),
        json!({"other":1}),
    ] {
        let (s, v) = request(
            &app,
            "POST",
            "/api/presence/heartbeat",
            me,
            &bad.to_string(),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}: {v}");
    }
    Ok(())
}

/// The effective presence in the answer is the one once the row is written: a short extension
/// that ran out while the heartbeat waited for the row reads as away, as it would in any later
/// read. That away is automatic, so `presence` (manual away) stays active.
#[tokio::test]
async fn a_heartbeat_that_waited_past_its_deadline_answers_automatic_away() -> anyhow::Result<()> {
    let (state, app, ids) = setup(1).await?;
    let me = &ids[0];
    sql(
        &state,
        "INSERT INTO user_event_settings(user_id,presence,active_until) VALUES($1,'away',now()-interval '1 minute') ON CONFLICT(user_id) DO UPDATE SET presence='away',active_until=EXCLUDED.active_until",
        &[me],
    )
    .await?;
    let mut db = state.db.clone();
    let mut held = db.transaction().await?;
    test_db::query(
        &mut held,
        "SELECT '{}'::text FROM user_event_settings WHERE user_id=$1 FOR UPDATE",
        &[me],
    )
    .await?;
    let holder = test_db::one(&mut held, "SELECT to_json(pg_backend_pid())::text", &[])
        .await?
        .as_i64()
        .expect("holder PID");
    let beat = tokio::spawn({
        let (app, me) = (app.clone(), me.clone());
        async move {
            request(
                &app,
                "POST",
                "/api/presence/heartbeat",
                &me,
                &json!({"remaining_seconds":1}).to_string(),
            )
            .await
        }
    });
    // The heartbeat is waiting for the row; its one second runs out while it waits.
    let mut watch = state.db.clone();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let mut observer = watch.transaction().await?;
            let waiting = test_db::one(
                &mut observer,
                "SELECT to_json(count(*))::text FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND $1::text::int=ANY(pg_blocking_pids(pid))",
                &[&holder.to_string()],
            )
            .await?;
            observer.rollback().await?;
            if waiting.as_i64() == Some(1) {
                return anyhow::Ok(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await??;
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    held.commit().await?;
    let (s, v) = beat.await?;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["presence"], "active", "{v}");
    assert_eq!(v["effective_presence"], "away", "{v}");
    assert_eq!(
        presence_of(&app, me, json!([{ "user_id": me }])).await[0]["presence"],
        "away"
    );
    Ok(())
}

#[tokio::test]
async fn manual_away_survives_heartbeats_until_set_back_to_auto() -> anyhow::Result<()> {
    let (_, app, ids) = setup(2).await?;
    let (me, other) = (&ids[0], &ids[1]);
    let v = ok(
        &app,
        "PATCH",
        "/api/users/me/profile",
        me,
        json!({"presence":"away"}),
    )
    .await;
    assert_eq!(v["presence_override"], "away");
    let v = ok(
        &app,
        "POST",
        "/api/presence/heartbeat",
        me,
        json!({"remaining_seconds":3600}),
    )
    .await;
    assert_eq!(v["presence"], "away");
    assert_eq!(v["effective_presence"], "away");
    assert_eq!(
        presence_of(&app, other, json!([{"user_id":me}])).await[0]["presence"],
        "away"
    );
    let v = ok(
        &app,
        "PATCH",
        "/api/users/me/profile",
        me,
        json!({"presence":"auto"}),
    )
    .await;
    assert_eq!(v["presence_override"], "auto");
    ok(
        &app,
        "POST",
        "/api/presence/heartbeat",
        me,
        json!({"remaining_seconds":3600}),
    )
    .await;
    assert_eq!(
        presence_of(&app, other, json!([{"user_id":me}])).await[0]["presence"],
        "active"
    );
    Ok(())
}

#[tokio::test]
async fn past_dnd_reads_as_off() -> anyhow::Result<()> {
    let (state, app, ids) = setup(1).await?;
    let me = &ids[0];
    let until = (jiff::Timestamp::now() + jiff::SignedDuration::from_mins(30)).to_string();
    let v = ok(
        &app,
        "PATCH",
        "/api/users/me/profile",
        me,
        json!({"dnd_until":until}),
    )
    .await;
    assert!(v["dnd_until"].is_string(), "{v}");
    sql(
        &state,
        "UPDATE user_event_settings SET dnd_until=now()-interval '1 second' WHERE user_id=$1",
        &[me],
    )
    .await?;
    let v = ok(&app, "GET", "/api/users/me/profile", me, Value::Null).await;
    assert!(v["dnd_until"].is_null(), "{v}");
    Ok(())
}

#[tokio::test]
async fn presence_query_is_bounded_and_guests_need_a_shared_channel() -> anyhow::Result<()> {
    let (state, app, ids) = setup(3).await?;
    let (guest, member, stranger) = (&ids[0], &ids[1], &ids[2]);
    let too_many: Vec<Value> = (0..101)
        .map(|i| json!({"user_id":format!("u{i}")}))
        .collect();
    let (s, _) = request(
        &app,
        "POST",
        "/api/presence/query",
        member,
        &json!({"users":too_many}).to_string(),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    // The limit counts distinct users: 100 users and one of them again are accepted.
    let mut repeated: Vec<Value> = (0..99)
        .map(|i| json!({"user_id":format!("u{i}")}))
        .collect();
    repeated.push(json!({"user_id":stranger}));
    repeated.push(json!({"user_id":stranger}));
    let (s, body) = request(
        &app,
        "POST",
        "/api/presence/query",
        member,
        &json!({"users":repeated}).to_string(),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(
        body["users"],
        json!([{"user_id":stranger,"presence":"away"}])
    );
    // Unknown users are omitted rather than reported.
    let seen = presence_of(
        &app,
        member,
        json!([{"user_id":"missing"},{"user_id":stranger},{"user_id":stranger}]),
    )
    .await;
    assert_eq!(seen, json!([{"user_id":stranger,"presence":"away"}]));

    let channel = ok(
        &app,
        "POST",
        "/api/channels",
        member,
        json!({"channel_name":format!("pr_{}",Uuid::new_v4().simple()),"is_private":true}),
    )
    .await["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
        &[guest, &channel],
    )
    .await?;
    sql(
        &state,
        "UPDATE users SET guest_kind='multi' WHERE id=$1",
        &[guest],
    )
    .await?;
    let seen = presence_of(
        &app,
        guest,
        json!([{"user_id":member},{"user_id":stranger,"channel_id":channel},{"user_id":guest}]),
    )
    .await;
    assert_eq!(seen.as_array().unwrap().len(), 1, "{seen}");
    assert_eq!(seen[0]["user_id"], guest.as_str());
    let seen = presence_of(
        &app,
        guest,
        json!([{"user_id":member,"channel_id":channel}]),
    )
    .await;
    assert_eq!(seen[0]["user_id"], member.as_str());
    // A deleted channel no longer shows the other members.
    sql(
        &state,
        "UPDATE channels SET deleted_at=now() WHERE id=$1",
        &[&channel],
    )
    .await?;
    assert_eq!(
        presence_of(
            &app,
            guest,
            json!([{"user_id":member,"channel_id":channel}])
        )
        .await,
        json!([])
    );
    Ok(())
}

/// Apps read presence through the App Socket; their tokens cannot use the interactive query,
/// even with `users:read`.
#[tokio::test]
async fn app_tokens_cannot_use_the_presence_query() -> anyhow::Result<()> {
    let (_, app, ids) = setup(2).await?;
    let (owner, peer) = (&ids[0], &ids[1]);
    let admin = backend::auth::DEFAULT_DEV_USER_ID.to_string();
    let status = request(
        &app,
        "POST",
        "/api/users",
        &admin,
        &json!({"id":admin,"user_name":format!("pr_{}",Uuid::new_v4().simple()),"display_name":"Admin"})
            .to_string(),
    )
    .await
    .0;
    assert!(status == StatusCode::OK || status == StatusCode::CONFLICT);
    let manifest =
        json!({"scopes":["users:read","users:write"],"events":[],"transport":"websocket"});
    let created = ok(
        &app,
        "POST",
        "/api/apps",
        owner,
        json!({"name":"Presence app","description":"Presence","manifest":manifest}),
    )
    .await;
    let action = |a: &str| format!("/api/apps/{}/actions/{a}", created["id"].as_str().unwrap());
    ok(&app, "POST", &action("submit"), owner, Value::Null).await;
    ok(
        &app,
        "POST",
        &action("install"),
        &admin,
        json!({"revision":1}),
    )
    .await;
    let token = ok(&app, "POST", &action("token"), owner, Value::Null).await;
    let token = token["access_token"].as_str().unwrap();

    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/presence/query")
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(json!({"users":[{"user_id":peer}]}).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    // The same request from the signed-in user is answered.
    assert_eq!(
        presence_of(&app, owner, json!([{"user_id":peer}])).await,
        json!([{"user_id":peer,"presence":"away"}])
    );
    Ok(())
}

/// Tables of their own for the expiry tests: a schema with copies of public's `users` and
/// `user_event_settings` (indexes included), read first through `search_path`. Neither the other
/// tests' nor a running backend's maintenance ticks see these rows, so a test prepares them
/// already expired, holds the ones in use and then sweeps, in that order and without a time
/// budget.
struct ExpiryTables {
    schema: String,
    client: tokio_postgres::Client,
    /// Connections that read the copies first (maintenance falls back to public for the rest).
    db: toasty::Db,
}

impl ExpiryTables {
    /// `rows` users active until long ago, 1 ms apart in the order of the returned ids.
    async fn new(rows: usize) -> anyhow::Result<(Self, Vec<String>)> {
        let config = Config::from_env();
        let schema = format!("expiry_{}", Uuid::new_v4().simple());
        let (client, connection) =
            tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(connection);
        client
            .batch_execute(&format!(
                "CREATE SCHEMA {schema};
                 CREATE TABLE {schema}.users (LIKE public.users INCLUDING ALL);
                 CREATE TABLE {schema}.user_event_settings (LIKE public.user_event_settings INCLUDING ALL);"
            ))
            .await?;
        let ids: Vec<String> = (0..rows).map(|_| Uuid::new_v4().to_string()).collect();
        client
            .execute(
                &format!("INSERT INTO {schema}.user_event_settings(user_id,presence,active_until) SELECT u,'active',timestamptz '2000-01-01 00:00:00+00'+(n*interval '1 millisecond') FROM unnest($1::text[]) WITH ORDINALITY AS t(u,n)"),
                &[&ids],
            )
            .await?;
        let mut url = reqwest::Url::parse(&config.database_url)?;
        url.query_pairs_mut()
            .append_pair("options", &format!("-csearch_path={schema},public"));
        let db = init_db_with_pool(url.as_str(), 3).await?;
        Ok((Self { schema, client, db }, ids))
    }

    /// Holds the rows of `users` as a heartbeat in flight would, until the transaction ends.
    async fn hold(&self, users: &[String]) -> anyhow::Result<tokio_postgres::Client> {
        let (holder, connection) =
            tokio_postgres::connect(&Config::from_env().database_url, tokio_postgres::NoTls)
                .await?;
        tokio::spawn(connection);
        holder.batch_execute("BEGIN").await?;
        holder
            .execute(
                &format!(
                    "SELECT 1 FROM {}.user_event_settings WHERE user_id = ANY($1) FOR UPDATE",
                    self.schema
                ),
                &[&users],
            )
            .await?;
        Ok(holder)
    }

    /// The stored presence of `users`, in that order.
    async fn presence(&self, users: &[String]) -> anyhow::Result<Vec<String>> {
        let rows = self
            .client
            .query(
                &format!("SELECT presence FROM {}.user_event_settings WHERE user_id = ANY($1) ORDER BY array_position($1,user_id)", self.schema),
                &[&users],
            )
            .await?;
        Ok(rows.iter().map(|row| row.get(0)).collect())
    }

    /// Maintenance ticks until `users` read as away. Each tick must finish without waiting for
    /// rows in use. The expiry cursor is shared in the process (another test's tick may move it),
    /// and a tick that finds nothing after it starts over, so this allows a few ticks.
    async fn sweep_until_away(&self, users: &[String]) -> anyhow::Result<()> {
        for _ in 0..20 {
            tokio::time::timeout(
                std::time::Duration::from_secs(10),
                backend::apps::events::maintain(&self.db),
            )
            .await
            .expect("the sweep does not wait for rows in use")?;
            // Every row is still there and away (an empty answer would pass `all`).
            if self.presence(users).await? == vec!["away"; users.len()] {
                return Ok(());
            }
        }
        anyhow::bail!(
            "the rows were not expired: {:?}",
            self.presence(users).await?
        )
    }

    async fn drop_tables(self) -> anyhow::Result<()> {
        self.client
            .batch_execute(&format!("DROP SCHEMA {} CASCADE", self.schema))
            .await?;
        Ok(())
    }
}

/// Expiry goes in short batches, each committed on its own: a backlog larger than one batch is
/// still cleared, and a row held by a heartbeat in flight is skipped instead of making the sweep
/// (and every other expired row) wait for it.
#[tokio::test]
async fn expiry_sweeps_a_backlog_in_batches_and_skips_rows_in_use() -> anyhow::Result<()> {
    let backlog = (backend::apps::events::EXPIRY_BATCH * 2 + 5) as usize;
    let (tables, ids) = ExpiryTables::new(backlog).await?;
    // A heartbeat of the first user is in flight and holds its row.
    let held = tables.hold(&ids[..1]).await?;
    // Waiting for the held row would never finish while it is held.
    tables.sweep_until_away(&ids[1..]).await?;
    assert_eq!(tables.presence(&ids[..1]).await?, ["active"]);
    held.batch_execute("COMMIT").await?;
    tables.sweep_until_away(&ids[..1]).await?;
    tables.drop_tables().await
}

/// More rows in use than one scan reads (4 x the batch) must not stop the rows behind them.
#[tokio::test]
async fn expiry_goes_on_past_more_locked_rows_than_one_scan_reads() -> anyhow::Result<()> {
    let locked = (backend::apps::events::EXPIRY_BATCH * 4 + 5) as usize;
    let (tables, ids) = ExpiryTables::new(locked + 10).await?;
    // The locked rows expired first, so they come first in the expiry order.
    let held = tables.hold(&ids[..locked]).await?;
    tables.sweep_until_away(&ids[locked..]).await?;
    assert_eq!(
        tables.presence(&ids[..locked]).await?,
        vec!["active"; locked]
    );
    // Once released, a later tick comes back for the skipped rows.
    held.batch_execute("COMMIT").await?;
    tables.sweep_until_away(&ids[..locked]).await?;
    tables.drop_tables().await
}

/// A few maintenance ticks. The expiry goes on from where the previous tick stopped and starts
/// over at the end, so a row behind the cursor (another test's tick moved it) needs a second one.
async fn sweep(state: &AppState) -> anyhow::Result<()> {
    for _ in 0..3 {
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            backend::apps::events::maintain(&state.db),
        )
        .await
        .expect("the sweep does not wait for rows in use")?;
    }
    Ok(())
}

#[tokio::test]
async fn status_expiry_does_not_block_foreign_key_checks_of_new_messages() -> anyhow::Result<()> {
    let (state, _app, ids) = setup(1).await?;
    let me = &ids[0];
    sql(
        &state,
        "UPDATE users SET status_text='Lunch',status_expires_at=now()-interval '1 second' WHERE id=$1",
        &[me],
    )
    .await?;
    // A message being posted holds the author's row with the foreign key's FOR KEY SHARE.
    let mut db = state.db.clone();
    let mut post = db.transaction().await?;
    test_db::query(
        &mut post,
        "SELECT '{}'::text FROM users WHERE id=$1 FOR KEY SHARE",
        &[me],
    )
    .await?;
    // The expiry does not change the key, so it neither waits for nor skips that row (a
    // FOR UPDATE would conflict: it would skip the row, and an insert would wait for the sweep).
    sweep(&state).await?;
    let mut db = state.db.clone();
    let mut read = db.transaction().await?;
    let status = test_db::one(
        &mut read,
        "SELECT json_build_object('text',status_text)::text FROM users WHERE id=$1",
        &[me],
    )
    .await?;
    assert_eq!(status, serde_json::json!({"text":""}));
    post.rollback().await?;
    Ok(())
}
