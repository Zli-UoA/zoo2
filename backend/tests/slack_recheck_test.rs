//! 直近 24 時間の履歴の再確認 (#293)。取りこぼした編集・削除を、30 分に 1 回の突き合わせで反映すること。Zoo で作った
//! 投稿や ZIP で取り込んだ投稿 (対応表にない) は、消えたと見なさないこと。履歴が不完全なときに大量に消さないこと。

#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use test_db::query;
use tower::ServiceExt;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{method, path, query_param},
};

use backend::{config::Config, db::init_db, routes::create_router, state::AppState};

const SECRET: &str = "test-signing-secret";

/// `sync::run_once` は DB 上のどのチャンネルの項目でも拾う。設定の違うテスト同士が互いの項目を処理しないよう、
/// このファイルのテストは順に実行する。
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn sign(secret: &str, timestamp: &str, body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("v0:{timestamp}:").as_bytes());
    mac.update(body);
    let hex: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("v0={hex}")
}

async fn post_event(
    app: &Router,
    secret: &str,
    timestamp: u64,
    body: &Value,
) -> anyhow::Result<(StatusCode, String)> {
    let bytes = serde_json::to_vec(body)?;
    let ts = timestamp.to_string();
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/slack/events")
                .header("content-type", "application/json")
                .header("x-slack-request-timestamp", &ts)
                .header("x-slack-signature", sign(secret, &ts, &bytes))
                .body(Body::from(bytes))?,
        )
        .await?;
    let status = response.status();
    let text = to_bytes(response.into_body(), usize::MAX).await?;
    Ok((status, String::from_utf8_lossy(&text).into_owned()))
}

async fn sql(state: &AppState, statement: &str, params: &[&str]) -> anyhow::Result<Vec<Value>> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(&mut tx, statement, params).await?;
    tx.commit().await?;
    Ok(rows)
}

/// `pg_stat_activity` のロック待ちの観測に、アプリの DB プールとは別の独立した接続を使う。
/// 同期タスクがプールの接続を持ったままロック待ちに入っても、観測側が同じプールで
/// 接続を奪い合って止まらないようにする (接続・確認ともにタイムアウト付き)。
async fn observe_connect(state: &AppState) -> anyhow::Result<tokio_postgres::Client> {
    let (client, driver) = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        tokio_postgres::connect(&state.config.database_url, tokio_postgres::NoTls),
    )
    .await??;
    tokio::spawn(driver);
    Ok(client)
}

/// 誰かが `pid` の持つロックを待っている状態になるまで待つ (1 回の確認・全体にタイムアウト)。
async fn wait_blocked_on(
    observer: &tokio_postgres::Client,
    pid: i32,
    rounds: usize,
) -> anyhow::Result<bool> {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        for _ in 0..rounds {
            let waiting: bool = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                observer.query_one(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity \
                     WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid)))",
                    &[&pid],
                ),
            )
            .await??
            .get(0);
            if waiting {
                return Ok(true);
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        Ok(false)
    })
    .await?
}

/// 失敗時のメッセージ用に、現在のロック待ちの一覧を取る (ベストエフォート・タイムアウト付き)。
async fn dump_lock_waiters(observer: &tokio_postgres::Client) -> String {
    match tokio::time::timeout(
        std::time::Duration::from_secs(5),
        observer.query(
            "SELECT format('%s|%s|%s|%s', pid, coalesce(wait_event_type,''), \
             coalesce(wait_event,''), left(coalesce(query,''),120)) \
             FROM pg_stat_activity WHERE wait_event_type='Lock'",
            &[],
        ),
    )
    .await
    {
        Ok(Ok(rows)) => rows
            .iter()
            .map(|row| row.get::<_, String>(0))
            .collect::<Vec<_>>()
            .join(" | "),
        _ => "pg_stat_activity lock waiters unavailable".into(),
    }
}

async fn create_user(app: &Router, name: &str) -> anyhow::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/users")
                .header("X-Dev-User", &id)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&json!({
                    "id": id,
                    "user_name": format!("{name}_{}", uuid::Uuid::new_v4().simple()),
                    "display_name": name,
                }))?))?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    Ok(id)
}

async fn create_channel(app: &Router, owner: &str) -> anyhow::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/channels")
                .header("X-Dev-User", owner)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&json!({
                    "id": id,
                    "channel_name": format!("events_{}", uuid::Uuid::new_v4().simple()),
                    "is_private": false,
                }))?))?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    Ok(id)
}

async fn drain(state: &AppState) {
    for _ in 0..100 {
        if !sync::run_once(state).await.unwrap() {
            return;
        }
    }
    panic!("the sync queue did not drain");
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

async fn wakes(state: &AppState, team: &str, channel: &str) -> i64 {
    sql(
        state,
        "SELECT json_build_object('n',count(*))::text FROM slack_channel_wakes WHERE team_id=$1 AND slack_channel_id=$2",
        &[team, channel],
    )
    .await
    .unwrap()[0]["n"]
        .as_i64()
        .unwrap()
}

fn message_event(team: &str, channel: &str, ts: &str, subtype: Option<&str>) -> Value {
    let mut event =
        json!({"type": "message", "channel": channel, "user": "UA", "ts": ts, "text": "hello"});
    if let Some(subtype) = subtype {
        event["subtype"] = json!(subtype);
    }
    json!({"type": "event_callback", "team_id": team, "api_app_id": "A1", "event": event})
}

struct Fixture {
    state: AppState,
    app: Router,
    team: String,
    channel: String,
    slack: MockServer,
    ts_new: String,
}

/// 連携済みのユーザーと、対応付けたチャンネル (`C1`) と、同期の項目 (次の実行は 1 時間後、前回の同期は 1 時間前) を作る
async fn fixture(signing_secret: Option<&str>, app_id: Option<&str>) -> anyhow::Result<Fixture> {
    let key = [5u8; 32];
    let team = format!("TEVT{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let slack = MockServer::start().await;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("cid".into());
    config.slack.client_secret = Some("sec".into());
    config.slack.team_id = Some(team.clone());
    config.slack.oauth_redirect_url = Some("https://zoo.example/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some(base64::engine::general_purpose::STANDARD.encode(key));
    config.slack.api_base_url = slack.uri();
    config.slack.signing_secret = signing_secret.map(str::to_string);
    config.slack.app_id = app_id.map(str::to_string);
    let db = init_db(&config.database_url).await?;
    let state = AppState::new(db, config);
    let app = create_router(state.clone());

    let alice = create_user(&app, "events_alice").await?;
    let enc = backend::slack::crypto::encrypt(&key, "xoxp-alice")?;
    sql(
        &state,
        "INSERT INTO slack_user_links(user_id,team_id,slack_user_id,access_token_enc) VALUES($1,$2,'UA',$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&alice, &team, &enc],
    )
    .await?;
    let channel = create_channel(&app, &alice).await?;
    let cursor = format!("{}.000000", now_secs() - 7200);
    sql(
        &state,
        "INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts) VALUES($1,'C1',$2,$3) \
         RETURNING json_build_object('ok',true)::text",
        &[&team, &channel, &cursor],
    )
    .await?;
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        sync::enqueue_team(&mut tx, &team).await?;
        tx.commit().await?;
    }
    // 一度同期したあとの状態。定期の実行も、最短間隔も、まだ来ない (次の実行は 1 時間後)
    set_sync_state(&state, &team, "1 hour", "1 hour").await?;

    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1", "is_private": false},
        })))
        .mount(&slack)
        .await;
    let ts_new = format!("{}.000100", now_secs() - 60);
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [{"type": "message", "ts": &ts_new, "user": "UA", "text": "new post"}],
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
    Ok(Fixture {
        state,
        app,
        team,
        channel,
        slack,
        ts_new,
    })
}

/// 同期の項目の日時を、今から `next` 後に次の実行・`last` 前に前回の同期、に書き換える。待ちは外す
async fn set_sync_state(
    state: &AppState,
    team: &str,
    next: &str,
    last: &str,
) -> anyhow::Result<()> {
    sql(
        state,
        &format!(
            "UPDATE slack_channel_syncs SET available_at=now()+interval '{next}',\
             last_synced_at=now()-interval '{last}',not_before=NULL,lease_token=NULL,lease_until=NULL,running=false \
             WHERE team_id=$1 RETURNING json_build_object('ok',true)::text"
        ),
        &[team],
    )
    .await?;
    Ok(())
}

