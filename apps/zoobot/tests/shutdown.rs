//! 停止（SIGTERM）のとき、処理中の配信の ACK を Zoo に届けてから、上限より早く止まる。
//!
//! モックの Zoo（wiremock の API と、テストの中で立てる WebSocket）と、実際の Postgres を使う。
//! `ZOOBOT_TEST_DATABASE_URL` が要るので `#[ignore]` にしている。`cargo test -- --include-ignored` で実行する。

mod common;

use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

/// 一度に送る配信の数。SDK は ACK と ping を 1.1 秒に 19 フレームまでに抑えるので、残りの ACK は
/// 停止を始めた後に送られる（停止の間も ACK を送り続けることを確かめる）。
const DELIVERIES: usize = 40;
const GRACE: Duration = Duration::from_secs(20);

type Acks = Arc<Mutex<Vec<(Instant, String)>>>;

/// 接続すると配信を [`DELIVERIES`] 件まとめて送り、届いた ACK を記録する WebSocket。
async fn socket_server() -> (String, Acks) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/socket", listener.local_addr().unwrap());
    let acks: Acks = Arc::default();
    let recorded = acks.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let recorded = recorded.clone();
            tokio::spawn(async move {
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let hello = json!({"type": "hello", "version": 1, "installation_id": "i"});
                ws.send(Message::Text(hello.to_string().into()))
                    .await
                    .unwrap();
                for n in 0..DELIVERIES {
                    let delivery = json!({
                        "delivery_id": format!("d{n}"),
                        "ack_token": format!("t{n}"),
                        "attempt": 1,
                        "event": {
                            "id": format!("e{n}"), "version": 1, "type": "message.created",
                            "actor_id": "user", "channel_id": "c1",
                            "occurred_at": "2026-12-12T00:00:00Z", "data": {}
                        }
                    });
                    ws.send(Message::Text(delivery.to_string().into()))
                        .await
                        .unwrap();
                }
                while let Some(Ok(message)) = ws.next().await {
                    if let Message::Text(text) = message {
                        let ack: serde_json::Value = serde_json::from_str(&text).unwrap();
                        let id = ack["ack"].as_str().unwrap_or_default().to_owned();
                        recorded.lock().unwrap().push((Instant::now(), id));
                    }
                }
            });
        }
    });
    (url, acks)
}

async fn zoo(socket_url: &str) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/auth"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"app_id": "a", "installation_id": "i", "user_id": "bot", "bot_user_id": "bot"}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/socket-ticket"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"ticket": "zoo_ws_ticket", "expires_in": 30, "path": socket_url}),
        ))
        .mount(&server)
        .await;
    server
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn stopping_delivers_the_pending_acks_before_the_grace_period() {
    let (socket_url, acks) = socket_server().await;
    let zoo = zoo(&socket_url).await;
    let database = common::fresh_database().await;
    let mut config = common::config(&zoo.uri(), &database, Some(("zoo_at_boot", "zoo_rt_boot")));
    config.shutdown_grace = GRACE;
    let shutdown = CancellationToken::new();
    let running = zoobot::start(config, shutdown.clone()).await.unwrap();
    let addr = running.http_addr;
    common::wait_for_status(addr, "connected").await;

    // 最初の窓の ACK が届いた（残りは送信の間隔の制御で待っている）ところで止める。
    tokio::time::timeout(Duration::from_secs(10), async {
        while acks.lock().unwrap().len() < 19 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the first ACKs arrive");
    tokio::time::sleep(Duration::from_millis(200)).await;
    let pending = DELIVERIES - acks.lock().unwrap().len();
    assert!(pending > 0, "some ACKs are still waiting to be sent");
    let stopping = Instant::now();
    shutdown.cancel();
    tokio::time::timeout(GRACE * 2, running.wait())
        .await
        .expect("zoobot stops")
        .unwrap();
    let took = stopping.elapsed();

    let acks = acks.lock().unwrap().clone();
    let mut ids: Vec<_> = acks.iter().map(|(_, id)| id.clone()).collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), DELIVERIES, "every handled event is acknowledged");
    assert!(
        acks.iter().filter(|(at, _)| *at >= stopping).count() >= pending,
        "the ACKs waiting at the stop reach Zoo"
    );
    // 上限（20 秒）いっぱいは待たない。残りの ACK は 1.1 秒の窓 1〜2 つで送り終わる。
    assert!(took < Duration::from_secs(5), "stopping took {took:?}");
}

