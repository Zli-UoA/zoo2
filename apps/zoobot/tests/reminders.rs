//! リマインダーの DB（実際の Postgres）と、モックの Zoo に対するテスト。
//!
//! `ZOOBOT_TEST_DATABASE_URL` が要るので `#[ignore]` にしている。`cargo test -- --include-ignored` で実行する。

mod common;

use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;
use wiremock::matchers::{body_partial_json, method, path, path_regex, query_param};
use wiremock::{Mock, MockServer, Request, ResponseTemplate};
use zoo_app_sdk::{AppEvent, Credentials, ZooApp};
use zoobot::crypto::Cipher;
use zoobot::metrics::Metrics;
use zoobot::reminders::model::{StoredRule, TargetKind};
use zoobot::reminders::store::{Confirmed, Created, Limits, NewReminder, ReminderStore, Snoozed};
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

/// 未送信の失敗の通知を送る（停止・切断されていない状態で、通知のループの 1 回分）。
async fn send_notices(bot: &Reminders, app: &ZooApp) {
    fire::send_notices(
        bot,
        app,
        &zoo_app_sdk::CancellationToken::new(),
        &connected(),
    )
    .await
    .unwrap();
}

/// 接続している状態（送り手は捨てずに残す）。
fn connected() -> tokio::sync::watch::Receiver<bool> {
    let (tx, rx) = tokio::sync::watch::channel(true);
    std::mem::forget(tx);
    rx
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
    let parsed = zoobot::schedule::parse("薬 毎日 9時", base, &tz).unwrap();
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
    assert_eq!(
        store
            .snooze(r.id, snooze, &Limits::default())
            .await
            .unwrap(),
        Snoozed::Snoozed {
            original: Some(next)
        }
    );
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
    // 取り出しただけでは試行に数えない。
    assert_eq!(fires[0].attempts, 0);
    // リースの間は、ほかの処理が取らない。
    assert!(store.claim_fires(10).await.unwrap().is_empty());
    // 再試行は時間をおく。
    assert!(
        !store
            .fire_failed(&fires[0], "500", Some(0), None, false, false)
            .await
            .unwrap()
    );
    let again = store.claim_fires(10).await.unwrap();
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].attempts, 1);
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
    assert!(
        store
            .fire_failed(&fires[0], "403", None, None, false, false)
            .await
            .unwrap()
    );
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
    store.complete(channel.id).await.unwrap();
    // 許可は作成者×チャンネルで 1 つ。新しく取った許可で作ると、完了済みの行も新しい許可になり、
    // 古い許可を返す（取り消す）。
    let mut second = channel.clone();
    second.id = Uuid::new_v4();
    second.source_event_id = Some("e3".into());
    second.post_grant_id = Some("g2".into());
    assert_eq!(
        store
            .create_with_grant(&second, &limits)
            .await
            .unwrap()
            .1
            .as_deref(),
        Some("g1")
    );
    let grant = |id| {
        let store = store.clone();
        async move { store.get(id).await.unwrap().unwrap().post_grant_id }
    };
    assert_eq!(grant(channel.id).await.as_deref(), Some("g2"));
    assert_eq!(store.adopt_grant("carol", "c1", "g2").await.unwrap(), None);
    // 同じ許可を使うリマインダーが残っている間は、取り消さない。
    assert_eq!(store.delete(channel.id).await.unwrap(), None);
    assert_eq!(
        store.delete(second.id).await.unwrap().as_deref(),
        Some("g2")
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

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn snoozing_a_finished_reminder_rechecks_limits_and_fires_only_once() {
    let store = store().await;
    let tz = jiff::tz::TimeZone::get("Asia/Tokyo").unwrap();
    // 完了済みの繰り返しを戻しても、古い規則の回では発火せず、スヌーズの 1 回だけにする。
    let parsed = zoobot::schedule::parse("薬 毎日 9時", past(3 * 86400), &tz).unwrap();
    let zoobot::schedule::Schedule::Repeat(rec) = &parsed.schedule else {
        panic!()
    };
    let mut daily = new("alice", rec.first.timestamp());
    daily.rule = Some(StoredRule::from_recurrence(rec));
    store.create(&daily, &Limits::default()).await.unwrap();
    store.complete(daily.id).await.unwrap();
    let at = future(600);
    assert_eq!(
        store
            .snooze(daily.id, at, &Limits::default())
            .await
            .unwrap(),
        // 完了済みを戻したので、規則どおりの次回は無い（完了の前の次回が行に残っていても返さない）。
        Snoozed::Snoozed { original: None }
    );
    let row = store.get(daily.id).await.unwrap().unwrap();
    assert!(row.active);
    assert_eq!(row.next_fire_at, None);
    // DB はマイクロ秒まで。
    assert_eq!(
        row.due_at.map(|t| t.as_microsecond()),
        Some(at.as_microsecond())
    );
    assert_eq!(
        store
            .confirm_due(Timestamp::now(), 10, plain_confirm)
            .await
            .unwrap(),
        0,
        "the stale rule occurrence must not fire"
    );
    sqlx::query("UPDATE reminders SET snoozed_until = now() - interval '1 second'")
        .execute(store.pool())
        .await
        .unwrap();
    assert_eq!(
        store
            .confirm_due(Timestamp::now(), 10, plain_confirm)
            .await
            .unwrap(),
        1
    );
    assert!(!store.get(daily.id).await.unwrap().unwrap().active);

    // 有効な件数の上限を超えて戻さない。
    let one = Limits {
        active_per_creator: 1,
        ..Limits::default()
    };
    let busy = new("alice", future(600));
    store.create(&busy, &one).await.unwrap();
    assert_eq!(
        store.snooze(daily.id, future(60), &one).await.unwrap(),
        Snoozed::ActiveLimit
    );

    // ブロックされた作成者のメンバー宛ては戻せない。
    let mut to_bob = new("carol", future(600));
    to_bob.kind = TargetKind::User;
    to_bob.target_user_id = Some("bob".into());
    store.create(&to_bob, &Limits::default()).await.unwrap();
    assert!(
        store
            .block("bob", "carol", &Limits::default())
            .await
            .unwrap()
    );
    assert_eq!(
        store
            .snooze(to_bob.id, future(60), &Limits::default())
            .await
            .unwrap(),
        Snoozed::Blocked
    );
    assert!(!store.get(to_bob.id).await.unwrap().unwrap().active);
    // 受け取る側の上限も確かめる。
    store.unblock("bob", "carol").await.unwrap();
    let mut other = new("dave", future(600));
    other.kind = TargetKind::User;
    other.target_user_id = Some("bob".into());
    store.create(&other, &Limits::default()).await.unwrap();
    let received_one = Limits {
        received_per_target: 1,
        ..Limits::default()
    };
    assert_eq!(
        store
            .snooze(to_bob.id, future(60), &received_one)
            .await
            .unwrap(),
        Snoozed::ReceivedLimit
    );
    assert_eq!(
        store
            .snooze(to_bob.id, future(60), &Limits::default())
            .await
            .unwrap(),
        Snoozed::Snoozed { original: None }
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn deleting_does_not_reset_the_creation_rate() {
    let store = store().await;
    let limits = Limits {
        per_minute: 2,
        ..Limits::default()
    };
    for _ in 0..2 {
        let r = new("alice", future(600));
        assert!(matches!(
            store.create(&r, &limits).await.unwrap(),
            Created::Created { .. }
        ));
        store.delete(r.id).await.unwrap();
    }
    assert_eq!(
        store
            .create(&new("alice", future(600)), &limits)
            .await
            .unwrap(),
        Created::RateLimit
    );
    // 退会では作成の記録も消す。
    store.purge_user("alice").await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM reminder_creations")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(left, 0);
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
        "occurred_at": Timestamp::now().to_string(),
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
    let event = command("me 資料を送る 明日 9時", "general", None);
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
    let task = tokio::spawn(fire::run(
        bot.clone(),
        app.clone(),
        stop.clone(),
        connected(),
    ));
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
            .starts_with("資料を送る")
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
        &command(
            "here @channel 定例 毎週月曜 10時",
            "general",
            Some("Asia/Tokyo"),
        ),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].kind, TargetKind::Channel);
    assert_eq!(list[0].post_grant_id.as_deref(), Some("g-1"));
    // チャンネル宛ての結果は、実行したチャンネルの一時メッセージ（本人だけに見える）で返し、表示できないクライアント向けに DM にも残す。
    assert_eq!(posts(&server).await.len(), 1);
    let text = ephemeral(&server).await.pop().unwrap();
    assert!(
        text.contains("このチャンネル でこれをリマインドします"),
        "{text}"
    );
    assert!(text.contains("繰り返し: 毎週月曜 10:00"), "{text}");
    assert!(text.contains("次の 3 回"), "{text}");
    assert!(!text.contains("で解釈しました"), "{text}");

    // 他人宛ては、メンバーを確かめられないので作らない。
    bot.handle(
        &app,
        &command("@bob 資料 明日 9時", "general", Some("Asia/Tokyo")),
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
    let task = tokio::spawn(fire::run(
        bot.clone(),
        app.clone(),
        stop.clone(),
        connected(),
    ));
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
    // @channel はメンバー全員への通知にならないようにする。
    assert!(
        fire["content"]
            .as_str()
            .unwrap()
            .contains("@\u{2060}channel 定例")
    );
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
        "occurred_at": Timestamp::now().to_string(),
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

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn stale_bot_dms_are_reopened_and_refused_creations_do_not_keep_grants() {
    let store = store().await;
    let server = mock_zoo().await;
    // 保存した DM（App の無効化と再承認の前のもの）は 404 になる。開き直すと dm-alice。
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "dm-old" })))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "error": "not found" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "g-9", "channel_id": "general", "granted_by": "alice"
        })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/apps/v1/post-grants/g-9"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
        .expect(1)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = Arc::new(Reminders::new(
        store.clone(),
        Settings {
            default_time_zone: "Asia/Tokyo".into(),
            public_url: None,
            limits: Limits {
                active_per_creator: 1,
                ..Limits::default()
            },
        },
        Metrics::new(),
    ));
    store.set_dm_channel("alice", "dm-old").await.unwrap();

    // 返事: 古い DM が 404 なら開き直して、新しい DM に送る（再送ループにしない）。
    bot.handle(
        &app,
        &command("資料 明日 9時", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    assert_eq!(
        store.user("alice").await.unwrap().dm_channel_id.as_deref(),
        Some("dm-alice")
    );
    let replies: Vec<Value> = posts(&server)
        .await
        .into_iter()
        .filter(|p| p["channel_id"] == "dm-alice")
        .collect();
    assert_eq!(replies.len(), 1);
    assert!(replies[0]["content"].as_str().unwrap().contains("#1"));

    // 上限で断ったチャンネル宛ては、このイベントで取った投稿許可を取り消す。
    bot.handle(
        &app,
        &command("here 定例 明日 9時", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    assert_eq!(store.list_active("alice", 10).await.unwrap().len(), 1);

    // 発火: 保存した DM がまた古くなっていても、開き直して投稿し、発火の行の投稿先と ID を移す。
    store.set_dm_channel("alice", "dm-old").await.unwrap();
    sqlx::query("UPDATE reminders SET next_fire_at = now() - interval '1 second'")
        .execute(store.pool())
        .await
        .unwrap();
    let stop = zoo_app_sdk::CancellationToken::new();
    let task = tokio::spawn(fire::run(
        bot.clone(),
        app.clone(),
        stop.clone(),
        connected(),
    ));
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
    let (channel, message_id, attempts): (String, Uuid, i32) =
        sqlx::query_as("SELECT channel_id, message_id, attempts FROM reminder_fires")
            .fetch_one(store.pool())
            .await
            .unwrap();
    assert_eq!(channel, "dm-alice");
    assert_eq!(attempts, 1);
    let fire = posts(&server)
        .await
        .into_iter()
        .find(|p| p["channel_id"] == "dm-alice" && p.get("silent").is_none())
        .expect("the fire reached the reopened DM");
    assert_eq!(fire["id"], message_id.to_string());
}

// ---- 2 回目のレビュー（achapi）の回帰テスト ----

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn deleted_numbers_are_not_reused() {
    let store = store().await;
    let limits = Limits::default();
    let first = new("alice", future(600));
    let second = new("alice", future(600));
    store.create(&first, &limits).await.unwrap();
    assert_eq!(
        store.create(&second, &limits).await.unwrap(),
        Created::Created { number: 2 }
    );
    store.delete(second.id).await.unwrap();
    // 前の確認に残る `/remind delete 2` が、新しいものを指さない。
    assert_eq!(
        store
            .create(&new("alice", future(600)), &limits)
            .await
            .unwrap(),
        Created::Created { number: 3 }
    );
}

fn to_bob(at: Timestamp) -> NewReminder {
    let mut r = new("alice", at);
    r.kind = TargetKind::User;
    r.target_user_id = Some("bob".into());
    r.creator_name = Some("alice".into());
    r
}

async fn fire_state(store: &ReminderStore, id: Uuid) -> String {
    sqlx::query_scalar("SELECT state FROM reminder_fires WHERE reminder_id = $1")
        .bind(id)
        .fetch_one(store.pool())
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn blocking_cancels_fires_waiting_for_a_retry() {
    let store = store().await;
    let limits = Limits::default();
    // 1 回だけのメンバー宛て: 確定で完了になり、発火は一時的な失敗で再試行待ち。
    let waiting = to_bob(past(5));
    store.create(&waiting, &limits).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    store
        .fire_failed(&fires[0], "500", Some(0), None, false, false)
        .await
        .unwrap();
    assert!(store.block("bob", "alice", &limits).await.unwrap());
    assert_eq!(fire_state(&store, waiting.id).await, "cancelled");
    assert!(store.claim_fires(10).await.unwrap().is_empty());

    // 取り出した後にブロックされたものは、投稿の直前に取り消す。
    store.unblock("bob", "alice").await.unwrap();
    let claimed = to_bob(past(5));
    store.create(&claimed, &limits).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    assert_eq!(fires.len(), 1);
    assert!(!store.skip_before_post(&fires[0]).await.unwrap());
    sqlx::query("INSERT INTO reminder_blocks (user_id, blocked_user_id) VALUES ('bob', 'alice')")
        .execute(store.pool())
        .await
        .unwrap();
    assert!(store.skip_before_post(&fires[0]).await.unwrap());
    assert_eq!(fire_state(&store, claimed.id).await, "cancelled");
    // 取り消した発火は、投稿の結果で上書きしない。
    store.fire_posted(&fires[0]).await.unwrap();
    assert_eq!(fire_state(&store, claimed.id).await, "cancelled");
}

/// `occurred_at` を変えたイベント。
fn at(mut event: AppEvent, occurred: Timestamp) -> AppEvent {
    event.occurred_at = occurred.to_string();
    event
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn relative_times_count_from_when_the_person_acted() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    // 15 分前の操作が、いま処理された（配信の遅れ・再送）。
    let acted = past(15 * 60);
    let event = at(
        command("資料を送る 20分後", "dm-alice", Some("Asia/Tokyo")),
        acted,
    );
    bot.handle(&app, &event).await.unwrap();
    let r = &store.list_active("alice", 10).await.unwrap()[0];
    let expected = acted.checked_add(SignedDuration::from_mins(20)).unwrap();
    assert!(
        (r.next_fire_at.unwrap().as_second() - expected.as_second()).abs() <= 60,
        "{:?} vs {expected}",
        r.next_fire_at
    );
    // ボタンのスヌーズも、押した時刻から数える。再送でも同じ予定になる。
    let click = at(
        event_of(
            "action.invoked",
            json!({ "action_id": format!("rm:s20:{}", r.id), "message_id": "m1" }),
        ),
        acted,
    );
    bot.handle(&app, &click).await.unwrap();
    let first = store
        .get(r.id)
        .await
        .unwrap()
        .unwrap()
        .snoozed_until
        .unwrap();
    bot.handle(&app, &click).await.unwrap();
    let again = store
        .get(r.id)
        .await
        .unwrap()
        .unwrap()
        .snoozed_until
        .unwrap();
    assert_eq!(first, again);
    assert!((first.as_second() - expected.as_second()).abs() <= 60);
}

fn event_of(kind: &str, data: Value) -> AppEvent {
    serde_json::from_value(json!({
        "id": Uuid::new_v4().to_string(),
        "version": 1,
        "type": kind,
        "actor_id": "alice",
        "channel_id": "dm-alice",
        "occurred_at": Timestamp::now().to_string(),
        "data": data,
    }))
    .unwrap()
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn joined_channels_do_not_need_a_post_grant() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .and(query_param("offset", "now"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("electric-handle", "h")
                .insert_header("electric-offset", "0_0")
                .set_body_json(json!([])),
        )
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .and(query_param("subset__order_by", "user_id"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data": [{ "value": { "user_id": "zoobot", "channel_id": "general" } }]
        })))
        .mount(&server)
        .await;
    // 管理者が未参加チャンネルへの投稿を止めている。参加済みなら許可は要らない。
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "error": "off", "code": "UNJOINED_POSTS_DISABLED"
        })))
        .expect(0)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    bot.set_bot_user("zoobot");
    bot.handle(
        &app,
        &command("here 定例 明日 9時", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].kind, TargetKind::Channel);
    assert_eq!(list[0].post_grant_id, None);
}