/// 合図の最初の時刻を `ago` 前にして、デバウンスを過ぎた状態にする
async fn age_wake(state: &AppState, team: &str, ago: &str) -> anyhow::Result<()> {
    sql(
        state,
        &format!(
            "UPDATE slack_channel_wakes SET first_at=now()-interval '{ago}' WHERE team_id=$1 \
             RETURNING json_build_object('ok',true)::text"
        ),
        &[team],
    )
    .await?;
    Ok(())
}

fn reaction_event(
    team: &str,
    channel: &str,
    ts: &str,
    user: &str,
    name: &str,
    added: bool,
) -> Value {
    json!({"type": "event_callback", "team_id": team, "event": {
        "type": if added { "reaction_added" } else { "reaction_removed" },
        "user": user, "reaction": name,
        "item": {"type": "message", "channel": channel, "ts": ts}}})
}

fn changed_event(team: &str, channel: &str, ts: &str) -> Value {
    json!({"type": "event_callback", "team_id": team, "event": {
        "type": "message", "subtype": "message_changed", "channel": channel,
        "message": {"ts": ts, "text": "x"}}})
}

fn deleted_event(team: &str, channel: &str, ts: &str) -> Value {
    json!({"type": "event_callback", "team_id": team, "event": {
        "type": "message", "subtype": "message_deleted", "channel": channel, "deleted_ts": ts}})
}

/// イベントを受け、合図のデバウンスと最短間隔を過ぎた状態にして、同期を回す
async fn deliver(f: &Fixture, event: &Value) -> anyhow::Result<()> {
    let (status, _) = post_event(&f.app, SECRET, now_secs(), event).await?;
    assert_eq!(status, StatusCode::OK);
    sync_now(f).await
}

async fn sync_now(f: &Fixture) -> anyhow::Result<()> {
    // 合図がなくても (再試行など)、同期が始まるように、合図の行を作ってから、デバウンスと最短間隔を過ぎた状態にする
    sql(
        &f.state,
        "INSERT INTO slack_channel_wakes(team_id,slack_channel_id) VALUES($1,'C1') \
         ON CONFLICT (team_id,slack_channel_id) DO UPDATE SET last_at=now() RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;
    age_wake(&f.state, &f.team, "10 seconds").await?;
    set_sync_state(&f.state, &f.team, "1 hour", "1 hour").await?;
    let mut worker = f.state.clone();
    if let Ok(url) = std::env::var("SLACK_WORKER_TEST_DATABASE_URL") {
        worker.db = init_db(&url).await?;
        citadel_core::import::use_restricted_role();
    }
    drain(&worker).await;
    Ok(())
}

/// 取り直しの要求 (`latest` が `ts`) への応答を、優先して返す
async fn mock_fetch(f: &Fixture, ts: &str, messages: Value) {
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .and(query_param("latest", ts))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": messages, "has_more": false})),
        )
        .with_priority(1)
        .mount(&f.slack)
        .await;
}

/// `reset` で消えたモックのうち、同期に要るものを入れ直す
async fn mount_basics(f: &Fixture) {
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "channel": {"id": "C1", "is_private": false}})),
        )
        .mount(&f.slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&f.slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&f.slack)
        .await;
}

/// Zoo で作った投稿を 1 つ用意し、Slack の `ts` に結び付ける (#294 が `chat.postMessage` のあとにすること)
async fn zoo_post(f: &Fixture, ts: &str) -> anyhow::Result<String> {
    let user = sql(
        &f.state,
        "SELECT json_build_object('id',user_id)::text FROM slack_user_links WHERE team_id=$1",
        &[&f.team],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let id = uuid::Uuid::new_v4().to_string();
    sql(
        &f.state,
        "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$2,$3,'from zoo') RETURNING json_build_object('ok',true)::text",
        &[&id, &user, &f.channel],
    )
    .await?;
    sql(
        &f.state,
        "INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin) VALUES($1,'C1',$2,$3,'zoo') \
         RETURNING json_build_object('ok',true)::text",
        &[&f.team, ts, &id],
    )
    .await?;
    Ok(id)
}

async fn row(f: &Fixture, id: &str) -> Value {
    sql(
        &f.state,
        "SELECT json_build_object('content',content,'deleted',deleted_at IS NOT NULL,'revision',revision)::text FROM messages WHERE id=$1",
        &[id],
    )
    .await
    .unwrap()
    .into_iter()
    .next()
    .unwrap_or(Value::Null)
}

fn m(ts: &str, text: &str) -> Value {
    json!({"type": "message", "ts": ts, "user": "UA", "text": text})
}

/// 履歴の応答を差し替える (再確認も、通常の同期も、同じ応答を受ける)
async fn history(f: &Fixture, messages: Value) {
    f.slack.reset().await;
    mount_basics(f).await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": messages, "has_more": false})),
        )
        .with_priority(2)
        .mount(&f.slack)
        .await;
}

async fn trigger(f: &Fixture, due: bool) -> anyhow::Result<()> {
    sql(
        &f.state,
        &format!(
            "UPDATE slack_channel_syncs SET rechecked_at=now()-interval '{}' WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
            if due { "1 hour" } else { "1 minute" }
        ),
        &[&f.team],
    )
    .await?;
    deliver(f, &message_event(&f.team, "C1", &f.ts_new, None)).await
}

fn ts_at(offset: u64) -> String {
    format!("{}.000{:03}", now_secs() - 3000 + offset, offset % 1000)
}

#[tokio::test]
async fn recheck_updates_verified_legacy_slack_post() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let ts = ts_at(10);
    let id = backend::slack::message_id(&f.team, "C1", &ts);
    let db = observe_connect(&f.state).await?;
    let user: String = db
        .query_one(
            "SELECT user_id FROM slack_user_links WHERE team_id=$1 AND slack_user_id='UA'",
            &[&f.team],
        )
        .await?
        .get(0);
    db.execute(
        "INSERT INTO messages(id,user_id,channel_id,content,created_at)
         VALUES($1,$2,$3,'legacy',(to_timestamp($4::text::numeric) AT TIME ZONE 'UTC')::timestamp(3))",
        &[&id, &user, &f.channel, &ts],
    ).await?;
    db.execute(
        "INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
         VALUES($1,'C1',$2,$3,'slack')",
        &[&f.team, &ts, &id],
    )
    .await?;
    db.batch_execute(include_str!("../sql/slack-legacy.sql"))
        .await?;
    // The digest is made from the known historical fixture, not the row being migrated.
    let digest: String = db.query_one(
        "SELECT encode(sha256(convert_to(jsonb_build_array('legacy',NULL,NULL,NULL)::text,'UTF8')),'hex')",
        &[],
    ).await?.get(0);
    let receipts = json!([{
        "team_id":f.team, "slack_channel_id":"C1", "ts":ts, "edited_ts":"",
        "slack_user_id":"UA", "channel_id":f.channel, "message_id":id, "user_id":user,
        "revision":0, "payload_sha256":digest,
    }])
    .to_string();
    let restore = "SELECT * FROM pg_temp.restore_slack_versions($1::text::jsonb)";
    assert_eq!(db.query(restore, &[&receipts]).await?.len(), 1);
    assert!(db.query(restore, &[&receipts]).await?.is_empty());

    let sec = now_secs() - 15;
    for (text, sub) in [("new", 3), ("late", 2), ("new", 3)] {
        history(
            &f,
            json!([{"type":"message","ts":ts,"user":"UA","text":text,
            "edited":{"user":"UA","ts":format!("{sec}.00000{sub}")},
            "reactions":[{"name":"thumbsup","users":["UA"],"count":1}]}]),
        )
        .await;
        trigger(&f, true).await?;
        let saved = row(&f, &id).await;
        assert_eq!(saved["content"], "new");
        assert_eq!(saved["revision"], 1);
    }
    assert!(db.query(restore, &[&receipts]).await?.is_empty());
    let reactions: i64 = db
        .query_one(
            "SELECT count(*) FROM message_reactions WHERE message_id=$1",
            &[&id],
        )
        .await?
        .get(0);
    assert_eq!(reactions, 1);
    // 旧版が作れた不一致の対応では、編集も履歴からの削除も認めない。
    let other = format!("B{}", uuid::Uuid::new_v4().simple());
    db.execute("INSERT INTO slack_channels(team_id,slack_channel_id,channel_id) VALUES($1,'C1',$3),($2,'C2',$3)",&[&other,&f.team,&f.channel]).await?;
    for (team, channel) in [(other.as_str(), "C1"), (f.team.as_str(), "C2"), ("", "")] {
        db.execute("UPDATE messages SET import_team_id=NULLIF($2,''),import_channel_id=NULLIF($3,'') WHERE id=$1",&[&id,&team,&channel]).await?;
        history(
            &f,
            json!([{"type":"message","ts":ts,"user":"UA","text":"wrong",
            "files":[{"id":"F-CROSS","name":"wrong.txt","size":5,"url_private_download":"https://files.slack.com/wrong"}],
            "edited":{"user":"UA","ts":format!("{sec}.000004")}}]),
        )
        .await;
        trigger(&f, true).await?;
        assert_eq!(row(&f, &id).await["content"], "new");
        assert!(
            db.query("SELECT FROM slack_files WHERE message_id=$1", &[&id])
                .await?
                .is_empty()
        );
        history(&f, json!([])).await;
        trigger(&f, true).await?;
        assert_eq!(row(&f, &id).await["deleted"], false);
    }
    db.execute(
        "UPDATE messages SET import_team_id=$2,import_channel_id='C1' WHERE id=$1",
        &[&id, &f.team],
    )
    .await?;
    history(&f, json!([])).await;
    trigger(&f, true).await?;
    assert_eq!(row(&f, &id).await["deleted"], true);
    Ok(())
}

