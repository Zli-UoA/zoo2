//! Measure one complete request (or a wave of eight) separately from fixture and assertion SQL.
use super::*;
use std::path::Path;

const RECIPIENTS: i64 = 32;
const PUSH: i64 = RECIPIENTS / 2;
const DEVICES: i64 = 4 * PUSH;
const RESERVED: i64 = DEVICES - 4; // k2 has DND enabled.
const INBOX_LIMIT: i64 = 1024 + 256 * RECIPIENTS;
const QUEUE_LIMIT: i64 = 1024 + 16 * PUSH + 64 * DEVICES;
const POST_LIMIT: i64 = 5120 + 320 * RECIPIENTS + 80 * DEVICES;

pub(super) async fn seed(c: &Channel, first: i32, total: i32) -> anyhow::Result<()> {
    if first == 1 {
        c.sql
            .batch_execute("CREATE EXTENSION pg_stat_statements")
            .await?;
        c.sql.execute(
            "INSERT INTO messages(id,channel_id,user_id,content) VALUES ('history',$1,$2,'history')",
            &[&c.id, &c.sender],
        ).await?;
    }
    c.sql
        .batch_execute(&format!(
            include_str!("keyword_history.sql"),
            first = first,
            total = total
        ))
        .await?;
    if first == 1 {
        c.sql
            .execute(
                "INSERT INTO channel_user(user_id,channel_id,joined_at)
            SELECT 'k'||n,$1,now() FROM generate_series(1,31)n",
                &[&c.id],
            )
            .await?;
        c.sql
            .execute(
                "INSERT INTO push_subscriptions(id,user_id,endpoint,created_at)
            SELECT prefix||user_id,user_id,prefix||user_id,now() FROM channel_user
            CROSS JOIN unnest(ARRAY['fcm:','https://test.invalid/']) prefix
            WHERE channel_id=$1 AND user_id<>$2",
                &[&c.id, &c.sender],
            )
            .await?;
        c.sql.execute("INSERT INTO apns_subscriptions(id,user_id,device_token,environment,revocation_hash,created_at)
            SELECT env||user_id,user_id,user_id,env,'stub',now() FROM channel_user
            CROSS JOIN unnest(ARRAY['sandbox','production']) env
            WHERE channel_id=$1 AND user_id<>$2", &[&c.id,&c.sender]).await?;
        c.sql
            .batch_execute("ANALYZE channel_user, push_subscriptions, apns_subscriptions")
            .await?;
    }
    Ok(())
}

// Reset only this ThreadDb. Top-level counters include nested statements, so do not
// add the synchronization trigger a second time when computing the request total.
pub(super) async fn posts(
    c: &Channel,
    app: &Router,
    workers: usize,
    dir: &Path,
) -> anyhow::Result<Samples> {
    let mut out = Samples::new();
    for round in 0..REPEATS {
        c.sql
            .batch_execute(
                "SELECT pg_stat_statements_reset(0,
            (SELECT oid FROM pg_database WHERE datname=current_database()), 0)",
            )
            .await?;
        let results = try_join_all((0..workers).map(|_| async {
            let id = uuid::Uuid::new_v4().to_string();
            let start = Instant::now();
            send_message(app, &c.sender, &c.id, &id, "Zoo2 イベント", None).await?;
            Ok::<_, anyhow::Error>((id, ms(start)))
        }))
        .await?;
        let mut snapshot = Vec::new();
        let (mut calls, mut blocks, mut elapsed) = (0, 0, 0.);
        let mut work = BTreeMap::new();
        for row in c
            .sql
            .query(
                "SELECT toplevel,query,calls,rows,shared_blks_hit+shared_blks_read,
                temp_blks_written,total_plan_time,total_exec_time FROM pg_stat_statements
                WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
                AND query NOT LIKE '%pg_stat_statements%' AND calls>0",
                &[],
            )
            .await?
        {
            let top: bool = row.get(0);
            let sql: &str = row.get(1);
            let n: i64 = row.get(2);
            let affected: i64 = row.get(3);
            let hits: i64 = row.get(4);
            assert_eq!(row.get::<_, i64>(5), 0, "{sql}");
            let plan: f64 = row.get(6);
            let exec: f64 = row.get(7);
            if top {
                calls += n;
                blocks += hits;
                elapsed += plan + exec;
            }
            if round == 0 {
                snapshot.push(json!({"top":top,"sql":sql,"calls":n,"rows":affected,"blocks":hits,"plan":plan,"exec":exec}));
            }
            for (key, parent, fragment) in [
                (
                    "match",
                    true,
                    "FROM user_notification_keywords WHERE user_id=ids.id",
                ),
                ("prior", false, "SELECT n.id FROM notification_events n"),
                ("save", true, "INSERT INTO notification_events"),
                (
                    "display",
                    false,
                    "SELECT refresh_notification_display(NEW.id)",
                ),
                ("sync", false, "INSERT INTO notifications AS current"),
                ("jobs", true, "INSERT INTO notify_jobs"),
            ] {
                if parent == top && sql.contains(fragment) {
                    assert!(work.insert(key, (n, affected, hits)).is_none());
                }
            }
        }
        if round == 0 {
            std::fs::write(
                dir.join("post.json"),
                serde_json::to_string_pretty(&snapshot)?,
            )?;
        }
        let w = workers as i64;
        for (key, statements, rows, limit) in [
            ("match", 1, RECIPIENTS, 12 * RECIPIENTS + 256),
            // The just-inserted post has no prior notifications to repaint.
            ("prior", 1, 0, 512),
            ("save", 1, RECIPIENTS, INBOX_LIMIT),
            ("display", RECIPIENTS, RECIPIENTS, INBOX_LIMIT),
            // The display update triggers a second projection attempt, but its content is unchanged.
            ("sync", 2 * RECIPIENTS, RECIPIENTS, INBOX_LIMIT),
            ("jobs", 1, RESERVED, QUEUE_LIMIT),
        ] {
            let &(n, affected, hits) = work
                .get(key)
                .unwrap_or_else(|| panic!("missing {key}: {work:?}"));
            assert_eq!((n, affected), (statements * w, rows * w), "{key}: {work:?}");
            assert!(hits <= limit * w, "{key}: {hits} > {limit} x {w}");
            record(
                &mut out,
                &format!("post.{key}.blocks"),
                hits as f64 / w as f64,
            );
        }
        assert!(
            blocks <= POST_LIMIT * w && calls <= 64 * w,
            "{blocks} blocks, {calls} calls, {w} posts"
        );
        record(&mut out, "post.blocks", blocks as f64 / w as f64);
        record(&mut out, "post.calls", calls as f64 / w as f64);
        record(&mut out, "post.db", elapsed / w as f64);
        if workers == 1 {
            reply_plans(c, &results[0].0, &mut out).await?;
        }
        for (id, elapsed) in results {
            record(&mut out, "post", elapsed);
            assert_eq!(c.inbox(&id, &c.reader).await?, [("keyword".into(), false)]);
        }
    }
    Ok(out)
}