/// `command` に、Zoo が添える実行したチャンネルの名前（`channel_name`）を足したもの。
fn command_in(text: &str, channel: &str, name: &str) -> AppEvent {
    let mut event = serde_json::to_value(command(text, channel, Some("Asia/Tokyo"))).unwrap();
    event["data"]["channel_name"] = json!(name);
    serde_json::from_value(event).unwrap()
}

/// Shape を `subset__params` が合うときだけ `rows` を返すように用意する（始める要求は空で答える）。
async fn mount_subset(server: &MockServer, shape: &str, params: &str, rows: Value) {
    let shape_path = format!("/api/apps/v1/shapes/{shape}");
    Mock::given(method("GET"))
        .and(path(shape_path.clone()))
        .and(query_param("offset", "now"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("electric-handle", "h")
                .insert_header("electric-offset", "0_0")
                .set_body_json(json!([])),
        )
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path(shape_path))
        .and(query_param("subset__params", params))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "data": rows })))
        .mount(server)
        .await;
}

async fn mount_creator(server: &MockServer) {
    mount_subset(
        server,
        "users",
        r#"{"1":"alice"}"#,
        json!([{ "value": { "id": "alice", "user_name": "alice", "is_bot": false, "guest_kind": "none" } }]),
    )
    .await;
}