#[tokio::test]
async fn recheck_keeps_newest_version_when_text_returns_to_original() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let ts = ts_at(10);
    let id = backend::slack::message_id(&f.team, "C1", &ts);
    history(&f, json!([m(&ts, "A")])).await;
    deliver(&f, &message_event(&f.team, "C1", &ts, None)).await?;
    let initial = row(&f, &id).await;
    assert_eq!(initial["content"], "A");
    let sec = now_secs() - 30;
    for (text, sub) in [("A", 3), ("B", 2), ("A", 3)] {
        history(&f,json!([{"type":"message","ts":ts,"user":"UA","text":text,"edited":{"user":"UA","ts":format!("{sec}.00000{sub}")}}])).await;
        trigger(&f, true).await?;
        assert_eq!(row(&f, &id).await, initial);
        let version = sql(
            &f.state,
            "SELECT json_build_object('v',import_version::text)::text FROM messages WHERE id=$1",
            &[&id],
        )
        .await?;
        assert_eq!(version[0]["v"], format!("{sec}.000003"));
    }
    let edit = |text: &str, sub| json!({"type":"message","ts":ts,"user":"UA","text":text,"edited":{"user":"UA","ts":format!("{sec}.00000{sub}")}});
    for (batch, latest) in [
        (json!([edit("B", 4), edit("A", 5)]), 5),
        (json!([edit("A", 5), edit("B", 4)]), 5),
        (json!([edit("B", 4), edit("A", 5)]), 5),
        (json!([edit("A", 7), edit("B", 6)]), 7),
    ] {
        history(&f, batch).await;
        trigger(&f, true).await?;
        let current = row(&f, &id).await;
        assert_eq!(current["content"], "A");
        assert_eq!(
            current["revision"],
            initial["revision"].as_i64().unwrap() + 2
        );
        let version = sql(
            &f.state,
            "SELECT json_build_object('v',import_version::text)::text FROM messages WHERE id=$1",
            &[&id],
        )
        .await?;
        assert_eq!(version[0]["v"], format!("{sec}.00000{latest}"));
    }
    Ok(())
}

#[tokio::test]
async fn recheck_restores_zoo_reaction_without_editing_body() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let ts = ts_at(11);
    let id = zoo_post(&f, &ts).await?;
    history(&f,json!([{"type":"message","ts":ts,"user":"UA","text":"not the Zoo body","reactions":[{"name":"thumbsup","users":["UA"],"count":1}]}])).await;
    trigger(&f, true).await?;
    assert_eq!(row(&f, &id).await["content"], "from zoo");
    let counts = sql(
        &f.state,
        "SELECT json_build_object('n',count(*))::text FROM message_reactions WHERE message_id=$1",
        &[&id],
    )
    .await?;
    assert_eq!(counts[0]["n"], 1);
    Ok(())
}

#[tokio::test]
async fn test_recheck_applies_missed_edits_and_deletes_only_what_slack_dropped()
-> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let (t1, t2) = (ts_at(10), ts_at(20));
    history(&f, json!([m(&t1, "first"), m(&t2, "second")])).await;
    deliver(&f, &message_event(&f.team, "C1", &t1, None)).await?;
    assert_eq!(count_messages(&f.state, &f.channel).await, 2);
    // Zoo で作った投稿 (対応表にない) は、Slack の履歴になくても消えない
    let user = sql(
        &f.state,
        "SELECT json_build_object('id',user_id)::text FROM slack_user_links WHERE team_id=$1",
        &[&f.team],
    )
    .await?[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let native = uuid::Uuid::new_v4().to_string();
    sql(
        &f.state,
        "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$2,$3,'native') RETURNING json_build_object('ok',true)::text",
        &[&native, &user, &f.channel],
    )
    .await?;

    // 30 分たっていなければ、突き合わせない (t2 が履歴から消えていても、そのまま)
    history(&f, json!([m(&t1, "first")])).await;
    trigger(&f, false).await?;
    assert_eq!(
        row(&f, &backend::slack::message_id(&f.team, "C1", &t2)).await["deleted"],
        false
    );

    // 30 分以上たったら、突き合わせる: t1 の編集を反映し、履歴から消えた t2 を削除する。Zoo の投稿は消さない
    let edited = format!("{}.000000", now_secs());
    history(
        &f,
        json!([{"type":"message","ts":&t1,"user":"UA","text":"first (edited)",
        "edited":{"user":"UA","ts":&edited}}]),
    )
    .await;
    trigger(&f, true).await?;
    let first = row(&f, &backend::slack::message_id(&f.team, "C1", &t1)).await;
    assert_eq!(first["content"], "first (edited)");
    assert_eq!(first["deleted"], false);
    assert_eq!(
        row(&f, &backend::slack::message_id(&f.team, "C1", &t2)).await["deleted"],
        true
    );
    assert_eq!(row(&f, &native).await["deleted"], false);
    Ok(())
}

#[tokio::test]
async fn test_recheck_does_not_rewrite_a_bot_post_imported_as_a_legacy_card() -> anyhow::Result<()>
{
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let t1 = ts_at(10);
    let bot = |text: &str| {
        json!([{"type":"message","subtype":"bot_message","bot_id":"B1","ts":&t1,"text":"",
            "attachments":[{"title":"Ready","title_link":"https://example.com","text":text,"color":"good"}]}])
    };
    history(&f, bot("Healthy")).await;
    deliver(&f, &message_event(&f.team, "C1", &t1, None)).await?;
    let id = backend::slack::message_id(&f.team, "C1", &t1);
    // 部品の導入前の取り込み (本文と `card` だけ。キーは当時の encode_cards のとおり辞書順)
    let card = r##"{"author":"","badge":"","color":"#2eb886","context":"","description":"Healthy","source":"","title":"Ready","url":"https://example.com"}"##;
    sql(
        &f.state,
        "UPDATE messages SET content='Ready\nHealthy',card=$2,components=NULL WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&id, card],
    )
    .await?;
    let before = row(&f, &id).await;
    // 30 分ごとの再確認でも、Slack 側が同じなら書き換えない
    trigger(&f, true).await?;
    assert_eq!(row(&f, &id).await["revision"], before["revision"]);
    // attachments が変わったときは書き換える
    history(&f, bot("Degraded")).await;
    trigger(&f, true).await?;
    assert_eq!(
        row(&f, &id).await["revision"].as_i64().unwrap(),
        before["revision"].as_i64().unwrap() + 1
    );
    Ok(())
}

#[tokio::test]
async fn test_recheck_does_not_delete_when_most_posts_seem_to_be_missing() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let all: Vec<String> = (1..=4).map(|i| ts_at(i * 10)).collect();
    history(
        &f,
        json!(all.iter().map(|t| m(t, "post")).collect::<Vec<_>>()),
    )
    .await;
    deliver(&f, &message_event(&f.team, "C1", &all[0], None)).await?;
    assert_eq!(count_messages(&f.state, &f.channel).await, 4);
    // 履歴が空 (API の不具合・権限) のときは、4 件すべてが消えたように見えても、削除しない
    history(&f, json!([])).await;
    trigger(&f, true).await?;
    assert_eq!(count_messages(&f.state, &f.channel).await, 4);
    Ok(())
}

