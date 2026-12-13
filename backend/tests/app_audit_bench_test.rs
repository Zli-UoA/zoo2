//! Opt-in measurement of the App audit history API (`GET /api/apps/{id}/records/audit`) end to end:
//! latency alone and with 8 concurrent requests for the same App, SQL statements per request
//! (pg_stat_statements) and lock waits (pg_stat_activity sampled every millisecond).
//!
//! Run against a disposable migrated database that holds the audit rows (the owner `BENCH_ACTOR`, a UUID, must own
//! `BENCH_APP`) and has pg_stat_statements preloaded:
//! DATABASE_URL=… cargo test --test app_audit_bench_test -- --ignored --nocapture
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, routes::create_router, state::AppState};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio_postgres::NoTls;
use tower::ServiceExt;

async fn get(router: &Router, path: &str, actor: &str) -> Duration {
    let start = Instant::now();
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .uri(path)
                .header("x-dev-user", actor)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let elapsed = start.elapsed();
    assert_eq!(status, StatusCode::OK, "{path}: {body:?}");
    let rows: Value = serde_json::from_slice(&body).unwrap();
    assert!(
        !rows.as_array().unwrap().is_empty(),
        "{path} returned no rows"
    );
    elapsed
}

fn summary(mut v: Vec<Duration>) -> Value {
    v.sort();
    let ms = |d: Duration| (d.as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    let at = |q: f64| v[((v.len() as f64 * q).ceil() as usize).clamp(1, v.len()) - 1];
    json!({"n":v.len(),"p50_ms":ms(at(0.5)),"p95_ms":ms(at(0.95)),"max_ms":ms(*v.last().unwrap())})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "measures against a disposable database with 300k–1m audit rows"]
async fn audit_history_latency_statements_and_lock_waits() -> anyhow::Result<()> {
    let app = std::env::var("BENCH_APP").unwrap_or_else(|_| "app-1".into());
    let actor = std::env::var("BENCH_ACTOR")
        .unwrap_or_else(|_| "00000000-0000-4000-8000-0000000000b1".into());
    let rounds: usize = std::env::var("BENCH_ROUNDS")
        .unwrap_or_else(|_| "200".into())
        .parse()?;
    // Each of the 8 concurrent tasks needs at least one request to summarize.
    anyhow::ensure!(rounds >= 8, "BENCH_ROUNDS must be at least 8");
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let url = config.database_url.clone();
    let pool = backend::db::configured_max_pool_size();
    let state = AppState::new(backend::db::init_db_with_pool(&url, pool).await?, config);
    let router = create_router(state);
    let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
    tokio::spawn(connection);
    client
        .batch_execute("CREATE EXTENSION IF NOT EXISTS pg_stat_statements")
        .await?;
    // A cursor deep in the posts history (about 100,000 rows back).
    let deep = client
        .query_one(
            "SELECT to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'), id FROM app_audit_log WHERE app_id=$1 AND action LIKE 'unjoined.%' ORDER BY created_at DESC,id DESC OFFSET 100000 LIMIT 1",
            &[&app],
        )
        .await?;
    let (at, id): (String, String) = (deep.get(0), deep.get(1));
    let cases = [
        ("admin", format!("/api/apps/{app}/records/audit")),
        (
            "posts",
            format!("/api/apps/{app}/records/audit?category=posts"),
        ),
        (
            "posts_deep",
            format!("/api/apps/{app}/records/audit?category=posts&before_at={at}&before_id={id}"),
        ),
    ];
    let mut report = serde_json::Map::new();
    for (name, path) in &cases {
        // Warm up with 8 at once so the pool already holds the connections the concurrent run uses (opening a
        // connection is measured apart from the steady state).
        let mut warm = Vec::new();
        for _ in 0..8 {
            let (router, path, actor) = (router.clone(), path.clone(), actor.clone());
            warm.push(tokio::spawn(async move {
                for _ in 0..3 {
                    get(&router, &path, &actor).await;
                }
            }));
        }
        for w in warm {
            w.await?;
        }
        for concurrency in [1usize, 8] {
            client
                .batch_execute("SELECT pg_stat_statements_reset()")
                .await?;
            let sampling = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
            let sampler = {
                let sampling = sampling.clone();
                let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
                tokio::spawn(connection);
                tokio::spawn(async move {
                    let (mut samples, mut waiting, mut most) = (0u64, 0u64, 0i64);
                    while sampling.load(std::sync::atomic::Ordering::Relaxed) {
                        let row = client
                            .query_one(
                                "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
                                &[],
                            )
                            .await
                            .unwrap();
                        let n: i64 = row.get(0);
                        samples += 1;
                        if n > 0 {
                            waiting += 1;
                        }
                        most = most.max(n);
                        tokio::time::sleep(Duration::from_millis(1)).await;
                    }
                    (samples, waiting, most)
                })
            };
            let started = Instant::now();
            let mut tasks = Vec::new();
            for _ in 0..concurrency {
                let (router, path, actor) = (router.clone(), path.clone(), actor.clone());
                let each = rounds / concurrency;
                tasks.push(tokio::spawn(async move {
                    let mut v = Vec::with_capacity(each);
                    for _ in 0..each {
                        v.push(get(&router, &path, &actor).await);
                    }
                    v
                }));
            }
            let mut latencies = Vec::new();
            for t in tasks {
                latencies.extend(t.await?);
            }
            let wall = started.elapsed();
            sampling.store(false, std::sync::atomic::Ordering::Relaxed);
            let (samples, waiting, most) = sampler.await?;
            let requests = latencies.len() as f64;
            let stats = client
                .query_one(
                    "SELECT COALESCE(sum(calls),0)::float8, COALESCE(sum(total_exec_time),0)::float8, COALESCE(sum(shared_blks_hit+shared_blks_read),0)::float8 FROM pg_stat_statements s JOIN pg_database d ON d.oid=s.dbid WHERE d.datname=current_database() AND s.query NOT LIKE '%pg_stat%'",
                    &[],
                )
                .await?;
            let (calls, exec, buffers): (f64, f64, f64) =
                (stats.get(0), stats.get(1), stats.get(2));
            let statements = client
                .query(
                    "SELECT calls::float8, left(regexp_replace(query,'\\s+',' ','g'),90) FROM pg_stat_statements s JOIN pg_database d ON d.oid=s.dbid WHERE d.datname=current_database() AND s.query NOT LIKE '%pg_stat%' ORDER BY calls DESC, query",
                    &[],
                )
                .await?
                .iter()
                .map(|r| {
                    let (c, q): (f64, String) = (r.get(0), r.get(1));
                    json!({"per_request":(c / requests * 100.0).round() / 100.0,"query":q})
                })
                .collect::<Vec<_>>();
            let mut s = summary(latencies);
            s["concurrency"] = json!(concurrency);
            s["requests_per_s"] = json!((requests / wall.as_secs_f64()).round());
            s["sql_per_request"] = json!((calls / requests * 100.0).round() / 100.0);
            s["sql_exec_ms_per_request"] = json!((exec / requests * 1000.0).round() / 1000.0);
            s["buffers_per_request"] = json!((buffers / requests).round());
            s["lock_wait_samples"] = json!(format!("{waiting}/{samples}"));
            s["max_lock_waiters"] = json!(most);
            s["statements"] = json!(statements);
            report.insert(format!("{name}_c{concurrency}"), s);
        }
    }
    println!("{}", serde_json::to_string_pretty(&Value::Object(report))?);
    Ok(())
}
