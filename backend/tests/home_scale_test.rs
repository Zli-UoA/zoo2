//! Opt-in scale regression: uses a migrated disposable PostgreSQL database.
//! SCALE_POSTS=1000000 cargo test --test home_scale_test -- --ignored --nocapture
use backend::{
    config::Config,
    routes::home::{timeline_page_query_for, timeline_page_query_for_request, timeline_query_for},
};
use serde_json::Value;
use tokio_postgres::{NoTls, SimpleQueryMessage, Transaction};

fn bind(mut sql: String, args: &[&str]) -> String {
    for (i, value) in args.iter().enumerate().rev() {
        sql = sql.replace(
            &format!("${}", i + 1),
            &format!("'{}'", value.replace('\'', "''")),
        );
    }
    sql
}
async fn plan(tx: &Transaction<'_>, sql: &str) -> anyhow::Result<Value> {
    let result = tx
        .simple_query(&format!("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) {sql}"))
        .await?;
    let json = result
        .iter()
        .find_map(|r| match r {
            SimpleQueryMessage::Row(row) => row.get(0),
            _ => None,
        })
        .unwrap();
    Ok(serde_json::from_str::<Value>(json)?[0].clone())
}
fn visit(node: &Value, check: &impl Fn(&Value)) {
    check(node);
    if let Some(children) = node["Plans"].as_array() {
        for child in children {
            visit(child, check);
        }
    }
}

