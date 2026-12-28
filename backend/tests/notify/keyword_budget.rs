//! Exercise the actual SQL and the API in an isolated ThreadDb, never the configured database.
use super::*;
use backend::db::init_db_with_pool;
use futures_util::future::try_join_all;
use std::{collections::BTreeMap, time::Instant};
use tokio_postgres::{NoTls, SimpleQueryMessage};

#[path = "../../domains/notify/src/keywords/sql.rs"]
mod sql;

#[path = "keyword_fanout.rs"]
mod fanout;

const REPEATS: usize = 30;
type Samples = BTreeMap<String, Vec<f64>>;

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.
}

fn record(out: &mut Samples, name: &str, value: f64) {
    out.entry(name.to_owned()).or_default().push(value);
}

fn report(out: &mut Samples) -> Value {
    let mut summary = json!({});
    for (name, values) in out {
        let first = values[0];
        values.sort_by(f64::total_cmp);
        let n = values.len();
        summary[name] = json!([
            first,
            values[n.div_ceil(2) - 1],
            values[(95 * n).div_ceil(100) - 1],
            values[n - 1]
        ]);
    }
    summary
}

type Probes = BTreeMap<String, (u64, u64)>;

fn check_node(node: &Value, limit: u64, probes: &mut Probes) {
    let count = |key: &str| node[key].as_u64().unwrap_or(0);
    let loops = count("Actual Loops");
    let visited = loops
        * (count("Actual Rows")
            + count("Rows Removed by Filter")
            + count("Rows Removed by Join Filter")
            + count("Rows Removed by Index Recheck"));
    assert!(
        visited <= limit && count("Temp Written Blocks") == 0,
        "{node}"
    );
    let kind = node["Node Type"].as_str().unwrap();
    assert!(
        !kind.contains("Sort") && kind != "Recursive Union",
        "{node}"
    );
    if node["Relation Name"].is_string() && kind != "ModifyTable" && loops > 0 {
        let name = node["Index Name"]
            .as_str()
            .unwrap_or_else(|| panic!("unindexed access: {node}"));
        let (attempts, rows) = probes.entry(name.to_owned()).or_default();
        *attempts += loops;
        *rows += visited;
        assert!(
            *attempts <= limit && *rows <= limit,
            "{name}: {attempts} probes, {rows} rows"
        );
    }
    if let Some(children) = node["Plans"].as_array() {
        for child in children {
            check_node(child, limit, probes);
        }
    }
}

async fn explain(
    db: &tokio_postgres::Client,
    name: &str,
    args: &str,
    out: &mut Samples,
    save: Option<&std::path::Path>,
    limit: u64,
    max_blocks: u64,
) -> anyhow::Result<(Value, Probes)> {
    let sql = format!("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) EXECUTE q_{name}({args})");
    let start = Instant::now();
    let rows = db.simple_query(&sql).await?;
    record(out, &format!("{name}.sql"), ms(start));
    let raw = rows
        .iter()
        .find_map(|row| match row {
            SimpleQueryMessage::Row(r) => r.get(0),
            _ => None,
        })
        .unwrap();
    if let Some(dir) = save {
        std::fs::write(dir.join(format!("{name}.json")), raw)?;
    }
    let doc: Value = serde_json::from_str(raw)?;
    let plan = &doc[0]["Plan"];
    let mut probes = Probes::new();
    check_node(plan, limit, &mut probes);
    let blocks =
        plan["Shared Hit Blocks"].as_u64().unwrap() + plan["Shared Read Blocks"].as_u64().unwrap();
    assert!(blocks <= max_blocks, "{name} {blocks} > {max_blocks}");
    record(out, &format!("{name}.blocks"), blocks as f64);
    for phase in ["Planning Time", "Execution Time"] {
        record(
            out,
            &format!("{name}.{phase}"),
            doc[0][phase].as_f64().unwrap(),
        );
    }
    Ok((doc, probes))
}