/// 別のトランザクションが資格情報の行をロックしたまま起動しても、停止の通知ですぐに止まる。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn stops_while_waiting_for_the_credentials_row_lock() {
    let (socket_url, _) = socket_server().await;
    let zoo = zoo(&socket_url).await;
    let database = common::fresh_database().await;
    // 一度起動して行を作る。
    let shutdown = CancellationToken::new();
    let running = zoobot::start(
        common::config(&zoo.uri(), &database, Some(("zoo_at_boot", "zoo_rt_boot"))),
        shutdown.clone(),
    )
    .await
    .unwrap();
    common::wait_for_status(running.http_addr, "connected").await;
    shutdown.cancel();
    running.wait().await.unwrap();

    // 行をロックしたままにする。
    let pool = sqlx::PgPool::connect(&database).await.unwrap();
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM zoobot_credentials WHERE singleton FOR UPDATE")
        .execute(&mut *holder)
        .await
        .unwrap();

    let shutdown = CancellationToken::new();
    let running = zoobot::start(
        common::config(&zoo.uri(), &database, Some(("zoo_at_boot", "zoo_rt_boot"))),
        shutdown.clone(),
    )
    .await
    .unwrap();
    common::wait_for_status(running.http_addr, "starting").await;
    // bootstrap の確認（`SELECT … FOR UPDATE`）がロックを待っている。
    tokio::time::sleep(Duration::from_millis(500)).await;
    let stopping = Instant::now();
    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(10), running.wait())
        .await
        .expect("zoobot stops while waiting for the lock")
        .unwrap();
    assert!(
        stopping.elapsed() < Duration::from_secs(7),
        "stopping took {:?}",
        stopping.elapsed()
    );
    holder.rollback().await.unwrap();
}

/// Zoo での交換が始まった後に止めても、新しい資格情報を DB に保存し終えてから止まる（古い更新トークンは
/// 使い切っているので、保存の前に止まると再発行が要る）。DB の接続を閉じる待ち（5 秒）より長くかかる
/// 交換でも、停止の期限のうちは待つ。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn stopping_waits_for_an_exchange_in_progress_to_be_saved() {
    let server = MockServer::start().await;
    // 古いアクセストークンは切れている。
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/auth"))
        .and(header("authorization", "Bearer zoo_at_boot"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error": "expired"})))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/auth"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"app_id": "a", "installation_id": "i", "user_id": "bot", "bot_user_id": "bot"}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token": "zoo_at_new", "refresh_token": "zoo_rt_new", "expires_in": 3600}))
                .set_delay(Duration::from_secs(6)),
        )
        .expect(1)
        .mount(&server)
        .await;
    let database = common::fresh_database().await;
    let mut config = common::config(
        &server.uri(),
        &database,
        Some(("zoo_at_boot", "zoo_rt_boot")),
    );
    config.shutdown_grace = Duration::from_secs(10);
    let shutdown = CancellationToken::new();
    let running = zoobot::start(config, shutdown.clone()).await.unwrap();

    // 交換の要求が Zoo に届いた（古い更新トークンは使い切った）ところで止める。
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let requests = server.received_requests().await.unwrap_or_default();
            if requests
                .iter()
                .any(|r| r.url.path() == "/api/apps/oauth/token")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the exchange starts");
    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(20), running.wait())
        .await
        .expect("zoobot stops")
        .unwrap();

    let store =
        zoobot::store::Store::connect(&database, zoobot::crypto::Cipher::new(common::key()))
            .await
            .unwrap();
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.access_token, "zoo_at_new");
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_new");
    server.verify().await;
}