#[tokio::test]
async fn test_recheck_treats_a_tombstone_as_a_delete() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let t1 = ts_at(10);
    history(&f, json!([m(&t1, "parent")])).await;
    deliver(&f, &message_event(&f.team, "C1", &t1, None)).await?;
    history(&f, json!([{"type":"message","subtype":"tombstone","ts":&t1,"text":"This message was deleted."}])).await;
    trigger(&f, true).await?;
    assert_eq!(
        row(&f, &backend::slack::message_id(&f.team, "C1", &t1)).await["deleted"],
        true
    );
    Ok(())
}

#[tokio::test]
async fn test_recheck_does_not_delete_a_reply_whose_parent_was_never_imported() -> anyhow::Result<()>
{
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    // 4 日前の、取り込んでいない親への新しい返信を、イベントで取り込む (親が見つからず、Zoo では親なしになる)
    let parent = format!("{}.000100", now_secs() - 4 * 86_400);
    let reply = format!("{}.000900", now_secs() - 120);
    history(&f, json!([])).await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .and(query_param("ts", parent.as_str()))
        .and(query_param("latest", reply.as_str()))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true,
            "messages": [{"type":"message","ts":&reply,"user":"UA","text":"late reply","thread_ts":&parent}],
            "has_more": false})))
        .with_priority(1)
        .mount(&f.slack)
        .await;
    let event = json!({"type":"event_callback","team_id":&f.team,"event":{"type":"message",
        "channel":"C1","user":"UA","ts":&reply,"thread_ts":&parent,"text":"late reply"}});
    deliver(&f, &event).await?;
    let id = backend::slack::message_id(&f.team, "C1", &reply);
    let imported = row(&f, &id).await;
    assert_eq!(imported["content"], "late reply");
    assert_eq!(imported["deleted"], false);
    // 履歴は返信を返さないが、再確認は、返信を「消えた」とは見なさない
    trigger(&f, true).await?;
    assert_eq!(row(&f, &id).await["deleted"], false);
    Ok(())
}

#[tokio::test]
async fn test_recheck_does_not_delete_when_the_history_is_incomplete() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let (t1, t2, t3) = (ts_at(10), ts_at(20), ts_at(30));
    history(&f, json!([m(&t1, "a"), m(&t2, "b"), m(&t3, "c")])).await;
    deliver(&f, &message_event(&f.team, "C1", &t1, None)).await?;
    assert_eq!(count_messages(&f.state, &f.channel).await, 3);

    // `has_more` なのに、次のカーソルがない: 最後まで取れていないので、t2・t3 が見えなくても、削除しない
    f.slack.reset().await;
    mount_basics(&f).await;
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [m(&t1, "a")], "has_more": true})),
        )
        .with_priority(2)
        .mount(&f.slack)
        .await;
    trigger(&f, true).await?;
    assert_eq!(count_messages(&f.state, &f.channel).await, 3);

    // 解析できない投稿 (reactions が null) がある: その投稿を「履歴にない」と誤判定しない。t3 も、この回は削除しない
    history(
        &f,
        json!([m(&t1, "a"), {"type":"message","ts":&t2,"user":"UA","text":"b","reactions":null}]),
    )
    .await;
    trigger(&f, true).await?;
    assert_eq!(count_messages(&f.state, &f.channel).await, 3);
    // 投稿時刻を読めない行が混ざっていても、有効な編集は反映し、欠落による削除は保留する。
    let mut changed = m(&t1, "edited");
    changed["edited"] = json!({"ts": ts_at(40)});
    history(&f, json!([changed, m("bad", "unknown post")])).await;
    trigger(&f, true).await?;
    assert_eq!(count_messages(&f.state, &f.channel).await, 3);
    assert_eq!(
        row(&f, &backend::slack::message_id(&f.team, "C1", &t1)).await["content"],
        "edited"
    );
    Ok(())
}

async fn failing_recheck(f: &Fixture, response: ResponseTemplate) -> anyhow::Result<()> {
    // 再確認の履歴の取得 (最初の履歴の呼び出し) だけが失敗する
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .respond_with(response)
        .up_to_n_times(1)
        .with_priority(1)
        .expect(1)
        .mount(&f.slack)
        .await;
    sql(
        &f.state,
        "UPDATE slack_channel_syncs SET rechecked_at=now()-interval '1 hour' WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;
    // `trigger` は、再確認の時期を戻すので使わず、合図だけ送る
    let (status, _) = post_event(
        &f.app,
        SECRET,
        now_secs(),
        &message_event(&f.team, "C1", &f.ts_new, None),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    age_wake(&f.state, &f.team, "10 seconds").await?;
    sql(
        &f.state,
        "UPDATE slack_channel_syncs SET available_at=now()+interval '1 hour',last_synced_at=now()-interval '1 hour',not_before=NULL WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;
    drain(&f.state).await;
    Ok(())
}

async fn retry_in_minutes(f: &Fixture) -> f64 {
    sql(
        &f.state,
        "SELECT json_build_object('m',extract(epoch FROM (rechecked_at+interval '30 minutes'-now()))/60)::text \
         FROM slack_channel_syncs WHERE team_id=$1",
        &[&f.team],
    )
    .await
    .unwrap()[0]["m"]
        .as_f64()
        .unwrap()
}

#[tokio::test]
async fn test_a_failing_recheck_does_not_stop_the_normal_sync() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    // 再確認が 429 以外で失敗しても、通常の同期は、同じ回に、新しい投稿を取り込む
    failing_recheck(&f, ResponseTemplate::new(500)).await?;
    assert_eq!(
        count_messages(&f.state, &f.channel).await,
        1,
        "the new post is imported"
    );
    // 再確認は、5 分後にもう一度試す (30 分の間隔の 5 分前)。30 分あとではない
    let minutes = retry_in_minutes(&f).await;
    assert!((3.0..=6.0).contains(&minutes), "{minutes}");
    Ok(())
}

#[tokio::test]
async fn test_a_rate_limited_recheck_waits_for_retry_after() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    // 再確認が 429 になったら、同じ `conversations.history` を、すぐには呼ばない (Retry-After を守る)
    failing_recheck(
        &f,
        ResponseTemplate::new(429).insert_header("retry-after", "600"),
    )
    .await?;
    assert_eq!(
        count_messages(&f.state, &f.channel).await,
        0,
        "waits for Retry-After"
    );
    let rows = sql(
        &f.state,
        "SELECT json_build_object('wait',extract(epoch FROM (not_before-now())))::text FROM slack_channel_syncs WHERE team_id=$1",
        &[&f.team],
    )
    .await?;
    assert!(rows[0]["wait"].as_f64().unwrap() > 500.0, "{}", rows[0]);
    // 待ちのあとは、再確認に妨げられず、通常の同期が新しい投稿を取り込む (再確認は、待ち (10 分) より 5 分あとに回っている)
    let minutes = retry_in_minutes(&f).await;
    assert!((14.0..=16.0).contains(&minutes), "{minutes}");
    sql(
        &f.state,
        "UPDATE slack_channel_syncs SET available_at=now(),not_before=NULL WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;
    drain(&f.state).await;
    assert_eq!(count_messages(&f.state, &f.channel).await, 1);
    Ok(())
}

#[tokio::test]
async fn test_recheck_with_mentioned_unlinked_user_waits_for_users_before_locking_channel()
-> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    sql(
        &f.state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at) \
         SELECT $1,user_id,$2,'before',(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
         (to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3) \
         FROM slack_user_links WHERE team_id=$4 \
         RETURNING json_build_object('ok',true)::text",
        &[
            &backend::slack::message_id(&f.team, "C1", &f.ts_new),
            &f.channel,
            &f.ts_new,
            &f.team,
        ],
    )
    .await?;
    sql(
        &f.state,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.channel],
    )
    .await?;

    let ub_id = backend::slack::user_id(&f.team, "UB");
    sql(
        &f.state,
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Old UB') \
         RETURNING json_build_object('ok',true)::text",
        &[
            &ub_id,
            &format!("slack_ub_{}", uuid::Uuid::new_v4().simple()),
        ],
    )
    .await?;
    sql(
        &f.state,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked,name,real_name,profile_source) \
         VALUES($1,'UB',$2,false,'UB','','fallback') RETURNING json_build_object('ok',true)::text",
        &[&f.team, &ub_id],
    )
    .await?;

    f.slack.reset().await;
    mount_basics(&f).await;
    let edited_ts = format!("{}.000000", now_secs() + 10);
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [{
                "type": "message",
                "ts": &f.ts_new,
                "user": "UA",
                "text": "rechecked mentioning <@UB>",
                "edited": {"user": "UA", "ts": &edited_ts},
                "reactions": [{"name": "thumbsup", "users": ["UC"], "count": 1}]
            }],
            "has_more": false
        })))
        .with_priority(1)
        .mount(&f.slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/users.info"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": false, "error": "user_not_found"})),
        )
        .mount(&f.slack)
        .await;

    sql(
        &f.state,
        "UPDATE slack_channel_syncs SET available_at=now(),rechecked_at=NULL,not_before=NULL,lease_token=NULL,lease_until=NULL,running=false \
         WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;

    let mut conv_db = f.state.db.clone();
    let mut conv_tx = conv_db.transaction().await?;
    let conv_pid: i32 = query(
        &mut conv_tx,
        "SELECT json_build_object('pid',pg_backend_pid())::text",
        &[],
    )
    .await?[0]["pid"]
        .as_i64()
        .unwrap() as i32;
    // ロック待ちの観測はアプリの DB プールと別の独立した接続で行う (同期タスクが
    // プールの接続を持ったまま待っても、観測側が止まらないように)。
    let observer = observe_connect(&f.state).await?;
    backend::routes::e2ee_channels::lock_membership_users(&mut conv_tx, &[ub_id.as_str()]).await?;

    let sync_state = f.state.clone();
    let sync_team = f.team.clone();
    let sync_task =
        tokio::spawn(async move { sync::run_once_for_team(&sync_state, &sync_team).await });

    let blocked = wait_blocked_on(&observer, conv_pid, 200).await?;
    assert!(
        blocked,
        "recheck::apply_chunk did not block on users before locking channel; lock waiters: {}",
        dump_lock_waiters(&observer).await
    );

    // users のロックを取ったあとに channels を取る順序なら、この NOWAIT の確認は即座に通る。
    // 逆 (channels を先に取る) になっていたら lock_not_available で即座に失敗する
    toasty::sql::query("SELECT 1 FROM channels WHERE id=$1 FOR UPDATE NOWAIT")
        .bind(f.channel.as_str())
        .exec(&mut conv_tx)
        .await?;
    toasty::sql::statement("UPDATE channels SET encrypted=true WHERE id=$1")
        .bind(f.channel.as_str())
        .exec(&mut conv_tx)
        .await?;
    conv_tx.commit().await?;

    let ran = tokio::time::timeout(std::time::Duration::from_secs(5), sync_task).await???;
    assert!(ran);
    assert_eq!(
        row(&f, &backend::slack::message_id(&f.team, "C1", &f.ts_new)).await["content"],
        "before"
    );
    Ok(())
}