#[tokio::test]
#[ignore = "inserts 300k–1m posts; run against a disposable migrated database"]
async fn timeline_work_is_bounded_by_page_and_followees_not_history() -> anyhow::Result<()> {
    let count: usize = std::env::var("SCALE_POSTS")
        .unwrap_or_else(|_| "300000".into())
        .parse()?;
    assert!(count >= 300000);
    let (mut client, connection) =
        tokio_postgres::connect(&Config::from_env().database_url, NoTls).await?;
    tokio::spawn(connection);
    let tx = client.transaction().await?;
    tx.batch_execute("SET LOCAL jit=off; SET LOCAL statement_timeout='300s'")
        .await?;
    let user = uuid::Uuid::new_v4().to_string();
    let empty = uuid::Uuid::new_v4().to_string();
    let prefix = format!("https://{user}.test");
    let local = count / 3;
    tx.execute(
        "INSERT INTO users(id,user_name,display_name) VALUES($1::text,$1::text,$1::text),($2::text,$2::text,$2::text)",
        &[&user, &empty],
    )
    .await?;
    tx.execute("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) SELECT $1||'/actors/'||n,$1,$1,'actor','Actor',$1,'dummy' FROM generate_series(0,19)n", &[&prefix]).await?;
    tx.execute("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) SELECT $1,$2||'/actors/'||n,'outgoing',$2||'/follow/'||n,true FROM generate_series(0,19)n", &[&user,&prefix]).await?;
    tx.batch_execute(&format!("INSERT INTO home_posts(id,user_id,content,created_at,visibility) SELECT '{user}-'||lpad(n::text,9,'0'),'{user}',repeat('content ',80),now()-n*interval '1 second','public' FROM generate_series(1,{local})n")).await?;
    tx.batch_execute(&format!("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) SELECT '{prefix}/posts/'||lpad(n::text,9,'0'),'{prefix}/actors/'||(n%20),repeat('content ',80),'public',now()-n*interval '1 second',now(),true FROM generate_series(1,{})n",count-local)).await?;
    let narrowed_actor = format!("{prefix}/actors/2");
    tx.execute("UPDATE apub_remote_posts SET origin_narrowed_at=updated_at WHERE id IN (
        SELECT id FROM apub_remote_posts WHERE actor_id=$1 AND origin_verified AND visibility='public'
            AND deleted_at IS NULL AND NOT audience_hidden ORDER BY published DESC,id DESC LIMIT 1000
    )", &[&narrowed_actor]).await?;
    tx.execute("INSERT INTO apub_remote_recipients(post_id,user_id) SELECT id,$1 FROM apub_remote_posts WHERE starts_with(id,$2||'/posts/')", &[&user,&prefix]).await?;
    tx.batch_execute("ANALYZE home_posts; ANALYZE apub_remote_posts; ANALYZE apub_remote_recipients; ANALYZE apub_follows; ANALYZE apub_actors").await?;
    tx.batch_execute("SET LOCAL statement_timeout='30s'")
        .await?;
    let actor = format!("{prefix}/actors/0");
    let deep = format!("{user}-{:09}", local * 4 / 5);
    let remote_deep = format!("{prefix}/posts/{:09}", (count - local) / 25 * 20);
    for (name, viewer, timeline, author, before, expected) in [
        ("home", &user, "home", "", "", 50),
        ("deep", &user, "home", "", deep.as_str(), 50),
        ("local", &user, "local", "", "", 50),
        ("social", &user, "social", "", "", 50),
        ("author", &user, "social", user.as_str(), "", 50),
        ("remote-author", &user, "social", actor.as_str(), "", 50),
        (
            "public-remote-author",
            &empty,
            "social",
            actor.as_str(),
            "",
            50,
        ),
        (
            "public-remote-narrowed",
            &empty,
            "social",
            narrowed_actor.as_str(),
            "",
            50,
        ),
        (
            "public-remote-deep",
            &empty,
            "social",
            actor.as_str(),
            remote_deep.as_str(),
            50,
        ),
        ("empty", &empty, "home", "", "", 0),
        ("invalid-cursor", &user, "home", "", "missing", 0),
    ] {
        let sql = bind(
            timeline_page_query_for_request(
                timeline,
                false,
                !author.is_empty(),
                !before.is_empty(),
            ),
            &[
                viewer, before, timeline, "false", "50", "", author, "false", "[]",
            ],
        );
        let p = plan(&tx, &sql).await?;
        assert_eq!(p["Plan"]["Actual Rows"], expected, "{name}");
        visit(&p["Plan"], &|n| {
            if matches!(
                n["Relation Name"].as_str(),
                Some("home_posts" | "apub_remote_posts" | "apub_remote_recipients")
            ) {
                let examined = (n["Actual Rows"].as_f64().unwrap_or(0.)
                    + n["Rows Removed by Filter"].as_f64().unwrap_or(0.))
                    * n["Actual Loops"].as_f64().unwrap_or(0.);
                assert!(examined <= 5000., "{name} scans history: {n}");
            }
            assert_eq!(
                n["Temp Written Blocks"].as_u64().unwrap_or(0),
                0,
                "{name} spills to disk"
            );
        });
        if name.starts_with("public-remote") {
            let indexed_rows = std::cell::Cell::new(0.);
            visit(&p["Plan"], &|n| {
                let loops = n["Actual Loops"].as_f64().unwrap_or(0.);
                let rows = n["Actual Rows"].as_f64().unwrap_or(0.) * loops;
                if n["Relation Name"] == "apub_remote_posts" {
                    let removed = n["Rows Removed by Filter"].as_f64().unwrap_or(0.) * loops;
                    assert!(
                        rows + removed <= 50.,
                        "public history scans more than a page: {n}"
                    );
                }
                if n["Index Name"] == "apub_remote_public_profile_order_visible" {
                    indexed_rows.set(indexed_rows.get() + rows);
                }
            });
            assert_eq!(indexed_rows.get(), 50.);
        }
        eprintln!(
            "{count} {name}: plan={}ms execute={}ms",
            p["Planning Time"], p["Execution Time"]
        );
    }
    for timeline in ["local", "social"] {
        let sql = bind(
            timeline_page_query_for(timeline, true),
            &[&empty, "", timeline, "true", "50", "", "", "false", "[]"],
        );
        let p = plan(&tx, &sql).await?;
        assert_eq!(p["Plan"]["Actual Rows"], 0, "empty guest {timeline}");
        visit(&p["Plan"], &|n| {
            if n["Relation Name"] == "home_posts" {
                assert!(
                    n["Actual Rows"].as_f64().unwrap_or(0.)
                        * n["Actual Loops"].as_f64().unwrap_or(0.)
                        <= 50.,
                    "guest scans inaccessible history: {n}"
                );
            }
        });
        eprintln!(
            "{count} empty guest {timeline}: plan={}ms execute={}ms",
            p["Planning Time"], p["Execution Time"]
        );
    }
    // Receiving a large history must not make a now-unfollowed actor a scan.
    tx.execute(
        "UPDATE apub_follows SET accepted=false WHERE user_id=$1",
        &[&user],
    )
    .await?;
    let p = plan(
        &tx,
        &bind(
            timeline_page_query_for_request("home", false, true, false),
            &[&user, "", "home", "false", "50", "", &actor, "false", "[]"],
        ),
    )
    .await?;
    assert_eq!(p["Plan"]["Actual Rows"], 0);
    visit(&p["Plan"], &|n| {
        if n["Relation Name"] == "apub_remote_recipients" {
            assert!(
                n["Actual Rows"].as_f64().unwrap_or(0.) * n["Actual Loops"].as_f64().unwrap_or(0.)
                    <= 50.,
                "unfollowed recipient history scan: {n}"
            );
        }
    });
    tx.execute(
        "UPDATE apub_follows SET accepted=true WHERE user_id=$1",
        &[&user],
    )
    .await?;
    if std::env::var_os("SCALE_HTTP").is_some() {
        tx.commit().await?;
        let result = benchmark_home_requests(&user, count).await;
        client
            .execute(
                "DELETE FROM apub_remote_posts WHERE starts_with(id,$1||'/posts/')",
                &[&prefix],
            )
            .await?;
        client
            .execute("DELETE FROM users WHERE id IN ($1,$2)", &[&user, &empty])
            .await?;
        client
            .execute(
                "DELETE FROM apub_actors WHERE starts_with(id,$1||'/actors/')",
                &[&prefix],
            )
            .await?;
        return result;
    }
    // A wide conversation must not materialize thousands of payloads. Counts
    // remain exact through audience-scoped counters, without scanning replies.
    let root = format!("{prefix}/posts/000000001");
    tx.execute(
        "UPDATE apub_remote_posts SET parent_id=$1 WHERE actor_id=$2 AND id<>$1",
        &[&root, &actor],
    )
    .await?;
    for thread in ["false", "true"] {
        let sql = bind(
            timeline_query_for(thread == "true", false, true, false, false),
            &[&user, "", "social", "false", "500", &root, "", thread, "[]"],
        );
        let p = plan(&tx, &sql).await?;
        visit(&p["Plan"], &|n| {
            if n["Relation Name"] == "apub_remote_recipients" {
                let read = (n["Actual Rows"].as_f64().unwrap_or(0.)
                    + n["Rows Removed by Filter"].as_f64().unwrap_or(0.))
                    * n["Actual Loops"].as_f64().unwrap_or(0.);
                assert!(
                    read <= 5000.,
                    "reply count scanned recipient history instead of counters: {n}"
                );
            }
            if thread == "true" && n["Subplan Name"] == "CTE page_parent_previews" {
                assert_eq!(
                    n["Actual Rows"], 1,
                    "the shared reply parent is encoded once"
                );
                assert_eq!(
                    n["Actual Loops"], 1,
                    "parent preview must not be rebuilt for every child"
                );
            }
            if n["Subplan Name"] == "CTE base" {
                assert!(
                    n["Actual Rows"].as_u64().unwrap() <= 601,
                    "unbounded conversation payloads: {n}"
                );
            }
        });
        let values: Vec<Value> = tx
            .simple_query(&sql)
            .await?
            .iter()
            .filter_map(|r| match r {
                SimpleQueryMessage::Row(row) => row.get(0),
                _ => None,
            })
            .map(|s| backend::routes::home::timeline_post(serde_json::from_str(s).unwrap()))
            .collect();
        let target = values
            .iter()
            .find(|v| v["id"] == root)
            .expect("requested post survives the cap");
        let replies: i64 = tx
            .query_one(
                "SELECT count(*) FROM apub_remote_posts WHERE parent_id=$1",
                &[&root],
            )
            .await?
            .get(0);
        assert_eq!(target["replies"], replies, "exact visible reply count");
        assert!(values.len() <= 500);
        eprintln!(
            "{count} detail thread={thread}: plan={}ms execute={}ms",
            p["Planning Time"], p["Execution Time"]
        );
    }
    if std::env::var_os("SCALE_BUDGET").is_some() {
        tx.commit().await?;
        verify_budget(&user, &root, count).await?;
    } else {
        tx.rollback().await?;
    }
    Ok(())
}