/// アクセストークンが切れていて、更新が行ロックを待っている間に止めると、ロックが外れても Zoo での交換を
/// 始めない（停止の後に更新トークンを使い切って、保存の前に止まることがない）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_refresh_waiting_for_the_row_lock_does_not_exchange_after_stopping() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/auth"))
        .and(header("authorization", "Bearer zoo_at_boot"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error": "expired"})))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"access_token": "zoo_at_new", "refresh_token": "zoo_rt_new", "expires_in": 3600}),
        ))
        .expect(0)
        .mount(&server)
        .await;
    let database = common::fresh_database().await;
    let store =
        zoobot::store::Store::connect(&database, zoobot::crypto::Cipher::new(common::key()))
            .await
            .unwrap();
    store.migrate().await.unwrap();
    store
        .seed(&zoobot::config::Bootstrap {
            access_token: "zoo_at_boot".into(),
            refresh_token: "zoo_rt_boot".into(),
        })
        .await
        .unwrap();
    let pool = sqlx::PgPool::connect(&database).await.unwrap();
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM zoobot_credentials WHERE singleton FOR UPDATE")
        .execute(&mut *holder)
        .await
        .unwrap();

    // bootstrap なしで起動する（DB の読み込みは行ロックを取らないので、更新の `FOR UPDATE` で待つ）。
    let shutdown = CancellationToken::new();
    let running = zoobot::start(
        common::config(&server.uri(), &database, None),
        shutdown.clone(),
    )
    .await
    .unwrap();
    // 更新が行ロックを待つまで（`GET /auth` が 401 を受ける）待つ。
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let requests = server.received_requests().await.unwrap_or_default();
            if requests.iter().any(|r| r.url.path() == "/api/apps/v1/auth") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the access token is rejected");
    tokio::time::sleep(Duration::from_millis(300)).await;
    shutdown.cancel();
    // 停止の途中（DB の接続を閉じる待ち）で行ロックを外す。
    tokio::time::sleep(Duration::from_millis(500)).await;
    holder.rollback().await.unwrap();
    tokio::time::timeout(Duration::from_secs(20), running.wait())
        .await
        .expect("zoobot stops")
        .unwrap();
    // SDK の更新のタスクは、呼び出し元が止まった後も動く。少し待っても交換しない。
    tokio::time::sleep(Duration::from_secs(1)).await;
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_boot");
    assert!(!stored.rejected);
    server.verify().await;
}

/// 保存できていない資格情報があり、保存のやり直しのタスクが行ロックを待っている（`unsaved` のロックを
/// 持っている）ときに止めても、そのタスクの終わりを待ってから、停止の期限のうちに保存し終える。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn stopping_saves_unsaved_credentials_even_while_the_retry_holds_the_lock() {
    stop_with_unsaved_credentials_and_a_locked_row(
        Duration::from_millis(200),
        Duration::from_millis(500),
    )
    .await;
}

/// 停止のときの最後の保存が行ロックを待ち、ロックが 1 回の待ちの上限（`lock_timeout` の 5 秒）より後
/// （待ち始めから 6 秒後）に外れても、停止の期限（10 秒）のうちなら試し直して保存し終える。保存のやり直しのタスクは
/// 動かさない（間隔を長くする）ので、行ロックを待つのは最後の保存だけになる（ほかの待ちの後ろに並ぶと、
/// 待ちが 2 段になって 1 回の試みが 5 秒を超えて続くため）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn the_final_save_retries_until_the_stop_deadline() {
    stop_with_unsaved_credentials_and_a_locked_row(
        Duration::from_secs(600),
        Duration::from_secs(6),
    )
    .await;
}

