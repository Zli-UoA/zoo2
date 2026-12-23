//! Slack の差分同期 (#292)。モックの Slack API に対して、カーソル・429 からの再開・重複しないこと・
//! トークンの切り替え・非公開チャンネルの扱いを確かめる。

#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use base64::Engine;
use futures_util::FutureExt;
use serde_json::{Value, json};
use test_db::query;
use tower::ServiceExt;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{header, method, path, query_param},
};

use backend::{
    config::Config,
    db::{init_db, init_db_with_pool},
    routes::create_router,
    state::AppState,
};

/// `sync::run_once` は DB 上のどのチャンネルの項目でも拾い、ほかのワークスペースの項目は自分の設定で
/// 保留にしてしまう。設定 (ワークスペース・モックの Slack) の違うテスト同士が互いの項目を処理しないよう、
/// このファイルのテストは順に実行する。
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn request(
    app: &Router,
    method: &str,
    uri: &str,
    user: &str,
    body: Option<Value>,
) -> anyhow::Result<(StatusCode, Value)> {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("X-Dev-User", user);
    let body = match body {
        Some(value) => {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&value)?)
        }
        None => Body::empty(),
    };
    let response = app.clone().oneshot(builder.body(body)?).await?;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}

async fn sql(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<Vec<Value>> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(&mut tx, statement, params).await?;
    tx.commit().await?;
    Ok(rows)
}

async fn create_user(app: &Router, name: &str) -> anyhow::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    create_user_with_id(app, &id, name).await
}

async fn create_user_with_id(app: &Router, id: &str, name: &str) -> anyhow::Result<String> {
    let (status, _) = request(
        app,
        "POST",
        "/api/users",
        id,
        Some(json!({
            "id": id,
            "user_name": format!("{name}_{}", uuid::Uuid::new_v4().simple()),
            "display_name": name,
        })),
    )
    .await?;
    anyhow::ensure!(status == StatusCode::OK, "create user returned {status}");
    Ok(id.to_owned())
}

async fn create_channel(app: &Router, owner: &str, private: bool) -> anyhow::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    create_channel_with_id(app, &id, owner, private).await
}

async fn create_channel_with_id(
    app: &Router,
    id: &str,
    owner: &str,
    private: bool,
) -> anyhow::Result<String> {
    let (status, _) = request(
        app,
        "POST",
        "/api/channels",
        owner,
        Some(json!({
            "id": id,
            "channel_name": format!("sync_{}", uuid::Uuid::new_v4().simple()),
            "is_private": private,
        })),
    )
    .await?;
    anyhow::ensure!(status == StatusCode::OK, "create channel returned {status}");
    Ok(id.to_owned())
}

async fn link(
    state: &AppState,
    key: &[u8; 32],
    user: &str,
    team: &str,
    slack_user: &str,
    token: &str,
) -> anyhow::Result<()> {
    let enc = backend::slack::crypto::encrypt(key, token)?;
    sql(
        state,
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,$3,$4) \
         RETURNING json_build_object('ok',true)::text",
        &[user, team, slack_user, &enc],
    )
    .await?;
    Ok(())
}

fn message(ts: &str, user: &str, text: &str) -> Value {
    json!({"type": "message", "ts": ts, "user": user, "text": text})
}

/// キューを、取り出せる項目がなくなるまで回す (ほかのテストが残した項目も処理されることがある)
async fn drain(state: &AppState) {
    for _ in 0..100 {
        if !sync::run_once(state).await.unwrap() {
            return;
        }
    }
    panic!("the sync queue did not drain");
}

async fn due_now(state: &AppState, team: &str) {
    sql(
        state,
        "UPDATE slack_channel_syncs SET available_at=now() WHERE team_id=$1 AND lease_token IS NULL \
         RETURNING json_build_object('ok',true)::text",
        &[team],
    )
    .await
    .unwrap();
}