#[tokio::test]
async fn test_recheck_apply_chunk_and_final_delete_reject_remapped_slack_channel_target()
-> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;

    // 1. apply_chunk で編集を適用する直前に slack_channels が別チャンネルへ再マッピングされた場合
    {
        let f = fixture(Some(SECRET), None).await?;
        let owner = create_user(&f.app, "recheck_remap_owner1").await?;
        let new_channel = create_channel(&f.app, &owner).await?;
        let msg_id = backend::slack::message_id(&f.team, "C1", &f.ts_new);
        sql(
            &f.state,
            "INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at) \
             SELECT $1,user_id,$2,'before',(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
             (to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3) \
             FROM slack_user_links WHERE team_id=$4 \
             RETURNING json_build_object('ok',true)::text",
            &[&msg_id, &f.channel, &f.ts_new, &f.team],
        )
        .await?;

        f.slack.reset().await;
        mount_basics(&f).await;
        let edited_ts = format!("{}.000000", now_secs() + 10);
        Mock::given(method("GET"))
            .and(path("/conversations.history"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "messages": [{
                    "type": "message",
                    "ts": &f.ts_new,
                    "user": "UA",
                    "text": "rechecked after remap",
                    "edited": {"user": "UA", "ts": &edited_ts}
                }],
                "has_more": false
            })))
            .with_priority(1)
            .mount(&f.slack)
            .await;

        sql(
            &f.state,
            "UPDATE slack_channel_syncs SET available_at=now(),rechecked_at=NULL,not_before=NULL,lease_token=NULL,lease_until=NULL,running=false \
             WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
            &[&f.team],
        )
        .await?;

        let mut remap_db = f.state.db.clone();
        let mut remap_tx = remap_db.transaction().await?;
        let remap_pid: i32 = query(
            &mut remap_tx,
            "SELECT json_build_object('pid',pg_backend_pid())::text",
            &[],
        )
        .await?[0]["pid"]
            .as_i64()
            .unwrap() as i32;
        // 観測はアプリの DB プールと別の独立した接続で行う。
        let observer = observe_connect(&f.state).await?;
        toasty::sql::statement("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("slack-channel:{}:C1", f.team))
            .exec(&mut remap_tx)
            .await?;

        let sync_state = f.state.clone();
        let sync_team = f.team.clone();
        let sync_task =
            tokio::spawn(async move { sync::run_once_for_team(&sync_state, &sync_team).await });

        let blocked = wait_blocked_on(&observer, remap_pid, 200).await?;
        assert!(
            blocked,
            "recheck::apply_chunk did not wait on Slack-channel advisory lock; lock waiters: {}",
            dump_lock_waiters(&observer).await
        );

        toasty::sql::statement(
            "UPDATE slack_channels SET channel_id=$2 WHERE team_id=$1 AND slack_channel_id='C1'",
        )
        .bind(f.team.as_str())
        .bind(new_channel.as_str())
        .exec(&mut remap_tx)
        .await?;
        remap_tx.commit().await?;

        let ran = tokio::time::timeout(std::time::Duration::from_secs(5), sync_task).await???;
        assert!(ran);
        assert_eq!(row(&f, &msg_id).await["content"], "before");
        let sync_rows = sql(
            &f.state,
            "SELECT json_build_object('running',running,'phase',phase,'lease_token',lease_token,\
             'lease_until',lease_until,'last_error',last_error,'rechecked_at',rechecked_at)::text \
             FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C1'",
            &[&f.team],
        )
        .await?;
        assert_eq!(
            sync_rows,
            vec![json!({
                "running": false,
                "phase": "history",
                "lease_token": null,
                "lease_until": null,
                "last_error": null,
                "rechecked_at": null,
            })]
        );
    }

    // 2. run_inner の最終削除トランザクション直前に slack_channels が別チャンネルへ再マッピングされた場合
    {
        let f = fixture(Some(SECRET), None).await?;
        let owner = create_user(&f.app, "recheck_remap_owner2").await?;
        let new_channel = create_channel(&f.app, &owner).await?;
        let msg_id = backend::slack::message_id(&f.team, "C1", &f.ts_new);
        sql(
            &f.state,
            "INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at) \
             SELECT $1,user_id,$2,'keep me',(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
             (to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3) \
             FROM slack_user_links WHERE team_id=$4 \
             RETURNING json_build_object('ok',true)::text",
            &[&msg_id, &f.channel, &f.ts_new, &f.team],
        )
        .await?;
        sql(
            &f.state,
            "INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin) \
             VALUES($1,'C1',$2,$3,'slack') RETURNING json_build_object('ok',true)::text",
            &[&f.team, &f.ts_new, &msg_id],
        )
        .await?;

        f.slack.reset().await;
        mount_basics(&f).await;
        // 空の一覧を返すことで apply_chunk を通らず run_inner の最終削除トランザクションに直接入る
        Mock::given(method("GET"))
            .and(path("/conversations.history"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "ok": true,
                "messages": [],
                "has_more": false
            })))
            .with_priority(1)
            .mount(&f.slack)
            .await;

        sql(
            &f.state,
            "UPDATE slack_channel_syncs SET available_at=now(),rechecked_at=NULL,not_before=NULL,lease_token=NULL,lease_until=NULL,running=false \
             WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
            &[&f.team],
        )
        .await?;

        let mut remap_db = f.state.db.clone();
        let mut remap_tx = remap_db.transaction().await?;
        let remap_pid: i32 = query(
            &mut remap_tx,
            "SELECT json_build_object('pid',pg_backend_pid())::text",
            &[],
        )
        .await?[0]["pid"]
            .as_i64()
            .unwrap() as i32;
        // 観測はアプリの DB プールと別の独立した接続で行う。
        let observer = observe_connect(&f.state).await?;
        toasty::sql::statement("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("slack-channel:{}:C1", f.team))
            .exec(&mut remap_tx)
            .await?;

        let sync_state = f.state.clone();
        let sync_team = f.team.clone();
        let sync_task =
            tokio::spawn(async move { sync::run_once_for_team(&sync_state, &sync_team).await });

        let blocked = wait_blocked_on(&observer, remap_pid, 200).await?;
        assert!(
            blocked,
            "recheck::run_inner final tx did not wait on Slack-channel advisory lock; lock waiters: {}",
            dump_lock_waiters(&observer).await
        );

        toasty::sql::statement(
            "UPDATE slack_channels SET channel_id=$2 WHERE team_id=$1 AND slack_channel_id='C1'",
        )
        .bind(f.team.as_str())
        .bind(new_channel.as_str())
        .exec(&mut remap_tx)
        .await?;
        remap_tx.commit().await?;

        let ran = tokio::time::timeout(std::time::Duration::from_secs(5), sync_task).await???;
        assert!(ran);
        let msg = row(&f, &msg_id).await;
        assert_eq!(msg["deleted"], false);
        assert_eq!(msg["content"], "keep me");
        let sync_rows = sql(
            &f.state,
            "SELECT json_build_object('running',running,'phase',phase,'lease_token',lease_token,\
             'lease_until',lease_until,'last_error',last_error,'rechecked_at',rechecked_at)::text \
             FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C1'",
            &[&f.team],
        )
        .await?;
        assert_eq!(
            sync_rows,
            vec![json!({
                "running": false,
                "phase": "history",
                "lease_token": null,
                "lease_until": null,
                "last_error": null,
                "rechecked_at": null,
            })]
        );
    }

    Ok(())
}

