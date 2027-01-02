#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use serde_json::{Value, json};
use tower::ServiceExt;

#[tokio::test]
async fn integration_status_requires_an_administrator_and_exposes_only_status() -> anyhow::Result<()>
{
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("dummy-client-id".into());
    config.slack.client_secret = Some("dummy-client-secret".into());
    config.slack.oauth_redirect_url = Some("https://example.test/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into());

    let mut db = init_db(&config.database_url).await?;
    let member = uuid::Uuid::new_v4().to_string();
    let admin = uuid::Uuid::new_v4().to_string();
    for id in [&member, &admin] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    toasty::sql::statement("INSERT INTO user_role(user_id,role_id) VALUES($1,'role_admin')")
        .bind(admin.as_str())
        .exec(&mut db)
        .await?;

    let app = create_router(AppState::new(db, config));
    let request = |user: &str| {
        Request::get("/api/integrations/status")
            .header("x-dev-user", user)
            .body(Body::empty())
    };
    assert_eq!(
        app.clone().oneshot(request(&member)?).await?.status(),
        StatusCode::FORBIDDEN
    );

    let response = app.oneshot(request(&admin)?).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let data: Vec<Value> = serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?;
    assert!(data.iter().any(|entry| entry["id"] == "activitypub"));
    let mut slack = data
        .into_iter()
        .find(|entry| entry["id"] == "slack")
        .unwrap();
    assert!(slack.as_object_mut().unwrap().remove("queue").is_some());
    assert_eq!(
        slack,
        json!({
            "id": "slack",
            "name": "Slack",
            "enabled": true,
            "configured": true,
            "worker_mode": "embedded"
        })
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires an empty disposable integration queue budget database"]
async fn queue_status_isolates_a_locked_queue() -> anyhow::Result<()> {
    use backend::{auth::DEFAULT_DEV_USER_ID, db::init_db_with_pool};

    let mut config = Config::from_env();
    config.database_url = std::env::var("INTEGRATION_QUEUE_TEST_DATABASE_URL")?;
    config.dev_auth_enabled = true;
    let mut db = init_db_with_pool(&config.database_url, 3).await?;
    toasty::sql::statement(
        "INSERT INTO users(id,user_name,display_name) VALUES($1,'queue-test','Queue test')
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(DEFAULT_DEV_USER_ID)
    .exec(&mut db)
    .await?;
    // Each queue read waits at most 150 ms for a pooled connection, so nothing else may compete
    // for this pool of 3. Opening a connection includes the SCRAM handshake, which a debug build on
    // a shared runner may not finish within that time, so the pool is filled first. The state
    // starts no call sweepers either: `AppState::new` runs two at once on startup, and they would
    // take connections from the first read.
    let mut warm: Vec<toasty::Db> = (0..3).map(|_| db.clone()).collect();
    let mut held = Vec::new();
    for db in &mut warm {
        held.push(db.transaction().await?);
    }
    for tx in held {
        tx.rollback().await?;
    }
    let app = create_router(AppState::new_for_worker(db.clone(), config));
    let read = || async {
        let response = app
            .clone()
            .oneshot(
                Request::get("/api/integrations/status")
                    .header("x-dev-user", DEFAULT_DEV_USER_ID)
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(response.status(), StatusCode::OK);
        let statuses: Vec<Value> =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?;
        Ok::<_, anyhow::Error>(statuses)
    };
    let empty = read().await?;
    assert!(
        empty
            .iter()
            .all(|entry| entry["queue"] == json!({"due": 0, "capped": false})),
        "expected empty disposable database: {empty:?}"
    );

    let prefix = uuid::Uuid::new_v4().to_string();
    let add_jobs = |db: toasty::Db, first, last| {
        let prefix = prefix.clone();
        async move {
            let mut db = db;
            toasty::sql::statement(
                "INSERT INTO slack_import_jobs(id,created_by,status,file_name,file_size,storage_key)
                 SELECT $1 || ':' || n, $2, 'analyzing', 'sample.zip', 1, 'unused'
                 FROM generate_series($3::int,$4::int) AS n",
            )
            .bind(prefix.as_str())
            .bind(DEFAULT_DEV_USER_ID)
            .bind(first)
            .bind(last)
            .exec(&mut db)
            .await?;
            Ok::<_, anyhow::Error>(())
        }
    };
    add_jobs(db.clone(), 1_i32, 100_i32).await?;
    let mut lock = db.transaction().await?;
    toasty::sql::statement("LOCK TABLE public.apub_delivery_due_counts IN ACCESS EXCLUSIVE MODE")
        .exec(&mut lock)
        .await?;
    let statuses = tokio::time::timeout(std::time::Duration::from_secs(2), read()).await??;
    assert!(
        statuses
            .iter()
            .any(|entry| entry["id"] == "activitypub" && entry["queue"].is_null())
    );
    assert!(
        statuses.iter().any(|entry| entry["id"] == "slack"
            && entry["queue"] == json!({"due": 100, "capped": false}))
    );
    let waiting = crate::test_db::one(
        &mut lock,
        "SELECT count(*)::text FROM pg_locks
         WHERE relation = 'public.apub_delivery_due_counts'::regclass AND NOT granted",
        &[],
    )
    .await?;
    assert_eq!(waiting, 0, "server-side queue query survived the response");
    lock.rollback().await?;
    add_jobs(db.clone(), 101, 101).await?;
    let statuses = read().await?;
    assert!(statuses.iter().any(
        |entry| entry["id"] == "slack" && entry["queue"] == json!({"due": 100, "capped": true})
    ));
    toasty::sql::statement("DELETE FROM slack_import_jobs WHERE starts_with(id, $1 || ':')")
        .bind(prefix.as_str())
        .exec(&mut db)
        .await?;
    Ok(())
}