async fn count_messages(state: &AppState, channel: &str) -> i64 {
    sql(
        state,
        "SELECT json_build_object('n',count(*))::text FROM messages WHERE channel_id=$1 AND deleted_at IS NULL",
        &[channel],
    )
    .await
    .unwrap()[0]["n"]
        .as_i64()
        .unwrap()
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable SLACK_SYNC_TEST_DATABASE_URL"]
async fn slack_sync_holds_mapping_until_message_save_commits() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let database_url = std::env::var("SLACK_SYNC_TEST_DATABASE_URL")?;
    let (guard, guard_driver) =
        tokio_postgres::connect(&database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(guard_driver);
    let database: String = guard
        .query_one("SELECT current_database()", &[])
        .await?
        .get(0);
    anyhow::ensure!(
        database.starts_with("zoo2_notes_api_slack_sync_test_"),
        "refusing database outside the dedicated Slack sync test namespace: {database}"
    );

    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.database_url = database_url.clone();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    // The sync task holds one pooled connection while it waits on the advisory gate and
    // the observation queries need another; DB_MAX_POOL_SIZE=1 would self-deadlock.
    let db = init_db_with_pool(&config.database_url, 3).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let user = uuid::Uuid::new_v4().to_string();
    let old_channel = uuid::Uuid::new_v4().to_string();
    let new_channel = uuid::Uuid::new_v4().to_string();
    let other_team = format!("TOTHER{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let other_user = uuid::Uuid::new_v4().to_string();
    let other_channel = uuid::Uuid::new_v4().to_string();
    let token_key = format!("slack-channel:{team}:C-RACE");
    let gate_key = uuid::Uuid::new_v4().as_u128() as i64;
    let trigger_suffix = uuid::Uuid::new_v4().simple().to_string();
    let function = format!("slack_sync_gate_{trigger_suffix}");
    let trigger = format!("slack_sync_gate_trg_{trigger_suffix}");
    let gate_table = format!("slack_sync_gate_seen_{trigger_suffix}");
    let mut tasks = tokio::task::JoinSet::new();
    let execution = async {
        create_user_with_id(&app, &user, "sync_mapping_race").await?;
        create_channel_with_id(&app, &old_channel, &user, false).await?;
        create_channel_with_id(&app, &new_channel, &user, false).await?;
        link(&state, &key, &user, &team, "U1", "xoxp-sync-race").await?;
        create_user_with_id(&app, &other_user, "sync_mapping_other_workspace").await?;
        create_channel_with_id(&app, &other_channel, &other_user, false).await?;
        link(
            &state,
            &key,
            &other_user,
            &other_team,
            "U1",
            "xoxp-other-workspace",
        )
        .await?;
        sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C-RACE',$2,'0') \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &old_channel],
    ).await?;
        sql(
            &state,
            "INSERT INTO slack_channel_syncs(team_id,slack_channel_id) VALUES($1,'C-RACE') \
         RETURNING json_build_object('ok',true)::text",
            &[&team],
        )
        .await?;
        sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C-OTHER',$2,'0') \
         RETURNING json_build_object('ok',true)::text",
        &[&other_team, &other_channel],
    ).await?;
        sql(
            &state,
            "INSERT INTO slack_channel_syncs(team_id,slack_channel_id) VALUES($1,'C-OTHER') \
         RETURNING json_build_object('ok',true)::text",
            &[&other_team],
        )
        .await?;
        guard.batch_execute(&format!(
        "CREATE TABLE {gate_table}(seen boolean NOT NULL); \
         CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         IF NEW.channel_id = '{old_channel}' THEN INSERT INTO {gate_table} VALUES(true); \
         PERFORM pg_advisory_xact_lock({gate_key}); END IF; RETURN NEW; END $$; \
         CREATE TRIGGER {trigger} BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION {function}()"
    )).await?;

        Mock::given(method("GET"))
            .and(path("/conversations.info"))
            .and(query_param("channel", "C-RACE"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true, "channel": {"id": "C-RACE", "is_private": false},
            })))
            .mount(&slack)
            .await;
        Mock::given(method("GET"))
            .and(path("/conversations.history"))
            .and(query_param("channel", "C-RACE"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true, "messages": [message("1800000000.000001", "U1", "saved during remap")],
                "has_more": false,
            })))
            .mount(&slack)
            .await;
        // スレッド確認のモックも必要。これがないと保存のあとの conversations.replies が
        // 404 になり、同期は「本文の保存には成功したが、キューは 404 のエラー状態」で
        // 終わる。投稿の保存先が正しいことだけ確かめても、その状態は見えない
        // (モックし忘れでもテストが通ってしまう) ので、ここでモックし、最後にキューの
        // 帰りを確認する。
        Mock::given(method("GET"))
            .and(path("/conversations.replies"))
            .and(query_param("channel", "C-RACE"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true, "messages": [], "has_more": false,
            })))
            .mount(&slack)
            .await;

        guard
            .query_one("SELECT pg_advisory_lock($1)", &[&gate_key])
            .await?;
        let queue_before = sql(
          &state,
          "SELECT json_build_object('available_at',available_at,'attempts',attempts,'running',running,'lease_token',lease_token,'lease_until',lease_until,'last_error',last_error)::text \
           FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C-OTHER'",
          &[&other_team],
      ).await?;
        let inject_missing_lock =
            std::env::var("SLACK_SYNC_TEST_INJECT_FAILURE").as_deref() == Ok("missing-lock");
        if !inject_missing_lock {
            let sync_state = state.clone();
            let sync_team = team.clone();
            tasks.spawn(async move {
                while sync::run_once_for_team(&sync_state, &sync_team).await? {}
                Ok::<(), anyhow::Error>(())
            });
        }
        let lock_wait_limit = if inject_missing_lock {
            std::time::Duration::from_secs(1)
        } else {
            std::time::Duration::from_secs(10)
        };
        tokio::time::timeout(lock_wait_limit, async {
        loop {
            let rows = sql(
                &state,
                "SELECT json_build_object('waiting',EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' \
                 AND classid=(($1::bigint >> 32) & 4294967295)::oid AND objid=($1::bigint & 4294967295)::oid \
                 AND NOT granted))::text",
                &[&gate_key.to_string()],
            ).await?;
            if rows[0]["waiting"] == true { return anyhow::Ok(()); }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
      }).await??;

        match std::env::var("SLACK_SYNC_TEST_INJECT_FAILURE").as_deref() {
            Ok("panic") => panic!("injected panic after the sync reached the DB lock"),
            Ok("timeout") => {
                tokio::time::timeout(std::time::Duration::ZERO, std::future::pending::<()>())
                    .await?;
            }
            _ => {}
        }

        let remap_url = database_url.clone();
        let remap_team = team.clone();
        let remap_target = new_channel.clone();
        let remap_app = format!("slack_sync_remap_{}", uuid::Uuid::new_v4().simple());
        let remap_app_for_task = remap_app.clone();
        tasks.spawn(async move {
        let (mut client, driver) =
            tokio_postgres::connect(&remap_url, tokio_postgres::NoTls).await?;
        tokio::spawn(driver);
        client.query("SELECT set_config('application_name',$1,false)", &[&remap_app_for_task]).await?;
        let tx = client.transaction().await?;
        tx.query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            &[&token_key],
        )
        .await?;
        tx.execute(
            "UPDATE slack_channels SET channel_id=$2 WHERE team_id=$1 AND slack_channel_id='C-RACE'",
            &[&remap_team, &remap_target],
        ).await?;
        tx.commit().await?;
        anyhow::Ok(())
    });
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let rows = sql(
                &state,
                "SELECT json_build_object('waiting',EXISTS(SELECT 1 FROM pg_stat_activity a WHERE a.application_name=$1 \
                 AND a.wait_event_type='Lock' AND cardinality(pg_blocking_pids(a.pid))>0))::text",
                &[&remap_app],
            ).await?;
            if rows[0]["waiting"] == true { return anyhow::Ok(()); }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }).await??;
        guard
            .query_one("SELECT pg_advisory_unlock($1)", &[&gate_key])
            .await?;
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while let Some(result) = tasks.join_next().await {
                result??;
            }
            anyhow::Ok(())
        })
        .await??;
        let mapping = sql(
        &state,
        "SELECT json_build_object('channel_id',channel_id)::text FROM slack_channels WHERE team_id=$1 AND slack_channel_id='C-RACE'",
        &[&team],
    ).await?;
        anyhow::ensure!(mapping[0]["channel_id"] == new_channel);
        anyhow::ensure!(count_messages(&state, &old_channel).await == 1);
        anyhow::ensure!(count_messages(&state, &new_channel).await == 0);
        // モックしたスレッド確認のあと、レースのチャンネルの同期は最後まで終わる
        // (再マッピング後の取り直しで、新しい対応先に対して正常に完了する)。
        // モックし忘れ (404) だと、ここは 404 のエラー状態のまま残る。
        let race_outcome = sql(
        &state,
        "SELECT json_build_object('running',running,'attempts',attempts,'error',last_error,'synced',last_synced_at IS NOT NULL,'lease',lease_token IS NULL)::text \
         FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C-RACE'",
        &[&team],
    ).await?;
        anyhow::ensure!(
            race_outcome[0]["running"] == false
                && race_outcome[0]["attempts"] == 0
                && race_outcome[0]["error"].is_null()
                && race_outcome[0]["synced"] == true
                && race_outcome[0]["lease"] == true,
            "the race channel's sync must finish cleanly; an unmocked thread fetch would leave the queue in an error state: {race_outcome:?}"
        );
        let queue_after = sql(
        &state,
        "SELECT json_build_object('available_at',available_at,'attempts',attempts,'running',running,'lease_token',lease_token,'lease_until',lease_until,'last_error',last_error)::text \
         FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C-OTHER'",
        &[&other_team],
    ).await?;
        anyhow::ensure!(
            queue_before == queue_after,
            "other workspace queue was changed"
        );
        anyhow::Ok(())
    };
    let outcome = std::panic::AssertUnwindSafe(execution).catch_unwind().await;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), tasks.shutdown()).await;
    let cleanup = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let _ = guard.query_one("SELECT pg_advisory_unlock($1)", &[&gate_key]).await;
        let statements = [
            format!("DROP TRIGGER IF EXISTS {trigger} ON messages"),
            format!("DROP FUNCTION IF EXISTS {function}()"),
            format!("DROP TABLE IF EXISTS {gate_table}"),
            format!("DELETE FROM slack_user_links WHERE user_id IN ('{user}','{other_user}')"),
            format!("DELETE FROM slack_channels WHERE team_id IN ('{team}','{other_team}')"),
            format!("DELETE FROM channel_user WHERE channel_id IN ('{old_channel}','{new_channel}','{other_channel}')"),
            format!("DELETE FROM messages WHERE channel_id IN ('{old_channel}','{new_channel}','{other_channel}')"),
            format!("DELETE FROM channels WHERE id IN ('{old_channel}','{new_channel}','{other_channel}')"),
            format!("DELETE FROM channel_user WHERE user_id IN (SELECT user_id FROM slack_users WHERE team_id = '{team}' AND slack_user_id = 'U1' AND NOT linked)"),
            format!("DELETE FROM channel_user WHERE user_id IN ('{user}','{other_user}')"),
            format!("DELETE FROM users WHERE id IN (SELECT user_id FROM slack_users WHERE team_id = '{team}' AND slack_user_id = 'U1' AND NOT linked)"),
            format!("DELETE FROM users WHERE id IN ('{user}','{other_user}')"),
        ];
        let mut first_error = None;
        for statement in statements {
            if let Err(error) = guard.batch_execute(&statement).await {
                first_error.get_or_insert(error);
            }
        }
        if let Some(error) = first_error {
            return Err(anyhow::anyhow!(error));
        }
        Ok::<(), anyhow::Error>(())
    }).await;
    let test_result: anyhow::Result<()> = match outcome {
        Ok(result) => result,
        Err(payload) => {
            let message = payload
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| payload.downcast_ref::<&str>().copied())
                .unwrap_or("non-string panic payload");
            Err(anyhow::anyhow!("slack sync race test panicked: {message}"))
        }
    };
    let cleanup_timed_out = cleanup.is_err();
    let cleanup_result: anyhow::Result<()> = match cleanup {
        Ok(inner) => inner,
        Err(elapsed) => Err(anyhow::anyhow!("fixture cleanup timed out: {elapsed}")),
    };
    // 残行の確認は後片付けが期限内に終わったときだけ行う。タイムアウトなら guard は
    // まだ後片付けの途中なので、同じ接続で残行を数えると無期限に待ってしまう。
    // 後片付けの失敗でテストは既に失敗になるので、確認を省略しても問題は隠れない。
    let residue_result: anyhow::Result<()> = if cleanup_timed_out {
        Err(anyhow::anyhow!(
            "skipped the fixture residue check because cleanup timed out"
        ))
    } else {
        match tokio::time::timeout(
            std::time::Duration::from_secs(5),
            guard.query_one(
                "SELECT (SELECT count(*) FROM users WHERE id IN ($1,$2)) \
             +(SELECT count(*) FROM channels WHERE id IN ($3,$4,$5)) \
             +(SELECT count(*) FROM slack_channels WHERE team_id IN ($6,$7)) \
             +(SELECT count(*) FROM slack_channel_syncs WHERE team_id IN ($6,$7)) \
             +(SELECT count(*) FROM slack_users WHERE team_id = $6 AND slack_user_id = 'U1') \
             +(SELECT count(*) FROM slack_user_links WHERE user_id IN ($1,$2)) \
             +(SELECT count(*) FROM channel_user WHERE channel_id IN ($3,$4,$5)) \
             +(SELECT count(*) FROM messages WHERE channel_id IN ($3,$4,$5)) \
             +(SELECT count(*) FROM pg_trigger WHERE tgname=$8) \
             +(SELECT count(*) FROM pg_proc WHERE proname=$9) \
             +(SELECT count(*) FROM pg_class WHERE relname=$10)",
                &[
                    &user,
                    &other_user,
                    &old_channel,
                    &new_channel,
                    &other_channel,
                    &team,
                    &other_team,
                    &trigger,
                    &function,
                    &gate_table,
                ],
            ),
        )
        .await
        {
            Ok(Ok(row)) if row.get::<_, i64>(0) == 0 => Ok(()),
            Ok(Ok(row)) => Err(anyhow::anyhow!(
                "test fixture residue remains after cleanup: {}",
                row.get::<_, i64>(0)
            )),
            Ok(Err(error)) => Err(anyhow::anyhow!(
                "checking the test fixture residue failed: {error}"
            )),
            Err(elapsed) => Err(anyhow::anyhow!(
                "checking the test fixture residue timed out: {elapsed}"
            )),
        }
    };
    // 本体の失敗・パニックを優先して報告する (後片付けの失敗に上書きされない)。
    // 本体が成功していても、後片付け・残行の確認だけの失敗でテストは失敗する。
    test_result?;
    cleanup_result?;
    residue_result?;
    Ok(())
}

