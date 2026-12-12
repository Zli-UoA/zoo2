//! リマインダーの DB（実際の Postgres）と、モックの Zoo に対するテスト。
//!
//! `ZOOBOT_TEST_DATABASE_URL` が要るので `#[ignore]` にしている。`cargo test -- --include-ignored` で実行する。

mod common;

use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;
use wiremock::matchers::{body_partial_json, method, path, path_regex};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};
use zoo_app_sdk::{AppEvent, Credentials, ZooApp};
use zoobot::crypto::Cipher;
use zoobot::metrics::Metrics;
use zoobot::reminders::model::{StoredRule, TargetKind};
use zoobot::reminders::store::{Confirmed, Created, Limits, NewReminder, ReminderStore};
use zoobot::reminders::{Reminders, Settings, fire};
use zoobot::store::Store;

async fn store() -> ReminderStore {
    let url = common::fresh_database().await;
    let store = Store::connect(&url, Cipher::new(common::key()))
        .await
        .unwrap();
    store.migrate().await.unwrap();
    ReminderStore::new(store.pool().clone())
}

fn new(creator: &str, at: Timestamp) -> NewReminder {
    NewReminder {
        id: Uuid::new_v4(),
        creator_id: creator.into(),
        kind: TargetKind::SelfDm,
        target_user_id: Some(creator.into()),
        target_channel_id: None,
        post_grant_id: None,
        creator_name: None,
        content: "資料を送る".into(),
        source_event_id: Some(Uuid::new_v4().to_string()),
        source_channel_id: None,
        source_message_id: None,
        rule: None,
        time_zone: "Asia/Tokyo".into(),
        first_fire_at: at,
    }
}

fn past(seconds: i64) -> Timestamp {
    Timestamp::now()
        .checked_sub(SignedDuration::from_secs(seconds))
        .unwrap()
}

fn future(seconds: i64) -> Timestamp {
    Timestamp::now()
        .checked_add(SignedDuration::from_secs(seconds))
        .unwrap()
}

