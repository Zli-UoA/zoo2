//! Only run in a disposable, schema-initialized database. No provider worker is started.
use crate::{config::Config, db::init_db_with_pool, routes::create_router, state::AppState};
use futures_util::future::try_join_all;
use serde_json::json;
use std::{sync::Mutex, time::Instant};
use tokio_postgres::NoTls;

static TIMES: Mutex<Option<Vec<[f64; 2]>>> = Mutex::new(None);
pub(crate) fn record(pool: f64, elapsed: f64) {
    if let Some(rows) = TIMES.lock().unwrap().as_mut() {
        rows.push([pool, elapsed])
    }
}
fn elapsed(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "Dedicated local database and ZOO_NOTIFY_MODE=dedicated"]
async fn enqueue_api() -> anyhow::Result<()> {
    let url = std::env::var("NOTIFY_BUDGET_URL")?;
    assert_eq!(reqwest::Url::parse(&url)?.host_str(), Some("127.0.0.1"));
    assert!(super::dedicated());
    let (mut admin, conn) = tokio_postgres::connect(&url, NoTls).await?;
    tokio::spawn(conn);
    // The mixed case uses a copy of read_history.sql. Keep the empty database
    // guard on the standard CI path, and never run against arbitrary messages.
    let mixed_history = std::env::var("MIXED_MENTION_HISTORY")
        .ok()
        .map(|value| value.parse::<i32>())
        .transpose()?;
    let fresh = if let Some(count) = mixed_history {
        anyhow::ensure!(matches!(count, 300_000 | 1_000_000));
        const SEEDED: &str = "SELECT NOT EXISTS(SELECT FROM notify_jobs)
               AND EXISTS(SELECT FROM messages WHERE id='m' AND user_id='u' AND channel_id='c')
               AND NOT EXISTS(SELECT FROM messages WHERE id<>'m')
               AND (SELECT count(*) FROM notification_events) = $1::bigint + 80";
        admin.query_one(SEEDED, &[&i64::from(count)]).await?
    } else {
        const EMPTY: &str =
            "SELECT NOT EXISTS(SELECT FROM notify_jobs) AND NOT EXISTS(SELECT FROM messages)";
        admin.query_one(EMPTY, &[]).await?
    }
    .get::<_, bool>(0);
    anyhow::ensure!(fresh, "use a fresh database for the notification benchmark");
    const A: &str = "00000000-0000-4000-8000-000000000001";
    const B: &str = "00000000-0000-4000-8000-000000000002";
    const C: &str = "00000000-0000-4000-8000-000000000004";
    const CHANNEL: &str = "00000000-0000-4000-8000-000000000003";
    admin.batch_execute(&format!("
        INSERT INTO users(id,user_name,display_name) VALUES ('{A}','bencha','A'),('{B}','benchb','B');
        INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('{CHANNEL}','{CHANNEL}','{A}',true);
        INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES ('{A}','{CHANNEL}',now()),('{B}','{CHANNEL}',now());
        INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES ('stub','{B}','https://example.invalid',now())"
    )).await?;
    if mixed_history.is_some() {
        admin.batch_execute(&format!("
            INSERT INTO users(id,user_name,display_name) VALUES ('{C}','benchc','C');
            INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES ('{C}','{CHANNEL}',now());
            INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES ('quiet','{C}','fcm:device:quiet',now())"
        )).await?;
    }
    // Force the race after the initial idempotency read. The unique violation
    // must release the benchmark connection before stored_retry needs it.
    {
        let mut config = Config::from_env();
        config.dev_auth_enabled = true;
        config.database_url = url.clone();
        let db = init_db_with_pool(&url, 1).await?;
        let app = create_router(AppState::new_for_worker(db, config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = format!("http://{}/api/messages", listener.local_addr()?);
        let server = tokio::spawn(async move { axum::serve(listener, app).await });
        let guard = admin.transaction().await?;
        let id = uuid::Uuid::new_v4().to_string();
        guard
            .execute(
                "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$2,$3,'retry')",
                &[&id, &A, &CHANNEL],
            )
            .await?;
        let request = reqwest::Client::builder()
            .no_proxy()
            .build()?
            .post(endpoint)
            .header("X-Dev-User", A)
            .json(&json!({"id":id,"channel_id":CHANNEL,"content":"retry"}));
        let pending = tokio::spawn(async move { request.send().await });
        tokio::time::timeout(std::time::Duration::from_secs(5),async {
            while !guard.query_one("SELECT EXISTS(SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)))",&[]).await?.get::<_,bool>(0) {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            Ok::<_,anyhow::Error>(())
        }).await??;
        guard.commit().await?;
        let response = tokio::time::timeout(std::time::Duration::from_secs(5), pending).await???;
        assert_eq!(response.status(), 200);
        server.abort();
    }
    let (totals, content) = if let Some(count) = mixed_history {
        tracing_subscriber::fmt()
            .with_env_filter("notify_timing=debug")
            .json()
            .init();
        (vec![count], "@benchb @@benchc test")
    } else {
        (vec![300_000, 1_000_000], "@benchb test")
    };
    let mut groups = Vec::new();
    let mut previous = 0;
    for &total in &totals {
        admin.batch_execute(&format!("INSERT INTO notify_jobs(id,job,ready_at,outcome)
            SELECT n::text,'{{}}',now()+interval '1 day','started' FROM generate_series({},{total}) n; ANALYZE notify_jobs",previous+1)).await?;
        previous = total;
        for mode in ["force_custom_plan", "force_generic_plan"] {
            for workers in [1, 8] {
                let prep = Instant::now();
                let mut config = Config::from_env();
                config.dev_auth_enabled = true;
                config.database_url = {
                    let mut conn = reqwest::Url::parse(&url)?;
                    conn.query_pairs_mut()
                        .append_pair("options", &format!("-cplan_cache_mode={mode} -cjit=off"));
                    conn.to_string()
                };
                let db = init_db_with_pool(&config.database_url, 4).await?;
                let app = create_router(AppState::new_for_worker(db, config));
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
                let endpoint = format!("http://{}/api/messages", listener.local_addr()?);
                let server = tokio::spawn(async move { axum::serve(listener, app).await });
                let client = reqwest::Client::builder().no_proxy().build()?;
                let post = || {
                    client.post(&endpoint).header("X-Dev-User", A).json(&json!({
                        "id":uuid::Uuid::new_v4().to_string(),
                        "channel_id":CHANNEL,
                        "content":content,
                    }))
                };
                let preparation = elapsed(prep);
                let mut api = vec![];
                let mut locks = vec![];
                *TIMES.lock().unwrap() = Some(Vec::new());
                let count_sql = "SELECT count(*) FROM notify_jobs WHERE ready_at <= now() AND id LIKE 'event:%'";
                let before: i64 = admin.query_one(count_sql, &[]).await?.get(0);
                for _ in 0..30 {
                    let batch = try_join_all((0..workers).map(|_| {
                        let req = post();
                        async move {
                            let t = Instant::now();
                            let result = req.send().await?;
                            let status = result.status();
                            let body = result.bytes().await?;
                            anyhow::ensure!(
                                status == 200,
                                "{status}: {}",
                                String::from_utf8_lossy(&body)
                            );
                            Ok::<_, anyhow::Error>(elapsed(t))
                        }
                    }))
                    .await?;
                    api.extend(batch);
                }
                let samples = TIMES.lock().unwrap().take().unwrap();
                assert_eq!(api.len(), samples.len());
                let after: i64 = admin.query_one(count_sql, &[]).await?.get(0);
                assert_eq!(after - before, api.len() as i64);
                // Measure a real waiting INSERT separately. Only the test holds this table lock.
                for _ in 0..30 {
                    let guard = admin.transaction().await?;
                    guard
                        .batch_execute("LOCK notify_jobs IN ACCESS EXCLUSIVE MODE")
                        .await?;
                    let req = post();
                    let t = Instant::now();
                    let send = tokio::spawn(async move { req.send().await });
                    const LOCKS: &str =
                        "SELECT (extract(epoch FROM clock_timestamp()-waitstart)*1000)::float8
                        FROM pg_locks WHERE relation='notify_jobs'::regclass
                        AND mode='RowExclusiveLock' AND NOT granted AND waitstart IS NOT NULL";
                    let wait = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                        loop {
                            if let Some(row) = guard.query_opt(LOCKS, &[]).await? {
                                let ms: f64 = row.get(0);
                                if ms >= 10. {
                                    return Ok::<_, anyhow::Error>(ms);
                                }
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
                        }
                    })
                    .await??;
                    guard.commit().await?;
                    send.await??.error_for_status()?.bytes().await?;
                    locks.push([wait, elapsed(t)]);
                }
                groups.push(json!({"total":total,"mode":mode,"workers":workers,"prepare":preparation,"api":api,"pool_enqueue":samples,"lock_api":locks}));
                // A failed outbox write must abort both the message and the inbox event.
                if groups.len() == 4 * totals.len() {
                    let counts = "SELECT (SELECT count(*) FROM messages), (SELECT count(*) FROM notification_events)";
                    let before = admin.query_one(counts, &[]).await?;
                    admin.batch_execute("ALTER TABLE notify_jobs ADD CONSTRAINT reject_outbox CHECK (false) NOT VALID").await?;
                    let failed = post().send().await?;
                    admin
                        .batch_execute("ALTER TABLE notify_jobs DROP CONSTRAINT reject_outbox")
                        .await?;
                    assert!(failed.status().is_server_error());
                    let after = admin.query_one(counts, &[]).await?;
                    for col in 0..2 {
                        assert_eq!(before.get::<_, i64>(col), after.get::<_, i64>(col));
                    }
                }
                server.abort();
            }
        }
    }
    if mixed_history.is_some() {
        // 30 batches and 30 lock probes for each combination of plan and concurrency.
        let posts = 2 * (30 * (1 + 8) + 2 * 30);
        for (recipient, quiet) in [(B, false), (C, true)] {
            let rows = admin
                .query_one(
                    "SELECT count(*), count(DISTINCT message_id)
                   FROM notification_events
                  WHERE user_id=$1 AND channel_id=$2 AND notification_type='mention'
                    AND NOT is_read AND in_app_only=$3",
                    &[&recipient, &CHANNEL, &quiet],
                )
                .await?;
            assert_eq!(rows.get::<_, i64>(0), posts);
            assert_eq!(rows.get::<_, i64>(1), posts);
        }
        let jobs = admin
            .query_one(
                "SELECT count(*), count(*) FILTER (WHERE job->>'recipient'=$1)
               FROM notify_jobs WHERE ready_at <= now() AND id LIKE 'event:%'",
                &[&B],
            )
            .await?;
        assert_eq!(jobs.get::<_, i64>(0), posts);
        assert_eq!(jobs.get::<_, i64>(1), posts);
    }
    let path = std::path::PathBuf::from(std::env::var("NOTIFY_BUDGET_OUTPUT")?).join("api.json");
    std::fs::write(path, serde_json::to_vec(&groups)?)?;
    Ok(())
}