#[tokio::test]
async fn test_slack_sync_resumes_after_429_without_duplicates() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    // 専用ロールの検証はこのテストだけを別プロセスで実行する。準備と結果確認は所有者、
    // キューを読む処理と保存は専用ロールで行う。
    let mut worker = state.clone();
    if let Ok(url) = std::env::var("SLACK_WORKER_TEST_DATABASE_URL") {
        worker.db = init_db(&url).await?;
        citadel_core::import::use_restricted_role();
    }
    let app = create_router(state.clone());

    // 返信の取り直しは最近のスレッドだけが対象なので、時刻は現在から相対にする
    let t0 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs()
        - 7200;
    let cursor0 = format!("{t0}.000000");
    let ts = |offset: u64| format!("{}.000100", t0 + offset);

    let alice = create_user(&app, "sync_alice").await?;
    let bob = create_user(&app, "sync_bob").await?;
    link(&state, &key, &alice, &team, "UA", "xoxp-alice").await?;
    link(&state, &key, &bob, &team, "UB", "xoxp-bob").await?;

    let former = create_user(&app, "sync_former").await?;
    sql(&state, "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked) VALUES($1,'UD',$2,true) RETURNING json_build_object('ok',true)::text", &[&team, &former]).await?;
    // C1: 公開チャンネル。同期カーソルは 1704067200.000000 (エクスポートの最後)
    let c1 = create_channel(&app, &alice, false).await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &c1, &cursor0],
    )
    .await?;

    for channel in ["C1", "C2", "C3"] {
        Mock::given(method("GET"))
            .and(path("/conversations.info"))
            .and(query_param("channel", channel))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                // C2 は非公開の Slack チャンネル。公開の zoo チャンネルには入れない
                "channel": {"id": channel, "is_private": channel == "C2"},
            })))
            .mount(&slack)
            .await;
    }
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "user": {"id": "U9", "name": "carol", "real_name": "Carol", "profile": {"display_name": "carol"}},
        })))
        .mount(&slack)
        .await;

    // 最初の呼び出しは 429。Retry-After の間は進まず、保存済みのカーソルは動かない
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(429).insert_header("retry-after", "120"))
        .up_to_n_times(1)
        .with_priority(1)
        .expect(1)
        .mount(&slack)
        .await;
    // 1 ページ目 (新しい順)。2 ページ目へ続く
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        // 最初の同期は、カーソル (2 時間前) より、スレッドの監視範囲 (3 日) だけ前から取り直す
        .and(query_param("limit", "200"))
        .and(header("authorization", "Bearer xoxp-alice"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [
                {"type": "message", "ts": &ts(300), "user": "U9", "text": "thread parent <@UA>",
                 "thread_ts": &ts(300), "reply_count": 1, "latest_reply": &ts(310)},
                message(&ts(250), "UA", "second"),
                // 編集・削除の記録や、参加の通知は取り込まない
                {"type": "message", "subtype": "channel_join", "ts": &ts(240), "user": "UA", "text": "joined"},
            ],
            "has_more": true,
            "response_metadata": {"next_cursor": "page2"},
        })))
        .with_priority(5)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .and(query_param("cursor", "page2"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [message(&ts(210), "UD", "first")],
            "has_more": false,
        })))
        .with_priority(4)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .and(query_param("channel", "C1"))
        .and(query_param("ts", ts(300)))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [
                {"type": "message", "ts": &ts(300), "user": "U9", "text": "thread parent <@UA>",
                 "thread_ts": &ts(300), "reply_count": 1},
                {"type": "message", "ts": &ts(310), "user": "UB", "text": "reply",
                 "thread_ts": &ts(300)},
            ],
            "has_more": false,
        })))
        .mount(&slack)
        .await;

    // 返信のない投稿のスレッドも、新しい返信がないか確かめる。返信がなければ、親だけが返る
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .with_priority(9)
        .mount(&slack)
        .await;

    // 連携した直後と同じく、チャンネルをキューに入れて同期する
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        sync::enqueue_team(&mut tx, &team).await?;
        tx.commit().await?;
    }
    drain(&worker).await;
    // 429: 何も取り込まず、カーソルも動かさず、試行回数にも数えない。次の実行は Retry-After の後
    assert_eq!(count_messages(&state, &c1).await, 0);
    let row = &sql(
        &state,
        "SELECT json_build_object('wait',extract(epoch FROM (t.available_at-now())),'attempts',t.attempts,\
         'last_ts',sc.last_ts)::text FROM slack_channel_syncs t JOIN slack_channels sc \
         ON sc.team_id=t.team_id AND sc.slack_channel_id=t.slack_channel_id WHERE t.team_id=$1",
        &[&team],
    )
    .await?[0];
    assert!(row["wait"].as_f64().unwrap() > 60.0, "{row}");
    assert_eq!(row["attempts"], 0);
    assert_eq!(row["last_ts"], cursor0.as_str());

    // 待ち時間が過ぎたら、最後まで同期する (2 ページ + スレッドの返信)
    due_now(&state, &team).await;
    drain(&worker).await;
    assert_eq!(count_messages(&state, &c1).await, 4);
    let unlinked = backend::slack::message_id(&team, "C1", &ts(210));
    let authors = sql(
        &state,
        "SELECT json_build_object('author',user_id)::text FROM messages WHERE id=$1",
        &[&unlinked],
    )
    .await?;
    assert_eq!(authors[0]["author"], backend::slack::user_id(&team, "UD"));
    let reply = backend::slack::message_id(&team, "C1", &ts(310));
    let parent = backend::slack::message_id(&team, "C1", &ts(300));
    let rows = sql(
        &state,
        "SELECT json_build_object('parent',parent_id)::text FROM messages WHERE id=$1",
        &[&reply],
    )
    .await?;
    assert_eq!(rows[0]["parent"], parent.as_str());
    // 投稿者は、ZIP になかった人もプレースホルダとして作られ、名前は users.info の表示名になる
    let author = sql(
        &state,
        "SELECT json_build_object('name',u.display_name)::text FROM messages m JOIN users u ON u.id=m.user_id WHERE m.id=$1",
        &[&parent],
    )
    .await?;
    assert_eq!(author[0]["name"], "carol");
    // 新しい順に返る途中では動かさず、最後まで終わってから最新の投稿まで進める
    let row = &sql(
        &state,
        "SELECT json_build_object('last_ts',sc.last_ts,'running',t.running,'synced',t.last_synced_at IS NOT NULL)::text \
         FROM slack_channel_syncs t JOIN slack_channels sc ON sc.team_id=t.team_id AND sc.slack_channel_id=t.slack_channel_id \
         WHERE t.team_id=$1",
        &[&team],
    )
    .await?[0];
    assert_eq!(row["last_ts"], ts(300).as_str());
    assert_eq!(row["running"], false);
    assert_eq!(row["synced"], true);

    // 次の同期は、新しいカーソルより後だけを求め、同じ投稿を返されても重複しない
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .and(query_param("oldest", ts(300)))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [message(&ts(250), "UA", "second")],
            "has_more": false,
        })))
        .with_priority(1)
        .expect(1..)
        .mount(&slack)
        .await;
    due_now(&state, &team).await;
    drain(&worker).await;
    assert_eq!(count_messages(&state, &c1).await, 4);

    // C3: 1 人目のトークンでは読めないチャンネルは、別の連携済みメンバーのトークンで取る
    let c3 = create_channel(&app, &alice, false).await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C3',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &c3, &cursor0],
    )
    .await?;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C3"))
        .and(header("authorization", "Bearer xoxp-alice"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": false, "error": "channel_not_found"})),
        )
        .with_priority(1)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C3"))
        .and(header("authorization", "Bearer xoxp-bob"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [message(&ts(400), "UB", "from bob's token")],
            "has_more": false,
        })))
        .with_priority(2)
        .mount(&slack)
        .await;

    // C2: 非公開の Slack チャンネルが公開の zoo チャンネルに対応付いていたら、取り込まない
    let c2 = create_channel(&app, &alice, false).await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C2',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &c2, &cursor0],
    )
    .await?;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C2"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [message(&ts(500), "UA", "private")],
            "has_more": false,
        })))
        .expect(0)
        .mount(&slack)
        .await;

    // 対応付けただけでは同期されない (ワーカーが定期的に入れる。ここでは穴埋めの API で入れる)
    for slack_channel in ["C2", "C3"] {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        sync::request_channel(&mut tx, &team, slack_channel).await?;
        tx.commit().await?;
    }
    drain(&worker).await;
    assert_eq!(count_messages(&state, &c3).await, 1);
    assert_eq!(count_messages(&state, &c2).await, 0);
    let row = &sql(
        &state,
        "SELECT json_build_object('error',last_error)::text FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C2'",
        &[&team],
    )
    .await?[0];
    assert_eq!(row["error"], "private_slack_channel_in_public_channel");
    Ok(())
}