fn joined_channel(id: &str, name: &str) -> Value {
    json!([{ "value": {
        "id": id, "channel_name": name, "is_private": "false", "is_dm": "false", "archive_at": null
    } }])
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_channel_target_posts_to_that_channel_and_answers_in_an_ephemeral_message() {
    let store = store().await;
    let server = mock_zoo().await;
    mount_creator(&server).await;
    // zoobot が参加している別のチャンネル。作成者もメンバー。
    mount_subset(
        &server,
        "channels",
        r#"{"1":"random"}"#,
        joined_channel("c-random", "random"),
    )
    .await;
    mount_subset(
        &server,
        "channel_users",
        r#"{"1":"alice"}"#,
        json!([{ "value": { "user_id": "alice", "channel_id": "c-random" } }]),
    )
    .await;
    // 参加済みなので投稿許可は取らない。
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    // 本文の先頭の `@bob` は宛先ではなく本文。
    bot.handle(
        &app,
        &command_in("#random @bob 資料 明日 9時", "c-general", "general"),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].kind, TargetKind::Channel);
    assert_eq!(list[0].target_channel_id.as_deref(), Some("c-random"));
    assert_eq!(list[0].post_grant_id, None);
    assert_eq!(list[0].content, "@bob 資料");
    // 結果は実行したチャンネルの一時メッセージと、DM（表示できないクライアント向け）に出す。
    assert_eq!(posts(&server).await.len(), 1);
    let text = ephemeral(&server).await.pop().unwrap();
    assert!(
        text.contains("#random でこれをリマインドします : “<plain>@bob 資料</plain>”"),
        "{text}"
    );
    assert!(
        text.contains("内容: @bob 資料") || text.contains("@bob"),
        "{text}"
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_channel_named_like_the_current_one_is_here() {
    let store = store().await;
    let server = mock_zoo().await;
    mount_creator(&server).await;
    // zoobot は参加していない（channels に載らない）。名前はイベントの `channel_name` と突き合わせる。
    mount_subset(&server, "channels", r#"{"1":"general"}"#, json!([])).await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "scope" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "g-1", "channel_id": "c-general", "granted_by": "alice"
        })))
        .expect(1)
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
        &command_in("#general @alice test 明日 9時", "c-general", "general"),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].target_channel_id.as_deref(), Some("c-general"));
    assert_eq!(list[0].post_grant_id.as_deref(), Some("g-1"));
    assert_eq!(list[0].content, "@alice test");
    assert_eq!(posts(&server).await.len(), 1);
    let text = ephemeral(&server).await.pop().unwrap();
    assert!(
        text.contains("#general でこれをリマインドします : “<plain>@alice test</plain>”"),
        "{text}"
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn an_unknown_or_foreign_channel_is_refused_in_the_channel() {
    let store = store().await;
    let server = mock_zoo().await;
    mount_creator(&server).await;
    // zoobot が参加していないチャンネル。
    mount_subset(&server, "channels", r#"{"1":"nowhere"}"#, json!([])).await;
    // 参加しているが、作成者はメンバーでない。
    mount_subset(
        &server,
        "channels",
        r#"{"1":"secret"}"#,
        joined_channel("c-secret", "secret"),
    )
    .await;
    mount_subset(&server, "channel_users", r#"{"1":"alice"}"#, json!([])).await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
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
        &command_in("#nowhere test 明日 9時", "c-general", "general"),
    )
    .await
    .unwrap();
    bot.handle(
        &app,
        &command_in("#secret test 明日 9時", "c-general", "general"),
    )
    .await
    .unwrap();
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    assert_eq!(posts(&server).await.len(), 2);
    let replies = ephemeral(&server).await;
    assert!(
        replies
            .iter()
            .any(|r| r.contains("#nowhere が見つかりません")),
        "{replies:?}"
    );
    assert!(
        replies
            .iter()
            .any(|r| r.contains("#secret のメンバーではない")),
        "{replies:?}"
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_channel_target_run_in_the_bot_dm_answers_in_the_dm() {
    let store = store().await;
    let server = mock_zoo().await;
    mount_creator(&server).await;
    mount_subset(
        &server,
        "channels",
        r#"{"1":"random"}"#,
        joined_channel("c-random", "random"),
    )
    .await;
    mount_subset(
        &server,
        "channel_users",
        r#"{"1":"alice"}"#,
        json!([{ "value": { "user_id": "alice", "channel_id": "c-random" } }]),
    )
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
        &command("#random 定例 明日 9時", "dm-alice", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].target_channel_id.as_deref(), Some("c-random"));
    // Bot DM で実行したときは、一時メッセージではなく DM に返す。
    let reply = posts(&server).await.pop().unwrap();
    assert!(
        reply["content"]
            .as_str()
            .unwrap()
            .contains("#random でこれをリマインドします")
    );
    assert!(ephemeral(&server).await.is_empty());
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_user_target_still_answers_in_the_dm() {
    let store = store().await;
    let server = mock_zoo().await;
    mount_creator(&server).await;
    mount_subset(
        &server,
        "users",
        r#"{"1":"bob"}"#,
        json!([{ "value": { "id": "bob", "user_name": "bob", "is_bot": false, "guest_kind": "none" } }]),
    )
    .await;
    // 作成者と相手の両方が、実行したチャンネルのメンバー。
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .and(query_param("offset", "now"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("electric-handle", "h")
                .insert_header("electric-offset", "0_0")
                .set_body_json(json!([])),
        )
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .and(query_param("subset__order_by", "user_id"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "data": [
            { "value": { "user_id": "alice", "channel_id": "c-general" } },
            { "value": { "user_id": "bob", "channel_id": "c-general" } }
        ] })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    // 宛先の後ろの `@carol` は本文。相手は bob で、zoobot との DM のまま。
    bot.handle(
        &app,
        &command_in("@bob @carol 資料 明日 9時", "c-general", "general"),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].kind, TargetKind::User);
    assert_eq!(list[0].content, "@carol 資料");
    let reply = posts(&server).await.pop().unwrap();
    assert!(
        reply["content"]
            .as_str()
            .unwrap()
            .contains("リマインダー #1")
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_private_channel_is_not_revealed_to_non_members() {
    let store = store().await;
    let server = mock_zoo().await;
    mount_creator(&server).await;
    mount_subset(
        &server,
        "channels",
        r#"{"1":"hidden"}"#,
        json!([{ "value": {
            "id": "c-hidden", "channel_name": "hidden", "is_private": "true", "is_dm": "false", "archive_at": "2026-01-01T00:00:00Z"
        } }]),
    )
    .await;
    mount_subset(&server, "channel_users", r#"{"1":"alice"}"#, json!([])).await;
    mount_subset(&server, "channels", r#"{"1":"nowhere"}"#, json!([])).await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    bot.handle(
        &app,
        &command_in("#hidden x 明日 9時", "c-general", "general"),
    )
    .await
    .unwrap();
    bot.handle(
        &app,
        &command_in("#nowhere x 明日 9時", "c-general", "general"),
    )
    .await
    .unwrap();
    let replies = ephemeral(&server).await;
    assert_eq!(replies.len(), 2, "{replies:?}");
    // 非メンバーには、存在しない名前と同じ返事（名前以外が同じ）。アーカイブ済みかも伝えない。
    assert_eq!(
        replies[0].replace("#hidden", "#nowhere"),
        replies[1],
        "{replies:?}"
    );
    assert!(replies[0].contains("見つかりません"), "{replies:?}");
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_stale_token_without_the_new_scope_is_refreshed_once() {
    let store = store().await;
    let server = mock_zoo().await;
    mount_creator(&server).await;
    // 古いアクセストークン（"a"）は 403。更新後のトークン（"a2"）なら引ける。
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channels"))
        .and(wiremock::matchers::header("authorization", "Bearer a"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "scope" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "access_token": "a2", "refresh_token": "r2", "expires_in": 3600
        })))
        .expect(1)
        .mount(&server)
        .await;
    for (shape, params, rows) in [
        (
            "channels",
            r#"{"1":"random"}"#,
            joined_channel("c-random", "random"),
        ),
        (
            "channel_users",
            r#"{"1":"alice"}"#,
            json!([{ "value": { "user_id": "alice", "channel_id": "c-random" } }]),
        ),
    ] {
        let shape_path = format!("/api/apps/v1/shapes/{shape}");
        Mock::given(method("GET"))
            .and(path(shape_path.clone()))
            .and(query_param("offset", "now"))
            .respond_with(
                ResponseTemplate::new(200)
                    .insert_header("electric-handle", "h")
                    .insert_header("electric-offset", "0_0")
                    .set_body_json(json!([])),
            )
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path(shape_path))
            .and(query_param("subset__params", params))
            .and(wiremock::matchers::header("authorization", "Bearer a2"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "data": rows })))
            .mount(&server)
            .await;
    }
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    bot.handle(
        &app,
        &command_in("#random x 明日 9時", "c-general", "general"),
    )
    .await
    .unwrap();
    assert_eq!(store.list_active("alice", 10).await.unwrap().len(), 1);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn the_bot_dm_is_opened_once_per_channel_creation() {
    let store = store().await;
    let server = mock_zoo().await;
    mount_creator(&server).await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "scope" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "g-1", "channel_id": "c-general", "granted_by": "alice"
        })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    // 保存した DM が無い初回。
    bot.handle(
        &app,
        &command("here 水やり 明日 9時", "c-general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let opens = || async {
        server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path() == "/api/apps/v1/dms")
            .count()
    };
    assert_eq!(opens().await, 1);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn an_unopenable_bot_dm_is_asked_for_once_and_the_result_stays_in_the_channel() {
    let store = store().await;
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/dms"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "no" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/app-responses/tok"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({})))
        .mount(&server)
        .await;
    mount_creator(&server).await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "scope" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "g-1", "channel_id": "c-general", "granted_by": "alice"
        })))
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    bot.handle(
        &app,
        &command("here 水やり 明日 9時", "c-general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let requests = server.received_requests().await.unwrap();
    let opens = requests
        .iter()
        .filter(|r| r.url.path() == "/api/apps/v1/dms")
        .count();
    assert_eq!(opens, 1);
    assert!(posts(&server).await.is_empty());
    assert_eq!(ephemeral(&server).await.len(), 1);
}

async fn wait_posted(store: &ReminderStore, n: i64) {
    for _ in 0..100 {
        let posted: i64 =
            sqlx::query_scalar("SELECT count(*) FROM reminder_fires WHERE state = 'posted'")
                .fetch_one(store.pool())
                .await
                .unwrap();
        if posted >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_replaced_grant_is_used_instead_of_stopping_the_reminder() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(
            json!({ "context": { "grant_id": "g-old" } }),
        ))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "error": "revoked", "code": "APP_GRANT_REVOKED"
        })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let tz = jiff::tz::TimeZone::get("Asia/Tokyo").unwrap();
    let parsed = zoobot::schedule::parse("定例 毎日 9時", past(86400), &tz).unwrap();
    let zoobot::schedule::Schedule::Repeat(rec) = &parsed.schedule else {
        panic!()
    };
    let mut r = new("alice", past(5));
    r.kind = TargetKind::Channel;
    r.target_user_id = None;
    r.target_channel_id = Some("general".into());
    r.post_grant_id = Some("g-old".into());
    r.rule = Some(StoredRule::from_recurrence(rec));
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, |row, at| {
            fire::confirm(row, at, Timestamp::now())
        })
        .await
        .unwrap();
    // 取り出した（g-old を読んだ）後に、新しいチャンネル宛てで許可が差し替わり、g-old が取り消された。
    let claimed = store.claim_fires(10).await.unwrap();
    assert_eq!(claimed[0].post_grant_id.as_deref(), Some("g-old"));
    store
        .adopt_grant("alice", "general", "g-new")
        .await
        .unwrap();
    fire::post(&bot, &app, &claimed[0]).await.unwrap();
    assert_eq!(fire_state(&store, r.id).await, "posted");
    let sent: Vec<Value> = posts(&server)
        .await
        .into_iter()
        .filter(|p| p["channel_id"] == "general")
        .collect();
    assert!(sent.iter().any(|p| p["context"]["grant_id"] == "g-new"));
    assert!(store.get(r.id).await.unwrap().unwrap().active);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn the_fire_loop_waits_while_the_socket_is_disconnected() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    store
        .create(&new("alice", past(5)), &Limits::default())
        .await
        .unwrap();
    let (tx, rx) = tokio::sync::watch::channel(false);
    let stop = zoo_app_sdk::CancellationToken::new();
    let run = tokio::spawn(fire::run(bot.clone(), app.clone(), stop.clone(), rx));
    tokio::time::sleep(Duration::from_millis(500)).await;
    // 切断中は確定も投稿もしない。
    let fires: i64 = sqlx::query_scalar("SELECT count(*) FROM reminder_fires")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(fires, 0);
    tx.send_replace(true);
    wait_posted(&store, 1).await;
    let posted: i64 =
        sqlx::query_scalar("SELECT count(*) FROM reminder_fires WHERE state = 'posted'")
            .fetch_one(store.pool())
            .await
            .unwrap();
    assert_eq!(posted, 1);
    stop.cancel();
    run.await.unwrap();
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_refused_dm_does_not_make_zoo_redeliver_the_operation() {
    let store = store().await;
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "error": "gone" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/dms"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "no" })))
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    store.set_dm_channel("alice", "dm-old").await.unwrap();
    // 覚えた DM が古く、開き直しも拒まれる: 自分宛ては届かないので作らない。返事も送れないが、ACK する
    // （Ok）ので、Zoo は再送しない。
    bot.handle(
        &app,
        &command("資料 明日 9時", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    // 覚えた DM が無く、開くのも拒まれる場合も同じ。
    let fresh = reminders(store.clone());
    let event = event_of(
        "action.invoked",
        json!({ "action_id": "rm:done:x", "message_id": "m" }),
    );
    let mut event = event;
    event.actor_id = Some("carol".into());
    for _ in 0..10 {
        fresh.handle(&app, &event).await.unwrap();
    }
    fresh.handle(&app, &event).await.unwrap();
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn rate_limited_buttons_say_to_wait_and_keep_the_buttons() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let r = new("alice", future(600));
    store.create(&r, &Limits::default()).await.unwrap();
    let click = || {
        event_of(
            "action.invoked",
            json!({ "action_id": format!("rm:s20:{}", r.id), "message_id": "m1" }),
        )
    };
    for _ in 0..10 {
        bot.handle(&app, &click()).await.unwrap();
    }
    let components_before = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path().ends_with("/components"))
        .count();
    bot.handle(&app, &click()).await.unwrap();
    let last = posts(&server).await.pop().unwrap();
    assert!(
        last["content"]
            .as_str()
            .unwrap()
            .contains("もう一度ボタンを押して"),
        "{last}"
    );
    let components_after = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path().ends_with("/components"))
        .count();
    // 押したメッセージのボタンは置き換えない（押し直せる）。
    assert_eq!(components_before, components_after);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn the_date_goes_last_and_snooze_takes_only_a_date() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let reply = |n: usize| {
        let server = &server;
        async move {
            posts(server).await[n]["content"]
                .as_str()
                .unwrap()
                .to_owned()
        }
    };

    // 先頭に日時を書いた旧い形は作らず、末尾に書くよう案内する。
    bot.handle(
        &app,
        &command("明日 9時 資料を送る", "dm-alice", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let text = reply(0).await;
    assert!(text.contains("末尾"), "{text}");
    assert!(text.contains("/remind me 資料を送る 明日 9時"), "{text}");
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());

    // 日時だけで本文が無い。
    bot.handle(
        &app,
        &command("me 明日 9時", "dm-alice", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let text = reply(1).await;
    assert!(text.contains("本文"), "{text}");
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());

    // 本文の中の日時の語は本文のまま。日時は末尾だけを読む。
    bot.handle(
        &app,
        &command(
            "me 明日にんじんを買う 明日21:00",
            "dm-alice",
            Some("Asia/Tokyo"),
        ),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].content, "明日にんじんを買う");

    // スヌーズは日時だけで書ける。
    let before = Timestamp::now();
    bot.handle(
        &app,
        &command("snooze 1 1分後", "dm-alice", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let text = reply(3).await;
    assert!(text.contains("💤 #1"), "{text}");
    let until = store
        .get(list[0].id)
        .await
        .unwrap()
        .unwrap()
        .snoozed_until
        .unwrap();
    assert!(
        (until.as_second() - before.as_second() - 60).abs() <= 60,
        "{until}"
    );
    // 日時のほかに語があれば、日時だけを書くよう案内する。
    bot.handle(
        &app,
        &command("snooze 1 買い物 1分後", "dm-alice", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let text = reply(4).await;
    assert!(text.contains("日時だけ"), "{text}");
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn creating_swaps_the_channel_grant_in_the_same_transaction() {
    let store = store().await;
    let limits = Limits::default();
    let channel = |event: &str, grant: &str| {
        let mut r = new("carol", future(600));
        r.kind = TargetKind::Channel;
        r.target_user_id = None;
        r.target_channel_id = Some("c1".into());
        r.post_grant_id = Some(grant.into());
        r.source_event_id = Some(event.into());
        r
    };
    let first = channel("e1", "g1");
    assert_eq!(
        store.create_with_grant(&first, &limits).await.unwrap(),
        (Created::Created { number: 1 }, None)
    );
    // 新しい許可での作成は、その場で差し替えて古い許可を返す（作成の直後に止まっても、差し替え済み）。
    let second = channel("e2", "g2");
    assert_eq!(
        store.create_with_grant(&second, &limits).await.unwrap(),
        (Created::Created { number: 2 }, Some("g1".into()))
    );
    let grant = store.get(first.id).await.unwrap().unwrap().post_grant_id;
    assert_eq!(grant.as_deref(), Some("g2"));
    // 再送は作り直さず、差し替えも返さない。
    assert_eq!(
        store.create_with_grant(&second, &limits).await.unwrap(),
        (Created::Existing { number: 2 }, None)
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn completing_cancels_fires_waiting_for_a_retry() {
    let store = store().await;
    let tz = jiff::tz::TimeZone::get("Asia/Tokyo").unwrap();
    let parsed = zoobot::schedule::parse("薬 毎日 9時", past(3 * 86400), &tz).unwrap();
    let zoobot::schedule::Schedule::Repeat(rec) = &parsed.schedule else {
        panic!()
    };
    let mut r = new("alice", rec.first.timestamp());
    r.rule = Some(StoredRule::from_recurrence(rec));
    store.create(&r, &Limits::default()).await.unwrap();
    let now = Timestamp::now();
    store
        .confirm_due(now, 10, |row, at| fire::confirm(row, at, now))
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    store
        .fire_failed(&fires[0], "500", Some(0), None, false, false)
        .await
        .unwrap();
    assert!(store.complete(r.id).await.unwrap());
    assert_eq!(fire_state(&store, r.id).await, "cancelled");
    assert!(store.claim_fires(10).await.unwrap().is_empty());
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn channel_reminders_need_neither_channels_read_nor_the_bot_dm() {
    let store = store().await;
    let server = mock_zoo().await;
    // Bot DM を開けない（優先して返す）。
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/dms"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "forbidden" })))
        .with_priority(1)
        .mount(&server)
        .await;
    // 標準 App は `channels:read` を持たないので、参加を確かめられない（Shape は 403）。
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/channel_users"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "scope" })))
        .mount(&server)
        .await;
    // 管理者が未参加チャンネルへの投稿を止めている。
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "error": "off", "code": "UNJOINED_POSTS_DISABLED"
        })))
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    bot.set_bot_user("zoobot");
    bot.handle(
        &app,
        &command("here 水やり 毎日9時", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].kind, TargetKind::Channel);
    assert_eq!(list[0].post_grant_id, None);
    // DM に送れないので、実行したチャンネルの一時メッセージで結果を出す。
    let responses: Vec<String> = server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.url.path().starts_with("/api/app-responses/"))
        .map(|r| String::from_utf8_lossy(&r.body).into_owned())
        .collect();
    assert!(
        responses
            .iter()
            .any(|b| b.contains("リマインダー #1") && b.contains("参加していないと届きません")),
        "{responses:?}"
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn claimed_fires_are_not_posted_after_completion_or_deletion() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .expect(0)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let limits = Limits::default();
    let completed = new("alice", past(5));
    let mut deleted = new("alice", past(5));
    deleted.source_event_id = Some("e-deleted".into());
    let mut channel = new("alice", past(5));
    channel.source_event_id = Some("e-channel".into());
    channel.kind = TargetKind::Channel;
    channel.target_user_id = None;
    channel.target_channel_id = Some("general".into());
    for r in [&completed, &deleted, &channel] {
        store.create(r, &limits).await.unwrap();
    }
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    // 同じバッチで取り出した後（前の投稿を待つ間）に、完了・削除された。
    let fires = store.claim_fires(10).await.unwrap();
    assert_eq!(fires.len(), 3);
    store.complete(completed.id).await.unwrap();
    store.delete(deleted.id).await.unwrap();
    sqlx::query(
        "UPDATE reminder_fires SET state = 'cancelled', finished_at = now() WHERE reminder_id = $1",
    )
    .bind(channel.id)
    .execute(store.pool())
    .await
    .unwrap();
    for fire in &fires {
        fire::post(&bot, &app, fire).await.unwrap();
    }
    assert_eq!(fire_state(&store, completed.id).await, "cancelled");
    assert_eq!(fire_state(&store, channel.id).await, "cancelled");
    server.verify().await;
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn shortcuts_keep_the_message_id_as_zoo_stored_it() {
    // Zoo は `Uuid::parse_str` が受け付ける表記（大文字・ハイフンなし・波括弧付き・`urn:uuid:`）を、
    // 受け取ったまま保存する。
    for (message, channel) in [
        (
            "0E2F6C2A9B7D4E5F8A1B2C3D4E5F6A7B",
            "AB1C2D3E-4F50-4612-8734-95A6B7C8D9E0",
        ),
        (
            "{550e8400-e29b-41d4-a716-446655440000}",
            "urn:uuid:6ba7b810-9dad-11d1-80b4-00c04fd430c8",
        ),
    ] {
        shortcut_keeps(message, channel).await;
    }
}

async fn shortcut_keeps(message: &str, channel: &str) {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    bot.handle(
        &app,
        &event(
            "shortcut.invoked",
            "alice",
            channel,
            json!({ "name": "remind_me", "message": {
                "id": message, "channel_id": channel, "user_id": "bob",
                "created_at": "2026-12-13T00:00:00Z", "link": "/channels/x"
            }}),
        ),
    )
    .await
    .unwrap();
    let requests = server.received_requests().await.unwrap();
    let link = format!("/channels/{channel}?message={message}");
    assert!(
        requests
            .iter()
            .any(|r| r.url.path() == "/api/apps/v1/messages"
                && String::from_utf8_lossy(&r.body).contains(&link)),
        "the choice message links to the original id {message}"
    );
    let choice: Value = requests
        .iter()
        .find(|r| r.url.path().ends_with("/components"))
        .map(|r| serde_json::from_slice(&r.body).unwrap())
        .unwrap();
    let choice = choice["components"][0]["components"][1]["custom_id"]
        .as_str()
        .unwrap()
        .to_owned();
    bot.handle(
        &app,
        &event(
            "action.invoked",
            "alice",
            "dm-alice",
            json!({ "action_id": choice, "message_id": "m1", "client_timezone": "Asia/Tokyo" }),
        ),
    )
    .await
    .unwrap();
    let list = store.list_active("alice", 10).await.unwrap();
    assert_eq!(list.len(), 1, "{message}");
    assert_eq!(list[0].content, format!("[このメッセージ]({link})"));
    assert_eq!(list[0].source_message_id.as_deref(), Some(message));
    assert_eq!(list[0].source_channel_id.as_deref(), Some(channel));
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn snoozes_say_which_time_zone_was_assumed() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let r = new("alice", future(3600));
    store.create(&r, &Limits::default()).await.unwrap();
    // タイムゾーンが届かない端末（設定も保存値も無い）: 既定で解釈したと添える。
    bot.handle(&app, &command("snooze 1 明日9時", "dm-alice", None))
        .await
        .unwrap();
    let text = posts(&server).await.last().unwrap()["content"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(text.contains("💤 #1"), "{text}");
    assert!(text.contains("Asia/Tokyo で解釈しました"), "{text}");
    // 「明日 9時」のボタンも同じ。
    bot.handle(
        &app,
        &event(
            "action.invoked",
            "alice",
            "dm-alice",
            json!({ "action_id": format!("rm:stm:{}", r.id), "message_id": "m9" }),
        ),
    )
    .await
    .unwrap();
    let status = server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|q| q.url.path() == "/api/apps/v1/messages/m9/components")
        .map(|q| String::from_utf8_lossy(&q.body).into_owned())
        .next_back()
        .unwrap();
    assert!(status.contains("💤"), "{status}");
    assert!(status.contains("Asia/Tokyo で解釈しました"), "{status}");
    // 一覧の時刻も、既定のタイムゾーンで出したと添える。
    bot.handle(&app, &command("list", "dm-alice", None))
        .await
        .unwrap();
    let text = posts(&server).await.last().unwrap()["content"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(text.contains("#1"), "{text}");
    assert!(text.contains("Asia/Tokyo で解釈しました"), "{text}");
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn redelivered_creations_do_not_revive_deleted_reminders() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let create = command("me 薬 毎日9時", "dm-alice", Some("Asia/Tokyo"));
    bot.handle(&app, &create).await.unwrap();
    assert_eq!(store.list_active("alice", 10).await.unwrap().len(), 1);
    bot.handle(&app, &command("delete 1", "dm-alice", Some("Asia/Tokyo")))
        .await
        .unwrap();
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    // 作成のイベントが再送された（返事の失敗などで ACK されなかった）。作り直さない。
    bot.handle(&app, &create).await.unwrap();
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    let mut again = new("alice", future(600));
    again.source_event_id = Some(create.id.clone());
    assert_eq!(
        store.create(&again, &Limits::default()).await.unwrap(),
        Created::Existing { number: 1 }
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn self_reminders_need_the_bot_dm() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/dms"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "forbidden" })))
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    // 自分宛ては、届け先の DM を開けないなら作らず、実行したチャンネルに理由を返す。
    bot.handle(
        &app,
        &command("me 資料を送る 30分後", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    let responses = ephemeral(&server).await;
    assert!(
        responses.iter().any(|b| b.contains("DM を開けない")),
        "{responses:?}"
    );
    // ショートカットも、ボタンの無い問いを出さずに理由を返す。
    let message = Uuid::new_v4().to_string();
    bot.handle(
        &app,
        &event(
            "shortcut.invoked",
            "alice",
            "general",
            json!({ "name": "remind_me", "response_path": "/api/app-responses/tok", "message": {
                "id": message, "channel_id": Uuid::new_v4().to_string(), "user_id": "bob",
                "created_at": "2026-12-13T00:00:00Z", "link": "/channels/x"
            }}),
        ),
    )
    .await
    .unwrap();
    let responses = ephemeral(&server).await;
    assert_eq!(responses.len(), 2, "{responses:?}");
    assert!(responses[1].contains("DM を開けない"), "{responses:?}");
}

async fn ephemeral(server: &MockServer) -> Vec<String> {
    server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.url.path().starts_with("/api/app-responses/"))
        .map(|r| String::from_utf8_lossy(&r.body).into_owned())
        .collect()
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn creation_records_outlive_zoo_manual_redelivery() {
    let store = store().await;
    let limits = Limits::default();
    let r = new("alice", future(600));
    store.create(&r, &limits).await.unwrap();
    store.delete(r.id).await.unwrap();
    // 作成から 30 日（Zoo が未 ACK の配信を残す期間。管理者はその間、手動で再送できる）。
    sqlx::query("UPDATE reminder_creations SET created_at = now() - interval '30 days'")
        .execute(store.pool())
        .await
        .unwrap();
    store.purge_expired(100).await.unwrap();
    let mut again = new("alice", future(600));
    again.source_event_id = r.source_event_id.clone();
    assert_eq!(
        store.create(&again, &limits).await.unwrap(),
        Created::Existing { number: 1 }
    );
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    // 手動の再送の有効期間も過ぎたら消す。
    sqlx::query("UPDATE reminder_creations SET created_at = now() - interval '32 days'")
        .execute(store.pool())
        .await
        .unwrap();
    store.purge_expired(100).await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM reminder_creations")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn redelivered_operations_do_not_undo_later_ones() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let r = new("alice", future(3600));
    store.create(&r, &Limits::default()).await.unwrap();
    let state = || {
        let store = store.clone();
        async move {
            let row = store.get(r.id).await.unwrap().unwrap();
            (row.active, row.snoozed_until.is_some())
        }
    };
    // 完了の後にスヌーズで戻した。完了のイベントの再送（返事の失敗で ACK されなかった）は、戻したものを
    // 完了にし直さない。
    let done = command("done 1", "dm-alice", Some("Asia/Tokyo"));
    bot.handle(&app, &done).await.unwrap();
    assert_eq!(state().await, (false, false));
    bot.handle(
        &app,
        &command("snooze 1 1時間後", "dm-alice", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    assert_eq!(state().await, (true, true));
    bot.handle(&app, &done).await.unwrap();
    assert_eq!(state().await, (true, true));
    // 再送には、前と同じ返事を送り直す。
    let replies: Vec<String> = posts(&server)
        .await
        .iter()
        .map(|p| p["content"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(replies.last().unwrap(), "✅ #1 を完了にしました。");

    // ボタンも同じ。
    let pressed = event(
        "action.invoked",
        "alice",
        "dm-alice",
        json!({ "action_id": format!("rm:done:{}", r.id), "message_id": "m1" }),
    );
    bot.handle(&app, &pressed).await.unwrap();
    assert_eq!(state().await, (false, false));
    bot.handle(
        &app,
        &command("snooze 1 2時間後", "dm-alice", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    bot.handle(&app, &pressed).await.unwrap();
    assert_eq!(state().await, (true, true));

    // タイムゾーンの設定も、後の設定を古い設定の再送で戻さない。
    let tokyo = command("tz Asia/Tokyo", "dm-alice", None);
    bot.handle(&app, &tokyo).await.unwrap();
    bot.handle(&app, &command("tz America/New_York", "dm-alice", None))
        .await
        .unwrap();
    bot.handle(&app, &tokyo).await.unwrap();
    assert_eq!(
        store.user("alice").await.unwrap().time_zone.as_deref(),
        Some("America/New_York")
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn shortcut_choices_check_the_bot_dm_when_chosen() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let message = Uuid::new_v4().to_string();
    let channel = Uuid::new_v4().to_string();
    bot.handle(
        &app,
        &event(
            "shortcut.invoked",
            "alice",
            &channel,
            json!({ "name": "remind_me", "message": {
                "id": message, "channel_id": channel, "user_id": "bob",
                "created_at": "2026-12-13T00:00:00Z", "link": "/channels/x"
            }}),
        ),
    )
    .await
    .unwrap();
    let components: Value = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .find(|r| r.url.path().ends_with("/components"))
        .map(|r| serde_json::from_slice(&r.body).unwrap())
        .unwrap();
    let choice = components["components"][0]["components"][0]["custom_id"]
        .as_str()
        .unwrap()
        .to_owned();
    // 選択肢を出した後に、Bot DM を開けなくなった。
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/dms"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "forbidden" })))
        .with_priority(1)
        .mount(&server)
        .await;
    bot.handle(
        &app,
        &event(
            "action.invoked",
            "alice",
            "dm-alice",
            json!({ "action_id": choice, "message_id": "m-choice", "client_timezone": "Asia/Tokyo" }),
        ),
    )
    .await
    .unwrap();
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    let status = server
        .received_requests()
        .await
        .unwrap()
        .into_iter()
        .filter(|q| q.url.path() == "/api/apps/v1/messages/m-choice/components")
        .map(|q| String::from_utf8_lossy(&q.body).into_owned())
        .next_back()
        .unwrap();
    assert!(status.contains("DM を開けない"), "{status}");
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn failure_notices_reopen_a_stale_bot_dm() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "general" })))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "error": "restricted", "code": "POSTING_RESTRICTED"
        })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "dm-old" })))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "error": "gone" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    store.set_dm_channel("alice", "dm-old").await.unwrap();
    let mut r = new("alice", past(5));
    r.kind = TargetKind::Channel;
    r.target_user_id = None;
    r.target_channel_id = Some("general".into());
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    send_notices(&bot, &app).await;
    assert_eq!(fire_state(&store, r.id).await, "failed");
    // 古い DM（404）ではなく、開き直した DM に知らせる。
    let notices: Vec<Value> = posts(&server)
        .await
        .into_iter()
        .filter(|p| p["channel_id"] == "dm-alice")
        .collect();
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(
        notices[0]["content"]
            .as_str()
            .unwrap()
            .contains("止めました"),
        "{notices:?}"
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn operations_record_their_event_in_the_same_transaction() {
    let store = store().await;
    let limits = Limits::default();
    let r = new("alice", future(3600));
    store.create(&r, &limits).await.unwrap();
    // 同じイベントの 2 回目（返事の記録より前に届いた並行の再送も含む）は、状態を変えない。
    let done = store.for_event("e-done");
    assert!(done.complete(r.id).await.unwrap());
    store.snooze(r.id, future(600), &limits).await.unwrap();
    assert!(!done.complete(r.id).await.unwrap());
    assert!(store.get(r.id).await.unwrap().unwrap().active);
    let unblock = store.for_event("e-unblock");
    assert!(store.block("bob", "alice", &limits).await.unwrap());
    assert!(unblock.unblock("bob", "alice").await.unwrap());
    assert!(store.block("bob", "alice", &limits).await.unwrap());
    assert!(!unblock.unblock("bob", "alice").await.unwrap());
    let blocked: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM reminder_blocks WHERE user_id = 'bob' AND blocked_user_id = 'alice')",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert!(blocked);
}

/// 返事の記録（`reply` を入れる書き込み）だけを失敗させる。状態の更新の後、返事を記録する前に止まった場面。
async fn fail_recording_replies(store: &ReminderStore, on: bool) {
    let sql = if on {
        "CREATE OR REPLACE FUNCTION fail_reply() RETURNS trigger LANGUAGE plpgsql AS \
         $$ BEGIN IF NEW.reply IS NOT NULL THEN RAISE EXCEPTION 'stopped'; END IF; RETURN NEW; END $$; \
         CREATE TRIGGER fail_reply BEFORE INSERT OR UPDATE ON reminder_operations \
         FOR EACH ROW EXECUTE FUNCTION fail_reply()"
    } else {
        "DROP TRIGGER fail_reply ON reminder_operations"
    };
    sqlx::raw_sql(sql).execute(store.pool()).await.unwrap();
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn snooze_and_block_buttons_record_their_event_with_the_update() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let limits = Limits::default();
    let press = |action: String| {
        event(
            "action.invoked",
            "alice",
            "dm-alice",
            json!({ "action_id": action, "message_id": "m1" }),
        )
    };

    // スヌーズのボタン: 戻した後、返事を記録する前に止まった。その後に完了にしたものを、ボタンの再送で戻さない。
    let r = new("alice", future(3600));
    store.create(&r, &limits).await.unwrap();
    store.complete(r.id).await.unwrap();
    let snooze = press(format!("rm:s20:{}", r.id));
    fail_recording_replies(&store, true).await;
    assert!(bot.handle(&app, &snooze).await.is_err());
    fail_recording_replies(&store, false).await;
    assert!(store.get(r.id).await.unwrap().unwrap().active);
    bot.handle(&app, &command("done 1", "dm-alice", Some("Asia/Tokyo")))
        .await
        .unwrap();
    bot.handle(&app, &snooze).await.unwrap();
    assert!(!store.get(r.id).await.unwrap().unwrap().active);

    // ブロックのボタン: 止めた後に戻したものを、ボタンの再送で止め直さない。
    let to_alice = NewReminder {
        creator_id: "bob".into(),
        kind: TargetKind::User,
        target_user_id: Some("alice".into()),
        ..new("bob", future(3600))
    };
    store.create(&to_alice, &limits).await.unwrap();
    let block = press(format!("rm:block:{}", to_alice.id));
    fail_recording_replies(&store, true).await;
    assert!(bot.handle(&app, &block).await.is_err());
    fail_recording_replies(&store, false).await;
    let blocked = || {
        let store = store.clone();
        async move {
            sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM reminder_blocks WHERE user_id = 'alice' AND blocked_user_id = 'bob')",
            )
            .fetch_one(store.pool())
            .await
            .unwrap()
        }
    };
    assert!(blocked().await);
    store.unblock("alice", "bob").await.unwrap();
    bot.handle(&app, &block).await.unwrap();
    assert!(!blocked().await);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn redeliveries_are_answered_before_rate_limits_and_grant_refetches() {
    let store = store().await;
    let server = mock_zoo().await;
    // 投稿許可は最初の配信でだけ取れる（15 分を過ぎた再送ではイベントから許可を取れない）。
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "g-1", "channel_id": "general", "granted_by": "alice"
        })))
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(
            ResponseTemplate::new(403)
                .set_body_json(json!({ "error": "expired", "code": "EVENT_EXPIRED" })),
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
    let last_reply = || {
        let server = &server;
        async move {
            posts(server).await.last().unwrap()["content"]
                .as_str()
                .unwrap()
                .to_owned()
        }
    };
    let components = || {
        let server = &server;
        async move {
            server
                .received_requests()
                .await
                .unwrap()
                .into_iter()
                .filter(|r| r.url.path().ends_with("/components"))
                .map(|r| String::from_utf8_lossy(&r.body).into_owned())
                .collect::<Vec<_>>()
        }
    };

    // 未参加のチャンネル宛てを作った。返事を記録する前に止まった（記録が無い）。
    let here = command("here 水やり 毎日9時", "general", Some("Asia/Tokyo"));
    fail_recording_replies(&store, true).await;
    assert!(bot.handle(&app, &here).await.is_err());
    fail_recording_replies(&store, false).await;
    assert_eq!(store.list_active("alice", 10).await.unwrap().len(), 1);
    // 削除とボタンの完了は、結果まで記録された。
    let r = new("alice", future(3600));
    store.create(&r, &Limits::default()).await.unwrap();
    let delete = command("delete 2", "dm-alice", Some("Asia/Tokyo"));
    bot.handle(&app, &delete).await.unwrap();
    let deleted = last_reply().await;
    assert_eq!(deleted, "🗑️ #2 を削除しました。");
    let r3 = new("alice", future(3600));
    store.create(&r3, &Limits::default()).await.unwrap();
    let done = event(
        "action.invoked",
        "alice",
        "dm-alice",
        json!({ "action_id": format!("rm:done:{}", r3.id), "message_id": "m1" }),
    );
    bot.handle(&app, &done).await.unwrap();
    // 1 分の操作の上限まで使い切る。
    for _ in 0..7 {
        bot.handle(&app, &command("list", "dm-alice", Some("Asia/Tokyo")))
            .await
            .unwrap();
    }
    bot.handle(&app, &command("list", "dm-alice", Some("Asia/Tokyo")))
        .await
        .unwrap();
    assert!(last_reply().await.contains("1 分ほど待って"));

    // 再送は上限に数えず、済んだ結果を答える。
    bot.handle(&app, &delete).await.unwrap();
    assert_eq!(last_reply().await, deleted);
    let before = components().await.len();
    bot.handle(&app, &done).await.unwrap();
    let after = components().await;
    assert_eq!(after.len(), before + 1);
    assert!(after.last().unwrap().contains("完了にしました"));
    // 作成の再送は、許可を取り直さずに作成済みと答え、作り直さない。
    bot.handle(&app, &here).await.unwrap();
    let reply = ephemeral(&server).await.pop().unwrap();
    assert!(reply.contains("#1 は作成済み"), "{reply}");
    assert_eq!(store.list_active("alice", 10).await.unwrap().len(), 1);
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn recorded_creation_replies_do_not_keep_the_content() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let create = command("me 秘密の本文 1時間後", "dm-alice", Some("Asia/Tokyo"));
    bot.handle(&app, &create).await.unwrap();
    let first = posts(&server).await.last().unwrap()["content"]
        .as_str()
        .unwrap()
        .to_owned();
    // 最初の確認には本文を出す。
    assert!(first.contains("秘密の本文"), "{first}");
    // 削除した後も残る操作の記録には、本文を残さない。
    bot.handle(&app, &command("delete 1", "dm-alice", Some("Asia/Tokyo")))
        .await
        .unwrap();
    let recorded: Vec<String> =
        sqlx::query_scalar("SELECT reply FROM reminder_operations WHERE reply IS NOT NULL")
            .fetch_all(store.pool())
            .await
            .unwrap();
    assert_eq!(recorded.len(), 2);
    assert!(recorded.iter().all(|r| !r.contains("秘密")), "{recorded:?}");
    // 再送には、番号だけで作成済みと答える。
    bot.handle(&app, &create).await.unwrap();
    let replay = posts(&server).await.last().unwrap()["content"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(replay.contains("#1 は作成済み"), "{replay}");
}

/// 保存した DM が 404 で、開き直した DM への投稿に成功した後、ACK が届かずに同じイベントが再送された。
/// 再送は最初から開き直した DM を選ぶので、同じ宛先に同じ ID で送る（Zoo が 409・同じ内容で二重を見分ける）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn replies_after_reopening_the_bot_dm_keep_their_id_on_redelivery() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "dm-old" })))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "error": "gone" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    store.set_dm_channel("alice", "dm-old").await.unwrap();
    let r = new("alice", future(3600));
    store.create(&r, &Limits::default()).await.unwrap();
    let ids = || {
        let server = &server;
        async move {
            posts(server)
                .await
                .into_iter()
                .filter(|p| p["channel_id"] == "dm-alice")
                .map(|p| p["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        }
    };
    // コマンド（一覧）と、状態を変える操作（完了）の返事。
    for event in [
        command("list", "general", Some("Asia/Tokyo")),
        command("done 1", "general", Some("Asia/Tokyo")),
    ] {
        store.set_dm_channel("alice", "dm-old").await.unwrap();
        let before = ids().await.len();
        bot.handle(&app, &event).await.unwrap();
        bot.handle(&app, &event).await.unwrap();
        let ids = ids().await;
        assert_eq!(ids.len(), before + 2, "{ids:?}");
        assert_eq!(ids[before], ids[before + 1], "{ids:?}");
    }
}

/// 失敗の通知を開き直した DM に送った後、発火を `failed` にする前に止まって試し直しても、同じ ID で送る。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn failure_notices_after_reopening_the_bot_dm_keep_their_id() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "general" })))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "error": "restricted", "code": "POSTING_RESTRICTED"
        })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "dm-old" })))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "error": "gone" })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    store.set_dm_channel("alice", "dm-old").await.unwrap();
    let mut r = new("alice", past(5));
    r.kind = TargetKind::Channel;
    r.target_user_id = None;
    r.target_channel_id = Some("general".into());
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    send_notices(&bot, &app).await;
    // 発火を `failed` にする前に止まったことにして、同じ発火をもう一度試す（保存した DM は開き直したもの）。
    sqlx::raw_sql(
        "UPDATE reminder_fires SET state = 'pending', finished_at = NULL, last_error = NULL",
    )
    .execute(store.pool())
    .await
    .unwrap();
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    send_notices(&bot, &app).await;
    let notices: Vec<String> = posts(&server)
        .await
        .into_iter()
        .filter(|p| p["channel_id"] == "dm-alice")
        .map(|p| p["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(notices.len(), 2, "{notices:?}");
    assert_eq!(notices[0], notices[1]);
}

/// チャンネル宛ての投稿が断られた発火のモック（チャンネルは 403、`dm_failures` 回だけ DM への投稿が 503）。
async fn refusing_channel(dm_failures: u64) -> MockServer {
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "general" })))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "error": "restricted", "code": "POSTING_RESTRICTED"
        })))
        .mount(&server)
        .await;
    if dm_failures > 0 {
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .and(body_partial_json(json!({ "channel_id": "dm-alice" })))
            .respond_with(
                ResponseTemplate::new(503).set_body_json(json!({ "error": "unavailable" })),
            )
            .up_to_n_times(dm_failures)
            .with_priority(1)
            .mount(&server)
            .await;
    }
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    server
}