/// 非公開の Slack チャンネルの Zoo の取り込み先が、再確認の書き込み前に公開へ変わったら、
/// recheck の反映を拒否する (claim の時点では非公開だったので、同期そのものは始まる)
#[tokio::test]
async fn test_recheck_rejects_a_private_slack_channel_whose_zoo_target_became_public()
-> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let ts = f.ts_new.clone();
    let msg_id = backend::slack::message_id(&f.team, "C1", &ts);
    sql(
        &f.state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at) \
         SELECT $1,user_id,$2,'before',(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
         (to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3) \
         FROM slack_user_links WHERE team_id=$4 \
         RETURNING json_build_object('ok',true)::text",
        &[&msg_id, &f.channel, &ts, &f.team],
    )
    .await?;

    // claim の時点では Zoo の取り込み先は非公開。conversations.info も非公開を返す
    sql(
        &f.state,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.channel],
    )
    .await?;
    f.slack.reset().await;
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1", "is_private": true},
        })))
        .mount(&f.slack)
        .await;
    let edited_ts = format!("{}.000000", now_secs() + 10);
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [{
                "type": "message",
                "ts": &ts,
                "user": "UA",
                "text": "rechecked after the zoo channel became public",
                "edited": {"user": "UA", "ts": &edited_ts}
            }],
            "has_more": false
        })))
        .with_priority(1)
        .mount(&f.slack)
        .await;

    sql(
        &f.state,
        "UPDATE slack_channel_syncs SET available_at=now(),rechecked_at=now()-interval '1 hour',not_before=NULL,lease_token=NULL,lease_until=NULL,running=false \
         WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;

    // recheck::apply_chunk の Slack-channel advisory lock を先に取り、書き込みの直前で止める
    let mut remap_db = f.state.db.clone();
    let mut remap_tx = remap_db.transaction().await?;
    let remap_pid: i32 = query(
        &mut remap_tx,
        "SELECT json_build_object('pid',pg_backend_pid())::text",
        &[],
    )
    .await?[0]["pid"]
        .as_i64()
        .unwrap() as i32;
    // 観測はアプリの DB プールと別の独立した接続で行う。
    let observer = observe_connect(&f.state).await?;
    toasty::sql::statement("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("slack-channel:{}:C1", f.team))
        .exec(&mut remap_tx)
        .await?;

    let sync_state = f.state.clone();
    let sync_team = f.team.clone();
    let sync_task =
        tokio::spawn(async move { sync::run_once_for_team(&sync_state, &sync_team).await });

    let blocked = wait_blocked_on(&observer, remap_pid, 200).await?;
    assert!(
        blocked,
        "recheck::apply_chunk did not wait on the Slack-channel advisory lock; lock waiters: {}",
        dump_lock_waiters(&observer).await
    );

    // 書き込みの前に、Zoo の取り込み先を公開へ変える
    toasty::sql::statement("UPDATE channels SET is_private=false WHERE id=$1")
        .bind(f.channel.as_str())
        .exec(&mut remap_tx)
        .await?;
    remap_tx.commit().await?;

    let ran = tokio::time::timeout(std::time::Duration::from_secs(5), sync_task).await???;
    assert!(ran);
    assert_eq!(row(&f, &msg_id).await["content"], "before");
    let rechecked_rows = sql(
        &f.state,
        "SELECT json_build_object('old',rechecked_at < now()-interval '20 minutes')::text \
         FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&f.team],
    )
    .await?;
    assert_eq!(
        rechecked_rows[0]["old"], true,
        "recheck::run must record the failed recheck: {rechecked_rows:?}"
    );
    let sync_rows = sql(
        &f.state,
        "SELECT json_build_object('last_error',last_error)::text FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&f.team],
    )
    .await?;
    assert!(
        sync_rows[0]["last_error"].as_str().is_some_and(|e| e
            .contains("Slack sync target changed or no longer protects private channel content")),
        "expected private target error, got {:?}",
        sync_rows
    );
    Ok(())
}

/// 履歴が空で `apply_chunk` が一度も走らなくても、再確認の最終トランザクションは
/// 取り込み先の可視性を確かめてから「Slack にない投稿」の削除と `rechecked_at` の保存をする。
/// claim の時点では非公開だった Slack チャンネルの取り込み先が公開へ変わっていたら、
/// 削除も保存もしない (削除対象の候補が少なくても、公開先への書き込みを許さない)。
#[tokio::test]
async fn test_recheck_final_transaction_rejects_a_public_target_with_empty_history()
-> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let ts = f.ts_new.clone();
    let msg_id = backend::slack::message_id(&f.team, "C1", &ts);
    // 差分同期・イベントで取り込んだ投稿。履歴が空なので再確認の削除候補になる
    sql(
        &f.state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at) \
         SELECT $1,user_id,$2,'keep me',(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
         (to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3) \
         FROM slack_user_links WHERE team_id=$4 \
         RETURNING json_build_object('ok',true)::text",
        &[&msg_id, &f.channel, &ts, &f.team],
    )
    .await?;
    sql(
        &f.state,
        "INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin) \
         VALUES($1,'C1',$2,$3,'slack') RETURNING json_build_object('ok',true)::text",
        &[&f.team, &ts, &msg_id],
    )
    .await?;

    // claim の時点では Zoo の取り込み先は非公開。conversations.info も非公開を返す
    sql(
        &f.state,
        "UPDATE channels SET is_private=true WHERE id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.channel],
    )
    .await?;
    f.slack.reset().await;
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1", "is_private": true},
        })))
        .mount(&f.slack)
        .await;
    // 空の履歴を返すことで apply_chunk を通らず、最終トランザクションに直接入る
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [],
            "has_more": false
        })))
        .with_priority(1)
        .mount(&f.slack)
        .await;

    sql(
        &f.state,
        "UPDATE slack_channel_syncs SET available_at=now(),rechecked_at=NULL,not_before=NULL,lease_token=NULL,lease_until=NULL,running=false \
         WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;

    // 再確認の最終トランザクションの Slack-channel advisory lock を先に取り、
    // 書き込みの直前で止める (観測は独立した接続で行う)
    let mut remap_db = f.state.db.clone();
    let mut remap_tx = remap_db.transaction().await?;
    let remap_pid: i32 = query(
        &mut remap_tx,
        "SELECT json_build_object('pid',pg_backend_pid())::text",
        &[],
    )
    .await?[0]["pid"]
        .as_i64()
        .unwrap() as i32;
    let observer = observe_connect(&f.state).await?;
    toasty::sql::statement("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("slack-channel:{}:C1", f.team))
        .exec(&mut remap_tx)
        .await?;

    let sync_state = f.state.clone();
    let sync_team = f.team.clone();
    let sync_task =
        tokio::spawn(async move { sync::run_once_for_team(&sync_state, &sync_team).await });

    let blocked = wait_blocked_on(&observer, remap_pid, 200).await?;
    assert!(
        blocked,
        "recheck::run_inner final tx did not wait on the Slack-channel advisory lock; lock waiters: {}",
        dump_lock_waiters(&observer).await
    );

    // 最終トランザクションの前に、Zoo の取り込み先を公開へ変える
    toasty::sql::statement("UPDATE channels SET is_private=false WHERE id=$1")
        .bind(f.channel.as_str())
        .exec(&mut remap_tx)
        .await?;
    remap_tx.commit().await?;

    let ran = tokio::time::timeout(std::time::Duration::from_secs(5), sync_task).await???;
    assert!(ran);
    // 空の履歴で全候補が「消えた」ように見えても、公開先へは削除しない
    let msg = row(&f, &msg_id).await;
    assert_eq!(msg["deleted"], false, "{msg}");
    assert_eq!(msg["content"], "keep me", "{msg}");
    // 再確認は完了せず (成功なら rechecked_at が今になる)、5 分後の再試行に回る
    let minutes = retry_in_minutes(&f).await;
    assert!((3.0..=6.0).contains(&minutes), "{minutes}");
    // 通常の同期の保存も同じ拒否で失敗する
    let sync_rows = sql(
        &f.state,
        "SELECT json_build_object('last_error',last_error)::text \
         FROM slack_channel_syncs WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&f.team],
    )
    .await?;
    assert!(
        sync_rows[0]["last_error"].as_str().is_some_and(|e| e
            .contains("Slack sync target changed or no longer protects private channel content")),
        "expected private target error, got {:?}",
        sync_rows
    );
    Ok(())
}

/// CodeRabbit #8: ヒントがなくても、再確認の履歴を取ったあと (保存の前) に Slack チャンネルが
/// 非公開へ変わったら、公開の取り込み先の投稿を書き換えない。
#[tokio::test]
async fn test_recheck_rechecks_privacy_before_applying_without_hints() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let ts = f.ts_new.clone();
    let msg_id = backend::slack::message_id(&f.team, "C1", &ts);
    sql(
        &f.state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at) \
         SELECT $1,user_id,$2,'before',(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
         (to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3) \
         FROM slack_user_links WHERE team_id=$4 \
         RETURNING json_build_object('ok',true)::text",
        &[&msg_id, &f.channel, &ts, &f.team],
    )
    .await?;

    f.slack.reset().await;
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
        .mount(&f.slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1", "is_private": true},
        })))
        .with_priority(2)
        .expect(1)
        .mount(&f.slack)
        .await;
    let edited_ts = format!("{}.000000", now_secs() + 10);
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [{
                "type": "message",
                "ts": &ts,
                "user": "UA",
                "text": "rechecked after the Slack channel became private",
                "edited": {"user": "UA", "ts": &edited_ts}
            }],
            "has_more": false
        })))
        .with_priority(1)
        .expect(1)
        .mount(&f.slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&f.slack)
        .await;

    sql(
        &f.state,
        "UPDATE slack_channel_syncs SET available_at=now(),rechecked_at=now()-interval '1 hour',\
         not_before=NULL,lease_token=NULL,lease_until=NULL,running=false \
         WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;
    // reset_run は available_at を今にするので、drain の 2 回目が
    // private_slack_channel_in_public_channel で止まり、1 回目の last_error を上書きする
    assert!(sync::run_once_for_team(&f.state, &f.team).await?);

    assert_eq!(row(&f, &msg_id).await["content"], "before");
    let sync_rows = sql(
        &f.state,
        "SELECT json_build_object('last_error',last_error)::text FROM slack_channel_syncs \
         WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&f.team],
    )
    .await?;
    assert!(
        sync_rows[0]["last_error"].as_str().is_some_and(|e| e
            .contains("Slack sync target changed or no longer protects private channel content")),
        "expected private target error, got {sync_rows:?}"
    );
    Ok(())
}