/// 同期した投稿の添付は、同期の中では取得せず、ファイル名を本文に補って行 (`job_id` なし) を残す。
/// 行単位の取得が、あとから添付として取得し、補った名前を本文から外す。
#[tokio::test]
async fn test_slack_sync_files_are_fetched_later_by_the_file_worker() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let files = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/files/F1/a.txt"))
        .and(header("authorization", "Bearer xoxb-test"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/plain")
                .set_body_bytes(b"hello".to_vec()),
        )
        .mount(&files)
        .await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    config.slack.import_bot_token = Some("xoxb-test".into());
    config.slack.files_base_url = files.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    backend::storage::ensure_bucket_exists(&state.s3_client, &state.config.s3.bucket).await;
    let app = create_router(state.clone());

    let t0 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs()
        - 7200;
    let ts = format!("{}.000100", t0 + 100);
    let alice = create_user(&app, "files_alice").await?;
    link(&state, &key, &alice, &team, "UA", "xoxp-alice").await?;
    let c1 = create_channel(&app, &alice, false).await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &c1, &format!("{t0}.000000")],
    )
    .await?;
    let mut worker = state.clone();
    if let Ok(url) = std::env::var("SLACK_WORKER_TEST_DATABASE_URL") {
        worker.db = init_db(&url).await?;
        citadel_core::import::use_restricted_role();
    }
    // 直近の ZIP に名前しかなかった投稿。本人が同名の行を書いた投稿も含める。
    sql(
        &state,
        "UPDATE slack_user_links SET scopes='files:read' WHERE team_id=$1 RETURNING '{}'::text",
        &[&team],
    )
    .await?;
    sql(&state,"INSERT INTO slack_import_jobs(id,created_by,status,file_name,file_size,storage_key,team_id)
        VALUES($1,$2,'completed','a.zip',1,'zip',$1) RETURNING '{}'::text",&[&team,&alice]).await?;
    let mut history = vec![];
    for n in 0..=9 {
        let stamp = format!("{t0}.00010{n}");
        let id = backend::slack::message_id(&team, "C1", &stamp);
        let file = match n {
            0 => "F00".into(),
            1 => "F0".into(),
            _ => format!("F{n}"),
        };
        let path = format!("/files-pri/{team}-{file}/report.pdf");
        let url = if n == 4 {
            "https://example.invalid/report.pdf".to_string()
        } else {
            format!("{}{path}", files.uri())
        };
        sql(&state,"INSERT INTO messages(id,user_id,channel_id,content,created_at,import_team_id,import_channel_id,import_version)
            VALUES($1,$2,$3,'report.pdf',to_timestamp($4::text::numeric) AT TIME ZONE 'UTC',$5,'C1',$4::text::numeric) RETURNING '{}'::text",
            &[&id,&alice,&c1,&stamp,&team]).await?;
        sql(
            &state,
            "INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
            VALUES($1,'C1',$2,$3,'slack') RETURNING '{}'::text",
            &[&team, &stamp, &id],
        )
        .await?;
        sql(&state,"INSERT INTO slack_files(team_id,slack_file_id,job_id,message_id,channel_id,uploader_id,name,mimetype,status,error,in_content,slack_channel_id,lease_until,cleanup_started,url_private_download)
            VALUES($1,$2,$1,$3,$4,$5,'report.pdf','application/octet-stream','skipped',
            CASE WHEN $2='F5' THEN 'Unverified message' ELSE 'Missing URL' END,$2<>'F3',
            CASE $2 WHEN 'F6' THEN NULL WHEN 'F7' THEN 'C2' ELSE 'C1' END,
            CASE WHEN $2='F8' THEN now()+interval '1 hour' END,$2='F9','') RETURNING '{}'::text",
            &[&team,&file,&id,&c1,&alice]).await?;
        if n <= 1 {
            // 旧同期の取得待ち行と会話がなく拒否された行。再送した URL だけを使い、同名の本文は維持する。
            sql(&state,"UPDATE slack_files SET job_id=NULL,slack_channel_id=NULL,
                status=CASE WHEN $2='F0' THEN 'skipped' ELSE 'pending' END,
                error=CASE WHEN $2='F0' THEN 'Unverified message' END,url_private_download='https://files.slack.com/old'
                WHERE team_id=$1 AND slack_file_id=$2 RETURNING '{}'::text",&[&team,&file]).await?;
        }
        history.push(json!({"type":"message","ts":stamp,"user":"UA","text":if n<=3 && n!=2 {"report.pdf"} else {""},
            "files":[{"id":file,"name":"renamed.pdf","mimetype":"text/plain","size":5,"url_private_download":url}]}));
        if n <= 3 {
            Mock::given(method("GET"))
                .and(wiremock::matchers::path(path))
                .and(header("authorization", "Bearer xoxp-alice"))
                .respond_with(
                    ResponseTemplate::new(200)
                        .insert_header("content-type", "text/plain")
                        .set_body_string("hello"),
                )
                .expect(1)
                .mount(&files)
                .await;
        }
    }
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "channel": {"id": "C1", "is_private": false}})),
        )
        .mount(&slack)
        .await;
    history.insert(
        0,
        json!({"type": "message", "ts": &ts, "user": "UA", "text": "", "files": [{
            "id": "F1", "name": "a.txt", "mimetype": "text/plain", "size": 5,
            "url_private_download": format!("{}/files/F1/a.txt", files.uri()),
        }]}),
    );
    // 初回も同期で、空本文にファイル名だけ補った場合。次の同期で同じ版に URL が届く。
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true, "messages":[{"type":"message","ts":&ts,"user":"UA","text":"",
                "files":[{"id":"F1","name":"a.txt"}]}],"has_more":false
        })))
        .up_to_n_times(1)
        .expect(1)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            // 本文がなく、ファイルだけの投稿
            "messages": history,
            "has_more": false,
        })))
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&slack)
        .await;

    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        sync::enqueue_team(&mut tx, &team).await?;
        tx.commit().await?;
    }
    drain(&worker).await;

    let missing = sql(&state,"SELECT json_build_object('mark',in_content,'status',status,'error',error,'job',job_id)::text
        FROM slack_files WHERE team_id=$1 AND slack_file_id='F1'",&[&team]).await?;
    assert_eq!(
        missing,
        vec![json!({"mark":true,"status":"skipped","error":"Missing URL","job":null})]
    );
    sql(
        &state,
        "UPDATE slack_channels SET last_ts=$2 WHERE team_id=$1 RETURNING '{}'::text",
        &[&team, &format!("{t0}.000000")],
    )
    .await?;
    due_now(&state, &team).await;
    drain(&worker).await;
    let message = backend::slack::message_id(&team, "C1", &ts);
    let content = |state: AppState, message: String| async move {
        sql(
            &state,
            "SELECT json_build_object('c',content)::text FROM messages WHERE id=$1",
            &[&message],
        )
        .await
        .unwrap()[0]["c"]
            .as_str()
            .unwrap()
            .to_string()
    };
    // 同期は取得せず、ファイル名を本文に補う。行は、ジョブに紐づかない pending
    assert_eq!(content(state.clone(), message.clone()).await, "a.txt");
    let row = &sql(
        &state,
        "SELECT json_build_object('status',status,'job',job_id,'in_content',in_content)::text \
         FROM slack_files WHERE team_id=$1 AND message_id=$2",
        &[&team, &message],
    )
    .await?[0];
    assert_eq!(row["status"], "pending");
    assert!(row["job"].is_null());
    assert_eq!(row["in_content"], true);

    // 行単位の取得が添付にして、補った名前を本文から外す
    let rows=sql(&state,"SELECT json_build_object('file',slack_file_id,'status',status,'zip',job_id IS NOT NULL)::text FROM slack_files WHERE team_id=$1 ORDER BY slack_file_id",&[&team]).await?;
    assert_eq!(rows.len(), 11);
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(
            row["status"],
            if i < 5 { "pending" } else { "skipped" },
            "{row}"
        );
        assert_eq!(row["zip"], i >= 5);
    }
    for _ in 0..5 {
        assert!(slack_domain::worker::orphan_files_once(&worker, &team).await?);
    }
    assert!(!slack_domain::worker::orphan_files_once(&worker, &team).await?);
    for (n, expected) in [
        (0, "report.pdf"),
        (1, "report.pdf"),
        (2, ""),
        (3, "report.pdf"),
    ] {
        let id = backend::slack::message_id(&team, "C1", &format!("{t0}.00010{n}"));
        assert_eq!(content(state.clone(), id.clone()).await, expected);
        assert_eq!(
            sql(
                &state,
                "SELECT json_build_object('n',count(*))::text FROM attachments WHERE message_id=$1",
                &[&id]
            )
            .await?[0]["n"],
            1
        );
    }
    assert_eq!(content(state.clone(), message.clone()).await, "");
    let attached = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM attachments WHERE message_id=$1 AND file_name='a.txt'",
        &[&message],
    )
    .await?;
    assert_eq!(attached[0]["n"], 1);
    Ok(())
}