// Exercise the complete Axum handler, pool acquisition, decorations and JSON,
// without network noise. Timings are observations, never flaky CI thresholds.
async fn benchmark_home_requests(user: &str, count: usize) -> anyhow::Result<()> {
    benchmark_requests(user, count, "Home", "/api/home?timeline=home", 3, 8).await
}

async fn benchmark_requests(
    user: &str,
    count: usize,
    surface: &str,
    uri: &str,
    batches: usize,
    concurrency: usize,
) -> anyhow::Result<()> {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use backend::{db::init_db, routes::create_router, state::AppState};
    use tower::ServiceExt;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db, config));
    let mut elapsed = Vec::new();
    for _ in 0..batches {
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..concurrency {
            let app = app.clone();
            let user = user.to_owned();
            let uri = uri.to_owned();
            tasks.spawn(async move {
                let start = std::time::Instant::now();
                let response = app
                    .oneshot(
                        Request::builder()
                            .uri(uri)
                            .header("X-Dev-User", user)
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                let bytes = to_bytes(response.into_body(), 2 * 1024 * 1024)
                    .await
                    .unwrap();
                let rows: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(rows.as_array().unwrap().len(), 50);
                start.elapsed().as_secs_f64() * 1000.
            });
        }
        while let Some(value) = tasks.join_next().await {
            elapsed.push(value?);
        }
    }
    elapsed.sort_by(f64::total_cmp);
    eprintln!(
        "{count} full {surface} handler, {concurrency} concurrent / {} requests: p50={:.1}ms p95={:.1}ms max={:.1}ms (debug build)",
        elapsed.len(),
        elapsed[elapsed.len() / 2],
        elapsed[(elapsed.len() - 1) * 95 / 100],
        elapsed.last().unwrap()
    );
    Ok(())
}