/// CodeRabbit: `conversations.info` が `is_private` を返さない応答は、公開とみなさず (fail closed)、
/// 非公開として扱う。再確認は、公開の取り込み先の投稿を書き換えない。
#[tokio::test]
async fn test_recheck_fails_closed_when_conversations_info_omits_is_private() -> anyhow::Result<()>
{
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let ts = f.ts_new.clone();
    let msg_id = backend::slack::message_id(&f.team, "C1", &ts);
    sql(
        &f.state,
        "INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at) \
         SELECT $1,user_id,$2,'before',(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3),\
         (to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3) \
         FROM slack_user_links WHERE team_id=$4 \
         RETURNING json_build_object('ok',true)::text",
        &[&msg_id, &f.channel, &ts, &f.team],
    )
    .await?;

    f.slack.reset().await;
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
        .mount(&f.slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": {"id": "C1"},
        })))
        .with_priority(2)
        .expect(1)
        .mount(&f.slack)
        .await;
    let edited_ts = format!("{}.000000", now_secs() + 10);
    Mock::given(method("GET"))
        .and(path("/conversations.history"))
        .and(query_param("channel", "C1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "messages": [{
                "type": "message",
                "ts": &ts,
                "user": "UA",
                "text": "rechecked while the Slack channel visibility is unknown",
                "edited": {"user": "UA", "ts": &edited_ts}
            }],
            "has_more": false
        })))
        .with_priority(1)
        .expect(1)
        .mount(&f.slack)
        .await;
    Mock::given(method("GET"))
        .and(path("/conversations.replies"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"ok": true, "messages": [], "has_more": false})),
        )
        .mount(&f.slack)
        .await;

    sql(
        &f.state,
        "UPDATE slack_channel_syncs SET available_at=now(),rechecked_at=now()-interval '1 hour',\
         not_before=NULL,lease_token=NULL,lease_until=NULL,running=false \
         WHERE team_id=$1 RETURNING json_build_object('ok',true)::text",
        &[&f.team],
    )
    .await?;
    // reset_run は available_at を今にするので、2 回目は別のエラーで上書きされる。1 回だけ回して確かめる
    assert!(sync::run_once_for_team(&f.state, &f.team).await?);

    assert_eq!(row(&f, &msg_id).await["content"], "before");
    let sync_rows = sql(
        &f.state,
        "SELECT json_build_object('last_error',last_error)::text FROM slack_channel_syncs \
         WHERE team_id=$1 AND slack_channel_id='C1'",
        &[&f.team],
    )
    .await?;
    assert!(
        sync_rows[0]["last_error"].as_str().is_some_and(|e| e
            .contains("Slack sync target changed or no longer protects private channel content")),
        "expected private target error, got {sync_rows:?}"
    );
    Ok(())
}
#[tokio::test]
async fn recheck_does_not_duplicate_former_members_reaction() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let former = create_user(&f.app, "former_member").await?;
    let db = observe_connect(&f.state).await?;
    db.execute(
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked) VALUES($1,'UB',$2,true)",
        &[&f.team, &former],
    )
    .await?;
    db.execute("INSERT INTO slack_user_links(team_id,slack_user_id,user_id,access_token_enc) VALUES($1,'UB',$2,'dummy')", &[&f.team,&former]).await?;
    let ts = ts_at(10);
    let id = backend::slack::message_id(&f.team, "C1", &ts);
    let post = json!({"type":"message","ts":ts,"user":"UA","text":"first","reactions":[{"name":"eyes","users":["UB"],"count":1}]});
    history(&f, json!([post])).await;
    deliver(&f, &message_event(&f.team, "C1", &ts, None)).await?;
    let reactors = "SELECT user_id FROM message_reactions WHERE message_id=$1";
    assert_eq!(
        db.query_one(reactors, &[&id]).await?.get::<_, String>(0),
        former
    );
    db.execute("DELETE FROM slack_user_links WHERE user_id=$1", &[&former])
        .await?;
    let next = json!({"type":"message","ts":f.ts_new,"user":"UB","text":"after","reactions":[{"name":"eyes","users":["UB"],"count":1}]});
    for _ in 0..2 {
        history(&f, json!([next, post])).await;
        trigger(&f, true).await?;
        assert_eq!(
            db.query_one(reactors, &[&id]).await?.get::<_, String>(0),
            former
        );
        let new_id = backend::slack::message_id(&f.team, "C1", &f.ts_new);
        let placeholder = backend::slack::user_id(&f.team, "UB");
        assert_eq!(
            db.query_one("SELECT user_id FROM messages WHERE id=$1", &[&new_id])
                .await?
                .get::<_, String>(0),
            placeholder
        );
        assert_eq!(
            db.query_one(reactors, &[&new_id])
                .await?
                .get::<_, String>(0),
            placeholder
        );
    }
    Ok(())
}

