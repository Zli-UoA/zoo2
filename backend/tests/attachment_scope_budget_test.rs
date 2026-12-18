//! Run with a disposable CI PostgreSQL instance. The fixture lives in its own database.
use anyhow::{Result, ensure};
use backend::config::Config;
use serde_json::Value;
use std::sync::{Arc, Mutex};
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
// The projection reads the message's single attachment to compare the JSON
// with the stored display data and can evaluate the projection again to write it.
const DISPLAY_ATTACHMENTS: u64 = 2;
const DISPLAY_MAX_BLOCKS: u64 = 256;
type DisplayPlans = Arc<Mutex<Vec<Value>>>;

async fn measuring_connection(
    settings: &tokio_postgres::Config,
    sql: &str,
) -> Result<(Client, DisplayPlans)> {
    let (client, mut connection) = settings.connect(NoTls).await?;
    let plans = DisplayPlans::default();
    let output = plans.clone();
    tokio::spawn(async move {
        while let Some(message) = std::future::poll_fn(|cx| connection.poll_message(cx)).await {
            if let Ok(tokio_postgres::AsyncMessage::Notice(notice)) = message
                && let Some(at) = notice.message().find('{')
                && let Ok(plan) = serde_json::from_str::<Value>(&notice.message()[at..])
                && plan["Plan"]["Operation"] == "Update"
                && plan["Plan"]["Relation Name"] == "messages"
            {
                output.lock().unwrap().push(plan);
            }
        }
    });
    client
        .batch_execute(&format!(
            "LOAD 'auto_explain';
         SET auto_explain.log_min_duration=0;
         SET auto_explain.log_analyze=on;
         SET auto_explain.log_timing=off;
         SET auto_explain.log_buffers=on;
         SET auto_explain.log_nested_statements=on;
         SET auto_explain.log_format=json;
         SET auto_explain.log_level=notice;
         SET jit=off;
         SET plan_cache_mode=force_generic_plan;
         PREPARE scoped_write(text) AS {sql}"
        ))
        .await?;
    Ok((client, plans))
}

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
    let mut small_display_blocks = 0;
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
            let mark = label == "mark";
            let (mut single, plans) = measuring_connection(settings, sql).await?;
            let first = measure(&mut single, &plans, &expected, mark).await?;
            let mut solo = vec![first.elapsed];
            let mut largest_scan = first.scanned;
            let mut largest_blocks = first.blocks;
            let mut indexed = first.indexed;
            let mut display = first.display_work;
            eprintln!("{history} {label} first_plan={}", first.plan);
            if let Some(plan) = first.display_plan {
                eprintln!("{history} {label} first_display_plan={plan}");
            }
            for _ in 1..30 {
                let sample = measure(&mut single, &plans, &expected, mark).await?;
                solo.push(sample.elapsed);
                largest_scan = largest_scan.max(sample.scanned);
                largest_blocks = largest_blocks.max(sample.blocks);
                indexed &= sample.indexed;
                display.include(sample.display_work);
            }

            let mut workers = tokio::task::JoinSet::new();
            let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(8));
            for _ in 0..8 {
                let (mut client, plans) = measuring_connection(settings, sql).await?;
                let expected = expected.clone();
                let barrier = barrier.clone();
                workers.spawn(async move {
                    barrier.wait().await;
                    let mut result = Vec::with_capacity(4);
                    for _ in 0..4 {
                        result.push(measure(&mut client, &plans, &expected, mark).await?);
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
                    display.include(sample.display_work);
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
            if mark {
                eprintln!("{history} {label} display={display:?}");
                if display.rows > DISPLAY_ATTACHMENTS
                    || !display.indexed
                    || display.blocks > DISPLAY_MAX_BLOCKS
                {
                    errors.push(format!(
                        "{history} {label}: display budget exceeded: {display:?}"
                    ));
                }
                if start == 1 {
                    small_display_blocks = display.blocks;
                } else if display.blocks > small_display_blocks + BLOCK_GROWTH {
                    errors.push(format!("{history} {label}: display blocks grew from {small_display_blocks} to {} (allowance {BLOCK_GROWTH})", display.blocks));
                }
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

#[derive(Debug, Clone, Copy)]
struct DisplayWork {
    rows: u64,
    blocks: u64,
    indexed: bool,
}

impl DisplayWork {
    fn include(&mut self, sample: Self) {
        self.rows = self.rows.max(sample.rows);
        self.blocks = self.blocks.max(sample.blocks);
        self.indexed &= sample.indexed;
    }
}

struct Sample {
    plan: Value,
    scanned: u64,
    blocks: u64,
    indexed: bool,
    display_plan: Option<Value>,
    display_work: DisplayWork,
    elapsed: Duration,
}

async fn measure(
    client: &mut Client,
    plans: &DisplayPlans,
    expected: &[(String, bool)],
    mark: bool,
) -> Result<Sample> {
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
    let mut display_plans = std::mem::take(&mut *plans.lock().unwrap());
    ensure!(
        display_plans.len() == usize::from(mark),
        "expected {} refresh_message_display UPDATE plans, got {}",
        usize::from(mark),
        display_plans.len()
    );
    let display_plan = display_plans.pop();
    let display_work = display_plan.as_ref().map_or(
        DisplayWork {
            rows: 0,
            blocks: 0,
            indexed: true,
        },
        |plan| {
            let root = &plan["Plan"];
            let (rows, indexed) = attachment_scan(root, "idx_attachments_message_id");
            DisplayWork {
                rows,
                blocks: shared_blocks(root),
                indexed: indexed && rows > 0,
            }
        },
    );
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
    let display_matches: bool = tx
        .query_one(
            "SELECT jsonb_array_length(display_data->'attachments') = 1
                AND display_data->'attachments'->0->>'id' = 'attached'
                AND (display_data->'attachments'->0->>'is_sensitive')::boolean = $1
         FROM messages WHERE id = 'target'",
            &[&mark],
        )
        .await?
        .try_get::<_, Option<bool>>(0)?
        .unwrap_or(false);
    ensure!(
        display_matches,
        "incorrect projected attachment for mark={mark}"
    );
    tx.rollback().await?;
    let root = &plan[0]["Plan"];
    // Budget the parent and the display UPDATE separately. The latter already
    // includes its descendants, so adding child or trigger-wrapper buffers double-counts work.
    let blocks = shared_blocks(root);
    let (scanned, indexed) = attachment_scan(root, "idx_attachments_channel_id");
    Ok(Sample {
        plan,
        scanned,
        blocks,
        indexed,
        display_plan,
        display_work,
        elapsed,
    })
}

fn number(plan: &Value, field: &str) -> u64 {
    plan[field].as_u64().unwrap_or(0)
}

fn shared_blocks(node: &Value) -> u64 {
    number(node, "Shared Hit Blocks") + number(node, "Shared Read Blocks")
}

fn attachment_scan(node: &Value, index: &str) -> (u64, bool) {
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
        indexed = node["Index Name"] == index;
    }
    for child in node["Plans"].as_array().into_iter().flatten() {
        let (child_rows, child_indexed) = attachment_scan(child, index);
        rows += child_rows;
        indexed |= child_indexed;
    }
    (rows, indexed)
}

fn percentiles(mut samples: Vec<Duration>) -> [f64; 3] {
    samples.sort_unstable();
    [50, 95, 100].map(|p| samples[(samples.len() * p).div_ceil(100) - 1].as_secs_f64() * 1000.0)
}