// Build concentrated history in bulk, then populate the same read models from
// source rows. Timed writes below keep all real triggers enabled and roll back.
async fn seed_engagement_fixture(
    client: &mut tokio_postgres::Client,
    user: &str,
    root: &str,
    count: usize,
) -> anyhow::Result<String> {
    let dense = (count / 10) as i64;
    let prefix = format!("{root}/dense");
    let other = format!("{user}-budget-other");
    let tx = client.transaction().await?;
    tx.batch_execute("SET LOCAL session_replication_role=replica")
        .await?;
    tx.execute("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) SELECT $1||'/actors/'||n,$1,$1,'dense','Dense',$1,'dummy' FROM generate_series(1,$2::bigint)n ON CONFLICT DO NOTHING", &[&prefix,&dense]).await?;
    tx.execute("INSERT INTO apub_reactions(post_id,actor_id,activity_id,activity_json,reaction,created_at) SELECT $1,$2||'/actors/'||n,$2||'/likes/'||n,'{}','❤️',now()-n*interval '1 millisecond' FROM generate_series(1,$3::bigint)n ON CONFLICT DO NOTHING", &[&root,&prefix,&dense]).await?;
    tx.execute("INSERT INTO apub_reposts(post_id,actor_id,activity_id,activity_json,visibility) SELECT $1,$2||'/actors/'||n,$2||'/reposts/'||n,'{}','public' FROM generate_series(1,$3::bigint)n ON CONFLICT DO NOTHING", &[&root,&prefix,&dense]).await?;
    tx.batch_execute("SET LOCAL session_replication_role=origin")
        .await?;
    tx.execute("INSERT INTO home_reaction_totals(post_id,source_kind,group_key,reaction,emoji,n) SELECT post_id,CASE WHEN user_id IS NULL THEN 0 ELSE 1 END::smallint AS source_kind,home_reaction_key(reaction,emoji) AS group_key,reaction,emoji,count(*) FROM apub_reactions WHERE post_id=$1 GROUP BY post_id,source_kind,group_key,reaction,emoji ON CONFLICT(post_id,source_kind,group_key) DO UPDATE SET n=EXCLUDED.n", &[&root]).await?;
    tx.execute("INSERT INTO home_repost_totals(post_id,n) SELECT $1,count(*) FROM apub_reposts WHERE post_id=$1 AND visibility IN ('public','local') ON CONFLICT(post_id) DO UPDATE SET n=EXCLUDED.n", &[&root]).await?;
    tx.execute("INSERT INTO users(id,user_name,display_name) VALUES($1::text,$1::text,$1::text) ON CONFLICT DO NOTHING", &[&other]).await?;
    tx.execute(
        "INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        &[&root, &other],
    )
    .await?;
    tx.execute("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) SELECT $1,actor_id,'outgoing',$1||'/root-follow',true FROM apub_remote_posts WHERE id=$2 ON CONFLICT DO NOTHING", &[&other,&root]).await?;
    tx.execute("INSERT INTO apub_reactions(post_id,actor_id,user_id,activity_id,activity_json,reaction) VALUES($1,'local:'||$2,$2,$1||'/own-like','{}','❤️') ON CONFLICT(post_id,actor_id) DO UPDATE SET reaction=EXCLUDED.reaction,emoji=NULL", &[&root,&user]).await?;
    tx.execute("INSERT INTO apub_reposts(post_id,actor_id,user_id,activity_id,activity_json,visibility) VALUES($1,'local:'||$2,$2,$1||'/own-repost','{}','followers') ON CONFLICT DO NOTHING", &[&root,&user]).await?;
    tx.execute("INSERT INTO apub_repost_recipients(activity_id,user_id) VALUES($1||'/own-repost',$2),($1||'/own-repost',$3) ON CONFLICT DO NOTHING", &[&root,&user,&other]).await?;
    tx.execute("INSERT INTO apub_reposts(post_id,actor_id,activity_id,activity_json,visibility) SELECT $1,actor_id,$1||'/private-repost','{}','followers' FROM apub_remote_posts WHERE id=$1 ON CONFLICT DO NOTHING", &[&root]).await?;
    tx.execute("INSERT INTO apub_repost_recipients(activity_id,user_id) VALUES($1||'/private-repost',$2) ON CONFLICT DO NOTHING", &[&root,&user]).await?;
    tx.execute(
        "UPDATE apub_actors SET blocked=true WHERE id=$1||'/actors/'||$2::bigint::text",
        &[&prefix, &dense],
    )
    .await?;
    tx.batch_execute("ANALYZE apub_actors; ANALYZE apub_reactions; ANALYZE apub_reposts; ANALYZE apub_repost_recipients; ANALYZE home_reaction_totals; ANALYZE home_repost_totals; ANALYZE home_private_repost_totals").await?;
    tx.commit().await?;
    eprintln!(
        "engagement fixture: {count} posts, {dense} reactions and public reposts on one post; blocked=1, own/private/other audiences"
    );
    let sql = timeline_query_for(false, false, true, false, false);
    for (viewer, extra, selected) in [(user, 2, true), (other.as_str(), 1, false)] {
        let query = bind(
            sql.clone(),
            &[
                viewer, "", "social", "false", "500", root, "", "false", "[]",
            ],
        );
        let rows = client
            .simple_query(&format!("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) {query}"))
            .await?;
        let raw = rows
            .iter()
            .find_map(|r| match r {
                SimpleQueryMessage::Row(r) => r.get(0),
                _ => None,
            })
            .unwrap();
        let plan: Value = serde_json::from_str(raw)?;
        visit(&plan[0]["Plan"], &|node| {
            if matches!(
                node["Relation Name"].as_str(),
                Some("apub_reactions" | "apub_reposts")
            ) {
                let read = (node["Actual Rows"].as_f64().unwrap_or(0.)
                    + node["Rows Removed by Filter"].as_f64().unwrap_or(0.))
                    * node["Actual Loops"].as_f64().unwrap_or(0.);
                assert!(
                    read <= 100.,
                    "dense aggregation scans reaction/repost history: {node}"
                );
            }
        });
        let rows = client.simple_query(&query).await?;
        let row = rows
            .iter()
            .find_map(|r| match r {
                SimpleQueryMessage::Row(r) => r.get(0),
                _ => None,
            })
            .unwrap();
        let value = backend::routes::home::timeline_post(serde_json::from_str(row)?);
        assert_eq!(
            value["likes"], dense,
            "blocked actor excluded, own reaction included"
        );
        assert_eq!(
            value["reposts"],
            dense + extra,
            "public, own and received private counts do not overlap"
        );
        assert_eq!(value["liked"], selected);
        assert_eq!(value["reposted"], selected);
    }
    Ok(other)
}

