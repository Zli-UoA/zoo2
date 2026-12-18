//! Run with a disposable CI PostgreSQL instance. The fixture lives in its own database.
use anyhow::{Result, ensure};
use backend::config::Config;
use serde_json::Value;
use std::time::{Duration, Instant};
use tokio_postgres::{Client, NoTls, SimpleQueryMessage};
use uuid::Uuid;

const DELETE: &str = include_str!("../domains/media/src/delete_unattached_channel_uploads.sql");
const MARK: &str = include_str!("../domains/media/src/mark_channel_attachments_sensitive.sql");
const SCHEMA: &str = include_str!("../../infra/db/schema.sql");
const TARGET_ATTACHMENTS: u64 = 2;
// Each write may refresh one message. Marking also runs the encryption guard
// for both rows. Leave room for first-use trigger catalogs on each connection.
const DELETE_MAX_BLOCKS: u64 = 64;
const MARK_MAX_BLOCKS: u64 = 512;
// Allows index height and concurrent visibility/dead-tuple buffer differences.
const BLOCK_GROWTH: u64 = 32;

async fn connect(settings: &tokio_postgres::Config) -> Result<Client> {
    let (client, connection) = settings.connect(NoTls).await?;
    tokio::spawn(connection);
    Ok(client)
}

#[tokio::test]
async fn attachment_writes_only_scan_the_target_channel() -> Result<()> {
    let mut settings: tokio_postgres::Config = Config::from_env().database_url.parse()?;
    let admin = connect(&settings).await?;
    let database = format!("attachment_budget_{}", Uuid::new_v4().simple());
    admin
        .batch_execute(&format!("CREATE DATABASE {database}"))
        .await?;
    settings.dbname(&database);
    let result = check(&settings).await;
    admin
        .batch_execute(&format!("DROP DATABASE {database} WITH (FORCE)"))
        .await?;
    result
}