/// 毎日のチャンネル宛て（止めないと次の回も発火する）の、期限の来た発火を取り出す。
async fn failing_channel_fire(store: &ReminderStore) -> (Uuid, zoobot::reminders::store::Fire) {
    let tz = jiff::tz::TimeZone::get("Asia/Tokyo").unwrap();
    let parsed = zoobot::schedule::parse("水やり 毎日 9時", past(3 * 86400), &tz).unwrap();
    let zoobot::schedule::Schedule::Repeat(rec) = &parsed.schedule else {
        panic!()
    };
    let mut r = new("alice", rec.first.timestamp());
    r.rule = Some(StoredRule::from_recurrence(rec));
    r.kind = TargetKind::Channel;
    r.target_user_id = None;
    r.target_channel_id = Some("general".into());
    store.create(&r, &Limits::default()).await.unwrap();
    let now = Timestamp::now();
    store
        .confirm_due(now, 10, |row, at| fire::confirm(row, at, now))
        .await
        .unwrap();
    assert!(store.get(r.id).await.unwrap().unwrap().active);
    let mut fires = store.claim_fires(10).await.unwrap();
    (r.id, fires.remove(0))
}

async fn unsent_notices(store: &ReminderStore) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM reminder_notices")
        .fetch_one(store.pool())
        .await
        .unwrap()
}