/// 保存できていない資格情報を作り、行をロックしたまま止め、保存が行ロックを待ち始めてから
/// `release_after` 後にロックを外す。
/// 止まった後の DB に、新しい資格情報が保存されていることを確かめる。`unsaved_retry` は保存のやり直しの
/// 間隔。
async fn stop_with_unsaved_credentials_and_a_locked_row(
    unsaved_retry: Duration,
    release_after: Duration,
) {
    let (socket_url, _) = socket_server().await;
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/auth"))
        .and(header("authorization", "Bearer zoo_at_boot"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error": "expired"})))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/apps/v1/auth"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"app_id": "a", "installation_id": "i", "user_id": "bot", "bot_user_id": "bot"}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/socket-ticket"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"ticket": "zoo_ws_ticket", "expires_in": 30, "path": socket_url}),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"access_token": "zoo_at_new", "refresh_token": "zoo_rt_new", "expires_in": 3600}),
        ))
        .expect(1)
        .mount(&server)
        .await;
    let database = common::fresh_database().await;
    let store =
        zoobot::store::Store::connect(&database, zoobot::crypto::Cipher::new(common::key()))
            .await
            .unwrap();
    store.migrate().await.unwrap();
    store
        .seed(&zoobot::config::Bootstrap {
            access_token: "zoo_at_boot".into(),
            refresh_token: "zoo_rt_boot".into(),
        })
        .await
        .unwrap();
    // 資格情報の書き換えを失敗させる（DB の障害）。
    let pool = sqlx::PgPool::connect(&database).await.unwrap();
    // 障害の有無は別の表で切り替える（`DROP TRIGGER` は表の排他ロックを取るので、行ロックと待ち合う）。
    sqlx::query("CREATE TABLE zoobot_test_switch (fail boolean NOT NULL)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO zoobot_test_switch VALUES (true)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "CREATE FUNCTION zoobot_test_fail_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         IF (SELECT fail FROM zoobot_test_switch) THEN RAISE EXCEPTION 'injected'; END IF; \
         RETURN NEW; END $$",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER zoobot_test_fail_stop BEFORE UPDATE ON zoobot_credentials \
         FOR EACH ROW EXECUTE FUNCTION zoobot_test_fail_stop()",
    )
    .execute(&pool)
    .await
    .unwrap();

    let mut config = common::config(&server.uri(), &database, None);
    config.shutdown_grace = Duration::from_secs(10);
    config.unsaved_retry = unsaved_retry;
    let shutdown = CancellationToken::new();
    let running = zoobot::start(config, shutdown.clone()).await.unwrap();
    let addr = running.http_addr;
    // 交換した資格情報を保存できず、メモリで使い続ける。
    tokio::time::timeout(Duration::from_secs(20), async {
        while common::metric(&common::metrics(addr).await, "zoobot_credentials_unsaved") != 1.0 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the refreshed credentials stay unsaved");

    // 行をロックして、保存のやり直しのタスクに、`unsaved` のロックを持ったまま行ロックを待たせる。
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM zoobot_credentials WHERE singleton FOR UPDATE")
        .execute(&mut *holder)
        .await
        .unwrap();
    sqlx::query("UPDATE zoobot_test_switch SET fail = false")
        .execute(&pool)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    shutdown.cancel();
    // 停止の途中で、保存が行ロックを待ち始めてから `release_after` 後に行ロックを外す（DB は直っている）。
    // 停止は ACK の待ちなどの後に最後の保存を始めるので、待ち始めを DB の待ちの一覧で確かめる。
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let waiting: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid \
                 WHERE NOT l.granted AND a.datname = current_database()",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            if waiting > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the save waits for the row lock");
    tokio::time::sleep(release_after).await;
    holder.rollback().await.unwrap();
    tokio::time::timeout(Duration::from_secs(20), running.wait())
        .await
        .expect("zoobot stops")
        .unwrap();

    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.access_token, "zoo_at_new");
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_new");
    server.verify().await;
}