async fn plans(
    c: &Channel,
    url: &str,
    mode: &str,
    worker: usize,
    dir: &std::path::Path,
) -> anyhow::Result<Samples> {
    let start = Instant::now();
    let (db, conn) = tokio_postgres::connect(url, NoTls).await?;
    tokio::spawn(conn);
    let mut out = Samples::new();
    record(&mut out, "connect", ms(start));
    db.batch_execute(&format!(
        "SET jit=off; SET plan_cache_mode=force_{mode}_plan"
    ))
    .await?;
    let key = format!("'k{}'", worker + 1);
    let values = json!([{"keyword":"Zoo2","in_app_only":true}]);
    let ids = |n, prefix| {
        format!(
            "'{}'",
            json!((1..=n).map(|i| format!("{prefix}{i}")).collect::<Vec<_>>())
        )
    };
    for (name, query, args, limit, expected) in [
        ("read", sql::READ, key.clone(), 1, 1),
        ("absent", sql::READ, "'missing'".into(), 1, 0),
        ("lock", sql::LOCK, key.clone(), 1, 1),
        (
            "insert",
            sql::SAVE,
            format!("'fresh{worker}','{values}'"),
            1,
            0,
        ),
        ("update", sql::SAVE, format!("{key},'{values}'"), 1, 0),
        ("remove", sql::DELETE, key, 1, 0),
        ("one", sql::CANDIDATES, ids(1, "k"), 1, 1),
        ("unregistered", sql::CANDIDATES, ids(32, "missing"), 32, 0),
        ("members", sql::CANDIDATES, ids(32, "k"), 32, 32),
        ("large", sql::CANDIDATES, ids(512, "k"), 512, 512),
    ] {
        let params = if query == sql::SAVE {
            "text,text"
        } else {
            "text"
        };
        let prepare = Instant::now();
        db.batch_execute(&format!("PREPARE q_{name}({params}) AS {query}"))
            .await?;
        record(&mut out, &format!("{name}.prepare"), ms(prepare));
        for i in 0..REPEATS {
            db.batch_execute("BEGIN").await?;
            let save = (worker == 0 && i == 0).then_some(dir);
            let (doc, probes) =
                explain(&db, name, &args, &mut out, save, limit, 12 * limit + 256).await?;
            db.batch_execute("ROLLBACK").await?;
            assert!(probes.keys().all(|name| matches!(
                name.as_str(),
                "User_pkey" | "user_notification_keywords_pkey"
            )));
            let attempts = probes.values().map(|(n, _)| *n).sum::<u64>();
            if query != sql::SAVE {
                assert_eq!(attempts, limit);
            }
            assert_eq!(doc[0]["Plan"]["Actual Rows"], expected);
        }
    }
    fanout::writes(c, &db, &mut out, (worker == 0).then_some(dir)).await?;
    Ok(out)
}

async fn api(
    c: &Channel,
    url: &str,
    workers: usize,
    dir: &std::path::Path,
) -> anyhow::Result<Vec<Samples>> {
    let db = init_db_with_pool(url, 4).await?;
    let app = create_router(AppState::new_for_worker(
        db.clone(),
        c.fixture.config.clone(),
    ));
    let mut samples = try_join_all((0..workers).map(|i| {
        let mut pool = db.clone();
        let app = &app;
        async move {
            let user = create_user(
                app,
                &format!("editor-{i}-{}", uuid::Uuid::new_v4().simple()),
            )
            .await?;
            add(app, &user, "Zoo", true).await?;
            let mut out = Samples::new();
            for j in 0..REPEATS {
                let start = Instant::now();
                let tx = pool.transaction().await?;
                record(&mut out, "pool+begin", ms(start));
                tx.rollback().await?;
                let start = Instant::now();
                let rows = rpc(app, &user, None, StatusCode::OK).await?;
                record(&mut out, "get", ms(start));
                assert_eq!(rows.len(), 1);
                let start = Instant::now();
                let rows = rpc(
                    app,
                    &user,
                    Some(Change::SetDelivery(Box::new(keyword("Zoo", j % 2 == 1)))),
                    StatusCode::OK,
                )
                .await?;
                record(&mut out, "change", ms(start));
                assert_eq!(rows[0].in_app_only, j % 2 == 1);
            }
            Ok::<_, anyhow::Error>(out)
        }
    }))
    .await?;
    samples.push(fanout::posts(c, &app, workers, dir).await?);
    Ok(samples)
}