/// CodeRabbit #8: ヒントがなくても、同期の開始時は公開だった Slack チャンネルが、取得した履歴を保存する前に
/// 非公開へ変わったら、公開の取り込み先へ書き込まない。
#[tokio::test]
async fn test_slack_sync_rechecks_privacy_before_saving_without_hints() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let t0 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs()
        - 7200;
    let ts = format!("{}.000100", t0 + 100);
    let alice = create_user(&app, "sync_privacy_alice").await?;
    link(&state, &key, &alice, &team, "UA", "xoxp-alice").await?;
    let target = create_channel(&app, &alice, false).await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &target, &format!("{t0}.000000")],
    )
    .await?;

    // 同期の開始 (1 回目) は公開、履歴を取ったあとの確認 (2 回目) は非公開
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1", "is_private": false},
        })))
        .up_to_n_times(1)
        .with_priority(1)
        .expect(1)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1", "is_private": true},
        })))
        .with_priority(2)
        .expect(1)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "user": {"id": "UA", "name": "alice", "real_name": "Alice", "profile": {"display_name": "alice"}},
        })))
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [message(&ts, "UA", "private now")],
            "has_more": false,
        })))
        .expect(1)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&slack)
        .await;

    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        sync::enqueue_team(&mut tx, &team).await?;
        tx.commit().await?;
    }
    // reset_run は available_at を今にするので、drain の 2 回目が
    // private_slack_channel_in_public_channel で止まり、1 回目の last_error を上書きする
    assert!(sync::run_once_for_team(&state, &team).await?);

    assert_eq!(count_messages(&state, &target).await, 0);
    let row = &sql(
        &state,
        "SELECT json_build_object('error',last_error)::text FROM slack_channel_syncs \
         WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&team],
    )
    .await?[0];
    assert!(
        row["error"].as_str().is_some_and(|e| e
            .contains("Slack sync target changed or no longer protects private channel content")),
        "expected private target error, got {row:?}"
    );
    Ok(())
}

/// CodeRabbit: `conversations.info` が `is_private` を返さない応答は、公開とみなさず (fail closed)、
/// 非公開として扱う。公開の取り込み先へは書き込まない。
#[tokio::test]
async fn test_slack_sync_fails_closed_when_conversations_info_omits_is_private()
-> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let t0 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs()
        - 7200;
    let ts = format!("{}.000100", t0 + 100);
    let alice = create_user(&app, "sync_privacy_unknown_alice").await?;
    link(&state, &key, &alice, &team, "UA", "xoxp-alice").await?;
    let target = create_channel(&app, &alice, false).await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &target, &format!("{t0}.000000")],
    )
    .await?;

    // 同期の開始 (1 回目) は公開。履歴を取ったあとの確認 (2 回目) は `is_private` がない
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1", "is_private": false},
        })))
        .up_to_n_times(1)
        .with_priority(1)
        .expect(1)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1"},
        })))
        .with_priority(2)
        .expect(1)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "user": {"id": "UA", "name": "alice", "real_name": "Alice", "profile": {"display_name": "alice"}},
        })))
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [message(&ts, "UA", "unknown visibility")],
            "has_more": false,
        })))
        .expect(1)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&slack)
        .await;

    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        sync::enqueue_team(&mut tx, &team).await?;
        tx.commit().await?;
    }
    // reset_run は available_at を今にするので、2 回目は別のエラーで上書きされる。1 回だけ回して確かめる
    assert!(sync::run_once_for_team(&state, &team).await?);

    assert_eq!(count_messages(&state, &target).await, 0);
    let row = &sql(
        &state,
        "SELECT json_build_object('error',last_error)::text FROM slack_channel_syncs \
         WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&team],
    )
    .await?[0];
    assert!(
        row["error"].as_str().is_some_and(|e| e
            .contains("Slack sync target changed or no longer protects private channel content")),
        "expected private target error, got {row:?}"
    );
    Ok(())
}

/// CodeRabbit #9: Slack チャンネルの対応先を公開の A から非公開の B へ付け替えたあと、A に同期済みの
/// メッセージへリアクションを付け直しても、A の投稿は変えない。同じチャンネルへの再適用は従来どおり動く。
#[tokio::test]
async fn test_slack_sync_does_not_touch_a_message_in_another_channels_target() -> anyhow::Result<()>
{
    let _serial = SERIAL.lock().await;
    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let t0 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs()
        - 7200;
    let ts = format!("{}.000100", t0 + 100);
    let alice = create_user(&app, "sync_cross_channel_alice").await?;
    link(&state, &key, &alice, &team, "UA", "xoxp-alice").await?;
    let public = create_channel(&app, &alice, false).await?;
    let private = create_channel(&app, &alice, true).await?;
    let message_id = backend::slack::message_id(&team, "C1", &ts);
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &public, &format!("{t0}.000000")],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at,import_version,import_team_id,import_channel_id) \
         VALUES($1,$2,$3,'original',(to_timestamp($4::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
         (to_timestamp($4::numeric) AT TIME ZONE 'UTC')::timestamp(3),$4::numeric,$5,'C1') RETURNING json_build_object('ok',true)::text",
        &[&message_id, &alice, &public, &ts, &team],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin) \
         VALUES($1,'C1',$2,$3,'slack') RETURNING json_build_object('ok',true)::text",
        &[&team, &ts, &message_id],
    )
    .await?;
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        sync::enqueue_team(&mut tx, &team).await?;
        tx.commit().await?;
    }
    // 公開の A から非公開の B へ付け替える (同期の途中経過はトリガーが捨てる)
    sql(
        &state,
        "UPDATE slack_channels SET channel_id=$2 WHERE team_id=$1 AND slack_channel_id='C1' \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &private],
    )
    .await?;

    // 付け替え先の非公開 B の同期では、Slack も非公開と答える (対応先と Slack の可視性が一致する)
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "channel": {"id": "C1", "is_private": true}})),
        )
        .up_to_n_times(1)
        .with_priority(1)
        .expect(1)
        .mount(&slack)
        .await;
    // 公開 A へ戻した再適用では、公開と答える
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "channel": {"id": "C1", "is_private": false}})),
        )
        .with_priority(2)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "user": {"id": "UA", "name": "alice", "real_name": "Alice", "profile": {"display_name": "alice"}},
        })))
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [{"type": "message", "ts": &ts, "user": "UA", "text": "edited",
                "reactions": [{"name": "thumbsup", "users": ["UA"], "count": 1}]}],
            "has_more": false,
        })))
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&slack)
        .await;
    // B の適用は、A の投稿の ID を対応表から引く。A の投稿には触れない
    drain(&state).await;
    assert_eq!(count_messages(&state, &private).await, 0);
    let before = sql(
        &state,
        "SELECT json_build_object('content',content,'revision',revision)::text FROM messages WHERE id=$1",
        &[&message_id],
    )
    .await?;
    assert_eq!(before[0]["content"], "original");
    let reactions = sql(
        &state,
        "SELECT json_build_object('n',count(*))::text FROM message_reactions WHERE message_id=$1",
        &[&message_id],
    )
    .await?;
    assert_eq!(reactions[0]["n"], 0, "channel A's message must not change");

    // 同じチャンネルへ戻した再適用は、リアクションを付ける (従来どおり)
    sql(
        &state,
        "UPDATE slack_channels SET channel_id=$2 WHERE team_id=$1 AND slack_channel_id='C1' \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &public],
    )
    .await?;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [{"type": "message", "ts": &ts, "user": "UA", "text": "edited",
                "reactions": [{"name": "eyes", "users": ["UA"], "count": 1}]}],
            "has_more": false,
        })))
        .with_priority(2)
        .mount(&slack)
        .await;
    due_now(&state, &team).await;
    drain(&state).await;
    let after = sql(
        &state,
        "SELECT json_build_object('content',content)::text FROM messages WHERE id=$1",
        &[&message_id],
    )
    .await?;
    assert_eq!(after[0]["content"], "original");
    let reactions = sql(
        &state,
        "SELECT json_build_object('emoji',emoji)::text FROM message_reactions WHERE message_id=$1 ORDER BY emoji",
        &[&message_id],
    )
    .await?;
    assert_eq!(reactions.len(), 1, "{reactions:?}");
    let eyes = backend::slack::convert::reaction_emoji("eyes").unwrap();
    assert_eq!(reactions[0]["emoji"], eyes.as_str());
    Ok(())
}

