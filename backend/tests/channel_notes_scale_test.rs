//! SCALE_NOTES=300000/1000000; use an empty migrated disposable database.
//! Measures the note API's target-channel work while unrelated note history grows.
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tokio_postgres::NoTls;

const TARGET_NOTES: usize = 50;

fn quoted(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn walk(node: &Value, f: &mut impl FnMut(&Value)) {
    f(node);
    if let Some(children) = node["Plans"].as_array() {
        for child in children {
            walk(child, f);
        }
    }
}

fn work(plan: &Value, bound: f64) -> Value {
    let mut relations = BTreeMap::<String, f64>::new();
    let mut max_sort = 0_f64;
    let mut max_intermediate = 0_f64;
    walk(&plan["Plan"], &mut |node| {
        let loops = node["Actual Loops"].as_f64().unwrap_or(0.);
        let rows = (node["Actual Rows"].as_f64().unwrap_or(0.)
            + node["Rows Removed by Filter"].as_f64().unwrap_or(0.)
            + node["Rows Removed by Index Recheck"].as_f64().unwrap_or(0.))
            * loops;
        max_intermediate = max_intermediate.max(rows);
        if let Some(table) = node["Relation Name"].as_str() {
            *relations.entry(table.into()).or_default() += rows;
        }
        if node["Node Type"] == "Sort" {
            let input: f64 = node["Plans"]
                .as_array()
                .unwrap()
                .iter()
                .map(|child| {
                    child["Actual Rows"].as_f64().unwrap_or(0.)
                        * child["Actual Loops"].as_f64().unwrap_or(0.)
                })
                .sum();
            max_sort = max_sort.max(input);
        }
    });
    let total: f64 = relations.values().sum();
    assert!(
        total <= bound,
        "unrelated note history was scanned: {relations:?} (bound {bound})"
    );
    assert!(
        max_intermediate <= bound,
        "unbounded intermediate work {max_intermediate} (bound {bound})"
    );
    assert!(max_sort <= bound, "unbounded sort input {max_sort}");
    assert_eq!(
        plan["Plan"]["Temp Written Blocks"].as_u64().unwrap_or(0),
        0,
        "disk spill"
    );
    json!({
        "relations": relations,
        "intermediate": max_intermediate,
        "sort_input": max_sort,
        "logical_blocks": plan["Plan"]["Shared Hit Blocks"].as_u64().unwrap_or(0)
            + plan["Plan"]["Shared Read Blocks"].as_u64().unwrap_or(0),
    })
}

async fn measure(
    url: &str,
    name: &str,
    sql: &str,
    args: &[&str],
    bound: f64,
    output: &Option<std::path::PathBuf>,
    metrics: &mut serde_json::Map<String, Value>,
) -> anyhow::Result<()> {
    for (concurrency, plan_kind) in [(1, "custom"), (8, "generic")] {
        let mut plan_max = None;
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..concurrency {
            let url = url.to_owned();
            let sql = sql.to_owned();
            let args = args.iter().map(|value| quoted(value)).collect::<Vec<_>>();
            tasks.spawn(async move {
                let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
                tokio::spawn(connection);
                client
                    .batch_execute(if concurrency == 1 {
                        "SET jit=off;SET plan_cache_mode=force_custom_plan"
                    } else {
                        "SET jit=off;SET plan_cache_mode=force_generic_plan"
                    })
                    .await?;
                client
                    .batch_execute(&format!("PREPARE probe(text,text,text,text,text) AS {sql}"))
                    .await?;
                let mut bind = args.clone();
                bind.resize(5, String::from("''"));
                let mut observed = None;
                for _ in 0..30 {
                    client.batch_execute("BEGIN").await?;
                    let raw = client
                        .simple_query(&format!(
                            "EXPLAIN(ANALYZE,BUFFERS,TIMING OFF,FORMAT JSON) EXECUTE probe({})",
                            bind.join(",")
                        ))
                        .await?;
                    client.batch_execute("ROLLBACK").await?;
                    let plan: Value = serde_json::from_str(
                        raw.iter()
                            .find_map(|message| match message {
                                tokio_postgres::SimpleQueryMessage::Row(row) => row.get(0),
                                _ => None,
                            })
                            .expect("EXPLAIN row"),
                    )?;
                    let current = work(&plan[0], bound);
                    observed = Some(match observed {
                        Some(previous) => merge_work(previous, current),
                        None => current,
                    });
                }
                Ok::<_, anyhow::Error>(observed.expect("measurement"))
            });
        }
        while let Some(value) = tasks.join_next().await {
            let value = value??;
            plan_max = Some(match plan_max {
                Some(previous) => merge_work(previous, value),
                None => value,
            });
        }
        let plan_max = plan_max.expect("measurement");
        let key = format!("{name}/{plan_kind}");
        eprintln!(
            "{key}/{}: rows={} blocks={}",
            if bound > 512.0 { "cleanup" } else { "note" },
            plan_max["relations"]
                .as_object()
                .unwrap()
                .values()
                .map(|value| value.as_f64().unwrap_or(0.))
                .sum::<f64>(),
            plan_max["logical_blocks"]
        );
        if let Some(dir) = output {
            std::fs::write(
                dir.join(format!("{name}_{plan_kind}.json")),
                serde_json::to_vec_pretty(&plan_max)?,
            )?;
        }
        metrics.insert(key, plan_max);
    }
    Ok(())
}

fn merge_work(mut current: Value, next: Value) -> Value {
    for (key, value) in next["relations"].as_object().unwrap() {
        let previous = current["relations"][key].as_f64().unwrap_or(0.);
        current["relations"][key] = json!(previous.max(value.as_f64().unwrap_or(0.)));
    }
    for key in ["intermediate", "sort_input", "logical_blocks"] {
        let previous = current[key].as_f64().unwrap_or(0.);
        current[key] = json!(previous.max(next[key].as_f64().unwrap_or(0.)));
    }
    current
}

#[tokio::test]
#[ignore = "inserts 300k/1m unrelated notes; use an empty migrated database"]
async fn channel_notes_work_is_bounded_by_channel_notes_not_history() -> anyhow::Result<()> {
    let count: usize = std::env::var("SCALE_NOTES")
        .unwrap_or_else(|_| "300000".into())
        .parse()?;
    assert!(count >= 300000);
    let url = backend::config::Config::from_env().database_url;
    let (mut client, connection) = tokio_postgres::connect(&url, NoTls).await?;
    tokio::spawn(connection);
    client
        .batch_execute("SET jit=off; SET statement_timeout='300s'")
        .await?;

    let owner = uuid::Uuid::new_v4().to_string();
    let target_active = uuid::Uuid::new_v4().to_string();
    let target_empty = uuid::Uuid::new_v4().to_string();
    let target_deleted = uuid::Uuid::new_v4().to_string();
    let target_writes = uuid::Uuid::new_v4().to_string();
    let tx = client.transaction().await?;
    tx.execute(
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'Notes scale')",
        &[&owner],
    )
    .await?;
    for (id, name) in [
        (&target_active, "active"),
        (&target_empty, "empty"),
        (&target_deleted, "deleted"),
        (&target_writes, "writes"),
    ] {
        tx.execute(
            "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,false)",
            &[id, &format!("notes_scale_{name}_{}", uuid::Uuid::new_v4().simple()), &owner],
        )
        .await?;
        tx.execute(
            "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
            &[&owner, id],
        )
        .await?;
    }
    tx.batch_execute("SET LOCAL session_replication_role=replica")
        .await?;
    for target in [&target_active, &target_writes] {
        tx.execute(
            "INSERT INTO channel_notes(id,channel_id,title,content,position,version,created_user_id,created_at,updated_at) \
             SELECT 'note-'||$1||'-'||n,$1,'title','content',n,1,$2,now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC' \
             FROM generate_series(0,$3::integer-1)n",
            &[target, &owner, &(TARGET_NOTES as i32)],
        )
        .await?;
    }
    tx.execute(
        "INSERT INTO channel_notes(id,channel_id,title,content,position,deleted_at,version,created_user_id,created_at,updated_at) \
         SELECT 'note-'||$1||'-'||n,$1,'title','content',n, \
           CASE WHEN n < $2 THEN now() AT TIME ZONE 'UTC' - interval '1 hour' \
                ELSE now() AT TIME ZONE 'UTC' - interval '2 days' END, \
           1,$3,now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC' \
         FROM generate_series(0,$4::integer-1)n",
        &[
            &target_deleted,
            &(TARGET_NOTES as i32),
            &owner,
            &((TARGET_NOTES * 2) as i32),
        ],
    )
    .await?;
    // 端数分のチャンネルも作る。切り捨てると、最後のノートが存在しないチャンネルを参照する。
    let other_channels = count.div_ceil(100).max(100);
    tx.execute(
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) \
         SELECT 'other-channel-'||lpad(n::text,9,'0'),'other_'||n,$1,false \
         FROM generate_series(1,$2::integer)n",
        &[&owner, &(other_channels as i32)],
    )
    .await?;
    tx.execute(
        "INSERT INTO channel_notes(id,channel_id,title,content,position,deleted_at,version,created_user_id,created_at,updated_at) \
         SELECT 'other-note-'||lpad(n::text,9,'0'), \
           'other-channel-'||lpad((((n-1)/100)+1)::text,9,'0'), \
           'title','content',(n-1)%100, \
           CASE WHEN n % 10 = 0 THEN now() AT TIME ZONE 'UTC' - interval '2 days' ELSE NULL END, \
           1,$1,now() AT TIME ZONE 'UTC',now() AT TIME ZONE 'UTC' \
         FROM generate_series(1,$2::integer)n",
        &[&owner, &(count as i32)],
    )
    .await?;
    // Grow the link index with unrelated history while leaving the update target unlinked.
    tx.execute(
        "INSERT INTO user_identities(id,user_id,iss,sub) VALUES($1,$1,'https://scale.invalid',$1)",
        &[&owner],
    )
    .await?;
    tx.execute(
        "INSERT INTO channel_note_zeee_links(note_id,channel_id,page_id,identity_id,synced_version) \
         SELECT id,channel_id,gen_random_uuid(),$1,version FROM channel_notes \
         WHERE id LIKE 'other-note-%' AND deleted_at IS NULL",
        &[&owner],
    )
    .await?;
    tx.batch_execute("SET LOCAL session_replication_role=origin")
        .await?;
    tx.commit().await?;
    client.batch_execute("ANALYZE").await?;

    let output = std::env::var_os("SCALE_PLAN_DIR").map(std::path::PathBuf::from);
    if let Some(dir) = &output {
        std::fs::create_dir_all(dir)?;
    }
    let active_note = format!("note-{target_active}-0");
    let mut metrics = serde_json::Map::new();
    // Probes bind the target ids as parameters, exactly like the production
    // statements: custom samples (concurrency 1) plan with the bound values and
    // generic samples (concurrency 8) plan without them. All 12 conditions
    // (including the deep-page condition) are recorded per plan mode in
    // work.json so compare-channel-notes-work.py compares both plans and
    // deep-page conditions across scales.
    // The active list returns metadata only; the ordering CTE computes the
    // channel-wide order token in the same statement (K <= 500 active notes).
    let list = "WITH ordering AS (\
            SELECT md5(COALESCE(string_agg(position::text || ':' || encode(convert_to(id, 'UTF8'), 'hex'), ',' ORDER BY position, id), '')) AS order_token \
            FROM channel_notes WHERE channel_id = $1 AND deleted_at IS NULL\
        ), page AS (\
            SELECT id, channel_id, title, position, version, created_user_id, \
                   to_char(created_at, 'YYYY-MM-DD') || 'T' || to_char(created_at, 'HH24:MI:SS.MS') AS created_at, \
                   to_char(updated_at, 'YYYY-MM-DD') || 'T' || to_char(updated_at, 'HH24:MI:SS.MS') AS updated_at \
            FROM channel_notes \
            WHERE channel_id = $1 AND deleted_at IS NULL \
              AND (CASE WHEN $2 = '' THEN true ELSE (position, id) > ($2::integer, $3) END) \
            ORDER BY position, id LIMIT $4::integer\
        ) \
        SELECT page.id, page.channel_id, page.title, page.position, page.version, \
               page.created_user_id, page.created_at, page.updated_at, ordering.order_token \
        FROM ordering LEFT JOIN page ON true \
        ORDER BY page.position, page.id";
    measure(
        &url,
        "notes_list",
        list,
        &[target_active.as_str(), "", "", "50"],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    measure(
        &url,
        "notes_list_empty",
        list,
        &[target_empty.as_str(), "", "", "50"],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    // A deep page continues near the end of the channel's active notes with a
    // non-empty after cursor ((position, id) of the 41st of 50 notes).
    let active_note_40 = format!("note-{target_active}-40");
    measure(
        &url,
        "notes_list_deep",
        list,
        &[target_active.as_str(), "40", active_note_40.as_str(), "10"],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    let show = "SELECT id, channel_id, title, content, position, deleted_at, version, created_user_id, created_at, updated_at \
         FROM channel_notes \
         WHERE id=$1 AND channel_id=$2 AND deleted_at IS NULL";
    measure(
        &url,
        "notes_show",
        show,
        &[active_note.as_str(), target_active.as_str()],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    let position = "SELECT COALESCE(MAX(position), -1) + 1 AS position \
         FROM channel_notes WHERE channel_id = $1 AND deleted_at IS NULL";
    measure(
        &url,
        "notes_position",
        position,
        &[target_active.as_str()],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    let update = "UPDATE channel_notes SET title = 'updated', content = 'updated', version = version + 1, \
         updated_at = statement_timestamp() AT TIME ZONE 'UTC' \
         WHERE id = $1 AND channel_id = $2 AND version = $3::integer AND deleted_at IS NULL \
         AND NOT EXISTS (SELECT FROM channel_note_zeee_links WHERE note_id = $1) RETURNING id";
    measure(
        &url,
        "notes_update",
        update,
        &[active_note.as_str(), target_active.as_str(), "1"],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    // 削除は物理削除。主キーで 1 行だけを消す。
    let delete = "DELETE FROM channel_notes \
         WHERE id = $1 AND channel_id = $2 AND version = $3::integer AND deleted_at IS NULL RETURNING id";
    measure(
        &url,
        "notes_delete",
        delete,
        &[active_note.as_str(), target_active.as_str(), "1"],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    let reorder_update =
        "UPDATE channel_notes SET position = $3::integer WHERE id = $1 AND channel_id = $2";
    measure(
        &url,
        "notes_reorder_update",
        reorder_update,
        &[active_note.as_str(), target_active.as_str(), "0"],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    let cleanup_page = "WITH page AS MATERIALIZED (SELECT id FROM channels WHERE id > $1 ORDER BY id LIMIT $2::integer) \
         SELECT page.id, expired.id IS NOT NULL AS eligible FROM page \
         LEFT JOIN LATERAL (SELECT id FROM channel_notes WHERE channel_id = page.id \
           AND deleted_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours' \
           ORDER BY deleted_at, id LIMIT 1) expired ON true ORDER BY page.id";
    measure(
        &url,
        "notes_cleanup_page",
        cleanup_page,
        &["", "100"],
        2048.,
        &output,
        &mut metrics,
    )
    .await?;
    // The production cleanup reads a bounded candidate window before locking,
    // so locked rows cannot extend the scan.
    let cleanup_delete = "WITH candidates AS MATERIALIZED (\
         SELECT id FROM channel_notes WHERE channel_id = $1 \
           AND deleted_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours' \
         ORDER BY deleted_at, id LIMIT $2::integer\
     ), locked AS (\
         SELECT c.id FROM candidates c JOIN channel_notes n ON n.id = c.id \
         FOR UPDATE OF n SKIP LOCKED\
     ) DELETE FROM channel_notes WHERE id IN (SELECT id FROM locked)";
    measure(
        &url,
        "notes_cleanup_delete",
        cleanup_delete,
        &[target_deleted.as_str(), "100"],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    let plaintext_check = "SELECT encrypted FROM channels WHERE id = $1 FOR SHARE";
    measure(
        &url,
        "notes_plaintext_check",
        plaintext_check,
        &[target_active.as_str()],
        16.,
        &output,
        &mut metrics,
    )
    .await?;
    let encrypt_check = "SELECT (EXISTS (SELECT 1 FROM channel_notes WHERE channel_id = $1 AND deleted_at IS NULL) \
         OR EXISTS (SELECT 1 FROM channel_notes WHERE channel_id = $1 \
           AND deleted_at >= (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours'))";
    measure(
        &url,
        "notes_encrypt_check",
        encrypt_check,
        &[target_active.as_str()],
        256.,
        &output,
        &mut metrics,
    )
    .await?;
    if let Some(dir) = &output {
        std::fs::write(dir.join("work.json"), serde_json::to_vec_pretty(&metrics)?)?;
    }
    Ok(())
}

async fn api_request(
    app: &axum::Router,
    method: &str,
    path: &str,
    actor: &str,
    body: Value,
) -> (axum::http::StatusCode, Value) {
    use axum::body::{Body, to_bytes};
    use tower::ServiceExt;
    let response = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .header("X-Dev-User", actor)
                .body(Body::from(if body.is_null() {
                    String::new()
                } else {
                    body.to_string()
                }))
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

fn stats(mut times: Vec<f64>) -> Value {
    times.sort_by(f64::total_cmp);
    let p50 = times[times.len() / 2];
    let p95 = times[(times.len() * 95 / 100).min(times.len() - 1)];
    let max = *times.last().unwrap();
    json!({"samples": times.len(), "p50_ms": p50, "p95_ms": p95, "max_ms": max})
}

async fn bench_static(
    app: &axum::Router,
    actor: &str,
    method: &str,
    path: &str,
    body: Value,
    concurrency: usize,
    name: &str,
    api: &mut serde_json::Map<String, Value>,
) -> anyhow::Result<()> {
    let mut times = Vec::new();
    for _ in 0..30 {
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..concurrency {
            let app = app.clone();
            let actor = actor.to_owned();
            let method = method.to_owned();
            let path = path.to_owned();
            let body = body.clone();
            tasks.spawn(async move {
                let started = std::time::Instant::now();
                let (status, value) = api_request(&app, &method, &path, &actor, body).await;
                assert_eq!(status, axum::http::StatusCode::OK, "{value}");
                Ok::<_, anyhow::Error>(started.elapsed().as_secs_f64() * 1000.)
            });
        }
        while let Some(value) = tasks.join_next().await {
            times.push(value??);
        }
    }
    let summary = stats(times);
    eprintln!("API {name} c={concurrency}: {summary}");
    api.insert(format!("{name}/c{concurrency}"), summary);
    Ok(())
}

async fn bench_update(
    app: &axum::Router,
    actor: &str,
    writes: &str,
    ids: &[String],
    offset: usize,
    concurrency: usize,
    api: &mut serde_json::Map<String, Value>,
) -> anyhow::Result<()> {
    let mut times = Vec::new();
    for round in 0..30 {
        let mut tasks = tokio::task::JoinSet::new();
        for worker in 0..concurrency {
            let app = app.clone();
            let actor = actor.to_owned();
            let path = format!("/api/channels/{writes}/notes/{}", ids[offset + worker]);
            let body = json!({"title":"updated","content":"updated","version":round + 1});
            tasks.spawn(async move {
                let started = std::time::Instant::now();
                let (status, value) = api_request(&app, "PATCH", &path, &actor, body).await;
                assert_eq!(status, axum::http::StatusCode::OK, "{value}");
                Ok::<_, anyhow::Error>(started.elapsed().as_secs_f64() * 1000.)
            });
        }
        while let Some(value) = tasks.join_next().await {
            times.push(value??);
        }
    }
    let summary = stats(times);
    eprintln!("API notes_update c={concurrency}: {summary}");
    api.insert(format!("notes_update/c{concurrency}"), summary);
    Ok(())
}

async fn bench_create_delete(
    app: &axum::Router,
    actor: &str,
    writes: &str,
    concurrency: usize,
    api: &mut serde_json::Map<String, Value>,
) -> anyhow::Result<()> {
    let path = format!("/api/channels/{writes}/notes");
    let mut times = Vec::new();
    for _ in 0..30 {
        // 削除は物理削除で復元できないので、各回の対象を先にすべて作成する。作成の待ち時間を
        // 削除の計測に混ぜないため、作成が終わってから削除をまとめて始める。有効ノート数は変わらない。
        let mut targets = Vec::new();
        for _ in 0..concurrency {
            let (status, value) = api_request(
                app,
                "POST",
                &path,
                actor,
                json!({"title":"bench","content":"bench"}),
            )
            .await;
            assert_eq!(status, axum::http::StatusCode::OK, "{value}");
            targets.push((
                value["data"]["id"].as_str().unwrap().to_owned(),
                value["data"]["version"].as_i64().unwrap(),
            ));
        }
        let mut tasks = tokio::task::JoinSet::new();
        for (id, version) in targets {
            let app = app.clone();
            let actor = actor.to_owned();
            let item = format!("{path}/{id}");
            tasks.spawn(async move {
                let started = std::time::Instant::now();
                let (status, value) = api_request(
                    &app,
                    "DELETE",
                    &item,
                    &actor,
                    json!({"permanent":true,"version":version}),
                )
                .await;
                assert_eq!(status, axum::http::StatusCode::OK, "{value}");
                Ok::<_, anyhow::Error>(started.elapsed().as_secs_f64() * 1000.)
            });
        }
        while let Some(value) = tasks.join_next().await {
            times.push(value??);
        }
    }
    let summary = stats(times);
    eprintln!("API notes_delete c={concurrency}: {summary}");
    api.insert(format!("notes_delete/c{concurrency}"), summary);
    Ok(())
}

async fn bench_reorder(
    app: &axum::Router,
    actor: &str,
    active: &str,
    api: &mut serde_json::Map<String, Value>,
) -> anyhow::Result<()> {
    let mut times = Vec::new();
    for _ in 0..30 {
        let (status, value) = api_request(
            app,
            "GET",
            &format!("/api/channels/{active}/notes"),
            actor,
            Value::Null,
        )
        .await;
        assert_eq!(status, axum::http::StatusCode::OK, "{value}");
        let ids: Vec<String> = value["data"]
            .as_array()
            .unwrap()
            .iter()
            .map(|note| note["id"].as_str().unwrap().to_owned())
            .collect();
        let mut reversed = ids.clone();
        reversed.reverse();
        let started = std::time::Instant::now();
        let (status, value) = api_request(
            app,
            "PATCH",
            &format!("/api/channels/{active}/notes/order"),
            actor,
            json!({"expected_note_ids":ids,"note_ids":reversed}),
        )
        .await;
        assert_eq!(status, axum::http::StatusCode::OK, "{value}");
        times.push(started.elapsed().as_secs_f64() * 1000.);
    }
    let summary = stats(times);
    eprintln!("API notes_reorder c=1: {summary}");
    api.insert("notes_reorder/c1".into(), summary);
    Ok(())
}

async fn bench_cleanup(
    db: toasty::Db,
    concurrency: usize,
    api: &mut serde_json::Map<String, Value>,
) -> anyhow::Result<()> {
    let mut times = Vec::new();
    for _ in 0..30 {
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..concurrency {
            let db = db.clone();
            tasks.spawn(async move {
                let started = std::time::Instant::now();
                backend::routes::channel_notes::purge_expired_notes(&db)
                    .await
                    .map_err(|error| anyhow::anyhow!("{error}"))?;
                Ok::<_, anyhow::Error>(started.elapsed().as_secs_f64() * 1000.)
            });
        }
        while let Some(value) = tasks.join_next().await {
            times.push(value??);
        }
    }
    let summary = stats(times);
    eprintln!("API notes_cleanup c={concurrency}: {summary}");
    api.insert(format!("notes_cleanup/c{concurrency}"), summary);
    Ok(())
}

#[tokio::test]
#[ignore = "measure the note API on the committed channel_notes_scale_test fixture"]
async fn persisted_channel_notes_api_budget() -> anyhow::Result<()> {
    use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let (client, connection) = tokio_postgres::connect(&config.database_url, NoTls).await?;
    tokio::spawn(connection);
    let row = client
        .query_one(
            "SELECT id, created_user_id FROM channels WHERE channel_name LIKE 'notes_scale_active_%' LIMIT 1",
            &[],
        )
        .await?;
    let active: String = row.get(0);
    let owner: String = row.get(1);
    let empty: String = client
        .query_one(
            "SELECT id FROM channels WHERE channel_name LIKE 'notes_scale_empty_%' LIMIT 1",
            &[],
        )
        .await?
        .get(0);
    let writes: String = client
        .query_one(
            "SELECT id FROM channels WHERE channel_name LIKE 'notes_scale_writes_%' LIMIT 1",
            &[],
        )
        .await?
        .get(0);
    let empty_list = uuid::Uuid::new_v4().to_string();
    client
        .execute(
            "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,false)",
            &[
                &empty_list,
                &format!("notes_scale_listempty_{}", uuid::Uuid::new_v4().simple()),
                &owner,
            ],
        )
        .await?;
    client
        .execute(
            "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
            &[&owner, &empty_list],
        )
        .await?;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    // API-created notes have UUID ids accepted by the note path parser; the
    // fixture's readable ids are only for SQL plan measurements.
    let mut note_ids = Vec::new();
    for _ in 0..8 {
        let (status, value) = api_request(
            &app,
            "POST",
            &format!("/api/channels/{writes}/notes"),
            &owner,
            json!({"title":"seed","content":"seed"}),
        )
        .await;
        assert_eq!(status, axum::http::StatusCode::OK, "{value}");
        note_ids.push(value["data"]["id"].as_str().unwrap().to_owned());
    }
    let mut api = serde_json::Map::new();
    for concurrency in [1, 8] {
        client
            .execute(
                "UPDATE channel_notes SET version=1 \
                 WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb))",
                &[&serde_json::json!(note_ids).to_string()],
            )
            .await?;
        bench_static(
            &app,
            &owner,
            "GET",
            &format!("/api/channels/{active}/notes"),
            Value::Null,
            concurrency,
            "notes_list",
            &mut api,
        )
        .await?;
        bench_static(
            &app,
            &owner,
            "GET",
            &format!("/api/channels/{empty_list}/notes"),
            Value::Null,
            concurrency,
            "notes_list_empty",
            &mut api,
        )
        .await?;
        bench_static(
            &app,
            &owner,
            "GET",
            &format!("/api/channels/{writes}/notes/{}", note_ids[0]),
            Value::Null,
            concurrency,
            "notes_show",
            &mut api,
        )
        .await?;
        bench_static(
            &app,
            &owner,
            "POST",
            &format!("/api/channels/{empty}/notes"),
            json!({"title":"api","content":"api"}),
            concurrency,
            "notes_create",
            &mut api,
        )
        .await?;
        bench_update(&app, &owner, &writes, &note_ids, 0, concurrency, &mut api).await?;
        bench_create_delete(&app, &owner, &writes, concurrency, &mut api).await?;
        bench_cleanup(db.clone(), concurrency, &mut api).await?;
    }
    bench_reorder(&app, &owner, &active, &mut api).await?;
    if let Some(dir) = std::env::var_os("SCALE_PLAN_DIR").map(std::path::PathBuf::from) {
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("api.json"), serde_json::to_vec_pretty(&api)?)?;
    }
    Ok(())
}

async fn database_deadlocks(client: &tokio_postgres::Client) -> anyhow::Result<i64> {
    Ok(client
        .query_one(
            "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()",
            &[],
        )
        .await?
        .get(0))
}

/// 削除 API の時間を、接続待ち・SQL（回数・DB 時間・ロック待ち）・計画と実行・SQL 往復に分けて記録する。
/// `docs/query-design.md` の「準備・計画・実行、接続待ち、SQL 往復、API 時間を別に残す」に対応する。
#[tokio::test]
#[ignore = "measure the note delete breakdown on the committed channel_notes_scale_test fixture"]
async fn persisted_channel_notes_delete_breakdown() -> anyhow::Result<()> {
    use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let (client, connection) = tokio_postgres::connect(&config.database_url, NoTls).await?;
    tokio::spawn(connection);
    let row = client
        .query_one(
            "SELECT id, created_user_id FROM channels WHERE channel_name LIKE 'notes_scale_writes_%' LIMIT 1",
            &[],
        )
        .await?;
    let writes: String = row.get(0);
    let owner: String = row.get(1);
    // compose と CI は pg_stat_statements を preload する。リクエストごとの SQL の回数と DB 時間に使う。
    client
        .batch_execute("CREATE EXTENSION IF NOT EXISTS pg_stat_statements")
        .await?;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    let path = format!("/api/channels/{writes}/notes");
    let stat_filter = "dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) \
         AND query NOT LIKE '%pg_stat_statements%' AND query NOT LIKE '%pg_stat_database%'";
    let mut out = serde_json::Map::new();
    for concurrency in [1usize, 8] {
        let deadlocks_before = database_deadlocks(&client).await?;
        let mut api_times = Vec::new();
        let mut acquire_times = Vec::new();
        let mut statements_per_request = Vec::new();
        let mut db_ms_per_request = Vec::new();
        // 各文の実行時間（ロック待ちを含む）。pg_stat_statements は要求ごとの値を持たないので、
        // 回（同時数ぶんの削除要求）ごとの平均と最大を記録する。各文は 1 要求に 1 回だけ実行される。
        let mut advisory_mean = Vec::new();
        let mut advisory_max = Vec::new();
        let mut delete_mean = Vec::new();
        let mut delete_max = Vec::new();
        // 書き込みの認可は実行者のメンバーシップ行を FOR UPDATE する。同じ実行者の同時書き込みはここで待つ。
        let mut membership_mean = Vec::new();
        let mut membership_max = Vec::new();
        for _ in 0..30 {
            // 接続待ちの代替値: 削除要求の前に、API と同じプール (`toasty::Db`) から同じ同時数で
            // 接続を取り出す時間。プールは toasty の内部にあり、削除要求の中の待ちは直接測れない。
            let mut tasks = tokio::task::JoinSet::new();
            for _ in 0..concurrency {
                let mut db = db.clone();
                tasks.spawn(async move {
                    let started = std::time::Instant::now();
                    let tx = db.transaction().await?;
                    let elapsed = started.elapsed().as_secs_f64() * 1000.;
                    tx.rollback().await?;
                    Ok::<_, anyhow::Error>(elapsed)
                });
            }
            while let Some(value) = tasks.join_next().await {
                acquire_times.push(value??);
            }
            // 対象は先にすべて作成し、作成の SQL を統計に混ぜない。
            let mut targets = Vec::new();
            for _ in 0..concurrency {
                let (status, value) = api_request(
                    &app,
                    "POST",
                    &path,
                    &owner,
                    json!({"title":"bench","content":"bench"}),
                )
                .await;
                assert_eq!(status, axum::http::StatusCode::OK, "{value}");
                targets.push((
                    value["data"]["id"].as_str().unwrap().to_owned(),
                    value["data"]["version"].as_i64().unwrap(),
                ));
            }
            client
                .batch_execute(
                    // 同じインスタンスのほかの DB の統計は消さない。
                    "SELECT pg_stat_statements_reset(0, (SELECT oid FROM pg_database WHERE datname = current_database()), 0)",
                )
                .await?;
            let mut tasks = tokio::task::JoinSet::new();
            for (id, version) in targets {
                let app = app.clone();
                let actor = owner.clone();
                let item = format!("{path}/{id}");
                tasks.spawn(async move {
                    let started = std::time::Instant::now();
                    let (status, value) = api_request(
                        &app,
                        "DELETE",
                        &item,
                        &actor,
                        json!({"permanent":true,"version":version}),
                    )
                    .await;
                    assert_eq!(status, axum::http::StatusCode::OK, "{value}");
                    Ok::<_, anyhow::Error>(started.elapsed().as_secs_f64() * 1000.)
                });
            }
            while let Some(value) = tasks.join_next().await {
                api_times.push(value??);
            }
            let row = client
                .query_one(
                    &format!(
                        "SELECT COALESCE(sum(calls), 0)::float8, COALESCE(sum(total_exec_time), 0)::float8, \
                           COALESCE(max(mean_exec_time) FILTER (WHERE query LIKE '%pg_advisory_xact_lock%'), 0)::float8, \
                           COALESCE(max(max_exec_time) FILTER (WHERE query LIKE '%pg_advisory_xact_lock%'), 0)::float8, \
                           COALESCE(max(mean_exec_time) FILTER (WHERE query LIKE 'DELETE FROM channel_notes%'), 0)::float8, \
                           COALESCE(max(max_exec_time) FILTER (WHERE query LIKE 'DELETE FROM channel_notes%'), 0)::float8, \
                           COALESCE(max(mean_exec_time) FILTER (WHERE query LIKE 'SELECT user_id FROM channel_user%FOR UPDATE'), 0)::float8, \
                           COALESCE(max(max_exec_time) FILTER (WHERE query LIKE 'SELECT user_id FROM channel_user%FOR UPDATE'), 0)::float8 \
                         FROM pg_stat_statements WHERE {stat_filter}"
                    ),
                    &[],
                )
                .await?;
            let calls: f64 = row.get(0);
            let total: f64 = row.get(1);
            statements_per_request.push(calls / concurrency as f64);
            db_ms_per_request.push(total / concurrency as f64);
            advisory_mean.push(row.get(2));
            advisory_max.push(row.get(3));
            delete_mean.push(row.get(4));
            delete_max.push(row.get(5));
            membership_mean.push(row.get(6));
            membership_max.push(row.get(7));
        }
        let deadlocks_after = database_deadlocks(&client).await?;
        let summary = json!({
            "api": stats(api_times),
            "pool_acquire_proxy": stats(acquire_times),
            "statements_per_request_round_mean": stats(statements_per_request),
            "db_exec_ms_per_request_round_mean": stats(db_ms_per_request),
            "membership_lock_stmt_round_mean": stats(membership_mean),
            "membership_lock_stmt_round_max": stats(membership_max),
            "advisory_lock_stmt_round_mean": stats(advisory_mean),
            "advisory_lock_stmt_round_max": stats(advisory_max),
            "delete_stmt_round_mean": stats(delete_mean),
            "delete_stmt_round_max": stats(delete_max),
            "deadlocks": deadlocks_after - deadlocks_before,
        });
        eprintln!("DELETE breakdown c={concurrency}: {summary}");
        out.insert(format!("c{concurrency}"), summary);
    }

    // 準備・計画・実行と SQL 往復: 新しい接続（準備）で、削除の SQL を初回と再実行で 30 回ずつ測る。
    // 計画と実行は EXPLAIN ANALYZE の Planning/Execution Time、往復はクライアントから見た DELETE 1 文の時間。
    // どちらも ROLLBACK して、対象のノートは消さない。
    let note: (String, i32) = {
        let (status, value) = api_request(
            &app,
            "POST",
            &path,
            &owner,
            json!({"title":"bench","content":"bench"}),
        )
        .await;
        assert_eq!(status, axum::http::StatusCode::OK, "{value}");
        (
            value["data"]["id"].as_str().unwrap().to_owned(),
            value["data"]["version"].as_i64().unwrap() as i32,
        )
    };
    let delete_sql = "DELETE FROM channel_notes WHERE id = $1 AND channel_id = $2 AND version = $3 AND deleted_at IS NULL RETURNING id";
    let started = std::time::Instant::now();
    let (probe, connection) = tokio_postgres::connect(&config.database_url, NoTls).await?;
    tokio::spawn(connection);
    let connect_ms = started.elapsed().as_secs_f64() * 1000.;
    // EXPLAIN の結果は json 型なので、文字列で受け取れる simple_query に値を埋め込んで実行する。
    let explain = format!(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) DELETE FROM channel_notes WHERE id = {} AND channel_id = {} \
         AND version = {} AND deleted_at IS NULL RETURNING id",
        quoted(&note.0),
        quoted(&writes),
        note.1
    );
    let statement = probe.prepare(delete_sql).await?;
    let mut planning = Vec::new();
    let mut execution = Vec::new();
    let mut round_trip = Vec::new();
    let mut first = serde_json::Map::new();
    for run in 0..30 {
        probe.batch_execute("BEGIN").await?;
        let raw = probe.simple_query(&explain).await?;
        probe.batch_execute("ROLLBACK").await?;
        let plan: Value = serde_json::from_str(
            raw.iter()
                .find_map(|message| match message {
                    tokio_postgres::SimpleQueryMessage::Row(row) => row.get(0),
                    _ => None,
                })
                .expect("EXPLAIN row"),
        )?;
        let plan_ms = plan[0]["Planning Time"].as_f64().unwrap_or(0.);
        let exec_ms = plan[0]["Execution Time"].as_f64().unwrap_or(0.);
        probe.batch_execute("BEGIN").await?;
        let started = std::time::Instant::now();
        let deleted = probe
            .query(&statement, &[&note.0, &writes, &note.1])
            .await?;
        let trip_ms = started.elapsed().as_secs_f64() * 1000.;
        probe.batch_execute("ROLLBACK").await?;
        assert_eq!(deleted.len(), 1);
        if run == 0 {
            first.insert("planning_ms".into(), json!(plan_ms));
            first.insert("execution_ms".into(), json!(exec_ms));
            first.insert("round_trip_ms".into(), json!(trip_ms));
        }
        planning.push(plan_ms);
        execution.push(exec_ms);
        round_trip.push(trip_ms);
    }
    let sql = json!({
        "connect_ms": connect_ms,
        "first": first,
        "planning": stats(planning),
        "execution": stats(execution),
        "round_trip": stats(round_trip),
    });
    eprintln!("DELETE sql: {sql}");
    out.insert("sql".into(), sql);
    if let Some(dir) = std::env::var_os("SCALE_PLAN_DIR").map(std::path::PathBuf::from) {
        std::fs::create_dir_all(&dir)?;
        std::fs::write(
            dir.join("delete_breakdown.json"),
            serde_json::to_vec_pretty(&out)?,
        )?;
    }
    Ok(())
}

/// 模擬 AuthZ・模擬 Zeee を使い、`GET /api/channels/{channel_id}/zeee-notes` 経由で
/// Zeee 資格情報の更新（save）と 429 時の復元（restore）を 30 万件・100 万件規模で計測する。
/// `docs/query-design.md` の API 全体応答時間・発行クエリ数・合計 DB 時間・接続取得代替値・デッドロックに対応する。
#[tokio::test]
#[ignore = "inserts 300k/1m Zeee OAuth accounts; use an empty migrated database with pg_stat_statements"]
async fn zeee_oauth_rotation_api_budget() -> anyhow::Result<()> {
    use backend::{
        config::Config,
        db::init_db,
        routes::{channel_notes::zeee::Client, create_router},
        state::AppState,
    };
    use wiremock::{
        Mock, MockServer, Request, ResponseTemplate,
        matchers::{method, path},
    };

    let count: usize = std::env::var("SCALE_ACCOUNTS")
        .unwrap_or_else(|_| "300000".into())
        .parse()?;
    assert!(count >= 300000);

    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let (mut pg, connection) = tokio_postgres::connect(&config.database_url, NoTls).await?;
    tokio::spawn(connection);
    pg.batch_execute(
        "SET jit=off; SET statement_timeout='300s'; CREATE EXTENSION IF NOT EXISTS pg_stat_statements",
    )
    .await?;

    let server = MockServer::start().await;
    let issuer = server.uri();
    let client = Client::new(server.uri(), issuer.clone(), "test-client".into(), [7; 32])?;
    let channel_id = uuid::Uuid::new_v4().to_string();
    let channel_name = format!("zeee_scale_{}", uuid::Uuid::new_v4().simple());

    let target_user = |idx: usize| format!("00000000-0000-4000-8000-{idx:012}");
    {
        let tx = pg.transaction().await?;
        tx.batch_execute("SET LOCAL session_replication_role = replica")
            .await?;
        tx.execute(
            "INSERT INTO users(id,user_name,display_name) \
             SELECT CASE WHEN i<=8 THEN '00000000-0000-4000-8000-'||lpad(i::text,12,'0') ELSE 'u'||i END, \
                    'u'||i,'u' FROM generate_series(1,$1::integer) i",
            &[&(count as i32)],
        )
        .await?;
        tx.execute(
            "INSERT INTO user_identities(id,user_id,iss,sub) \
             SELECT 'i'||i, \
                    CASE WHEN i<=8 THEN '00000000-0000-4000-8000-'||lpad(i::text,12,'0') ELSE 'u'||i END, \
                    $2,'sub-'||i FROM generate_series(1,$1::integer) i",
            &[&(count as i32), &issuer],
        )
        .await?;
        tx.execute(
            "INSERT INTO zeee_oauth_accounts(identity_id,revision,credentials,expires_at) \
             SELECT 'i'||i, md5(i::text)::uuid, repeat('x',256), now()+interval '1 hour' \
             FROM generate_series(9,$1::integer) i",
            &[&(count as i32)],
        )
        .await?;
        tx.execute(
            "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$2,$3,false)",
            &[&channel_id, &channel_name, &target_user(1)],
        )
        .await?;
        tx.execute(
            "INSERT INTO channel_user(user_id,channel_id,joined_at) \
             SELECT '00000000-0000-4000-8000-'||lpad(i::text,12,'0'),$1,now() \
             FROM generate_series(1,8) i",
            &[&channel_id],
        )
        .await?;
        tx.commit().await?;
    }
    pg.batch_execute(
        "ANALYZE users; ANALYZE user_identities; ANALYZE zeee_oauth_accounts; \
         ANALYZE channels; ANALYZE channel_user; ANALYZE channel_note_zeee_links;",
    )
    .await?;

    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()))
        .layer(axum::Extension(client.clone()));

    // 1..=8 の対象アカウントに実 OAuth コールバック経路で有効な暗号化資格情報を登録する。
    for idx in 1..=8usize {
        let actor = target_user(idx);
        let (status, start) = api_request(
            &app,
            "POST",
            &format!("/api/channels/{channel_id}/zeee-oauth"),
            &actor,
            Value::Null,
        )
        .await;
        assert_eq!(status, axum::http::StatusCode::OK, "{start}");
        let auth = reqwest::Url::parse(start["authorize_url"].as_str().unwrap())?;
        let state = auth
            .query_pairs()
            .find(|(k, _)| k == "state")
            .unwrap()
            .1
            .into_owned();
        let _token_guard = Mock::given(method("POST"))
            .and(path("/oauth2/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "access_token": format!("at-{idx}"),
                "refresh_token": format!("rt-{idx}"),
                "token_type": "Bearer",
                "expires_in": 3600,
            })))
            .mount_as_scoped(&server)
            .await;
        let _userinfo_guard = Mock::given(method("GET"))
            .and(path("/oauth2/userinfo"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "sub": format!("sub-{idx}") })),
            )
            .mount_as_scoped(&server)
            .await;
        let (cb_status, _) = api_request(
            &app,
            "GET",
            &format!("/api/zeee/oauth/callback?code=init-{idx}&state={state}"),
            &actor,
            Value::Null,
        )
        .await;
        assert_eq!(cb_status, axum::http::StatusCode::SEE_OTHER);
    }

    let endpoint = format!("/api/channels/{channel_id}/zeee-notes");
    let stat_filter = "dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) \
         AND query NOT LIKE '%pg_stat_statements%' AND query NOT LIKE '%pg_stat_database%'";
    let mut out = serde_json::Map::new();

    for mode in ["save", "restore"] {
        server.reset().await;
        if mode == "save" {
            Mock::given(method("POST"))
                .and(path("/oauth2/token"))
                .respond_with(|req: &Request| {
                    let body = std::str::from_utf8(&req.body).unwrap_or("");
                    let idx = body
                        .split('&')
                        .find_map(|pair| pair.strip_prefix("refresh_token=rt-"))
                        .unwrap_or("1");
                    ResponseTemplate::new(200).set_body_json(json!({
                        "access_token": format!("at-{idx}"),
                        "refresh_token": format!("rt-{idx}"),
                        "token_type": "Bearer",
                        "expires_in": 3600,
                    }))
                })
                .mount(&server)
                .await;
            Mock::given(method("GET"))
                .and(path("/oauth2/userinfo"))
                .respond_with(|req: &Request| {
                    let idx = req
                        .headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.strip_prefix("Bearer at-"))
                        .unwrap_or("1");
                    ResponseTemplate::new(200).set_body_json(json!({ "sub": format!("sub-{idx}") }))
                })
                .mount(&server)
                .await;
            Mock::given(method("POST"))
                .and(path("/pages"))
                .respond_with(
                    ResponseTemplate::new(200)
                        .set_body_json(json!({ "pages": [], "cursor": null })),
                )
                .mount(&server)
                .await;
        } else {
            Mock::given(method("POST"))
                .and(path("/oauth2/token"))
                .respond_with(ResponseTemplate::new(429))
                .mount(&server)
                .await;
        }

        let expected_status = if mode == "save" {
            axum::http::StatusCode::OK
        } else {
            axum::http::StatusCode::BAD_GATEWAY
        };

        for concurrency in [1usize, 8] {
            let deadlocks_before = database_deadlocks(&pg).await?;
            let mut api_times = Vec::new();
            let mut first_api_ms = 0.0_f64;
            let mut acquire_times = Vec::new();
            let mut first_acquire_ms = 0.0_f64;
            let mut statements_per_request = Vec::new();
            let mut db_ms_per_request = Vec::new();
            let mut first_db_ms_per_request = 0.0_f64;
            let mut cte_update_mean = Vec::new();
            let mut cte_update_max = Vec::new();

            for round in 0..30usize {
                // 対象アカウントの期限を切って毎回トークン更新経路を通す（計測前の準備 SQL）。
                pg.execute(
                    "UPDATE zeee_oauth_accounts \
                     SET expires_at = now() - interval '1 minute', refreshing_until = NULL \
                     WHERE identity_id IN (SELECT 'i'||k FROM generate_series(1,$1::integer) k)",
                    &[&(concurrency as i32)],
                )
                .await?;

                let before_credentials: Vec<(String, String)> = if mode == "restore" {
                    pg.query(
                        "SELECT identity_id, credentials FROM zeee_oauth_accounts \
                         WHERE identity_id IN (SELECT 'i'||k FROM generate_series(1,$1::integer) k) \
                           AND credentials IS NOT NULL \
                         ORDER BY identity_id",
                        &[&(concurrency as i32)],
                    )
                    .await?
                    .into_iter()
                    .map(|row| (row.get(0), row.get(1)))
                    .collect()
                } else {
                    Vec::new()
                };
                if mode == "restore" {
                    assert_eq!(
                        before_credentials.len(),
                        concurrency,
                        "restore round {round} missing pre-request credentials"
                    );
                }

                let mut acq_tasks = tokio::task::JoinSet::new();
                for worker in 0..concurrency {
                    let mut pool = db.clone();
                    acq_tasks.spawn(async move {
                        let started = std::time::Instant::now();
                        let tx = pool.transaction().await?;
                        let elapsed = started.elapsed().as_secs_f64() * 1000.;
                        tx.rollback().await?;
                        Ok::<_, anyhow::Error>((worker, elapsed))
                    });
                }
                while let Some(res) = acq_tasks.join_next().await {
                    let (worker, elapsed) = res??;
                    if round == 0 && worker == 0 {
                        first_acquire_ms = elapsed;
                    }
                    acquire_times.push(elapsed);
                }

                pg.batch_execute(
                    "SELECT pg_stat_statements_reset(0, (SELECT oid FROM pg_database WHERE datname = current_database()), 0)",
                )
                .await?;

                let mut tasks = tokio::task::JoinSet::new();
                for worker in 0..concurrency {
                    let app = app.clone();
                    let actor = target_user(worker + 1);
                    let path = endpoint.clone();
                    tasks.spawn(async move {
                        let started = std::time::Instant::now();
                        let (status, value) =
                            api_request(&app, "GET", &path, &actor, Value::Null).await;
                        assert_eq!(status, expected_status, "{mode} c={concurrency}: {value}");
                        Ok::<_, anyhow::Error>((worker, started.elapsed().as_secs_f64() * 1000.))
                    });
                }
                while let Some(res) = tasks.join_next().await {
                    let (worker, elapsed) = res??;
                    if round == 0 && worker == 0 {
                        first_api_ms = elapsed;
                    }
                    api_times.push(elapsed);
                }

                let stat_row = pg
                    .query_one(
                        &format!(
                            "SELECT COALESCE(sum(calls), 0)::float8, \
                               COALESCE(sum(total_exec_time), 0)::float8, \
                               COALESCE(max(mean_exec_time) FILTER (WHERE query LIKE 'WITH locked AS MATERIALIZED%'), 0)::float8, \
                               COALESCE(max(max_exec_time) FILTER (WHERE query LIKE 'WITH locked AS MATERIALIZED%'), 0)::float8 \
                             FROM pg_stat_statements WHERE {stat_filter}"
                        ),
                        &[],
                    )
                    .await?;
                let calls: f64 = stat_row.get(0);
                let total_db: f64 = stat_row.get(1);
                let db_per_req = total_db / concurrency as f64;
                if round == 0 {
                    first_db_ms_per_request = db_per_req;
                }
                statements_per_request.push(calls / concurrency as f64);
                db_ms_per_request.push(db_per_req);
                cte_update_mean.push(stat_row.get(2));
                cte_update_max.push(stat_row.get(3));

                // 整合性検証: save は新しい期限で保存済み、restore は要求前の資格情報と一致して復元済みであること。
                if mode == "save" {
                    let verified: i64 = pg
                        .query_one(
                            "SELECT count(*) FROM zeee_oauth_accounts \
                             WHERE identity_id IN (SELECT 'i'||k FROM generate_series(1,$1::integer) k) \
                               AND credentials IS NOT NULL AND refreshing_until IS NULL AND expires_at > now()",
                            &[&(concurrency as i32)],
                        )
                        .await?
                        .get(0);
                    assert_eq!(verified, concurrency as i64, "save round {round}");
                } else {
                    let after_credentials: Vec<(String, String)> = pg
                        .query(
                            "SELECT identity_id, credentials FROM zeee_oauth_accounts \
                             WHERE identity_id IN (SELECT 'i'||k FROM generate_series(1,$1::integer) k) \
                               AND credentials IS NOT NULL AND refreshing_until IS NULL \
                             ORDER BY identity_id",
                            &[&(concurrency as i32)],
                        )
                        .await?
                        .into_iter()
                        .map(|row| (row.get(0), row.get(1)))
                        .collect();
                    assert!(
                        after_credentials == before_credentials,
                        "restore round {round} did not preserve pre-request credentials"
                    );
                }
            }

            let deadlocks = database_deadlocks(&pg).await? - deadlocks_before;
            assert_eq!(deadlocks, 0, "deadlocks detected in {mode} c={concurrency}");
            let summary = json!({
                "scale": count,
                "mode": mode,
                "concurrency": concurrency,
                "first_api_ms": first_api_ms,
                "api": stats(api_times),
                "first_pool_acquire_ms": first_acquire_ms,
                "pool_acquire_proxy": stats(acquire_times),
                "statements_per_request_round_mean": stats(statements_per_request),
                "first_db_exec_ms_per_request": first_db_ms_per_request,
                "db_exec_ms_per_request_round_mean": stats(db_ms_per_request),
                "cte_update_stmt_round_mean": stats(cte_update_mean),
                "cte_update_stmt_round_max": stats(cte_update_max),
                "deadlocks": deadlocks,
            });
            eprintln!("ZEEE_ROTATION_API n={count} {mode} c={concurrency}: {summary}");
            out.insert(format!("{mode}_c{concurrency}"), summary);
        }
    }

    if let Some(dir) = std::env::var_os("SCALE_PLAN_DIR").map(std::path::PathBuf::from) {
        std::fs::create_dir_all(&dir)?;
        std::fs::write(
            dir.join("zeee_rotation_api.json"),
            serde_json::to_vec_pretty(&out)?,
        )?;
    }
    Ok(())
}