// Every sample checks bounded work; timings include planning and execution
// but are observations. Keep fixtures committed for concurrent connections.
async fn verify_budget(user: &str, root: &str, count: usize) -> anyhow::Result<()> {
    let url = Config::from_env().database_url;
    let (mut fixture, connection) = tokio_postgres::connect(&url, NoTls).await?;
    tokio::spawn(connection);
    // Fixture positioning, outside the timed application queries.
    let deep:String=fixture.query_one("SELECT id FROM home_posts WHERE user_id=$1 ORDER BY created_at,id LIMIT 1 OFFSET 10000", &[&user]).await?.get(0);
    let other = seed_engagement_fixture(&mut fixture, user, root, count).await?;
    let remote_prefix = root.split("/posts/").next().unwrap();
    let remote_author = format!("{remote_prefix}/actors/0");
    let remote_deep = format!("{remote_prefix}/posts/{:09}", (count - count / 3) / 25 * 20);
    let reply = root.replace("/posts/000000001", "/posts/000000020");
    let writer = format!("{user}-budget-writer");
    fixture
        .execute(
            "INSERT INTO users(id,user_name,display_name) VALUES($1::text,$1::text,$1::text) ON CONFLICT DO NOTHING",
            &[&writer],
        )
        .await?;
    fixture.execute("INSERT INTO users(id,user_name,display_name) SELECT $1||'-'||n,$1||'-'||n,$1||'-'||n FROM generate_series(0,7)n ON CONFLICT DO NOTHING", &[&writer]).await?;
    let page = bind(
        timeline_page_query_for("home", false),
        &[user, "", "home", "false", "500", "", "", "false", "[]"],
    );
    let entries: Vec<String> = fixture
        .simple_query(&page)
        .await?
        .iter()
        .filter_map(|r| match r {
            SimpleQueryMessage::Row(row) => row.get(0).map(|s| {
                serde_json::from_str::<Value>(s).unwrap()["entry_id"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            }),
            _ => None,
        })
        .collect();
    assert_eq!(entries.len(), 500, "exercise the full supported page size");
    let entries = serde_json::to_string(&entries)?;
    let make = |name: &str, sql: String, args: &[&str]| {
        (
            name.to_owned(),
            sql,
            args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        )
    };
    let queries = [
        make(
            "home",
            timeline_page_query_for("home", false),
            &[user, "", "home", "false", "50", "", "", "false", "[]"],
        ),
        make(
            "home_max",
            timeline_page_query_for("home", false),
            &[user, "", "home", "false", "500", "", "", "false", "[]"],
        ),
        make(
            "page_render",
            timeline_query_for(false, false, false, false, false),
            &[user, "", "home", "false", "500", "", "", "false", &entries],
        ),
        make(
            "deep",
            timeline_page_query_for_request("home", false, false, true),
            &[user, &deep, "home", "false", "50", "", "", "false", "[]"],
        ),
        make(
            "local",
            timeline_page_query_for("local", false),
            &[user, "", "local", "false", "50", "", "", "false", "[]"],
        ),
        make(
            "social",
            timeline_page_query_for("social", false),
            &[user, "", "social", "false", "50", "", "", "false", "[]"],
        ),
        make(
            "author",
            timeline_page_query_for_request("social", false, true, false),
            &[user, "", "social", "false", "50", "", user, "false", "[]"],
        ),
        make(
            "remote_author",
            timeline_page_query_for_request("social", false, true, false),
            &[
                user,
                "",
                "social",
                "false",
                "50",
                "",
                &remote_author,
                "false",
                "[]",
            ],
        ),
        make(
            "remote_public_deep",
            timeline_page_query_for_request("social", false, true, true),
            &[
                "empty-budget-user",
                &remote_deep,
                "social",
                "false",
                "50",
                "",
                &remote_author,
                "false",
                "[]",
            ],
        ),
        make(
            "guest",
            timeline_page_query_for("social", true),
            &[
                "empty-budget-user",
                "",
                "social",
                "true",
                "50",
                "",
                "",
                "false",
                "[]",
            ],
        ),
        make(
            "detail",
            timeline_query_for(false, false, true, false, false),
            &[user, "", "social", "false", "500", root, "", "false", "[]"],
        ),
        make(
            "thread",
            timeline_query_for(true, false, true, false, false),
            &[user, "", "social", "false", "500", root, "", "true", "[]"],
        ),
        make(
            "other_audience",
            timeline_query_for(false,false,true,false,false),
            &[&other,"","social","false","500",root,"","false","[]"],
        ),
        make(
            "reaction_insert",
            "WITH bound_params AS (SELECT $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::text) INSERT INTO apub_reactions(post_id,actor_id,user_id,activity_id,activity_json,reaction) VALUES($6,'local:'||$1,$1,$1||'/budget-like','{}','❤️') RETURNING post_id".into(),
            &[&writer,"","","","",root,"","",""],
        ),
        make(
            "repost_visibility",
            "WITH bound_params AS (SELECT $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::text) UPDATE apub_reposts SET visibility='public' WHERE post_id=$6 AND actor_id='local:'||$1 RETURNING post_id".into(),
            &[user,"","","","",root,"","",""],
        ),
        make(
            "receipt_insert",
            "WITH bound_params AS (SELECT $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::text) INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($6,$1) RETURNING post_id".into(),
            &[&writer, "", "", "", "", &reply, "", "", ""],
        ),
        make(
            "post_delete",
            "WITH bound_params AS (SELECT $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text,$8::text,$9::text) UPDATE apub_remote_posts SET deleted_at=now() WHERE id=$6 RETURNING id".into(),
            &[user, "", "", "", "", &reply, "", "", ""],
        ),
    ];
    let mut connections = Vec::new();
    // Writes do not use Home's admission limiter; exercise eight DB writers.
    for _ in 0..8 {
        let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
        tokio::spawn(connection);
        client
            .batch_execute("SET jit=off; SET plan_cache_mode=force_generic_plan")
            .await?;
        connections.push(std::sync::Arc::new(tokio::sync::Mutex::new((
            client,
            std::collections::HashSet::<String>::new(),
        ))));
    }
    let pool = std::sync::Arc::new(connections);
    for (name, sql, args) in queries {
        for concurrency in [1, 8] {
            let mut tasks = tokio::task::JoinSet::new();
            let pool = if is_budget_write(&name) {
                pool.clone()
            } else {
                std::sync::Arc::new(
                    pool.iter()
                        .take(backend::routes::home::HOME_QUERY_CONCURRENCY)
                        .cloned()
                        .collect(),
                )
            };
            for worker in 0..concurrency {
                let pool = pool.clone();
                let sql = sql.clone();
                let args = args.clone();
                let name = name.clone();
                tasks.spawn(budget_samples(pool, worker, name, sql, args));
            }
            let mut samples = Vec::new();
            let mut waits = Vec::new();
            let mut round_trips = Vec::new();
            while let Some(result) = tasks.join_next().await {
                let (s, w, r) = result??;
                samples.extend(s);
                waits.extend(w);
                round_trips.extend(r);
            }
            samples.sort_by(f64::total_cmp);
            waits.sort_by(f64::total_cmp);
            round_trips.sort_by(f64::total_cmp);
            eprintln!(
                "budget {name} concurrency={concurrency} samples={} p50={:.2} p95={:.2} max={:.2}; pool-wait p95={:.2} max={:.2}",
                samples.len(),
                samples[samples.len() / 2],
                samples[(samples.len() - 1) * 95 / 100],
                samples.last().unwrap(),
                waits[(waits.len() - 1) * 95 / 100],
                waits.last().unwrap()
            );
            eprintln!(
                "SQL round-trip {name} concurrency={concurrency}: p50={:.2} p95={:.2} max={:.2} (EXPLAIN JSON transfer included)",
                round_trips[round_trips.len() / 2],
                round_trips[(round_trips.len() - 1) * 95 / 100],
                round_trips.last().unwrap()
            );
        }
    }
    Ok(())
}

// Constants describe this fixture, not total history: F=20, at most two
// copies of each of ten candidate streams, and 32 point/group probes per DTO
// (including its parent and 20 reply-actor groups). Independent scale fixtures
// additionally compare these observed quantities; N, A and P are never limits.
fn assert_bounded_work(name: &str, args: &[String], root: &Value) -> Value {
    let rendering = matches!(name, "detail" | "other_audience" | "thread" | "page_render");
    let k = match name {
        "detail" | "other_audience" => 2.,
        "thread" => 601.,
        _ => args[4].parse::<f64>().unwrap_or(1.),
    };
    let bound = if is_budget_write(name) {
        16.
    } else if rendering {
        32. * k
    } else {
        4. * (2. * 20. + 7.) * k
    };
    let mut relations = std::collections::BTreeMap::<String, f64>::new();
    let mut max_intermediate = 0_f64;
    let mut max_sort_input = 0_f64;
    let mut max_join_checks = 0_f64;
    let mut max_recursive = 0_f64;
    // visit accepts an immutable closure; collect nodes first for aggregation.
    fn collect<'a>(node: &'a Value, out: &mut Vec<&'a Value>) {
        out.push(node);
        if let Some(children) = node["Plans"].as_array() {
            for child in children {
                collect(child, out);
            }
        }
    }
    let mut nodes = Vec::new();
    collect(root, &mut nodes);
    for node in nodes {
        let loops = node["Actual Loops"].as_f64().unwrap_or(0.);
        let output = node["Actual Rows"].as_f64().unwrap_or(0.) * loops;
        let examined = output
            + (node["Rows Removed by Filter"].as_f64().unwrap_or(0.)
                + node["Rows Removed by Index Recheck"].as_f64().unwrap_or(0.))
                * loops;
        max_intermediate = max_intermediate.max(output);
        let join_checks =
            output + node["Rows Removed by Join Filter"].as_f64().unwrap_or(0.) * loops;
        max_join_checks = max_join_checks.max(join_checks);
        assert!(
            join_checks <= bound,
            "{name}: repeated join filtering exceeds budget={bound}: {node}"
        );
        assert!(
            output <= bound,
            "{name}: unbounded intermediate rows, budget={bound}: {node}"
        );
        if let Some(relation) = node["Relation Name"].as_str() {
            *relations.entry(relation.to_owned()).or_default() += examined;
        }
        if matches!(
            node["Node Type"].as_str(),
            Some("Sort" | "Incremental Sort")
        ) {
            let input: f64 = node["Plans"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| {
                    c["Actual Rows"].as_f64().unwrap_or(0.)
                        * c["Actual Loops"].as_f64().unwrap_or(0.)
                })
                .sum();
            max_sort_input = max_sort_input.max(input);
            assert!(
                input <= bound,
                "{name}: sort consumes history: {input} > {bound}"
            );
        }
        if node["Node Type"] == "Recursive Union" {
            max_recursive = max_recursive.max(output);
            assert!(
                output <= 601.,
                "{name}: recursion exceeds candidate cap: {node}"
            );
        }
    }
    for (relation, examined) in &relations {
        // Multiple audience checks can inspect the same small follow set.
        // Keep F explicit instead of charging it to the constant DTO budget.
        let relation_bound = if rendering && relation == "apub_follows" {
            8. * k * (20. + 1.)
        } else {
            bound
        };
        assert!(
            *examined <= relation_bound,
            "{name}: {relation} examines {examined} rows > {relation_bound}"
        );
        if rendering && matches!(relation.as_str(), "apub_reactions" | "apub_reposts") {
            assert!(
                *examined <= 4. * k + 16.,
                "{name}: concentrated engagement enumerated: {relation}={examined}"
            );
        }
    }
    assert_eq!(
        root["Temp Written Blocks"].as_u64().unwrap_or(0),
        0,
        "{name}: spilled to disk"
    );
    serde_json::json!({"relations": relations, "max_intermediate":max_intermediate,
        "max_sort_input":max_sort_input,"max_recursive":max_recursive,"max_join_checks":max_join_checks,
        "logical_blocks":root["Shared Hit Blocks"].as_u64().unwrap_or(0)+root["Shared Read Blocks"].as_u64().unwrap_or(0),
        "temporary_blocks":root["Temp Written Blocks"].as_u64().unwrap_or(0),"row_budget":bound})
}