fn plain_confirm(_: &zoobot::reminders::store::Reminder, _: Timestamp) -> Confirmed {
    Confirmed {
        content: "⏰ x".into(),
        next_fire_at: None,
    }
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn creation_is_idempotent_numbered_and_limited() {
    let store = store().await;
    let limits = Limits {
        per_minute: 3,
        ..Limits::default()
    };
    let first = new("alice", future(3600));
    assert_eq!(
        store.create(&first, &limits).await.unwrap(),
        Created::Created { number: 1 }
    );
    // 配信の再送（同じイベント）は作り直さない。
    let again = NewReminder {
        id: Uuid::new_v4(),
        ..first.clone()
    };
    assert_eq!(
        store.create(&again, &limits).await.unwrap(),
        Created::Existing { number: 1 }
    );
    assert_eq!(
        store
            .create(&new("alice", future(60)), &limits)
            .await
            .unwrap(),
        Created::Created { number: 2 }
    );
    assert_eq!(
        store
            .create(&new("bob", future(60)), &limits)
            .await
            .unwrap(),
        Created::Created { number: 1 }
    );
    assert_eq!(
        store
            .create(&new("alice", future(60)), &limits)
            .await
            .unwrap(),
        Created::Created { number: 3 }
    );
    // 1 分に 3 件まで。
    assert_eq!(
        store
            .create(&new("alice", future(60)), &limits)
            .await
            .unwrap(),
        Created::RateLimit
    );
    let active = Limits {
        active_per_creator: 1,
        ..Limits::default()
    };
    assert_eq!(
        store
            .create(&new("bob", future(60)), &active)
            .await
            .unwrap(),
        Created::ActiveLimit
    );
    let list = store.list_active("alice", 100).await.unwrap();
    assert_eq!(
        list.iter().map(|r| r.number).collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn confirming_is_transactional_and_never_doubles_under_concurrency() {
    let store = store().await;
    let limits = Limits {
        per_minute: 1000,
        per_day: 1000,
        active_per_creator: 1000,
        ..Limits::default()
    };
    for i in 0..60 {
        store
            .create(&new(&format!("u{}", i % 10), past(10)), &limits)
            .await
            .unwrap();
    }
    // 2 つのプロセス（別々の接続）が同時に確定しても、同じ期限を 2 回確定しない（SKIP LOCKED）。
    let other = ReminderStore::new(store.pool().clone());
    let now = Timestamp::now();
    let (a, b) = tokio::join!(
        store.confirm_due(now, 7, plain_confirm),
        other.confirm_due(now, 7, plain_confirm)
    );
    let mut total = a.unwrap() + b.unwrap();
    while total < 60 {
        let n = store.confirm_due(now, 7, plain_confirm).await.unwrap();
        assert!(n > 0);
        total += n;
    }
    assert_eq!(total, 60);
    assert_eq!(store.confirm_due(now, 7, plain_confirm).await.unwrap(), 0);
    let fires: i64 = sqlx::query_scalar("SELECT count(*) FROM reminder_fires")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(fires, 60);
    // 1 回だけのリマインダーは、発火の確定で完了になる。
    let active: i64 = sqlx::query_scalar("SELECT count(*) FROM reminders WHERE status = 'active'")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(active, 0);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn repeats_advance_and_snoozes_fire_once() {
    let store = store().await;
    let tz = jiff::tz::TimeZone::get("Asia/Tokyo").unwrap();
    let base = past(3 * 86400);
    let parsed = zoobot::schedule::parse("毎日 9時 薬", base, &tz).unwrap();
    let zoobot::schedule::Schedule::Repeat(rec) = &parsed.schedule else {
        panic!()
    };
    let mut r = new("alice", rec.first.timestamp());
    r.rule = Some(StoredRule::from_recurrence(rec));
    store.create(&r, &Limits::default()).await.unwrap();
    let now = Timestamp::now();
    let n = store
        .confirm_due(now, 10, |row, at| fire::confirm(row, at, now))
        .await
        .unwrap();
    assert_eq!(n, 1);
    let row = store.get(r.id).await.unwrap().unwrap();
    assert!(row.active);
    let next = row.next_fire_at.unwrap();
    assert!(next > now && next.as_second() - now.as_second() <= 86400);
    // 遅れて確定した回は 1 回にまとめる（3 日分を 3 回出さない）。
    assert_eq!(store.confirm_due(now, 10, plain_confirm).await.unwrap(), 0);
    let content: String = sqlx::query_scalar("SELECT rendered_content FROM reminder_fires")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert!(content.contains("の予定でした"), "{content}");

    // スヌーズは次の 1 回だけ。規則どおりの回は変えない。
    let snooze = past(1);
    store.snooze(r.id, snooze).await.unwrap();
    let row = store.get(r.id).await.unwrap().unwrap();
    assert_eq!(row.next_fire_at, Some(next));
    assert_eq!(
        store
            .confirm_due(Timestamp::now(), 10, plain_confirm)
            .await
            .unwrap(),
        1
    );
    let row = store.get(r.id).await.unwrap().unwrap();
    assert_eq!(row.snoozed_until, None);
    assert_eq!(row.next_fire_at, Some(next));
    assert!(row.active);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn claimed_fires_are_leased_retried_and_finished() {
    let store = store().await;
    let r = new("alice", past(5));
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    assert_eq!(fires.len(), 1);
    assert_eq!(fires[0].attempts, 1);
    // リースの間は、ほかの処理が取らない。
    assert!(store.claim_fires(10).await.unwrap().is_empty());
    // 再試行は時間をおく。
    assert!(!store.fire_failed(&fires[0], "500", Some(0)).await.unwrap());
    let again = store.claim_fires(10).await.unwrap();
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].attempts, 2);
    assert_eq!(again[0].message_id, fires[0].message_id);
    store.fire_posted(&again[0]).await.unwrap();
    let state: String = sqlx::query_scalar("SELECT state FROM reminder_fires")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(state, "posted");
    // 4xx はあきらめる。
    let r2 = new("alice", past(5));
    store.create(&r2, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    assert!(store.fire_failed(&fires[0], "403", None).await.unwrap());
    assert_eq!(store.next_wake().await.unwrap(), None);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn blocks_and_purges_remove_the_right_rows() {
    let store = store().await;
    let limits = Limits::default();
    let mut to_bob = new("alice", future(600));
    to_bob.kind = TargetKind::User;
    to_bob.target_user_id = Some("bob".into());
    to_bob.creator_name = Some("alice".into());
    store.create(&to_bob, &limits).await.unwrap();
    assert!(store.block("bob", "alice", &limits).await.unwrap());
    assert!(!store.get(to_bob.id).await.unwrap().unwrap().active);
    let mut again = to_bob.clone();
    again.id = Uuid::new_v4();
    again.source_event_id = Some("e2".into());
    assert_eq!(
        store.create(&again, &limits).await.unwrap(),
        Created::Blocked
    );
    assert!(store.unblock("bob", "alice").await.unwrap());

    let mut channel = new("carol", future(600));
    channel.kind = TargetKind::Channel;
    channel.target_user_id = None;
    channel.target_channel_id = Some("c1".into());
    channel.post_grant_id = Some("g1".into());
    store.create(&channel, &limits).await.unwrap();
    assert_eq!(
        store
            .reusable_grant("carol", "c1")
            .await
            .unwrap()
            .as_deref(),
        Some("g1")
    );
    let mut second = channel.clone();
    second.id = Uuid::new_v4();
    second.source_event_id = Some("e3".into());
    store.create(&second, &limits).await.unwrap();
    // 同じ許可を使うリマインダーが残っている間は、取り消さない。
    assert_eq!(store.delete(channel.id).await.unwrap(), None);
    assert_eq!(
        store.delete(second.id).await.unwrap().as_deref(),
        Some("g1")
    );

    store.set_dm_channel("alice", "dm-a").await.unwrap();
    store
        .create(&new("alice", future(600)), &limits)
        .await
        .unwrap();
    store.purge_user("alice").await.unwrap();
    let left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM reminders WHERE creator_id = 'alice' OR target_user_id = 'alice'",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(left, 0);
    assert_eq!(store.user("alice").await.unwrap().dm_channel_id, None);

    // 保持期間（30 日）を過ぎた完了済みを消す。
    let old = new("dave", future(600));
    store.create(&old, &limits).await.unwrap();
    store.complete(old.id).await.unwrap();
    sqlx::query("UPDATE reminders SET completed_at = now() - interval '31 days' WHERE id = $1")
        .bind(old.id)
        .execute(store.pool())
        .await
        .unwrap();
    let purged = store.purge_expired(1000).await.unwrap();
    assert_eq!(purged.reminders, 1);
    assert!(store.get(old.id).await.unwrap().is_none());
}

// ---- モックの Zoo に対する、コマンドから発火までの流れ ----

fn echo(request: &Request) -> ResponseTemplate {
    let body: Value = serde_json::from_slice(&request.body).unwrap();
    ResponseTemplate::new(200).set_body_json(json!({ "data": { "id": body["id"] }, "txid": "1" }))
}

async fn mock_zoo() -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/dms"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({ "data": { "id": "dm-alice" }, "txid": "1" })),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"^/api/apps/v1/messages/[^/]+/components$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path_regex(r"^/api/app-responses/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "id": "x" })))
        .mount(&server)
        .await;
    server
}

fn reminders(store: ReminderStore) -> Arc<Reminders> {
    Arc::new(Reminders::new(
        store,
        Settings {
            default_time_zone: "Asia/Tokyo".into(),
            public_url: None,
            limits: Limits::default(),
        },
        Metrics::new(),
    ))
}

fn command(text: &str, channel: &str, timezone: Option<&str>) -> AppEvent {
    serde_json::from_value(json!({
        "id": Uuid::new_v4().to_string(),
        "version": 1,
        "type": "command.invoked",
        "actor_id": "alice",
        "channel_id": channel,
        "occurred_at": "2026-12-13T00:00:00Z",
        "data": {
            "name": "remind",
            "values": { "text": text },
            "response_path": "/api/app-responses/tok",
            "client_timezone": timezone,
        }
    }))
    .unwrap()
}

async fn posts(server: &MockServer) -> Vec<Value> {
    server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path() == "/api/apps/v1/messages")
        .map(|r| serde_json::from_slice(&r.body).unwrap())
        .collect()
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_command_creates_a_reminder_that_fires_once_with_a_stable_id() {
    let store = store().await;
    let server = mock_zoo().await;
    // 最初の発火の投稿は 1 回失敗する（500）。再試行は同じ ID で送る。
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(
            json!({ "channel_id": "dm-alice", "silent": true }),
        ))
        .respond_with(echo)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({ "error": "boom" })))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());

    // タイムゾーンが届かない（TUI など）: 既定で解釈し、案内する。
    let event = command("明日 9時 資料を送る", "general", None);
    bot.handle(&app, &event).await.unwrap();
    // 再送は作り直さず、同じ ID の返事になる。
    bot.handle(&app, &event).await.unwrap();
    let sent = posts(&server).await;
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0]["id"], sent[1]["id"]);
    let text = sent[0]["content"].as_str().unwrap();
    assert!(text.contains("リマインダー #1"), "{text}");
    // 確認には、年・月・日と曜日を必ず出す。
    assert!(text.contains("年") && text.contains("日("), "{text}");
    assert!(text.contains("Asia/Tokyo で解釈しました"), "{text}");
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);

    // 期限を過去にして、発火のループを回す。
    sqlx::query("UPDATE reminders SET next_fire_at = now() - interval '1 second'")
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
        .execute(store.pool())
        .await
        .unwrap();
    let stop = zoo_app_sdk::CancellationToken::new();
    let task = tokio::spawn(fire::run(bot.clone(), app.clone(), stop.clone()));
    // 1 回目は 500 で再試行待ち（30 秒）になるので、待ち時間を縮めて起こす。
    for _ in 0..100 {
        let pending: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM reminder_fires WHERE state = 'pending' AND attempts >= 1",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        if pending > 0 {
            sqlx::query(
                "UPDATE reminder_fires SET next_attempt_at = now() WHERE state = 'pending'",
            )
            .execute(store.pool())
            .await
            .unwrap();
            bot.wake().notify_one();
        }
        let posted: i64 =
            sqlx::query_scalar("SELECT count(*) FROM reminder_fires WHERE state = 'posted'")
                .fetch_one(store.pool())
                .await
                .unwrap();
        if posted == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    stop.cancel();
    task.await.unwrap();
    let fires: Vec<Value> = posts(&server)
        .await
        .into_iter()
        .filter(|p| p.get("silent").is_none())
        .collect();
    assert_eq!(fires.len(), 2, "one failure and one success");
    assert_eq!(fires[0]["id"], fires[1]["id"]);
    assert_eq!(fires[1]["channel_id"], "dm-alice");
    assert!(
        fires[1]["content"]
            .as_str()
            .unwrap()
            .starts_with("⏰ リマインダー: 資料を送る")
    );
    let (attempts, state): (i32, String) =
        sqlx::query_as("SELECT attempts, state FROM reminder_fires")
            .fetch_one(store.pool())
            .await
            .unwrap();
    assert_eq!((attempts, state.as_str()), (2, "posted"));
    // 発火の投稿にボタンを付けた。
    let components = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path().ends_with("/components"))
        .count();
    assert_eq!(components, 1);
    assert!(
        !store
            .list_active("alice", 10)
            .await
            .unwrap()
            .iter()
            .any(|r| r.active)
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn channel_reminders_post_with_a_grant_and_other_users_need_membership() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "g-1", "channel_id": "general", "granted_by": "alice"
        })))
        .expect(1)
        .mount(&server)
        .await;
    // 作成者の名前（users の subset）。channel_users は scope が無く 403。
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/users"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("electric-handle", "h")
                .insert_header("electric-offset", "0_0")
                .set_body_json(json!({ "data": [{ "value": {
                    "id": "bob", "user_name": "bob", "is_bot": false, "guest_kind": "none"
                } }] })),
        )
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "scope" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());

    bot.handle(
        &app,
        &command("here 毎週月曜 10時 定例", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].kind, TargetKind::Channel);
    assert_eq!(list[0].post_grant_id.as_deref(), Some("g-1"));
    let reply = posts(&server).await.pop().unwrap();
    let text = reply["content"].as_str().unwrap();
    assert!(text.contains("繰り返し: 毎週月曜 10:00"), "{text}");
    assert!(text.contains("次の 3 回"), "{text}");
    assert!(!text.contains("で解釈しました"), "{text}");

    // 他人宛ては、メンバーを確かめられないので作らない。
    bot.handle(
        &app,
        &command("@bob 明日 9時 資料", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    assert_eq!(store.list_active("alice", 10).await.unwrap().len(), 1);
    let reply = posts(&server).await.pop().unwrap();
    assert!(
        reply["content"]
            .as_str()
            .unwrap()
            .contains("確かめられない")
    );

    // 発火はチャンネルに、投稿許可を付けて送る（ボタンは付けない）。
    sqlx::query("UPDATE reminders SET next_fire_at = now() - interval '1 second'")
        .execute(store.pool())
        .await
        .unwrap();
    let stop = zoo_app_sdk::CancellationToken::new();
    let task = tokio::spawn(fire::run(bot.clone(), app.clone(), stop.clone()));
    for _ in 0..100 {
        let posted: i64 =
            sqlx::query_scalar("SELECT count(*) FROM reminder_fires WHERE state = 'posted'")
                .fetch_one(store.pool())
                .await
                .unwrap();
        if posted == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    stop.cancel();
    task.await.unwrap();
    let fire = posts(&server)
        .await
        .into_iter()
        .find(|p| p["channel_id"] == "general")
        .expect("posted to the channel");
    assert_eq!(fire["context"], json!({ "grant_id": "g-1" }));
    assert!(fire["content"].as_str().unwrap().contains("定例"));
    // 繰り返しなので、次の回が残る。
    assert!(store.list_active("alice", 10).await.unwrap()[0].active);
}

fn event(kind: &str, actor: &str, channel: &str, data: Value) -> AppEvent {
    serde_json::from_value(json!({
        "id": Uuid::new_v4().to_string(),
        "version": 1,
        "type": kind,
        "actor_id": actor,
        "channel_id": channel,
        "occurred_at": "2026-12-13T00:00:00Z",
        "data": data,
    }))
    .unwrap()
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn shortcuts_and_buttons_create_snooze_and_complete_only_for_the_recipient() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let message = Uuid::new_v4();
    let channel = Uuid::new_v4();
    // メッセージショートカット: 本文は届かない。選択肢のボタンを DM に出す。
    bot.handle(
        &app,
        &event(
            "shortcut.invoked",
            "alice",
            &channel.to_string(),
            json!({ "name": "remind_me", "message": {
                "id": message.to_string(), "channel_id": channel.to_string(), "user_id": "bob",
                "created_at": "2026-12-13T00:00:00Z", "link": "/channels/x"
            }}),
        ),
    )
    .await
    .unwrap();
    let components: Vec<Value> = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path().ends_with("/components"))
        .map(|r| serde_json::from_slice(&r.body).unwrap())
        .collect();
    let choice = components[0]["components"][0]["components"][1]["custom_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(choice.starts_with("rs:h1:"), "{choice}");
    // 選んだら、元のメッセージへのリンクを本文にしたリマインダーを作る。
    let click = event(
        "action.invoked",
        "alice",
        "dm-alice",
        json!({ "action_id": choice, "message_id": "m1", "client_timezone": "Asia/Tokyo" }),
    );
    bot.handle(&app, &click).await.unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(
        list[0].content,
        format!("[このメッセージ](/channels/{channel}?message={message})")
    );
    assert_eq!(list[0].source_message_id, Some(message.to_string()));
    let id = list[0].id;
    // ほかの人のボタンの操作は受け付けない。
    bot.handle(
        &app,
        &event(
            "action.invoked",
            "mallory",
            "dm-mallory",
            json!({ "action_id": format!("rm:done:{id}"), "message_id": "m2" }),
        ),
    )
    .await
    .unwrap();
    assert!(store.get(id).await.unwrap().unwrap().active);
    // 本人はスヌーズ・完了できる。
    bot.handle(
        &app,
        &event(
            "action.invoked",
            "alice",
            "dm-alice",
            json!({ "action_id": format!("rm:s20:{id}"), "message_id": "m3" }),
        ),
    )
    .await
    .unwrap();
    assert!(
        store
            .get(id)
            .await
            .unwrap()
            .unwrap()
            .snoozed_until
            .is_some()
    );
    bot.handle(
        &app,
        &event(
            "action.invoked",
            "alice",
            "dm-alice",
            json!({ "action_id": format!("rm:done:{id}"), "message_id": "m4" }),
        ),
    )
    .await
    .unwrap();
    assert!(!store.get(id).await.unwrap().unwrap().active);
    // 退会したら、その人のリマインダーを消す。
    bot.handle(
        &app,
        &event(
            "user.changed",
            "alice",
            "",
            json!({ "id": "alice", "guest_kind": "deactivated" }),
        ),
    )
    .await
    .unwrap();
    assert!(store.get(id).await.unwrap().is_none());
}