/// リマインダーのループを、未送信の通知が無くなるまで動かす（`hurry` なら、再試行の待ちを縮めて起こす）。
async fn run_until_notices_are_sent(bot: &Arc<Reminders>, app: &ZooApp, store: &ReminderStore) {
    let stop = zoo_app_sdk::CancellationToken::new();
    let task = tokio::spawn(fire::run(
        bot.clone(),
        app.clone(),
        stop.clone(),
        connected(),
    ));
    for _ in 0..100 {
        if unsent_notices(store).await == 0 {
            break;
        }
        // 再試行の待ち（30 秒）を縮めて起こす（時間が経ったことにする）。
        sqlx::query("UPDATE reminder_notices SET next_attempt_at = now() WHERE attempts > 0")
            .execute(store.pool())
            .await
            .unwrap();
        bot.notice_wake().notify_one();
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    stop.cancel();
    task.await.unwrap();
}

/// 失敗の通知が一時的な障害で送れなくても、通知のループが同じ ID で送り直す（元の発火は投稿し直さない）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn failure_notices_are_retried_after_a_transient_error() {
    let store = store().await;
    let server = refusing_channel(1).await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let (id, fire) = failing_channel_fire(&store).await;
    fire::post(&bot, &app, &fire).await.unwrap();
    // 発火は failed、リマインダーは止まり、通知は未送信のまま残る。
    assert_eq!(fire_state(&store, id).await, "failed");
    assert!(!store.get(id).await.unwrap().unwrap().active);
    assert_eq!(unsent_notices(&store).await, 1);
    run_until_notices_are_sent(&bot, &app, &store).await;
    assert_eq!(unsent_notices(&store).await, 0);
    let posts = posts(&server).await;
    let notices: Vec<&Value> = posts
        .iter()
        .filter(|p| p["channel_id"] == "dm-alice")
        .collect();
    assert_eq!(notices.len(), 2, "{notices:?}");
    assert_eq!(notices[0]["id"], notices[1]["id"]);
    assert!(
        notices[1]["content"]
            .as_str()
            .unwrap()
            .contains("止めました")
    );
    assert_eq!(
        posts
            .iter()
            .filter(|p| p["channel_id"] == "general")
            .count(),
        1
    );
}

/// 発火を failed にした後、通知を送る前に止まった（再起動）。起動した通知のループが通知だけを送る。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn failure_notices_are_sent_after_a_restart() {
    let store = store().await;
    let server = refusing_channel(0).await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let (id, fire) = failing_channel_fire(&store).await;
    // 止まる前のプロセス: 投稿が 403 で、あきらめたところまで確定した（通知はまだ送っていない）。
    assert!(
        store
            .fire_failed(
                &fire,
                "403 POSTING_RESTRICTED",
                None,
                Some("⚠️ リマインダー #1: 止めました"),
                false,
                false
            )
            .await
            .unwrap()
    );
    assert!(!store.get(id).await.unwrap().unwrap().active);
    // 再起動したプロセス。
    let bot = reminders(store.clone());
    run_until_notices_are_sent(&bot, &app, &store).await;
    assert_eq!(unsent_notices(&store).await, 0);
    let posts = posts(&server).await;
    assert_eq!(posts.len(), 1, "{posts:?}");
    assert_eq!(posts[0]["channel_id"], "dm-alice");
    assert_eq!(posts[0]["content"], "⚠️ リマインダー #1: 止めました");
}

/// 未送信の通知を 3 件、試行 9 回目まで失敗した状態で残す。
async fn three_unsent_notices(store: &ReminderStore) {
    for _ in 0..3 {
        let (_, fire) = failing_channel_fire(store).await;
        assert!(
            store
                .fire_failed(
                    &fire,
                    "403",
                    None,
                    Some("⚠️ リマインダー: 止めました"),
                    false,
                    false
                )
                .await
                .unwrap()
        );
    }
    sqlx::query("UPDATE reminder_notices SET attempts = 9")
        .execute(store.pool())
        .await
        .unwrap();
}

async fn notice_attempts(store: &ReminderStore) -> Vec<i32> {
    sqlx::query_scalar("SELECT attempts FROM reminder_notices ORDER BY id")
        .fetch_all(store.pool())
        .await
        .unwrap()
}

/// 1 件目の通知を送っている間に切断・停止されたら、残りは送らず、送っていた 1 件の一時的な失敗も数えない
/// （10 回目の試行が切断による失敗で終わっても、通知を消さない）。リースが切れた後に取り直す。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn notices_stop_when_disconnected_or_stopped_mid_batch() {
    // 送っていた 1 件が一時的な失敗（503）で終わる場合と、送れた（200）場合。
    for (status, stopping) in [(503, false), (503, true), (200, false), (200, true)] {
        let store = store().await;
        let server = mock_zoo().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .respond_with(move |request: &Request| {
                let response = if status == 200 {
                    echo(request)
                } else {
                    ResponseTemplate::new(503).set_body_json(json!({ "error": "unavailable" }))
                };
                response.set_delay(Duration::from_millis(400))
            })
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        let bot = reminders(store.clone());
        three_unsent_notices(&store).await;
        let stop = zoo_app_sdk::CancellationToken::new();
        let (tx, rx) = tokio::sync::watch::channel(true);
        let sending = {
            let (bot, app, stop, rx) = (bot.clone(), app.clone(), stop.clone(), rx.clone());
            tokio::spawn(async move { fire::send_notices(&bot, &app, &stop, &rx).await })
        };
        // 1 件目が Zoo に届いてから（応答を待つ間に）止める（時間で待つと、遅い環境では送る前に止まる）。
        let started = std::time::Instant::now();
        while posts(&server).await.is_empty() {
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "no notice was sent"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        if stopping {
            stop.cancel();
        } else {
            tx.send(false).unwrap();
        }
        sending.await.unwrap().unwrap();
        assert_eq!(
            posts(&server).await.len(),
            1,
            "{status} stopping={stopping}"
        );
        // 503: 送っていた 1 件も数えない。200: 送れた 1 件だけ消え、残りは数えずに残る。
        let left: &[i32] = if status == 503 { &[9, 9, 9] } else { &[9, 9] };
        assert_eq!(
            notice_attempts(&store).await,
            left,
            "{status} stopping={stopping}"
        );
        // 切断・停止の間は取り出さない（リースが切れても、リースを付け直さない）。
        sqlx::query("UPDATE reminder_notices SET next_attempt_at = now()")
            .execute(store.pool())
            .await
            .unwrap();
        fire::send_notices(&bot, &app, &stop, &rx).await.unwrap();
        assert_eq!(
            posts(&server).await.len(),
            1,
            "{status} stopping={stopping}"
        );
        let leased: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM reminder_notices WHERE next_attempt_at > now()",
        )
        .fetch_one(store.pool())
        .await
        .unwrap();
        assert_eq!(leased, 0, "{status} stopping={stopping}");
    }
}

/// チャンネルへの投稿の応答を待つ間に停止された。一時的な失敗なら数えず、403 なら発火をあきらめて
/// 通知を残すが、停止の後には送らない（通知は試行 0 回のまま残る）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn fires_interrupted_by_a_stop_do_not_count_or_send_notices() {
    for status in [503, 403] {
        let store = store().await;
        let server = mock_zoo().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .and(body_partial_json(json!({ "channel_id": "general" })))
            .respond_with(
                ResponseTemplate::new(status)
                    .set_body_json(json!({ "error": "x", "code": "POSTING_RESTRICTED" }))
                    .set_delay(Duration::from_millis(400)),
            )
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .respond_with(echo)
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        let bot = reminders(store.clone());
        let (id, _) = failing_channel_fire(&store).await;
        // 取り出した発火のリースを外し、ループに取らせる。
        sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
            .execute(store.pool())
            .await
            .unwrap();
        let stop = zoo_app_sdk::CancellationToken::new();
        let task = tokio::spawn(fire::run(
            bot.clone(),
            app.clone(),
            stop.clone(),
            connected(),
        ));
        // 投稿が Zoo に届いてから（応答を待つ間に）止める。時間で待つと、ループの起動が遅い環境では投稿の前に
        // 止めてしまう（発火は取られずに `pending` のまま）。
        let started = std::time::Instant::now();
        while !posts(&server)
            .await
            .iter()
            .any(|p| p["channel_id"] == "general")
        {
            assert!(
                started.elapsed() < Duration::from_secs(10),
                "the fire was not posted"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        stop.cancel();
        task.await.unwrap();
        let attempts: i32 = sqlx::query_scalar("SELECT attempts FROM reminder_fires")
            .fetch_one(store.pool())
            .await
            .unwrap();
        let dms = posts(&server)
            .await
            .into_iter()
            .filter(|p| p["channel_id"] == "dm-alice")
            .count();
        assert_eq!(dms, 0, "status={status}");
        if status == 503 {
            assert_eq!(attempts, 0);
            assert_eq!(fire_state(&store, id).await, "pending");
        } else {
            assert_eq!(fire_state(&store, id).await, "failed");
            assert_eq!(notice_attempts(&store).await, [0]);
        }
    }
}

async fn state(store: &ReminderStore, id: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT state FROM reminder_fires WHERE reminder_id = $1")
        .bind(id)
        .fetch_optional(store.pool())
        .await
        .unwrap()
}

/// 保守・期限の確定を待つ間に切断されたら、発火にリースを付けない。再接続したらすぐに投稿する（リースの
/// 2 分を待たない）。`reminders` の表を別の接続でロックして、保守（削除）・確定を待たせる。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn disconnects_while_waiting_do_not_lease_fires() {
    for waiting_in_maintenance in [true, false] {
        let store = store().await;
        let server = mock_zoo().await;
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .respond_with(echo)
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        let bot = reminders(store.clone());
        let lock = || async {
            let mut tx = store.pool().begin().await.unwrap();
            sqlx::query("LOCK TABLE reminders IN ACCESS EXCLUSIVE MODE")
                .execute(&mut *tx)
                .await
                .unwrap();
            tx
        };
        let (tx, rx) = tokio::sync::watch::channel(true);
        let stop = zoo_app_sdk::CancellationToken::new();
        let r;
        let task;
        let held;
        if waiting_in_maintenance {
            // 期限の来たものがある状態で、最初の保守（削除）をロックで待たせる。
            r = new("alice", past(5));
            store.create(&r, &Limits::default()).await.unwrap();
            held = lock().await;
            task = tokio::spawn(fire::run(bot.clone(), app.clone(), stop.clone(), rx));
            tokio::time::sleep(Duration::from_millis(300)).await;
        } else {
            // 保守を終えて期限まで眠っている間にロックし、期限の確定を待たせる。
            r = new("alice", future(2));
            store.create(&r, &Limits::default()).await.unwrap();
            task = tokio::spawn(fire::run(bot.clone(), app.clone(), stop.clone(), rx));
            tokio::time::sleep(Duration::from_millis(500)).await;
            held = lock().await;
            tokio::time::sleep(Duration::from_millis(2500)).await;
        }
        tx.send(false).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        held.rollback().await.unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        let leased: i64 =
            sqlx::query_scalar("SELECT count(*) FROM reminder_fires WHERE next_attempt_at > now()")
                .fetch_one(store.pool())
                .await
                .unwrap();
        assert_eq!(leased, 0, "maintenance={waiting_in_maintenance}");
        assert!(posts(&server).await.is_empty());
        if waiting_in_maintenance {
            // 保守は別のタスクなので、ロックの間に始めていた確定は、ロックが外れると進むことがある（DB の中だけ）。
            // 切断中なので、確定してもリースは付けず、投稿もしない（上の `leased`・`posts`）。
            assert_ne!(state(&store, r.id).await.as_deref(), Some("posted"));
        }
        // 再接続したら、すぐに投稿する。
        tx.send(true).unwrap();
        for _ in 0..50 {
            if state(&store, r.id).await.as_deref() == Some("posted") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert_eq!(
            state(&store, r.id).await.as_deref(),
            Some("posted"),
            "maintenance={waiting_in_maintenance}"
        );
        stop.cancel();
        task.await.unwrap();
    }
}

/// ボタンの結果を記録した後、元の投稿が消されていた（部品の更新が 403）: ログに残して ACK する（再送で
/// 同じ拒否を繰り返さない）。一時的な失敗（503）は ACK せず、再送で記録済みの結果を出し直す。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn results_are_acked_when_the_pressed_message_is_gone() {
    for status in [403u16, 503] {
        let store = store().await;
        let server = mock_zoo().await;
        Mock::given(method("POST"))
            .and(path_regex(r"^/api/apps/v1/messages/[^/]+/components$"))
            .respond_with(ResponseTemplate::new(status).set_body_json(json!({ "error": "x" })))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .respond_with(echo)
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        let bot = reminders(store.clone());
        let r = new("alice", future(3600));
        store.create(&r, &Limits::default()).await.unwrap();
        let pressed = event(
            "action.invoked",
            "alice",
            "dm-alice",
            json!({ "action_id": format!("rm:s20:{}", r.id), "message_id": "m1" }),
        );
        let first = bot.handle(&app, &pressed).await;
        let snoozed = store.get(r.id).await.unwrap().unwrap().snoozed_until;
        assert!(snoozed.is_some());
        let components = || {
            let server = &server;
            async move {
                server
                    .received_requests()
                    .await
                    .unwrap()
                    .iter()
                    .filter(|r| r.url.path().ends_with("/components"))
                    .count()
            }
        };
        if status == 403 {
            // 結果は記録済みなので ACK する（エラーにしない）。
            first.unwrap();
            assert_eq!(components().await, 1);
        } else {
            // ACK しない。再送で、記録済みの結果を出し直す（スヌーズし直さない）。
            assert!(first.is_err());
            bot.handle(&app, &pressed).await.unwrap();
            assert_eq!(components().await, 2);
            assert_eq!(
                store.get(r.id).await.unwrap().unwrap().snoozed_until,
                snoozed
            );
        }
    }
}