async fn check(settings: &tokio_postgres::Config) -> Result<()> {
    let fixture = connect(settings).await?;
    fixture.batch_execute(SCHEMA).await?;
    fixture.batch_execute("
        INSERT INTO users(id,user_name,display_name) VALUES ('author','author','Author');
        INSERT INTO channels(id,channel_name,created_user_id,is_private)
        VALUES ('target','target','author',false), ('background','background','author',false);
        INSERT INTO messages(id,user_id,channel_id,content)
        VALUES ('target','author','target','target'), ('background','author','background','background');
        INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
        VALUES ('attached','target','author','target','photo',1,'image/png','attached'),
               ('unattached',NULL,'author','target','photo',1,'image/png','unattached');
    ").await?;
    let mut errors = Vec::new();
    let mut small_blocks = [0; 2];
    for (start, history) in [(1_i64, 300_000_i64), (300_001, 1_000_000)] {
        // Seed unrelated history without running the display trigger (the
        // measured writes still run all production triggers).
        fixture.batch_execute(&format!("
            BEGIN;
            SET LOCAL session_replication_role=replica;
            INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
            SELECT 'history-'||i, CASE WHEN i%4=0 THEN NULL ELSE 'background' END,
                   'author','background','photo',1,'image/png','history-'||i
            FROM generate_series({start},{history}) i;
            COMMIT;
            ANALYZE attachments;
        ")).await?;
        for (index, (label, sql, expected, max_blocks)) in [
            (
                "delete",
                DELETE,
                vec![("attached".to_owned(), false)],
                DELETE_MAX_BLOCKS,
            ),
            (
                "mark",
                MARK,
                vec![
                    ("attached".to_owned(), true),
                    ("unattached".to_owned(), true),
                ],
                MARK_MAX_BLOCKS,
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let mut single = connect(settings).await?;
            prepare(&single, sql).await?;
            let first = measure(&mut single, &expected).await?;
            let mut solo = vec![first.elapsed];
            let mut largest_scan = first.scanned;
            let mut largest_blocks = first.blocks;
            let mut indexed = first.indexed;
            eprintln!("{history} {label} first_plan={}", first.plan);
            for _ in 1..30 {
                let sample = measure(&mut single, &expected).await?;
                solo.push(sample.elapsed);
                largest_scan = largest_scan.max(sample.scanned);
                largest_blocks = largest_blocks.max(sample.blocks);
                indexed &= sample.indexed;
            }

            let mut workers = tokio::task::JoinSet::new();
            let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(8));
            for _ in 0..8 {
                let mut client = connect(settings).await?;
                prepare(&client, sql).await?;
                let expected = expected.clone();
                let barrier = barrier.clone();
                workers.spawn(async move {
                    barrier.wait().await;
                    let mut result = Vec::with_capacity(4);
                    for _ in 0..4 {
                        result.push(measure(&mut client, &expected).await?);
                    }
                    Ok::<_, anyhow::Error>(result)
                });
            }
            let mut concurrent = Vec::with_capacity(32);
            while let Some(batch) = workers.join_next().await {
                for sample in batch?? {
                    concurrent.push(sample.elapsed);
                    largest_scan = largest_scan.max(sample.scanned);
                    largest_blocks = largest_blocks.max(sample.blocks);
                    indexed &= sample.indexed;
                }
            }
            eprintln!(
                "{history} {label} scanned={largest_scan} blocks={largest_blocks} channel_index={indexed}                  single_ms={:?} parallel_ms={:?}",
                percentiles(solo),
                percentiles(concurrent)
            );
            if largest_scan > TARGET_ATTACHMENTS || largest_blocks > max_blocks || !indexed {
                errors.push(format!("{history} {label}: scanned={largest_scan}, blocks={largest_blocks}, channel_index={indexed}"));
            }
            if start == 1 {
                small_blocks[index] = largest_blocks;
            } else if largest_blocks > small_blocks[index] + BLOCK_GROWTH {
                errors.push(format!("{history} {label}: blocks grew from {} to {largest_blocks} (allowance {BLOCK_GROWTH})", small_blocks[index]));
            }
        }
    }
    ensure!(
        errors.is_empty(),
        "attachment scan budgets exceeded:\n{}",
        errors.join("\n")
    );
    Ok(())
}

async fn prepare(client: &Client, sql: &str) -> Result<()> {
    client.batch_execute(&format!("SET jit=off; SET plan_cache_mode=force_generic_plan; PREPARE scoped_write(text) AS {sql}")).await?;
    Ok(())
}

struct Sample {
    plan: Value,
    scanned: u64,
    blocks: u64,
    indexed: bool,
    elapsed: Duration,
}

async fn measure(client: &mut Client, expected: &[(String, bool)]) -> Result<Sample> {
    let start = Instant::now();
    let tx = client.transaction().await?;
    let explain = tx
        .simple_query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE scoped_write('target')")
        .await?;
    let plan: Value = explain
        .into_iter()
        .find_map(|message| match message {
            SimpleQueryMessage::Row(row) => {
                Some(serde_json::from_str(row.get(0).unwrap_or_default()))
            }
            _ => None,
        })
        .ok_or_else(|| anyhow::anyhow!("missing EXPLAIN plan"))??;
    let elapsed = start.elapsed();
    let rows = tx.query(
        "SELECT id,is_sensitive FROM attachments WHERE id IN ('attached','unattached','history-4','history-5') ORDER BY id",
        &[],
    ).await?;
    let state: Vec<(String, bool)> = rows.iter().map(|row| (row.get(0), row.get(1))).collect();
    let mut expected = expected.to_vec();
    expected.extend([
        ("history-4".to_owned(), false),
        ("history-5".to_owned(), false),
    ]);
    expected.sort_unstable();
    ensure!(
        state == expected,
        "unexpected state after scoped write: {state:?}"
    );
    tx.rollback().await?;
    let root = &plan[0]["Plan"];
    let blocks = number(root, "Shared Hit Blocks") + number(root, "Shared Read Blocks");
    let (scanned, indexed) = attachment_scan(root);
    Ok(Sample {
        plan,
        scanned,
        blocks,
        indexed,
        elapsed,
    })
}

fn number(plan: &Value, field: &str) -> u64 {
    plan[field].as_u64().unwrap_or(0)
}

fn attachment_scan(node: &Value) -> (u64, bool) {
    let scan = node["Relation Name"] == "attachments"
        && node["Node Type"]
            .as_str()
            .is_some_and(|kind| kind.ends_with("Scan"));
    let mut rows = 0;
    let mut indexed = false;
    if scan {
        rows = (number(node, "Actual Rows")
            + number(node, "Rows Removed by Filter")
            + number(node, "Rows Removed by Index Recheck"))
            * number(node, "Actual Loops");
        indexed = node["Index Name"] == "idx_attachments_channel_id";
    }
    for child in node["Plans"].as_array().into_iter().flatten() {
        let (child_rows, child_indexed) = attachment_scan(child);
        rows += child_rows;
        indexed |= child_indexed;
    }
    (rows, indexed)
}

fn percentiles(mut samples: Vec<Duration>) -> [f64; 3] {
    samples.sort_unstable();
    [50, 95, 100].map(|p| samples[(samples.len() * p).div_ceil(100) - 1].as_secs_f64() * 1000.0)
}