/// CodeRabbit #7: 1 ページ目を保存して `running=true, page_cursor="page2"` のまま止まった同期は、
/// 対応先を付け替えたら途中経過を捨て、新しい対応先で先頭から取り直す (古いページのカーソルを送らない)。
#[tokio::test]
async fn test_slack_sync_reset_on_remap_does_not_resume_the_old_page_cursor() -> anyhow::Result<()>
{
    let _serial = SERIAL.lock().await;
    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let t0 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs()
        - 7200;
    let ts_a = format!("{}.000100", t0 + 100);
    let ts_b = format!("{}.000200", t0 + 200);
    let alice = create_user(&app, "sync_remap_alice").await?;
    link(&state, &key, &alice, &team, "UA", "xoxp-alice").await?;
    let channel_a = create_channel(&app, &alice, false).await?;
    let channel_b = create_channel(&app, &alice, false).await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &channel_a, &format!("{t0}.000000")],
    )
    .await?;
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        sync::enqueue_team(&mut tx, &team).await?;
        tx.commit().await?;
    }

    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "channel": {"id": "C1", "is_private": false}})),
        )
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "user": {"id": "UA", "name": "alice", "real_name": "Alice", "profile": {"display_name": "alice"}},
        })))
        .mount(&slack)
        .await;
    // 最初の 1 ページ目: 実在する投稿 (ts_a) を返し、続き (page2) がある
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [message(&ts_a, "UA", "old target page one")],
            "has_more": true,
            "response_metadata": {"next_cursor": "page2"},
        })))
        .up_to_n_times(1)
        .with_priority(5)
        .expect(1)
        .mount(&slack)
        .await;
    // 2..10 ページ目も続きを返す。10 ページで 1 回の実行の上限 (MAX_PAGES_PER_STEP) に達し、
    // 途中経過 (page_cursor=page11) を残して Step::More で止まる
    for page in 2..=10 {
        let cursor = format!("page{page}");
        let next = format!("page{}", page + 1);
        Mock::given(method("GET"))
            .and(path("/conversations.history"))
            .and(query_param("channel", "C1"))
            .and(query_param("cursor", cursor))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "messages": [],
                "has_more": true,
                "response_metadata": {"next_cursor": next},
            })))
            .with_priority(1)
            .expect(1)
            .mount(&slack)
            .await;
    }
    // 付け替え後の最初のページ。以前の 1 ページ目と同じ (カーソルなし) 要求に、ts_a と新しい ts_b を返す。
    // ts_a は A に同期済みなので、B には移さない
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [
                message(&ts_a, "UA", "old target page one"),
                message(&ts_b, "UA", "new target page one"),
            ],
            "has_more": false,
        })))
        .with_priority(9)
        .expect(1)
        .mount(&slack)
        .await;
    // 古いページのカーソルは、付け替え後に送らない
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .and(query_param("cursor", "page11"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [],
            "has_more": false,
        })))
        .with_priority(1)
        .expect(0)
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&slack)
        .await;

    // `drain` は続きを繰り返すので、1 回だけ回して Step::More で止まった状態を作る
    assert!(sync::run_once_for_team(&state, &team).await?);
    let interrupted = sql(
        &state,
        "SELECT json_build_object('running',running,'cursor',page_cursor,'phase',phase)::text \
         FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&team],
    )
    .await?;
    assert_eq!(interrupted[0]["running"], true, "{interrupted:?}");
    assert_eq!(interrupted[0]["cursor"], "page11", "{interrupted:?}");
    assert_eq!(interrupted[0]["phase"], "history", "{interrupted:?}");
    assert_eq!(count_messages(&state, &channel_a).await, 1);
    assert_eq!(count_messages(&state, &channel_b).await, 0);

    // 実行中のリースが残っている状態で付け替える。リースが残ると、旧対応先の
    // 途中経過を書き込もうとした古いワーカーがリース喪失で巻き戻せなくなる
    sql(
        &state,
        "UPDATE slack_channel_syncs SET lease_token='stale-lease', lease_until=now()+interval '1 hour' \
         WHERE team_id=$1 AND slack_channel_id='C1' \
         RETURNING json_build_object('ok',true)::text",
        &[&team],
    )
    .await?;

    // 対応先を A から B へ付け替える。トリガーが途中経過を捨てる
    sql(
        &state,
        "UPDATE slack_channels SET channel_id=$2 WHERE team_id=$1 AND slack_channel_id='C1' \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &channel_b],
    )
    .await?;
    let reset = sql(
        &state,
        "SELECT json_build_object('running',running,'cursor',page_cursor,'phase',phase, \
         'lease_token',lease_token,'lease_until',lease_until)::text \
         FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&team],
    )
    .await?;
    assert_eq!(reset[0]["running"], false, "{reset:?}");
    assert!(reset[0]["cursor"].is_null(), "{reset:?}");
    assert_eq!(reset[0]["phase"], "history", "{reset:?}");
    assert!(reset[0]["lease_token"].is_null(), "{reset:?}");
    assert!(reset[0]["lease_until"].is_null(), "{reset:?}");

    due_now(&state, &team).await;
    drain(&state).await;
    // 新しい対応先は、古い page11 を送らずに 1 ページ目から取り直し、ts_b だけを取り込む。
    // ts_a は A に残る (B へは移さない)
    assert_eq!(count_messages(&state, &channel_a).await, 1);
    assert_eq!(count_messages(&state, &channel_b).await, 1);
    Ok(())
}

/// 取り込みで作ったチャンネルの所有者を、Slack でチャンネルを作った人にそろえる。
/// 作った人の Slack ID が分からない (列の追加前に取り込んだ) チャンネルは、同期の最初の `conversations.info` で
/// 埋める。作った人が未連携ならプレースホルダが所有者になり、連携すると本人へ移る。
/// 既存のチャンネルを取り込み先に選んだもの (`existing`) と、作った人がゲストのものは変えない
#[tokio::test]
async fn test_slack_sync_sets_the_imported_channel_owner_to_the_slack_creator() -> anyhow::Result<()>
{
    let _serial = SERIAL.lock().await;
    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let t0 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs()
        - 7200;
    let alice = create_user(&app, "sync_owner_alice").await?;
    let importer = create_user(&app, "sync_owner_admin").await?;
    let carol = create_user(&app, "sync_owner_carol").await?;
    link(&state, &key, &alice, &team, "UA", "xoxp-alice").await?;
    // Slack でチャンネルを作った人 (UC) は未連携。取り込みでプレースホルダができている
    let placeholder = backend::slack::user_id(&team, "UC");
    sql(
        &state,
        "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'carol (Slack)','deactivated') \
         RETURNING json_build_object('ok',true)::text",
        &[&placeholder, &format!("slack-c.{}", &uuid::Uuid::new_v4().simple().to_string()[..8])],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,name) VALUES($1,'UC',$2,'carol') \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &placeholder],
    )
    .await?;
    // 取り込みで作ったチャンネル (作った人はまだ記録されていない) と、既存のチャンネルを選んだ取り込み先
    let created = create_channel(&app, &importer, false).await?;
    let existing = create_channel(&app, &importer, false).await?;
    for (channel, kind) in [(&created, "created"), (&existing, "existing")] {
        sql(
            &state,
            "UPDATE channels SET imported_from_slack=true,slack_import_kind=$2 WHERE id=$1 \
             RETURNING json_build_object('ok',true)::text",
            &[channel, kind],
        )
        .await?;
    }
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &created, &format!("{t0}.000000")],
    )
    .await?;
    // 作った人は取り込み先のメンバー (所有者にするのはメンバーだけ)
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) \
         RETURNING json_build_object('ok',true)::text",
        &[&placeholder, &created],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,creator_slack_user_id) VALUES($1,'C2',$2,'UC') \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &existing],
    )
    .await?;

    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1", "is_private": false, "creator": "UC"},
        })))
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "user": {"id": "UA", "name": "alice", "real_name": "Alice", "profile": {"display_name": "alice"}},
        })))
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [message(&format!("{}.000100", t0 + 100), "UA", "hello")],
            "has_more": false,
        })))
        .mount(&slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&slack)
        .await;

    sql(
        &state,
        "INSERT INTO slack_channel_syncs(team_id,slack_channel_id) VALUES($1,'C1') \
         RETURNING json_build_object('ok',true)::text",
        &[&team],
    )
    .await?;
    assert!(sync::run_once_for_team(&state, &team).await?);

    let owner = |channel: String| {
        let state = state.clone();
        async move {
            sql(
                &state,
                "SELECT json_build_object('owner',created_user_id)::text FROM channels WHERE id=$1",
                &[&channel],
            )
            .await
            .unwrap()[0]["owner"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };
    let creator = sql(
        &state,
        "SELECT json_build_object('creator',creator_slack_user_id)::text FROM slack_channels \
         WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&team],
    )
    .await?;
    assert_eq!(creator[0]["creator"], "UC");
    assert_eq!(
        owner(created.clone()).await,
        placeholder,
        "unlinked creator owns via the placeholder"
    );

    // 既存のチャンネルを選んだ取り込み先の所有者は変えない
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        slack_domain::owner::apply(&mut tx, &team, "").await?;
        tx.commit().await?;
    }
    assert_eq!(owner(existing.clone()).await, importer);

    // 作った人が連携すると、所有者も本人へ移る
    {
        let mut db = state.db.clone();
        link(&state, &[1; 32], &carol, &team, "UC", "dummy").await?;
        let mut tx = db.transaction().await?;
        slack_domain::link::reassign(&mut tx, &team, "UC", "carol", &carol).await?;
        tx.commit().await?;
    }
    assert_eq!(owner(created.clone()).await, carol);
    assert_eq!(owner(existing.clone()).await, importer);

    // 作った人がゲストなら所有者にしない (ゲストはチャンネルを作れない)
    sql(
        &state,
        "UPDATE users SET guest_kind='multi' WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&carol],
    )
    .await?;
    sql(
        &state,
        "UPDATE channels SET created_user_id=$2 WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&created, &importer],
    )
    .await?;
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        let changed = slack_domain::owner::apply(&mut tx, &team, "").await?;
        tx.commit().await?;
        assert_eq!(changed, 0);
    }
    assert_eq!(owner(created.clone()).await, importer);
    Ok(())
}