// Hold the same user lock as a second device, then release it as soon as PostgreSQL
// reports the waiter. This distinguishes lock contention from pool/transport time.
async fn contention(c: &Channel) -> anyhow::Result<()> {
    let mut samples = Samples::new();
    for i in 0..REPEATS {
        c.sql.batch_execute("BEGIN").await?;
        c.sql.query_one(sql::LOCK, &[&c.reader]).await?;
        let app = c.app.clone();
        let user = c.reader.clone();
        let start = Instant::now();
        let pending = tokio::spawn(async move {
            let item = keyword("Zoo", i % 2 == 1);
            let change = Change::SetDelivery(Box::new(item.clone()));
            let response = rpc(&app, &user, Some(change), StatusCode::OK).await?;
            assert!(response.contains(&item));
            Ok::<_, anyhow::Error>(())
        });
        let waited = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if let Some(row)=c.sql.query_opt("SELECT (extract(epoch FROM clock_timestamp()-waitstart)*1000)::float8
                    FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid)) LIMIT 1",&[]).await? {
                    return Ok::<_,anyhow::Error>(row.get::<_,f64>(0));
                }
                tokio::task::yield_now().await;
            }
        }).await??;
        c.sql.batch_execute("ROLLBACK").await?;
        pending.await??;
        record(&mut samples, "wait", waited);
        record(&mut samples, "blockedChange", ms(start));
    }
    let deadlocks: i64 = c
        .sql
        .query_one(
            "SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()",
            &[],
        )
        .await?
        .get(0);
    assert_eq!(deadlocks, 0);
    println!("contention {}", report(&mut samples));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires a disposable PostgreSQL server with pg_stat_statements, 1M accounts and ZOO_NOTIFY_MODE=dedicated"]
async fn bounded_keyword_queries() -> anyhow::Result<()> {
    assert!(citadel_notify::push::worker::dedicated());
    let c = Channel::new().await?;
    let output = std::path::PathBuf::from(std::env::var("SCALE_PLAN_DIR")?);
    let mut previous = 0;
    let mut small = BTreeMap::new();
    c.sql
        .batch_execute(
            "INSERT INTO users(id,user_name,display_name)
        SELECT 'fresh'||n,'fresh'||n,'fresh' FROM generate_series(0,7)n",
        )
        .await?;
    for total in [300_000, 1_000_000] {
        fanout::seed(&c, previous + 1, total).await?;
        previous = total;
        let bytes: i64 = c
            .sql
            .query_one(
                "SELECT pg_total_relation_size('user_notification_keywords')",
                &[],
            )
            .await?
            .get(0);
        println!("R={total} table_and_indexes={bytes}");
        contention(&c).await?;
        for mode in ["custom", "generic"] {
            // ThreadDb already sets options in the query. PostgreSQL requires %20 for spaces.
            let url = format!(
                "{}&options=-cplan_cache_mode=force_{mode}_plan%20-cjit=off%20-cpg_stat_statements.track=all%20-cpg_stat_statements.track_planning=on",
                c.fixture.config.database_url
            );
            for workers in [1, 8] {
                let dir = output.join(format!("{total}-{mode}-{workers}"));
                std::fs::create_dir_all(&dir)?;
                let mut results =
                    try_join_all((0..workers).map(|w| plans(&c, url.as_str(), mode, w, &dir)))
                        .await?;
                results.extend(api(&c, url.as_str(), workers, &dir).await?);
                let mut all = Samples::new();
                for result in results {
                    for (name, values) in result {
                        all.entry(name).or_default().extend(values);
                    }
                }
                let summary = report(&mut all);
                std::fs::write(
                    dir.join("summary.json"),
                    serde_json::to_string_pretty(&summary)?,
                )?;
                println!("{total} {mode} {workers} {summary}");
                for (name, values) in &all {
                    if name.ends_with(".blocks") {
                        let peak = *values.last().unwrap();
                        let initial = small.entry((mode, workers, name.clone())).or_insert(peak);
                        // Allow for B-tree depth, catalog and first FK trigger access.
                        assert!(
                            peak <= 2.0 * *initial + 64.0,
                            "{name} blocks {initial} -> {peak}"
                        );
                    }
                }
            }
        }
    }
    c.fixture.cleanup().await
}