// A reply changes the parent display. Replanning its ID lookup must not cause
// the nested display UPDATE to be planned once for each existing notification.
async fn reply_plans(c: &Channel, parent: &str, out: &mut Samples) -> anyhow::Result<()> {
    c.sql
        .batch_execute(
            "BEGIN;
             SET LOCAL plan_cache_mode = force_generic_plan;
             SET LOCAL pg_stat_statements.track = 'all';
             SET LOCAL pg_stat_statements.track_planning = on;
             SELECT pg_stat_statements_reset(0,
                 (SELECT oid FROM pg_database WHERE datname=current_database()), 0)",
        )
        .await?;
    let start = Instant::now();
    c.sql
        .execute(
            "INSERT INTO messages(id,channel_id,user_id,parent_id,content)
             VALUES ($1,$2,$3,$4,'reply')",
            &[&uuid::Uuid::new_v4().to_string(), &c.id, &c.sender, &parent],
        )
        .await?;
    record(out, "reply.sql", ms(start));
    c.sql.batch_execute("ROLLBACK").await?;
    for (name, pattern, calls, limit) in [
        (
            "prior",
            "SELECT n.id FROM notification_events n%",
            2,
            1024 + 8 * RECIPIENTS,
        ),
        (
            "display",
            "UPDATE notification_events n SET display_data=%",
            RECIPIENTS,
            INBOX_LIMIT,
        ),
    ] {
        let row = c
            .sql
            .query_one(
                "SELECT calls,plans,rows,shared_blks_hit+shared_blks_read,
                        temp_blks_written,total_plan_time,total_exec_time
                 FROM pg_stat_statements
                 WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
                   AND NOT toplevel AND query LIKE $1",
                &[&pattern],
            )
            .await?;
        let plans: i64 = row.get(1);
        let blocks: i64 = row.get(3);
        assert_eq!(row.get::<_, i64>(0), calls, "{name}");
        assert_eq!(row.get::<_, i64>(4), 0, "{name} spilled to disk");
        assert!(blocks <= limit, "{name}: {blocks} > {limit}");
        if name == "prior" {
            assert_eq!(plans, 2, "plan only the parent and reply lookups");
            assert_eq!(row.get::<_, i64>(2), RECIPIENTS);
        } else {
            assert!(plans <= 1, "{plans} plans for {calls} display updates");
        }
        record(out, &format!("reply.{name}.blocks"), blocks as f64);
        record(out, &format!("reply.{name}.plans"), plans as f64);
        record(out, &format!("reply.{name}.plan"), row.get(5));
        record(out, &format!("reply.{name}.exec"), row.get(6));
    }
    Ok(())
}