fn is_budget_write(name: &str) -> bool {
    matches!(
        name,
        "receipt_insert" | "post_delete" | "reaction_insert" | "repost_visibility"
    )
}

type BudgetConnection =
    std::sync::Arc<tokio::sync::Mutex<(tokio_postgres::Client, std::collections::HashSet<String>)>>;
async fn budget_samples(
    pool: std::sync::Arc<Vec<BudgetConnection>>,
    worker: usize,
    name: String,
    sql: String,
    args: Vec<String>,
) -> anyhow::Result<(Vec<f64>, Vec<f64>, Vec<f64>)> {
    let mut args = args;
    if name == "reaction_insert" {
        args[0] = format!("{}-{worker}", args[0]);
    }
    let execution = format!(
        "EXPLAIN (ANALYZE,BUFFERS,TIMING OFF,FORMAT JSON) EXECUTE budget_{}({})",
        name,
        args.iter()
            .map(|v| format!("'{}'", v.replace('\'', "''")))
            .collect::<Vec<_>>()
            .join(",")
    );
    let mut samples = Vec::new();
    let mut waits = Vec::new();
    let mut round_trips = Vec::new();
    for sample in 0..30 {
        let waiting = std::time::Instant::now();
        let mut connection = pool[worker % pool.len()].lock().await;
        waits.push(waiting.elapsed().as_secs_f64() * 1000.);
        connection
            .0
            .batch_execute(
                if matches!(
                    name.as_str(),
                    "detail" | "thread" | "page_render" | "other_audience"
                ) {
                    "SET plan_cache_mode=force_generic_plan"
                } else {
                    "SET plan_cache_mode=force_custom_plan"
                },
            )
            .await?;
        let mut prepare_ms = 0.;
        let mut prepare_round_trip_ms = 0.;
        if !connection.1.contains(&name) {
            let prepare = format!(
                "PREPARE budget_{}(text,text,text,text,text,text,text,text,text) AS {sql}",
                name
            );
            // Time preparation inside PostgreSQL, including dynamic SQL parsing.
            // Client scheduler/transport delay is reported separately.
            let command = format!(
                "DO $budget$ DECLARE started timestamptz:=clock_timestamp(); BEGIN EXECUTE '{}'; PERFORM set_config('zoo.bench_prepare_ms',(extract(epoch FROM clock_timestamp()-started)*1000)::text,false); END $budget$; SELECT current_setting('zoo.bench_prepare_ms');",
                prepare.replace('\'', "''")
            );
            let start = std::time::Instant::now();
            let rows = connection.0.simple_query(&command).await?;
            prepare_ms = rows
                .iter()
                .filter_map(|r| match r {
                    SimpleQueryMessage::Row(row) => row.get(0),
                    _ => None,
                })
                .last()
                .unwrap()
                .parse::<f64>()?;
            prepare_round_trip_ms = start.elapsed().as_secs_f64() * 1000.;
            eprintln!(
                "prepare {name}: server={prepare_ms:.3}ms round-trip={:.3}ms",
                prepare_round_trip_ms
            );
            connection.1.insert(name.clone());
        }
        // Roll back writes so every sample exercises the same actual change,
        // including receipt metadata, reply deltas and their lock contention.
        if is_budget_write(&name) {
            connection.0.batch_execute("BEGIN").await?;
        }
        let started = std::time::Instant::now();
        let rows = connection.0.simple_query(&execution).await?;
        round_trips.push(prepare_round_trip_ms + started.elapsed().as_secs_f64() * 1000.);
        if is_budget_write(&name) {
            connection.0.batch_execute("ROLLBACK").await?;
        }
        drop(connection);
        let raw = rows
            .iter()
            .find_map(|r| match r {
                SimpleQueryMessage::Row(row) => row.get(0),
                _ => None,
            })
            .unwrap();
        let plan: Value = serde_json::from_str(raw)?;
        let work = assert_bounded_work(&name, &args, &plan[0]["Plan"]);
        if sample == 0 && worker == 0 {
            eprintln!("plan-work {name}: {work}");
            if let Some(directory) = std::env::var_os("SCALE_PLAN_DIR") {
                std::fs::create_dir_all(&directory)?;
                let directory = std::path::Path::new(&directory);
                std::fs::write(
                    directory.join(format!("{name}.json")),
                    serde_json::to_vec_pretty(&plan)?,
                )?;
                std::fs::write(
                    directory.join(format!("{name}-work.json")),
                    serde_json::to_vec_pretty(&work)?,
                )?;
            }
        }
        if name == "page_render" {
            assert_eq!(plan[0]["Plan"]["Actual Rows"], 500);
            visit(&plan[0]["Plan"], &|node| {
                if node["Function Name"] == "jsonb_array_elements_text" && node["Alias"] == "ids" {
                    assert!(
                        node["Actual Loops"].as_f64().unwrap() <= 1.,
                        "request IDs must be parsed once, not once per row"
                    );
                }
            });
        }
        samples.push(
            prepare_ms
                + plan[0]["Planning Time"].as_f64().unwrap()
                + plan[0]["Execution Time"].as_f64().unwrap(),
        );
    }
    Ok((samples, waits, round_trips))
}