/// 所有者をそろえない場合と、待ちに入る同期でもそろえる場合:
/// - 非公開チャンネルは、作った人がメンバーのときだけ所有者にする (連携で本人へ移すときも同じ)
/// - 作った人が分かっていれば、読めるトークンがなく同期が待ちに入っても、その前にそろえる
/// - 1 つの Zoo チャンネルに Slack チャンネルが 2 つ対応していれば (別の取り込みで既存の取り込み先に選んだ)、変えない
#[tokio::test]
async fn test_slack_sync_owner_skips_non_members_and_shared_targets() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let key = [3u8; 32];
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let importer = create_user(&app, "owner_skip_admin").await?;
    let carol = create_user(&app, "owner_skip_carol").await?;
    let placeholder = backend::slack::user_id(&team, "UC");
    sql(
        &state,
        "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'carol (Slack)','deactivated') \
         RETURNING json_build_object('ok',true)::text",
        &[&placeholder, &format!("slack-c.{}", &uuid::Uuid::new_v4().simple().to_string()[..8])],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,name) VALUES($1,'UC',$2,'carol') \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &placeholder],
    )
    .await?;
    // private: 非公開。作った人 (UC) は記録済みで、まだメンバーではない。連携した人もいない (同期は待ちに入る)
    // left: 非公開。プレースホルダが所有者 (この変更の前にそろえたもの) だが、メンバーではない
    // shared: 公開。Slack の C3 (UC が作った) と C4 の 2 つが対応している
    // public: 公開。作った人 (UC) はメンバーではない (公開でも、後で非公開にされうるので所有者にしない)
    let private = create_channel(&app, &importer, true).await?;
    let left = create_channel(&app, &importer, true).await?;
    let shared = create_channel(&app, &importer, false).await?;
    let public = create_channel(&app, &importer, false).await?;
    for channel in [&private, &left, &shared, &public] {
        sql(
            &state,
            "UPDATE channels SET imported_from_slack=true,slack_import_kind='created' WHERE id=$1 \
             RETURNING json_build_object('ok',true)::text",
            &[channel],
        )
        .await?;
    }
    sql(
        &state,
        "UPDATE channels SET created_user_id=$2 WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&left, &placeholder],
    )
    .await?;
    for (slack_channel, channel) in [
        ("C1", &private),
        ("C2", &left),
        ("C3", &shared),
        ("C4", &shared),
        ("C5", &public),
    ] {
        sql(
            &state,
            "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,creator_slack_user_id,last_ts) \
             VALUES($1,$2,$3,CASE WHEN $2='C4' THEN NULL ELSE 'UC' END,'1704067200.000000') \
             RETURNING json_build_object('ok',true)::text",
            &[&team, slack_channel, channel],
        )
        .await?;
    }
    let owner = |channel: String| {
        let state = state.clone();
        async move {
            sql(
                &state,
                "SELECT json_build_object('owner',created_user_id)::text FROM channels WHERE id=$1",
                &[&channel],
            )
            .await
            .unwrap()[0]["owner"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };

    sql(
        &state,
        "INSERT INTO slack_channel_syncs(team_id,slack_channel_id) VALUES($1,'C1') \
         RETURNING json_build_object('ok',true)::text",
        &[&team],
    )
    .await?;
    assert!(sync::run_once_for_team(&state, &team).await?);
    assert_eq!(owner(private.clone()).await, importer, "not a member yet");

    // メンバーになれば、待ちに入る同期の前にそろう (Slack の API は呼ばない)
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) \
         RETURNING json_build_object('ok',true)::text",
        &[&placeholder, &private],
    )
    .await?;
    due_now(&state, &team).await;
    assert!(sync::run_once_for_team(&state, &team).await?);
    assert_eq!(owner(private.clone()).await, placeholder);
    let parked = sql(
        &state,
        "SELECT json_build_object('error',last_error)::text FROM slack_channel_syncs \
         WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&team],
    )
    .await?;
    assert_eq!(parked[0]["error"], "no linked user can read this channel");

    // 2 つの Slack チャンネルが対応する取り込み先は変えない
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        slack_domain::owner::apply(&mut tx, &team, "").await?;
        tx.commit().await?;
    }
    assert_eq!(owner(shared.clone()).await, importer);
    assert_eq!(
        owner(public.clone()).await,
        importer,
        "public, but not a member"
    );

    // 連携すると、メンバーである非公開チャンネルだけ本人へ移す。2 つの Slack チャンネルが対応する取り込み先は、
    // (この条件を入れる前などに) プレースホルダが所有者になっていても、本人へは移さない
    sql(
        &state,
        "UPDATE channels SET created_user_id=$2 WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&shared, &placeholder],
    )
    .await?;
    {
        let mut db = state.db.clone();
        link(&state, &[1; 32], &carol, &team, "UC", "dummy").await?;
        let mut tx = db.transaction().await?;
        slack_domain::link::reassign(&mut tx, &team, "UC", "carol", &carol).await?;
        tx.commit().await?;
    }
    assert_eq!(owner(private.clone()).await, carol);
    assert_eq!(owner(left.clone()).await, placeholder);
    assert_eq!(owner(shared.clone()).await, placeholder);
    Ok(())
}

/// アーカイブ済みの公開チャンネルでは、作った人がメンバーでなくても、メンバーに加えてから所有者にする
/// (Slack でアーカイブ済みのチャンネルは、エクスポートにメンバーが残らないため)。非公開・アーカイブ前・
/// 2 つの Slack チャンネルが対応するもの・ゲストが作ったものには加えない。連携すると、加えた参加ごと本人へ移る
#[tokio::test]
async fn test_slack_owner_joins_the_creator_to_archived_public_channels() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let importer = create_user(&app, "owner_arch_admin").await?;
    let carol = create_user(&app, "owner_arch_carol").await?;
    let guest = create_user(&app, "owner_arch_guest").await?;
    sql(
        &state,
        "UPDATE users SET guest_kind='multi' WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&guest],
    )
    .await?;
    let placeholder = backend::slack::user_id(&team, "UC");
    sql(
        &state,
        "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,'carol (Slack)','deactivated') \
         RETURNING json_build_object('ok',true)::text",
        &[&placeholder, &format!("slack-c.{}", &uuid::Uuid::new_v4().simple().to_string()[..8])],
    )
    .await?;
    for (slack_user, user) in [("UC", &placeholder), ("UG", &guest)] {
        sql(
            &state,
            "INSERT INTO slack_users(team_id,slack_user_id,user_id,name,linked) VALUES($1,$2,$3,$2,$3<>$4) \
             RETURNING json_build_object('ok',true)::text",
            &[&team, slack_user, user, &placeholder],
        )
        .await?;
    }
    // archived: 公開・アーカイブ済み (加えて所有者にする)
    // archived_private: 非公開・アーカイブ済み (加えない)
    // active: 公開・アーカイブ前 (Slack で作った人が抜けたもの。加えない)
    // shared: 公開・アーカイブ済み。Slack の C4 (UC が作った) と C5 の 2 つが対応している (加えない)
    // by_guest: 公開・アーカイブ済み。ゲスト (UG) が作った (加えない)
    let archived = create_channel(&app, &importer, false).await?;
    let archived_private = create_channel(&app, &importer, true).await?;
    let active = create_channel(&app, &importer, false).await?;
    let shared = create_channel(&app, &importer, false).await?;
    let by_guest = create_channel(&app, &importer, false).await?;
    for channel in [&archived, &archived_private, &active, &shared, &by_guest] {
        sql(
            &state,
            "UPDATE channels SET imported_from_slack=true,slack_import_kind='created',\
             archive_at=CASE WHEN id=$2 THEN NULL ELSE CURRENT_TIMESTAMP END WHERE id=$1 \
             RETURNING json_build_object('ok',true)::text",
            &[channel, &active],
        )
        .await?;
    }
    for (slack_channel, channel, creator) in [
        ("C1", &archived, "UC"),
        ("C2", &archived_private, "UC"),
        ("C3", &active, "UC"),
        ("C4", &shared, "UC"),
        ("C5", &shared, ""),
        ("C6", &by_guest, "UG"),
    ] {
        sql(
            &state,
            "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,creator_slack_user_id,last_ts) \
             VALUES($1,$2,$3,NULLIF($4,''),'1704067200.000000') \
             RETURNING json_build_object('ok',true)::text",
            &[&team, slack_channel, channel, creator],
        )
        .await?;
    }
    let state_of = |channel: String, user: String| {
        let state = state.clone();
        async move {
            let row = sql(
                &state,
                "SELECT json_build_object('owner',created_user_id,'member',\
                 EXISTS(SELECT 1 FROM channel_user WHERE channel_id=$1 AND user_id=$2))::text \
                 FROM channels WHERE id=$1",
                &[&channel, &user],
            )
            .await
            .unwrap();
            (
                row[0]["owner"].as_str().unwrap().to_string(),
                row[0]["member"].as_bool().unwrap(),
            )
        }
    };

    let changed = {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        let changed = slack_domain::owner::apply(&mut tx, &team, "").await?;
        tx.commit().await?;
        changed
    };
    assert_eq!(changed, 1);
    assert_eq!(
        state_of(archived.clone(), placeholder.clone()).await,
        (placeholder.clone(), true)
    );
    for channel in [&archived_private, &active, &shared] {
        assert_eq!(
            state_of(channel.clone(), placeholder.clone()).await,
            (importer.clone(), false),
            "{channel}"
        );
    }
    assert_eq!(
        state_of(by_guest.clone(), guest.clone()).await,
        (importer.clone(), false)
    );
    // 2 回目は何も変えない
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        assert_eq!(slack_domain::owner::apply(&mut tx, &team, "").await?, 0);
        tx.commit().await?;
    }

    // 連携すると、加えた参加と所有者が本人へ移る
    {
        let mut db = state.db.clone();
        link(&state, &[1; 32], &carol, &team, "UC", "dummy").await?;
        let mut tx = db.transaction().await?;
        slack_domain::link::reassign(&mut tx, &team, "UC", "carol", &carol).await?;
        tx.commit().await?;
    }
    assert_eq!(
        state_of(archived.clone(), carol.clone()).await,
        (carol.clone(), true)
    );
    assert_eq!(
        state_of(active.clone(), carol.clone()).await,
        (importer.clone(), false)
    );
    Ok(())
}