// Execute the same two bulk INSERTs in order. FCM eligibility looks up the new event,
// so the reservation plan must run in the same transaction as the notification plan.
pub(super) async fn writes(
    c: &Channel,
    db: &tokio_postgres::Client,
    out: &mut Samples,
    dir: Option<&Path>,
) -> anyhow::Result<()> {
    for (name, sql) in [
        (
            "inbox",
            include_str!("../../domains/notify/src/insert_channel_notifications.sql"),
        ),
        (
            "reserve",
            include_str!("../../domains/notify/src/push/insert_jobs.sql"),
        ),
    ] {
        let start = Instant::now();
        db.batch_execute(&format!("PREPARE q_{name}(text) AS {sql}"))
            .await?;
        record(out, &format!("{name}.prepare"), ms(start));
    }
    for round in 0..REPEATS {
        let mut events = Vec::new();
        let mut jobs = Vec::new();
        for n in 0..RECIPIENTS {
            let user = if n == 0 {
                c.reader.clone()
            } else {
                format!("k{n}")
            };
            let id = uuid::Uuid::new_v4().to_string();
            events.push(
                json!({"id":id,"user_id":user,"actor_id":c.sender,"channel_id":c.id,
                "message_id":"history", "notification_type":"keyword", "is_read":false,
                "created_at":"2026-12-28 00:00:00", "in_app_only":n%2==1}),
            );
            if n % 2 == 0 {
                jobs.push(json!({"kind":"event","id":id,"recipient":user}));
            }
        }
        let save = dir.filter(|_| round == 0);
        db.batch_execute("BEGIN").await?;
        let (insert, scans) = explain(
            db,
            "inbox",
            &format!("'{}'", json!(events)),
            out,
            save,
            RECIPIENTS as u64,
            INBOX_LIMIT as u64,
        )
        .await?;
        assert!(scans.is_empty());
        assert_eq!(insert[0]["Plan"]["Plans"][0]["Actual Rows"], RECIPIENTS);
        let triggers = insert[0]["Triggers"].as_array().unwrap();
        for name in [
            "notification_events_sync_inbox",
            "notifications_display_insert",
        ] {
            assert!(
                triggers
                    .iter()
                    .any(|t| t["Trigger Name"] == name && t["Calls"] == RECIPIENTS),
                "{triggers:?}"
            );
        }
        let (reserve, scans) = explain(
            db,
            "reserve",
            &format!("'{}'", json!(jobs)),
            out,
            save,
            DEVICES as u64,
            QUEUE_LIMIT as u64,
        )
        .await?;
        db.batch_execute("ROLLBACK").await?;
        assert_eq!(reserve[0]["Plan"]["Tuples Inserted"], RESERVED);
        // DND is evaluated once per recipient. Each remaining recipient has a web
        // and FCM subscription, two APNs environments, and one FCM event lookup.
        let enabled = (PUSH - 1) as u64;
        assert_eq!(scans["user_event_settings_pkey"].0, PUSH as u64);
        for index in [
            "idx_push_subscriptions_user_id",
            "idx_apns_subscriptions_user_id",
        ] {
            assert_eq!(scans[index], (enabled, 2 * enabled));
        }
        assert_eq!(scans["notification_events_pkey"], (enabled, enabled));
    }
    Ok(())
}