/// 発火を投稿した後、ボタンを付ける前に投稿が消された（部品の更新が 403）: 投稿できたことにする（届いた
/// 発火を「投稿できなかった」と知らせない）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn fires_whose_message_is_gone_before_the_buttons_count_as_posted() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path_regex(r"^/api/apps/v1/messages/[^/]+/components$"))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({ "error": "deleted" })))
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let r = new("alice", past(5));
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    send_notices(&bot, &app).await;
    assert_eq!(fire_state(&store, r.id).await, "posted");
    assert_eq!(posts(&server).await.len(), 1);
    assert_eq!(unsent_notices(&store).await, 0);
}

/// メンバー宛ての本文は届いたが、ボタンを一時的な失敗（503）で付けられなかった。本文の投稿の失敗として
/// 扱わない: 本文を投稿できたことを発火の行に残し、次の試行は本文を投稿し直さずにボタンだけを付ける
/// （本文の投稿し直しが失敗しても、発火をあきらめない）。上限ならボタン無しで投稿できたことにする。
/// どれも作成者に「届けられませんでした」と知らせない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn button_failures_after_the_post_are_not_post_failures() {
    // 試行済みの回数: 0（1 回目で本文が届く）、8（9 回目で届き、10 回目はボタンだけ）、9（10 回目で届く）。
    for tried in [0, 8, 9] {
        let store = store().await;
        let server = mock_zoo().await;
        Mock::given(method("POST"))
            .and(path_regex(r"^/api/apps/v1/messages/[^/]+/components$"))
            .respond_with(ResponseTemplate::new(503).set_body_json(json!({ "error": "x" })))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&server)
            .await;
        // 本文の投稿は 1 回目だけ成功し、その後は 503（投稿し直したら失敗する）。
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .respond_with(echo)
            .up_to_n_times(1)
            .with_priority(2)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .respond_with(ResponseTemplate::new(503).set_body_json(json!({ "error": "x" })))
            .with_priority(3)
            .mount(&server)
            .await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        let bot = reminders(store.clone());
        let r = to_bob(past(5));
        store.create(&r, &Limits::default()).await.unwrap();
        store
            .confirm_due(Timestamp::now(), 10, plain_confirm)
            .await
            .unwrap();
        sqlx::query("UPDATE reminder_fires SET attempts = $1")
            .bind(tried)
            .execute(store.pool())
            .await
            .unwrap();
        let fires = store.claim_fires(10).await.unwrap();
        fire::post(&bot, &app, &fires[0]).await.unwrap();
        send_notices(&bot, &app).await;
        assert_eq!(unsent_notices(&store).await, 0, "tried={tried}");
        if tried == 9 {
            assert_eq!(fire_state(&store, r.id).await, "posted");
        } else {
            assert_eq!(fire_state(&store, r.id).await, "pending", "tried={tried}");
            // 次の試行: 本文は投稿し直さず（し直すと 503）、ボタンだけを付ける。
            sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
                .execute(store.pool())
                .await
                .unwrap();
            let fires = store.claim_fires(10).await.unwrap();
            assert_eq!(fires[0].attempts, tried + 1);
            assert!(fires[0].body_posted);
            fire::post(&bot, &app, &fires[0]).await.unwrap();
            send_notices(&bot, &app).await;
            assert_eq!(fire_state(&store, r.id).await, "posted", "tried={tried}");
            assert_eq!(unsent_notices(&store).await, 0, "tried={tried}");
        }
        // 本文の投稿は 1 回だけ（投稿し直していない）、ボタンは届くまで付け直した。
        assert_eq!(posts(&server).await.len(), 1, "tried={tried}");
        let components = server
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path().ends_with("/components"))
            .count();
        assert_eq!(components, if tried == 9 { 1 } else { 2 }, "tried={tried}");
    }
}

/// 本文の投稿の記録（`fire_body_posted`）を、最初の 1 回だけ失敗させる（シーケンスは失敗でも戻らない）。
/// 試行の回数を変える更新（再試行の予約）は失敗させない。
async fn fail_first_body_record(store: &ReminderStore) {
    for statement in [
        "CREATE SEQUENCE fail_body_record",
        "CREATE FUNCTION fail_body_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         IF OLD.body_posted_at IS NULL AND NEW.body_posted_at IS NOT NULL AND NEW.attempts = OLD.attempts \
            AND nextval('fail_body_record') = 1 THEN RAISE EXCEPTION 'body record failed'; END IF; \
         RETURN NEW; END $$",
        "CREATE TRIGGER fail_body_record BEFORE UPDATE ON reminder_fires \
         FOR EACH ROW EXECUTE FUNCTION fail_body_record()",
    ] {
        sqlx::query(statement).execute(store.pool()).await.unwrap();
    }
}

/// 本文を 1 回だけ受け付け、その後の本文の投稿は 503 にするモック（ボタンは成功する）。
async fn zoo_accepting_one_body() -> MockServer {
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .up_to_n_times(1)
        .with_priority(2)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({ "error": "x" })))
        .with_priority(3)
        .mount(&server)
        .await;
    server
}

async fn body_posted_at_is_set(store: &ReminderStore) -> bool {
    sqlx::query_scalar("SELECT body_posted_at IS NOT NULL FROM reminder_fires")
        .fetch_one(store.pool())
        .await
        .unwrap()
}

/// 本文は届いたが、その直後の本文の投稿の記録だけが一時的な DB の失敗になった発火。再試行の予約と同じ更新で
/// 本文の投稿を記録するので、次の試行（9 回目に届いたなら 10 回目）は本文を投稿し直さず（し直すと 503）、
/// ボタンだけを付けて投稿できたことにする。作成者に「届けられませんでした」と知らせない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn body_records_lost_to_a_db_error_are_kept_by_the_retry() {
    for tried in [0, 8] {
        let store = store().await;
        fail_first_body_record(&store).await;
        let server = zoo_accepting_one_body().await;
        let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
        let bot = reminders(store.clone());
        let r = to_bob(past(5));
        store.create(&r, &Limits::default()).await.unwrap();
        store
            .confirm_due(Timestamp::now(), 10, plain_confirm)
            .await
            .unwrap();
        sqlx::query("UPDATE reminder_fires SET attempts = $1")
            .bind(tried)
            .execute(store.pool())
            .await
            .unwrap();
        let fires = store.claim_fires(10).await.unwrap();
        fire::post(&bot, &app, &fires[0]).await.unwrap();
        assert_eq!(fire_state(&store, r.id).await, "pending", "tried={tried}");
        assert!(body_posted_at_is_set(&store).await, "tried={tried}");
        sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
            .execute(store.pool())
            .await
            .unwrap();
        let fires = store.claim_fires(10).await.unwrap();
        assert_eq!(fires[0].attempts, tried + 1);
        assert!(fires[0].body_posted, "tried={tried}");
        fire::post(&bot, &app, &fires[0]).await.unwrap();
        send_notices(&bot, &app).await;
        assert_eq!(fire_state(&store, r.id).await, "posted", "tried={tried}");
        assert_eq!(unsent_notices(&store).await, 0, "tried={tried}");
        assert_eq!(posts(&server).await.len(), 1, "tried={tried}");
    }
}

/// 本文の投稿の記録が失敗し、そこで停止を求められた。試行の回数には数えないが、本文が届いたことはもう一度
/// 記録するので、リースの後の試行（10 回目）は本文を投稿し直さない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn body_records_lost_to_a_db_error_are_retried_when_stopping() {
    let store = store().await;
    fail_first_body_record(&store).await;
    let server = zoo_accepting_one_body().await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let r = to_bob(past(5));
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    sqlx::query("UPDATE reminder_fires SET attempts = 9")
        .execute(store.pool())
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    let stop = zoo_app_sdk::CancellationToken::new();
    stop.cancel();
    fire::post_while(&bot, &app, &fires[0], &stop, &connected())
        .await
        .unwrap();
    assert_eq!(fire_state(&store, r.id).await, "pending");
    assert!(body_posted_at_is_set(&store).await);
    // リースが切れた後の試行。
    sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
        .execute(store.pool())
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    assert_eq!(fires[0].attempts, 9);
    assert!(fires[0].body_posted);
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    send_notices(&bot, &app).await;
    assert_eq!(fire_state(&store, r.id).await, "posted");
    assert_eq!(unsent_notices(&store).await, 0);
    assert_eq!(posts(&server).await.len(), 1);
}

/// 発火の行への書き込みを、次の `n` 回だけ失敗させる（DB に書けない間。シーケンスは失敗でも戻らない）。
async fn fail_next_fire_writes(store: &ReminderStore, n: i64) {
    for statement in [
        "CREATE SEQUENCE fail_fire_writes".to_owned(),
        format!(
            "CREATE FUNCTION fail_fire_writes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
             IF nextval('fail_fire_writes') <= {n} THEN RAISE EXCEPTION 'db is down'; END IF; \
             RETURN NEW; END $$"
        ),
        "CREATE TRIGGER fail_fire_writes BEFORE UPDATE ON reminder_fires \
         FOR EACH ROW EXECUTE FUNCTION fail_fire_writes()"
            .to_owned(),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(statement))
            .execute(store.pool())
            .await
            .unwrap();
    }
}

async fn notice_contents(store: &ReminderStore) -> Vec<String> {
    sqlx::query_scalar("SELECT content FROM reminder_notices")
        .fetch_all(store.pool())
        .await
        .unwrap()
}

/// 9 回目に本文が届いたが、本文の投稿の記録も再試行の予約も DB の失敗で残らなかった。リースの後の試行は
/// 本文を投稿し直すしかなく、それが 10 回目まで一時的に失敗してあきらめても、作成者に「届けられませんでした」
/// と言い切らない（届いている）。前の試行の結果を記録できなかったことは、取り出した回数で分かる。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn give_ups_after_an_unrecorded_attempt_do_not_claim_the_fire_was_lost() {
    let store = store().await;
    let server = zoo_accepting_one_body().await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let r = to_bob(past(5));
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    // 投稿先の DM は前の試行で決まっている（失敗させる書き込みを、本文の後の 2 つに絞る）。
    sqlx::query("UPDATE reminder_fires SET attempts = 8, leases = 8, channel_id = 'dm-alice'")
        .execute(store.pool())
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    assert!(!fires[0].unsure);
    // 本文は届く。その後の本文の投稿の記録と再試行の予約は、どちらも DB の失敗。
    fail_next_fire_writes(&store, 2).await;
    assert!(fire::post(&bot, &app, &fires[0]).await.is_err());
    // リースの後の 2 回（9・10 回目）は、本文の投稿し直しが 503。
    for _ in 0..2 {
        sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
            .execute(store.pool())
            .await
            .unwrap();
        let fires = store.claim_fires(10).await.unwrap();
        assert!(!fires[0].body_posted);
        assert!(fires[0].unsure);
        fire::post(&bot, &app, &fires[0]).await.unwrap();
    }
    assert_eq!(fire_state(&store, r.id).await, "failed");
    let notices = notice_contents(&store).await;
    assert_eq!(notices.len(), 1);
    assert!(
        notices[0].contains("届いたか確かめられませんでした"),
        "{}",
        notices[0]
    );
    // 通知の全文（理由を含む）に、届かなかったと言い切る語が無い。
    for word in [
        "届きませんでした",
        "届けられませんでした",
        "届かなかった",
        "届いていません",
        "投稿できなかった",
        "受け付けませんでした",
    ] {
        assert!(!notices[0].contains(word), "{word}: {}", notices[0]);
    }
}

/// 結果をすべて記録できた試行であきらめたときは、これまでどおり言い切る。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn give_ups_after_recorded_attempts_say_the_fire_was_not_delivered() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({ "error": "x" })))
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let r = to_bob(past(5));
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    sqlx::query("UPDATE reminder_fires SET attempts = 8, leases = 8")
        .execute(store.pool())
        .await
        .unwrap();
    for _ in 0..2 {
        sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
            .execute(store.pool())
            .await
            .unwrap();
        let fires = store.claim_fires(10).await.unwrap();
        assert!(!fires[0].unsure);
        fire::post(&bot, &app, &fires[0]).await.unwrap();
    }
    assert_eq!(fire_state(&store, r.id).await, "failed");
    let notices = notice_contents(&store).await;
    assert_eq!(notices.len(), 1);
    assert!(
        notices[0].contains("相手に届けられませんでした"),
        "{}",
        notices[0]
    );
    assert!(
        notices[0].contains("Zoo に届きませんでした"),
        "{}",
        notices[0]
    );
}

/// 応答を 300 ミリ秒だけ待つ App（Zoo が保存した後に応答が途切れたのと同じく、送った後に答えを読めない）。
fn impatient_app(uri: &str) -> ZooApp {
    let http = reqwest::Client::builder()
        .timeout(Duration::from_millis(300))
        .build()
        .unwrap();
    ZooApp::builder(uri.to_owned(), Credentials::new("a", "r"))
        .http_client(http)
        .build()
        .unwrap()
}

/// 試行済み `tried` 回（結果はすべて記録済み）で、投稿先の DM も決まっているメンバー宛ての発火を作る。
async fn fire_tried(store: &ReminderStore, tried: i32) -> Uuid {
    let r = to_bob(past(5));
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    sqlx::query("UPDATE reminder_fires SET attempts = $1, leases = $1, channel_id = 'dm-alice'")
        .bind(tried)
        .execute(store.pool())
        .await
        .unwrap();
    r.id
}

const LOST_WORDS: [&str; 6] = [
    "届きませんでした",
    "届けられませんでした",
    "届かなかった",
    "届いていません",
    "投稿できなかった",
    "受け付けませんでした",
];

fn assert_not_claimed_lost(notice: &str) {
    assert!(
        notice.contains("届いたか確かめられませんでした"),
        "{notice}"
    );
    for word in LOST_WORDS {
        assert!(!notice.contains(word), "{word}: {notice}");
    }
}

/// 9 回の 503 はすべて記録済みで、10 回目は本文の POST を送った後に応答が途切れた（Zoo は保存したかもしれない）。
/// あきらめても、届かなかったと言い切らない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn lost_responses_on_the_last_attempt_do_not_claim_the_fire_was_lost() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo_after(Duration::from_secs(3)))
        .mount(&server)
        .await;
    let app = impatient_app(&server.uri());
    let bot = reminders(store.clone());
    let id = fire_tried(&store, 9).await;
    let fires = store.claim_fires(10).await.unwrap();
    assert!(!fires[0].unsure);
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    assert_eq!(fire_state(&store, id).await, "failed");
    let notices = notice_contents(&store).await;
    assert_eq!(notices.len(), 1);
    assert_not_claimed_lost(&notices[0]);
}