/// `lock_members_batch` は、`lock_members` と同じロック (users の行と、メンバー単位の advisory lock) を全員分取る
#[tokio::test]
async fn test_lock_members_batch_takes_the_same_locks_as_lock_members() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let db = init_db_with_pool(&config.database_url, 3).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());
    let a = create_user(&app, "batch_lock_a").await?;
    let b = create_user(&app, "batch_lock_b").await?;

    let mut db = state.db.clone();
    let mut holder = db.transaction().await?;
    backend::routes::e2ee_channels::lock_members_batch(&mut holder, &[&b, &a, &b]).await?;
    for user in [&a, &b] {
        let row = sql(
            &state,
            "SELECT json_build_object('row',(SELECT count(*) FROM (SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE SKIP LOCKED) x),\
             'advisory',pg_try_advisory_xact_lock(3, hashtext($1)))::text",
            &[user],
        )
        .await?;
        assert_eq!(row[0], json!({"row": 0, "advisory": false}), "{user}");
    }
    holder.rollback().await?;
    Ok(())
}

/// トランザクションの接続 (backend の pid) を返す
async fn backend_pid(tx: &mut toasty::Transaction<'_>) -> anyhow::Result<i64> {
    Ok(query(
        tx,
        "SELECT json_build_object('pid',pg_backend_pid())::text",
        &[],
    )
    .await?[0]["pid"]
        .as_i64()
        .unwrap())
}

/// ほかの接続が `pid` の持つロックを待つまで待つ (`pg_blocking_pids`)。時間待ちに頼らずに、処理の順序をそろえる
async fn wait_until_blocked_by(state: &AppState, pid: i64) -> anyhow::Result<()> {
    for _ in 0..200 {
        let blocked = sql(
            state,
            "SELECT json_build_object('blocked',EXISTS(SELECT 1 FROM pg_stat_activity \
             WHERE $1::integer=ANY(pg_blocking_pids(pid))))::text",
            &[&pid.to_string()],
        )
        .await?;
        if blocked[0]["blocked"] == true {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    anyhow::bail!("no session waited for the lock held by {pid}")
}

/// 所有者をそろえる処理と、作った人の退出が重なったとき。退出がチャンネルの行を取って参加を消している間に
/// そろえ始めても、行のロックを待った後でメンバーかどうかを読み直すので、退出した人を所有者にしない
#[tokio::test]
async fn test_slack_owner_does_not_go_to_a_creator_leaving_at_the_same_time() -> anyhow::Result<()>
{
    let _serial = SERIAL.lock().await;
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // 退出側・apply・ロック待ちの確認で、接続を 3 本使う (DB_MAX_POOL_SIZE によらない)
    let db = init_db_with_pool(&config.database_url, 3).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let importer = create_user(&app, "owner_race_admin").await?;
    let carol = create_user(&app, "owner_race_carol").await?;
    sql(
        &state,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,name,linked) VALUES($1,'UC',$2,'carol',true) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &carol],
    )
    .await?;
    let channel = create_channel(&app, &importer, true).await?;
    sql(
        &state,
        "UPDATE channels SET imported_from_slack=true,slack_import_kind='created' WHERE id=$1 \
         RETURNING json_build_object('ok',true)::text",
        &[&channel],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,creator_slack_user_id) \
         VALUES($1,'C1',$2,'UC') RETURNING json_build_object('ok',true)::text",
        &[&team, &channel],
    )
    .await?;
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) \
         RETURNING json_build_object('ok',true)::text",
        &[&carol, &channel],
    )
    .await?;

    // 退出と同じく、チャンネルの行を FOR UPDATE で取ってから参加を消し、まだコミットしない
    let mut held_db = state.db.clone();
    let mut held = held_db.transaction().await?;
    let held_pid = backend_pid(&mut held).await?;
    query(
        &mut held,
        "SELECT json_build_object('id',id)::text FROM channels WHERE id=$1 FOR UPDATE",
        &[&channel],
    )
    .await?;
    query(
        &mut held,
        "DELETE FROM channel_user WHERE user_id=$1 AND channel_id=$2 \
         RETURNING json_build_object('ok',true)::text",
        &[&carol, &channel],
    )
    .await?;
    let apply = {
        let state = state.clone();
        let team = team.clone();
        tokio::spawn(async move {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            let changed = slack_domain::owner::apply(&mut tx, &team, "C1").await?;
            tx.commit().await?;
            anyhow::Ok(changed)
        })
    };
    wait_until_blocked_by(&state, held_pid).await?;
    held.commit().await?;
    let changed = tokio::time::timeout(std::time::Duration::from_secs(10), apply).await???;
    assert_eq!(changed, 0);
    let owner = sql(
        &state,
        "SELECT json_build_object('owner',created_user_id)::text FROM channels WHERE id=$1",
        &[&channel],
    )
    .await?;
    assert_eq!(owner[0]["owner"], importer.as_str());
    Ok(())
}

/// ワークスペース全体をそろえるとき (ZIP の取り込みの最後)、行を取った後で対象に入ったチャンネルは更新しない。
/// A の行のロックを待つ間に、作った人が B に参加し、退出を始める (B の行を取って参加を消し、まだコミットしない)。
/// B は行を取った時点では対象外だったので、UPDATE で初めて対象にすると退出と直列にならず、退出した人が所有者になる
#[tokio::test]
async fn test_slack_owner_updates_only_the_channels_it_locked() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let team = format!("TSYNC{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // 退出側・apply・ロック待ちの確認で、接続を 3 本使う (DB_MAX_POOL_SIZE によらない)
    let db = init_db_with_pool(&config.database_url, 3).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let importer = create_user(&app, "owner_locked_admin").await?;
    let carol = create_user(&app, "owner_locked_carol").await?;
    link(&state, &[1; 32], &carol, &team, "UC", "dummy").await?;
    sql(
        &state,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,name,linked) VALUES($1,'UC',$2,'carol',true) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &carol],
    )
    .await?;
    let a = create_channel(&app, &importer, true).await?;
    let b = create_channel(&app, &importer, true).await?;
    for (slack_channel, channel) in [("C1", &a), ("C2", &b)] {
        sql(
            &state,
            "UPDATE channels SET imported_from_slack=true,slack_import_kind='created' WHERE id=$1 \
             RETURNING json_build_object('ok',true)::text",
            &[channel],
        )
        .await?;
        sql(
            &state,
            "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,creator_slack_user_id) \
             VALUES($1,$2,$3,'UC') RETURNING json_build_object('ok',true)::text",
            &[&team, slack_channel, channel],
        )
        .await?;
    }
    // A だけメンバー。A の行をほかの処理が持っている
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) \
         RETURNING json_build_object('ok',true)::text",
        &[&carol, &a],
    )
    .await?;
    let mut holder_db = state.db.clone();
    let mut holder = holder_db.transaction().await?;
    let holder_pid = backend_pid(&mut holder).await?;
    query(
        &mut holder,
        "SELECT json_build_object('id',id)::text FROM channels WHERE id=$1 FOR UPDATE",
        &[&a],
    )
    .await?;
    let apply = {
        let state = state.clone();
        let team = team.clone();
        tokio::spawn(async move {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            let changed = slack_domain::owner::apply(&mut tx, &team, "").await?;
            tx.commit().await?;
            anyhow::Ok(changed)
        })
    };
    // apply が A の行のロックを待つところまで進んでから (行を取る文のスナップショットには B の参加がない)
    wait_until_blocked_by(&state, holder_pid).await?;
    // 待っている間に B に参加し (コミット)、すぐに退出を始める (B の行を取って参加を消し、まだコミットしない)
    sql(
        &state,
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) \
         RETURNING json_build_object('ok',true)::text",
        &[&carol, &b],
    )
    .await?;
    let mut leaving_db = state.db.clone();
    let mut leaving = leaving_db.transaction().await?;
    query(
        &mut leaving,
        "SELECT json_build_object('id',id)::text FROM channels WHERE id=$1 FOR UPDATE",
        &[&b],
    )
    .await?;
    query(
        &mut leaving,
        "DELETE FROM channel_user WHERE user_id=$1 AND channel_id=$2 \
         RETURNING json_build_object('ok',true)::text",
        &[&carol, &b],
    )
    .await?;
    holder.commit().await?;
    // 退出は B の行を持ったまま。apply は行を取っていない B を更新しないので、B を待たずに終わる
    // (B も更新しようとすると、退出のコミットを待つ。コミット後も、UPDATE の副問い合わせは退出前の参加を見る)
    let mut apply = apply;
    let finished = tokio::time::timeout(std::time::Duration::from_secs(5), &mut apply).await;
    leaving.commit().await?;
    let changed = match finished {
        Ok(result) => result??,
        Err(_) => {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(10), apply).await;
            anyhow::bail!("apply waited for B's row although it had not locked it");
        }
    };
    assert_eq!(changed, 1);
    let owner = |channel: String| {
        let state = state.clone();
        async move {
            sql(
                &state,
                "SELECT json_build_object('owner',created_user_id)::text FROM channels WHERE id=$1",
                &[&channel],
            )
            .await
            .unwrap()[0]["owner"]
                .as_str()
                .unwrap()
                .to_string()
        }
    };
    assert_eq!(owner(a.clone()).await, carol);
    assert_eq!(
        owner(b.clone()).await,
        importer,
        "left B before the update could lock it"
    );
    Ok(())
}

use slack_domain::sync;

#[path = "support/slack_domain.rs"]
mod slack_domain;