#[tokio::test]
#[ignore = "repeat bounded-work checks and timing observations on the committed fixture"]
async fn persisted_query_budget() -> anyhow::Result<()> {
    let (client, connection) =
        tokio_postgres::connect(&Config::from_env().database_url, NoTls).await?;
    tokio::spawn(connection);
    let row = client
        .query_one(
            "SELECT user_id,parent_id FROM apub_reply_counts WHERE n>0 LIMIT 1",
            &[],
        )
        .await?;
    let user: String = row.get(0);
    let count:i64=client.query_one("SELECT (SELECT count(*) FROM home_posts WHERE user_id=$1::text)+(SELECT count(*) FROM apub_remote_recipients WHERE user_id=$1::text)",&[&user]).await?.get(0);
    verify_budget(&user, &row.get::<_, String>(1), count as usize).await
}

#[tokio::test]
#[ignore = "measure the complete handler on a committed scale fixture"]
async fn persisted_home_handler_budget() -> anyhow::Result<()> {
    let (client, connection) =
        tokio_postgres::connect(&Config::from_env().database_url, NoTls).await?;
    tokio::spawn(connection);
    client
        .execute(
            "INSERT INTO role(id,role_name) VALUES('role_admin','admin') ON CONFLICT DO NOTHING",
            &[],
        )
        .await?;
    let user: String = client
        .query_one(
            "SELECT user_id FROM apub_reply_counts WHERE n>0 LIMIT 1",
            &[],
        )
        .await?
        .get(0);
    // The persisted fixture can be either CI size; do not label 300k as 1m.
    let count: i64 = client.query_one(
        "SELECT (SELECT count(*) FROM home_posts WHERE user_id=$1::text) + (SELECT count(*) FROM apub_remote_recipients WHERE user_id=$1::text)",
        &[&user],
    ).await?.get(0);
    let count = count as usize;
    benchmark_home_requests(&user, count).await?;
    let viewer = uuid::Uuid::new_v4().to_string();
    client
        .execute(
            "INSERT INTO users(id,user_name,display_name) VALUES($1::text,$1::text,$1::text)",
            &[&viewer],
        )
        .await?;
    let prefix = format!("https://{user}.test");
    let actor = format!("{prefix}/actors/0");
    let deep = format!("{prefix}/posts/{:09}", (count - count / 3) / 25 * 20);
    let uri = format!(
        "/api/home?timeline=social&author={}&before={}",
        percent_encoding::utf8_percent_encode(&actor, percent_encoding::NON_ALPHANUMERIC),
        percent_encoding::utf8_percent_encode(&deep, percent_encoding::NON_ALPHANUMERIC),
    );
    for concurrency in [1, 8] {
        benchmark_requests(
            &viewer,
            count,
            "remote public profile (deep page)",
            &uri,
            30,
            concurrency,
        )
        .await?;
    }
    Ok(())
}