/// 9 回目に応答が途切れ（再試行）、10 回目は 503。届いた可能性は次の試行に引き継ぎ、後の答えで言い切らない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn lost_responses_are_remembered_by_later_attempts() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo_after(Duration::from_secs(3)))
        .up_to_n_times(1)
        .with_priority(2)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({ "error": "x" })))
        .with_priority(3)
        .mount(&server)
        .await;
    let app = impatient_app(&server.uri());
    let bot = reminders(store.clone());
    let id = fire_tried(&store, 8).await;
    let fires = store.claim_fires(10).await.unwrap();
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    assert_eq!(fire_state(&store, id).await, "pending");
    sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
        .execute(store.pool())
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    assert_eq!(fires[0].attempts, 9);
    assert!(fires[0].unsure);
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    assert_eq!(fire_state(&store, id).await, "failed");
    let notices = notice_contents(&store).await;
    assert_eq!(notices.len(), 1);
    assert_not_claimed_lost(&notices[0]);
}

/// 接続そのものができなかった（拒否）なら、本文は送っていないので、これまでどおり言い切る。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn refused_connections_on_the_last_attempt_still_say_the_fire_was_not_delivered() {
    let store = store().await;
    // 使っていないポート（閉じたので接続は拒否される）。
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let uri = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let app = impatient_app(&uri);
    let bot = reminders(store.clone());
    let id = fire_tried(&store, 9).await;
    let fires = store.claim_fires(10).await.unwrap();
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    assert_eq!(fire_state(&store, id).await, "failed");
    let notices = notice_contents(&store).await;
    assert_eq!(notices.len(), 1);
    assert!(
        notices[0].contains("相手に届けられませんでした"),
        "{}",
        notices[0]
    );
}

/// 本文を受け取って保存したことにするが、答えは `delay` の後（それまでに App が待つのをやめる）。
fn echo_after(delay: Duration) -> impl Fn(&Request) -> ResponseTemplate {
    move |request| echo(request).set_delay(delay)
}

/// スヌーズの返事は、更新の後も届く規則どおりの次回があるときだけ「元の予定もそのまま」と案内する。完了済みを
/// 戻したときは次回を消すので、完了の前に読んだ次回を案内しない（届くのはスヌーズの 1 回だけ）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn snooze_replies_mention_the_original_schedule_only_when_it_stays() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let reply = |n: usize| {
        let server = &server;
        async move {
            posts(server).await[n]["content"]
                .as_str()
                .unwrap()
                .to_owned()
        }
    };
    let run = |text: &'static str| {
        let (bot, app) = (&bot, &app);
        async move {
            bot.handle(app, &command(text, "dm-alice", Some("Asia/Tokyo")))
                .await
                .unwrap()
        }
    };
    run("me 薬 毎日 9時").await;
    let id = store.list_active("alice", 10).await.unwrap()[0].id;
    // 有効なもの: 規則どおりの次回もそのまま届く。
    run("snooze 1 1分後").await;
    let text = reply(1).await;
    assert!(text.contains("もう一度知らせます"), "{text}");
    assert!(text.contains("元の予定"), "{text}");
    // 完了済み: 次回は行に残っているが、戻すときに消すので案内しない。
    run("done 1").await;
    assert!(
        store.get(id).await.unwrap().unwrap().next_fire_at.is_some(),
        "完了の後も次回が行に残っている（読んだ時点の値で返事を作ると誤る）"
    );
    run("snooze 1 1分後").await;
    let text = reply(3).await;
    assert!(text.contains("もう一度知らせます"), "{text}");
    assert!(!text.contains("元の予定"), "{text}");
    assert!(
        store.get(id).await.unwrap().unwrap().next_fire_at.is_none(),
        "完了済みを戻したら、規則どおりの次回は無い"
    );
}

/// 403 `APP_PENDING_APPROVAL`（App の再承認待ち）の答え。
fn awaiting_approval() -> ResponseTemplate {
    ResponseTemplate::new(403).set_body_json(json!({
        "error": "The app is awaiting approval", "code": "APP_PENDING_APPROVAL"
    }))
}

/// App の再承認待ちで投稿が 403 `APP_PENDING_APPROVAL` になっても、発火を `failed` にせず、試行の回数に
/// 数えず、作成者に通知しない。承認の後（リースの後に取り直す）に、同じ ID で投稿できる。
/// ふつうの 403（`POSTING_RESTRICTED`）は、これまでどおり `failed` にして通知する。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn fires_awaiting_approval_are_kept_without_counting_or_notices() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "general" })))
        .respond_with(awaiting_approval())
        .up_to_n_times(2)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let (id, first) = failing_channel_fire(&store).await;
    for _ in 0..2 {
        let fire = match sqlx::query_scalar::<_, i32>("SELECT attempts FROM reminder_fires")
            .fetch_one(store.pool())
            .await
            .unwrap()
        {
            0 => first.clone(),
            attempts => panic!("the fire was counted: {attempts}"),
        };
        assert_eq!(
            fire::post(&bot, &app, &fire).await.unwrap(),
            fire::Posted::Paused
        );
        assert_eq!(fire_state(&store, id).await, "pending");
        assert_eq!(unsent_notices(&store).await, 0);
    }
    send_notices(&bot, &app).await;
    let dms = posts(&server)
        .await
        .into_iter()
        .filter(|p| p["channel_id"] != "general")
        .count();
    assert_eq!(dms, 0, "no failure notice and no reopened DM");
    // 承認された。リースが切れた後に取り直し、同じ ID で投稿する。
    sqlx::query("UPDATE reminder_fires SET next_attempt_at = now()")
        .execute(store.pool())
        .await
        .unwrap();
    let fires = store.claim_fires(10).await.unwrap();
    assert_eq!(fires.len(), 1);
    assert_eq!(
        fire::post(&bot, &app, &fires[0]).await.unwrap(),
        fire::Posted::Done
    );
    assert_eq!(fire_state(&store, id).await, "posted");
    let general: Vec<Value> = posts(&server)
        .await
        .into_iter()
        .filter(|p| p["channel_id"] == "general")
        .collect();
    assert_eq!(general.len(), 3);
    assert!(general.iter().all(|p| p["id"] == general[0]["id"]));
    assert!(store.get(id).await.unwrap().unwrap().active);
}

/// 失敗の通知も、送る先の DM が 403 `APP_PENDING_APPROVAL` なら、試行の回数に数えず、DM を開き直さず、
/// 行を残す。承認の後に同じ ID で送る。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn notices_awaiting_approval_are_kept_without_counting() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "general" })))
        .respond_with(ResponseTemplate::new(403).set_body_json(json!({
            "error": "restricted", "code": "POSTING_RESTRICTED"
        })))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .and(body_partial_json(json!({ "channel_id": "dm-alice" })))
        .respond_with(awaiting_approval())
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let (id, fire) = failing_channel_fire(&store).await;
    // ふつうの 403 は恒久的な拒否: failed にして通知を残す。
    assert_eq!(
        fire::post(&bot, &app, &fire).await.unwrap(),
        fire::Posted::Done
    );
    assert_eq!(fire_state(&store, id).await, "failed");
    assert_eq!(notice_attempts(&store).await, [0]);
    send_notices(&bot, &app).await;
    assert_eq!(notice_attempts(&store).await, [0]);
    assert_eq!(unsent_notices(&store).await, 1);
    let opens = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path() == "/api/apps/v1/dms")
        .count();
    // 承認された。リースが切れた後に送る。
    sqlx::query("UPDATE reminder_notices SET next_attempt_at = now()")
        .execute(store.pool())
        .await
        .unwrap();
    send_notices(&bot, &app).await;
    assert_eq!(unsent_notices(&store).await, 0);
    let dm_posts: Vec<Value> = posts(&server)
        .await
        .into_iter()
        .filter(|p| p["channel_id"] == "dm-alice")
        .collect();
    assert_eq!(dm_posts.len(), 2);
    assert_eq!(dm_posts[0]["id"], dm_posts[1]["id"]);
    // 再承認待ちでは DM を開き直さない（開いたのは、覚えた DM が無かった最初の 1 回だけ）。
    let total_opens = server
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path() == "/api/apps/v1/dms")
        .count();
    assert!(opens <= 1 && total_opens == opens, "{opens} {total_opens}");
}

async fn notice_rows(store: &ReminderStore) -> Vec<(Option<Uuid>, String, String)> {
    sqlx::query_as(
        "SELECT reminder_id, creator_id, content FROM reminder_notices ORDER BY created_at",
    )
    .fetch_all(store.pool())
    .await
    .unwrap()
}

/// 再承認待ちで、作る前の確認（投稿許可の取得）が 403 `APP_PENDING_APPROVAL` になった `/remind here`:
/// 再承認は未 ACK の配信を期限切れにする（Zoo は再送しない）ので、イベントは ACK し（`handle` が Ok）、
/// 何も作らず、承認の後に「もう一度操作してください」を操作した人の Bot DM に送る。承認を待つ間の送信は
/// 回数に数えない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn operations_stopped_by_pending_approval_are_acked_and_told_after_the_approval() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(awaiting_approval())
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(awaiting_approval())
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let event = command("here 水やり 明日 9時", "general", Some("Asia/Tokyo"));
    bot.handle(&app, &event).await.unwrap();
    // Zoo が（ACK の前に）再送しても、知らせは 1 つ。
    bot.handle(&app, &event).await.unwrap();
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    assert!(posts(&server).await.is_empty());
    let notices = notice_rows(&store).await;
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].0, None);
    assert_eq!(notices[0].1, "alice");
    assert_eq!(notices[0].2, zoobot::reminders::render::DEFERRED_RETRY);
    // まだ承認待ち: 送れず、回数に数えずに残す。
    send_notices(&bot, &app).await;
    assert_eq!(notice_attempts(&store).await, [0]);
    // 承認された（リースの後に取り直す）。
    sqlx::query("UPDATE reminder_notices SET next_attempt_at = now()")
        .execute(store.pool())
        .await
        .unwrap();
    send_notices(&bot, &app).await;
    assert_eq!(unsent_notices(&store).await, 0);
    let sent = posts(&server).await;
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1]["channel_id"], "dm-alice");
    assert_eq!(
        sent[1]["content"],
        zoobot::reminders::render::DEFERRED_RETRY
    );
    assert_eq!(sent[0]["id"], sent[1]["id"]);
}

/// 作成は済んだが、返事が 403 `APP_PENDING_APPROVAL` で送れなかった: ACK し、承認の後に記録した返事を送る
/// （もう一度操作するようには言わない。作り直すと二重になる）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn recorded_results_stopped_by_pending_approval_are_sent_after_the_approval() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(awaiting_approval())
        .up_to_n_times(1)
        .with_priority(1)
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
        &command("me 資料を送る 明日 9時", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    assert_eq!(store.list_active("alice", 10).await.unwrap().len(), 1);
    let notices = notice_rows(&store).await;
    assert_eq!(notices.len(), 1);
    let content = &notices[0].2;
    assert!(
        content.starts_with(zoobot::reminders::render::DEFERRED_RESULT),
        "{content}"
    );
    assert!(content.contains("#1"), "{content}");
    send_notices(&bot, &app).await;
    assert_eq!(unsent_notices(&store).await, 0);
    let sent = posts(&server).await;
    assert_eq!(sent.last().unwrap()["content"], content.as_str());
}

/// `/remind here` は、Zoo への問い合わせ（作成者の名前など）をすべて投稿許可を取る前に済ませる。名前の検索が
/// 403 `APP_PENDING_APPROVAL` でも、許可を取らない（取った許可がリマインダーにも取り消しにも届かずに残り、
/// インストールごとの 1,000 件の枠を使うのを防ぐ）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn channel_reminders_ask_zoo_everything_before_taking_a_post_grant() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/shapes/users"))
        .respond_with(awaiting_approval())
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/post-grants"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "id": "g-1", "channel_id": "general", "granted_by": "alice"
        })))
        .expect(0)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    bot.handle(
        &app,
        &command("here 水やり 明日 9時", "general", Some("Asia/Tokyo")),
    )
    .await
    .unwrap();
    assert!(store.list_active("alice", 10).await.unwrap().is_empty());
    assert_eq!(
        notice_rows(&store).await[0].2,
        zoobot::reminders::render::DEFERRED_RETRY
    );
    server.verify().await;
}

/// 取り消せなかった投稿許可（503・再承認待ち）は残し、保守が取り消し直す。取り消せた・既に無い（404）ものは、
/// 取り消し済みの印（`revoked_at`）を付けて取り出さない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn post_grants_that_could_not_be_revoked_are_retried() {
    let store = store().await;
    let server = MockServer::start().await;
    Mock::given(method("DELETE"))
        .and(path("/api/apps/v1/post-grants/g-1"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({ "error": "down" })))
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/apps/v1/post-grants/g-2"))
        .respond_with(awaiting_approval())
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/apps/v1/post-grants/g-3"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/apps/v1/post-grants/g-1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
        .mount(&server)
        .await;
    Mock::given(method("DELETE"))
        .and(path("/api/apps/v1/post-grants/g-2"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "error": "gone" })))
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let queued = || async {
        sqlx::query_scalar::<_, String>(
            "SELECT grant_id FROM reminder_grant_revocations WHERE revoked_at IS NULL ORDER BY grant_id",
        )
        .fetch_all(store.pool())
        .await
        .unwrap()
    };
    zoobot::reminders::revoke_grants(&app, &store, &["g-1".into(), "g-2".into(), "g-3".into()])
        .await;
    assert_eq!(queued().await, ["g-1", "g-2"]);
    // 同じ許可をもう一度残しても 1 行。
    store
        .queue_grant_revocations(&["g-1".into()])
        .await
        .unwrap();
    assert_eq!(queued().await, ["g-1", "g-2"]);
    zoobot::reminders::retry_grant_revocations(&app, &store, || false)
        .await
        .unwrap();
    assert!(queued().await.is_empty());
}

/// 保守（投稿許可の取り消し直し）は発火と別のタスクで動く。取り消しが遅く（1 件 1 秒）たくさん残っていても、
/// 期限の来たリマインダーはすぐに投稿する（前は保守の後に発火を始めたので、取り消しの分だけ遅れた）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn slow_grant_revocations_do_not_delay_fires() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("DELETE"))
        .and(path_regex(r"^/api/apps/v1/post-grants/"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({ "ok": true }))
                .set_delay(Duration::from_secs(1)),
        )
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let grants: Vec<String> = (0..20).map(|n| format!("g-{n}")).collect();
    store.queue_grant_revocations(&grants).await.unwrap();
    let r = new("alice", past(5));
    store.create(&r, &Limits::default()).await.unwrap();
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let stop = zoo_app_sdk::CancellationToken::new();
    let started = std::time::Instant::now();
    let task = tokio::spawn(fire::run(
        bot.clone(),
        app.clone(),
        stop.clone(),
        connected(),
    ));
    while state(&store, r.id).await.as_deref() != Some("posted") {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the fire waited for the grant revocations"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // 取り消しはまだ続いている（20 件 × 1 秒）。止めると、残りは次の保守に回し、すぐに終わる。
    let left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM reminder_grant_revocations WHERE revoked_at IS NULL",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert!(left > 0);
    stop.cancel();
    tokio::time::timeout(Duration::from_secs(3), task)
        .await
        .expect("the loops stop without waiting for every revocation")
        .unwrap();
}