#[tokio::test]
async fn stale_forward_cannot_restore_a_removed_quote() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    let src = ts_at(8);
    let ts = ts_at(11);
    let id = backend::slack::message_id(&f.team, "C1", &ts);
    let source = backend::slack::message_id(&f.team, "C1", &src);
    let quote = json!([{"is_share":true,"channel_id":"C1","ts":src,"text":"source"}]);
    let latest = now_secs() - 1;
    for (edit, quoted, expected) in [
        (None, false, false),
        (None, true, true),
        (Some(latest), false, false),
        (None, true, false),
        (Some(latest - 1), true, false),
        (Some(latest), false, false),
    ] {
        let mut msg = m(&ts, "body");
        if quoted {
            msg["attachments"] = quote.clone();
        }
        if let Some(version) = edit {
            msg["edited"] = json!({"ts":format!("{version}.000123"),"user":"UA"});
        }
        history(&f, json!([msg, m(&src, "source")])).await;
        if sql(
            &f.state,
            "SELECT '{}'::text FROM messages WHERE id=$1",
            &[&id],
        )
        .await?
        .is_empty()
        {
            deliver(&f, &message_event(&f.team, "C1", &ts, None)).await?;
        } else {
            trigger(&f, true).await?;
        }
        let rows=sql(&f.state,"SELECT json_build_object('refs',forwarded_message_ids)::text FROM messages WHERE id=$1",&[&id]).await?;
        assert_eq!(
            rows[0]["refs"],
            if expected {
                json!([source])
            } else {
                Value::Null
            },
            "{edit:?} {quoted}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn recheck_respects_zoo_edit_and_later_slack_microseconds() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let f = fixture(Some(SECRET), None).await?;
    sql(
        &f.state,
        "INSERT INTO slack_users(team_id,slack_user_id,user_id,linked)
         SELECT team_id,slack_user_id,user_id,true FROM slack_user_links
         WHERE team_id=$1 AND slack_user_id='UA' RETURNING '{}'::text",
        &[&f.team],
    )
    .await?;
    let ts = ts_at(14);
    let id = backend::slack::message_id(&f.team, "C1", &ts);
    history(&f, json!([m(&ts, "original")])).await;
    deliver(&f, &message_event(&f.team, "C1", &ts, None)).await?;
    let sec = now_secs() - 20;
    sql(&f.state,"UPDATE messages SET content='Zoo',revision=revision+1,updated_at=to_timestamp($2::numeric) AT TIME ZONE 'UTC' WHERE id=$1 RETURNING '{}'::text",&[&id,&sec.to_string()]).await?;
    for (version, text, expected, revision) in [
        (format!("{}.999999", sec - 1), "late", "Zoo", 1),
        (format!("{sec}.000000"), "equal", "Zoo", 1),
        (format!("{sec}.000701"), "first", "first", 2),
        (format!("{sec}.000702"), "latest", "latest", 3),
        (format!("{sec}.000701"), "first", "latest", 3),
        (format!("{sec}.000702"), "latest", "latest", 3),
    ] {
        history(&f,json!([{"type":"message","ts":ts,"user":"UA","text":text,"edited":{"ts":version,"user":"UA"}}])).await;
        trigger(&f, true).await?;
        let current = row(&f, &id).await;
        assert_eq!(current["content"], expected, "{version}");
        assert_eq!(current["revision"], revision);
    }
    // 実際の本人編集が Slack 版を残し、表示時刻と同じ時計から原時刻を保存する。
    let db = observe_connect(&f.state).await?;
    let author: String = db
        .query_one("SELECT user_id FROM messages WHERE id=$1", &[&id])
        .await?
        .get(0);
    let response = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("PATCH")
                .uri(format!("/api/messages/{id}"))
                .header("X-Dev-User", author)
                .header("content-type", "application/json")
                .body(Body::from(r#"{"content":"Zoo again"}"#))?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let tracked:bool=db.query_one("SELECT import_local_edited_at IS NOT NULL AND import_local_edited_at::timestamp(3)=updated_at AND import_version=$2::text::numeric FROM messages WHERE id=$1",&[&id,&format!("{sec}.000702")]).await?.get(0);
    assert!(tracked);
    // 時刻だけを固定。直前の Slack 版と Zoo 編集の両方が表示上 .001 になる。
    db.execute("UPDATE messages SET updated_at=t, import_local_edited_at=t FROM (SELECT to_timestamp($2::text::numeric) AT TIME ZONE 'UTC' AS t) clock WHERE id=$1",&[&id,&format!("{sec}.000900")]).await?;
    for (sub, text, expected, revision) in [
        (800, "Zoo again", "Zoo again", 4),
        (801, "late", "Zoo again", 4),
        (900, "equal", "Zoo again", 4),
        (901, "new", "new", 5),
        (902, "last", "last", 6),
        (901, "new", "last", 6),
        (902, "last", "last", 6),
    ] {
        let version = format!("{sec}.000{sub}");
        history(&f,json!([{"type":"message","ts":ts,"user":"UA","text":text,"edited":{"ts":version,"user":"UA"}}])).await;
        trigger(&f, true).await?;
        let current = row(&f, &id).await;
        assert_eq!(current["content"], expected, "{version}");
        assert_eq!(current["revision"], revision);
        let saved=db.query_one("SELECT import_version::text,import_local_edited_at IS NOT NULL FROM messages WHERE id=$1",&[&id]).await?;
        assert_eq!(
            saved.get::<_, String>(0),
            format!(
                "{sec}.000{}",
                match revision {
                    4 => 702,
                    5 => 901,
                    _ => 902,
                }
            )
        );
        assert_eq!(saved.get::<_, bool>(1), revision == 4);
    }
    Ok(())
}

#[tokio::test]
async fn recheck_keeps_authored_single_filename_after_fetch() -> anyhow::Result<()> {
    let _serial = SERIAL.lock().await;
    let mut f = fixture(Some(SECRET), None).await?;
    let files = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/files/report.pdf"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/plain")
                .set_body_bytes(b"data"),
        )
        .expect(1)
        .mount(&files)
        .await;
    f.state.config.slack.files_base_url = format!("{}/files/", files.uri());
    f.state.config.slack.import_bot_token = None;
    let ts = ts_at(15);
    let id = backend::slack::message_id(&f.team, "C1", &ts);
    let mut msg = m(&ts, "");
    msg["files"] = json!([{"id":"F1","name":"report.pdf","mimetype":"text/plain","url_private_download":format!("{}/files/report.pdf",files.uri())}]);
    history(&f, json!([msg])).await;
    deliver(&f, &message_event(&f.team, "C1", &ts, None)).await?;
    let check = "SELECT json_build_object('marked',in_content,'status',status)::text FROM slack_files WHERE team_id=$1 AND message_id=$2";
    assert_eq!(
        sql(&f.state, check, &[&f.team, &id]).await?[0]["marked"],
        true
    );
    let sec = now_secs() - 30;
    for (sub, text) in [(2, "report.pdf"), (1, ""), (2, "")] {
        msg["text"] = json!(text);
        msg["edited"] = json!({"user":"UA","ts":format!("{sec}.00000{sub}")});
        history(&f, json!([msg])).await;
        trigger(&f, true).await?;
        assert_eq!(
            sql(&f.state, check, &[&f.team, &id]).await?[0]["marked"],
            false
        );
        assert_eq!(row(&f, &id).await["revision"], 0);
    }
    let mut worker = f.state.clone();
    worker.config.slack.import_bot_token = Some("xoxb-test".into());
    if let Ok(url) = std::env::var("SLACK_WORKER_TEST_DATABASE_URL") {
        worker.db = init_db(&url).await?;
    }
    backend::storage::ensure_bucket_exists(&worker.s3_client, &worker.config.s3.bucket).await;
    assert!(slack_domain::worker::orphan_files_once(&worker, &f.team).await?);
    assert_eq!(
        sql(&f.state, check, &[&f.team, &id]).await?[0]["status"],
        "done"
    );
    assert_eq!(row(&f, &id).await["content"], "report.pdf");
    Ok(())
}

use slack_domain::sync;

#[path = "support/slack_domain.rs"]
mod slack_domain;