/// App の無効化と再承認の後、Bot は DM から外れ、保存した DM への最初の投稿は 404 になる。`open_dm` は Bot を
/// 同じ DM に戻して同じチャンネル ID を返す（backend の `standard_apps_test`）。このときも 1 回だけ送り直し、
/// 自分宛ての発火は元のメッセージ ID で、承認待ちの間に残した知らせ・返事も同じ ID で届ける。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn posts_to_a_restored_bot_dm_are_sent_again_with_the_same_id() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(echo)
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    // 保存した DM（`dm-alice`）への次の 1 回だけ 404（Bot が外れている）。開き直すと同じ `dm-alice` が返る。
    let lose_bot = || async {
        Mock::given(method("POST"))
            .and(path("/api/apps/v1/messages"))
            .and(body_partial_json(json!({ "channel_id": "dm-alice" })))
            .respond_with(ResponseTemplate::new(404).set_body_json(json!({ "error": "gone" })))
            .up_to_n_times(1)
            .with_priority(1)
            .mount(&server)
            .await;
    };
    let sent = || async {
        posts(&server)
            .await
            .into_iter()
            .filter(|p| p["channel_id"] == "dm-alice")
            .map(|p| p["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    store.set_dm_channel("alice", "dm-alice").await.unwrap();

    // 自分宛ての発火。
    let r = new("alice", past(5));
    store.create(&r, &Limits::default()).await.unwrap();
    store
        .confirm_due(Timestamp::now(), 10, plain_confirm)
        .await
        .unwrap();
    let message_id: Uuid =
        sqlx::query_scalar("SELECT message_id FROM reminder_fires WHERE reminder_id = $1")
            .bind(r.id)
            .fetch_one(store.pool())
            .await
            .unwrap();
    lose_bot().await;
    let fires = store.claim_fires(10).await.unwrap();
    fire::post(&bot, &app, &fires[0]).await.unwrap();
    assert_eq!(fire_state(&store, r.id).await, "posted");
    let ids = sent().await;
    assert_eq!(ids, vec![message_id.to_string(); 2], "{ids:?}");

    // 承認待ちの間に残した知らせ。
    store
        .add_deferred_notice("e-deferred", "alice", "承認されました")
        .await
        .unwrap();
    lose_bot().await;
    let before = sent().await.len();
    send_notices(&bot, &app).await;
    let ids = sent().await;
    assert_eq!(ids.len(), before + 2, "{ids:?}");
    assert_eq!(ids[before], ids[before + 1]);
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM reminder_notices")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(left, 0, "the notice was sent, not given up");

    // コマンドの返事。
    lose_bot().await;
    let before = sent().await.len();
    bot.handle(&app, &command("list", "general", Some("Asia/Tokyo")))
        .await
        .unwrap();
    let ids = sent().await;
    assert_eq!(ids.len(), before + 2, "{ids:?}");
    assert_eq!(ids[before], ids[before + 1]);
}

/// チャンネル宛ての作成（投稿許可 `grant`）。
fn channel_reminder(grant: &str, event: &str) -> zoobot::reminders::store::NewReminder {
    let mut r = new("alice", future(3600));
    r.kind = TargetKind::Channel;
    r.target_user_id = None;
    r.target_channel_id = Some("general".into());
    r.post_grant_id = Some(grant.into());
    r.source_event_id = Some(event.into());
    r
}

/// 作れなかった作成の許可の片付け（取り消しに回す）と、遅れてコミットした同じ許可の作成が競合しても、
/// 採用された許可は取り消さない。どの順でも決定的に確かめる。
/// - 作成のコミット → 片付けが（コミット前に見た結果で）取り消しに回す → 取り消し直し: 採用済みなので取り消さず、行を消す。
/// - 片付けが取り消しに回す → 作成のコミット（まだ始めていない取り消しを取りやめる）→ 取り消し直し: 何もしない。
/// - 取り消しを始めた（`started_at`）→ 作成: 採用しない（作らずに断る）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn adopted_post_grants_are_never_revoked() {
    let store = store().await;
    let server = MockServer::start().await;
    Mock::given(method("DELETE"))
        .and(path_regex(r"^/api/apps/v1/post-grants/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let deletes = || async {
        server
            .received_requests()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|r| r.method.as_str() == "DELETE")
            .map(|r| r.url.path().to_owned())
            .collect::<Vec<_>>()
    };
    let rows = || async {
        sqlx::query_scalar::<_, String>(
            "SELECT grant_id FROM reminder_grant_revocations WHERE revoked_at IS NULL",
        )
        .fetch_all(store.pool())
        .await
        .unwrap()
    };
    let limits = Limits::default();
    let pool = store.pool().clone();
    let force_queue = |grant: &'static str| {
        let pool = pool.clone();
        async move {
            // 片付けが作成のコミット前に「作られていない」と見た後、そのまま取り消しに回した場面（確認を
            // 通さずに入れる）。
            sqlx::query("INSERT INTO reminder_grant_revocations (grant_id) VALUES ($1)")
                .bind(grant)
                .execute(&pool)
                .await
                .unwrap();
        }
    };

    // 1) コミット → 取り消しに回す → 取り消し直し。
    let (created, _) = store
        .create_with_grant(&channel_reminder("g-1", "e-1"), &limits)
        .await
        .unwrap();
    assert!(matches!(created, Created::Created { .. }));
    force_queue("g-1").await;
    zoobot::reminders::retry_grant_revocations(&app, &store, || false)
        .await
        .unwrap();
    assert!(deletes().await.is_empty(), "the adopted grant was revoked");
    assert!(rows().await.is_empty());

    // 2) 取り消しに回す → コミット → 取り消し直し。
    force_queue("g-2").await;
    let mut second = channel_reminder("g-2", "e-2");
    second.target_channel_id = Some("random".into());
    let (created, _) = store.create_with_grant(&second, &limits).await.unwrap();
    assert!(matches!(created, Created::Created { .. }));
    assert!(
        rows().await.is_empty(),
        "the adoption cancels the queued revocation"
    );
    zoobot::reminders::retry_grant_revocations(&app, &store, || false)
        .await
        .unwrap();
    assert!(deletes().await.is_empty(), "the adopted grant was revoked");

    // 3) 取り消しを始めた（Zoo に送る直前）→ 作成: 採用しない。
    assert!(store.begin_grant_revocation("g-3").await.unwrap());
    let mut third = channel_reminder("g-3", "e-3");
    third.target_channel_id = Some("other".into());
    let (created, replaced) = store.create_with_grant(&third, &limits).await.unwrap();
    assert!(matches!(created, Created::GrantRevoked), "{created:?}");
    assert_eq!(replaced, None);
    let adopted: i64 =
        sqlx::query_scalar("SELECT count(*) FROM reminder_grants WHERE grant_id = 'g-3'")
            .fetch_one(store.pool())
            .await
            .unwrap();
    assert_eq!(adopted, 0);
    // 採用されている許可は、取り消しを始めない（削除・退会などの経路も、この確認を通る）。
    assert!(!store.begin_grant_revocation("g-1").await.unwrap());
}

/// 作成をコミットした後、返事を記録する前に止まった作成の再送が、App の再承認待ちで止まった。結果の記録は
/// 無いが作成の記録があるので、承認の後の知らせは作成済みの番号にする（作り直しを案内しない）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn deferred_notices_report_creations_without_a_recorded_reply() {
    let store = store().await;
    let server = mock_zoo().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/messages"))
        .respond_with(awaiting_approval())
        .mount(&server)
        .await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    let bot = reminders(store.clone());
    let event = command("me 水やり 明日9時", "dm-alice", Some("Asia/Tokyo"));
    let mut r = new("alice", future(3600));
    r.source_event_id = Some(event.id.clone());
    store.create(&r, &Limits::default()).await.unwrap();
    bot.handle(&app, &event).await.unwrap();
    let content: String = sqlx::query_scalar("SELECT content FROM reminder_notices")
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert!(content.contains("#1 は作成済み"), "{content}");
    assert!(
        !content.contains(zoobot::reminders::render::DEFERRED_RETRY),
        "{content}"
    );
}

/// 1 日を過ぎた取り消し済みの印は、1 回の保守で残らず消す（1 回の SQL の `REVOCATION_BATCH` 行を超えて
/// 溜まっていても、前日の分を残さない）。1 日のうちの印は残す（採用を断るため）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn expired_revocation_marks_are_purged_beyond_one_batch() {
    let store = store().await;
    let server = MockServer::start().await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    sqlx::raw_sql(
        "INSERT INTO reminder_grant_revocations (grant_id, started_at, revoked_at) \
         SELECT 'old-' || n, now() - interval '2 days', now() - interval '2 days' \
         FROM generate_series(1, 250) n; \
         INSERT INTO reminder_grant_revocations (grant_id, started_at, revoked_at) \
         SELECT 'new-' || n, now(), now() FROM generate_series(1, 3) n",
    )
    .execute(store.pool())
    .await
    .unwrap();
    zoobot::reminders::retry_grant_revocations(&app, &store, || false)
        .await
        .unwrap();
    let left: Vec<String> =
        sqlx::query_scalar("SELECT grant_id FROM reminder_grant_revocations ORDER BY grant_id")
            .fetch_all(store.pool())
            .await
            .unwrap();
    assert_eq!(left, ["new-1", "new-2", "new-3"]);
    assert!(
        server
            .received_requests()
            .await
            .unwrap_or_default()
            .is_empty()
    );
}

/// 保守は、保持期間を過ぎた行を 1 回の SQL の上限（`PURGE_BATCH` = 1000 行）を超えて溜まっていても、残りが
/// 無くなるまで消す（1 回だけでは、10 分に 1000 行を超えて期限が来ると残り続ける）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn maintenance_purges_expired_rows_beyond_one_batch() {
    let store = store().await;
    let server = mock_zoo().await;
    let app = ZooApp::new(server.uri(), Credentials::new("a", "r")).unwrap();
    sqlx::raw_sql(
        "INSERT INTO reminder_operations (event_id, created_at) \
         SELECT 'old-' || n, now() - interval '40 days' FROM generate_series(1, 2500) n; \
         INSERT INTO reminder_operations (event_id) VALUES ('recent')",
    )
    .execute(store.pool())
    .await
    .unwrap();
    let bot = reminders(store.clone());
    let stop = zoo_app_sdk::CancellationToken::new();
    let task = tokio::spawn(fire::run(bot, app, stop.clone(), connected()));
    let left = || async {
        sqlx::query_scalar::<_, String>("SELECT event_id FROM reminder_operations")
            .fetch_all(store.pool())
            .await
            .unwrap()
    };
    let started = std::time::Instant::now();
    while left().await.len() > 1 {
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "expired rows were left after the first maintenance: {}",
            left().await.len()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(left().await, ["recent"]);
    stop.cancel();
    task.await.unwrap();
}

/// 完了・あきらめた発火・ブロックで未投稿の発火を取り消す文は、そのリマインダーの未投稿の発火だけを読み、
/// 発火 1 件を引く文（投稿の結果・再試行の予約・あきらめ・投稿先の移動・投稿の直前の確認）は主キーで 1 行だけを読む。
/// 発火の履歴（主キーの範囲）も、ほかのリマインダーの pending の滞留（`reminder_fires_pending`）も読まない
/// （準備済み文の個別の計画・汎用の計画の両方）。履歴の長いリマインダーと、停止明けの滞留を置いて確かめる。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn fire_statements_read_only_what_they_change() {
    let store = store().await;
    sqlx::raw_sql(
        "INSERT INTO reminders (id, creator_id, number, target_kind, target_user_id, content, time_zone, next_fire_at) \
         SELECT ('00000000-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid, 'heavy', n, 'user', 'target', 'x', \
         'Asia/Tokyo', now() + interval '1 hour' FROM generate_series(1, 20) n; \
         INSERT INTO reminders (id, creator_id, number, target_kind, target_user_id, content, time_zone, next_fire_at) \
         SELECT gen_random_uuid(), 'u' || n, 1, 'self', 'u' || n, 'x', 'Asia/Tokyo', now() + interval '1 hour' \
         FROM generate_series(1, 5000) n; \
         INSERT INTO reminder_fires (reminder_id, fire_at, message_id, rendered_content, state, finished_at) \
         SELECT '00000000-0000-0000-0000-000000000001'::uuid, now() - n * interval '1 minute', gen_random_uuid(), 'x', \
         'posted', now() FROM generate_series(1, 20000) n; \
         INSERT INTO reminder_fires (reminder_id, fire_at, message_id, rendered_content) \
         SELECT id, now(), gen_random_uuid(), 'x' FROM reminders; \
         INSERT INTO reminder_fires (reminder_id, fire_at, message_id, rendered_content) \
         SELECT '00000000-0000-0000-0000-000000000001'::uuid, now() + n * interval '1 minute', gen_random_uuid(), 'x' \
         FROM generate_series(1, 3) n; \
         ANALYZE reminders; ANALYZE reminder_fires;",
    )
    .execute(store.pool())
    .await
    .unwrap();
    let mut connection = store.pool().acquire().await.unwrap();
    let statements = [
        (
            zoobot::reminders::store::CANCEL_PENDING_FIRES_SQL,
            "'00000000-0000-0000-0000-000000000001'",
        ),
        (
            zoobot::reminders::store::CANCEL_BLOCKED_FIRES_SQL,
            "'target', 'heavy'",
        ),
    ];
    for (n, (sql, args)) in statements.iter().enumerate() {
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!("PREPARE q{n} AS {sql}")))
            .execute(&mut *connection)
            .await
            .unwrap();
        for mode in ["auto", "force_generic_plan"] {
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!("SET plan_cache_mode = {mode}")))
                .execute(&mut *connection)
                .await
                .unwrap();
            let plan: String = sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(format!(
                "EXPLAIN (COSTS OFF) EXECUTE q{n}({args})"
            )))
            .fetch_all(&mut *connection)
            .await
            .unwrap()
            .join("\n");
            assert!(
                plan.contains("reminder_fires_pending_reminder"),
                "{mode}\n{plan}"
            );
            assert!(!plan.contains("reminder_fires_pkey"), "{mode}\n{plan}");
            assert!(!plan.contains("reminder_fires_pending "), "{mode}\n{plan}");
            assert!(!plan.contains("Seq Scan"), "{mode}\n{plan}");
        }
    }
    // 発火 1 件を主キーで引く文は、どちらの部分索引も使わず、主キーで 1 行だけを読む（同じリマインダーに未投稿の
    // 発火が重なっていても、それを全部読まない）。
    let fire = "'00000000-0000-0000-0000-000000000001', 0";
    let single = [
        (zoobot::reminders::store::FIRE_POSTED_SQL, fire.to_owned()),
        (
            zoobot::reminders::store::FIRE_RETRY_SQL,
            format!("{fire}, 'x', 30, false, false"),
        ),
        (
            zoobot::reminders::store::FIRE_FAILED_SQL,
            format!("{fire}, 'x'"),
        ),
        (
            zoobot::reminders::store::MOVE_FIRE_SQL,
            format!("{fire}, 'c', '00000000-0000-0000-0000-0000000000ff'"),
        ),
        (
            zoobot::reminders::store::SKIP_BEFORE_POST_SQL,
            format!("{fire}, 'target', 'heavy'"),
        ),
    ];
    for (n, (sql, args)) in single.iter().enumerate() {
        sqlx::raw_sql(sqlx::AssertSqlSafe(format!("PREPARE s{n} AS {sql}")))
            .execute(&mut *connection)
            .await
            .unwrap();
        for mode in ["auto", "force_generic_plan"] {
            sqlx::raw_sql(sqlx::AssertSqlSafe(format!("SET plan_cache_mode = {mode}")))
                .execute(&mut *connection)
                .await
                .unwrap();
            let plan: String = sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(format!(
                "EXPLAIN (COSTS OFF) EXECUTE s{n}({args})"
            )))
            .fetch_all(&mut *connection)
            .await
            .unwrap()
            .join("\n");
            assert!(plan.contains("reminder_fires_pkey"), "{mode}\n{plan}");
            assert!(!plan.contains("reminder_fires_pending"), "{mode}\n{plan}");
            assert!(
                !plan.contains("Seq Scan on reminder_fires"),
                "{mode}\n{plan}"
            );
        }
    }
}
