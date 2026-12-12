//! イベントの重複排除と、ローカルの WebSocket サーバーに対する受信・ACK・再接続のテスト。

use futures_util::future::BoxFuture;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};
use zoo_app_sdk::{
    AppEvent, BoxError, CancellationToken, Credentials, Delivery, EVENT_TYPES, Error, EventStore,
    SocketEvent, ZooApp,
};

fn app(base: &str) -> ZooApp {
    ZooApp::new(base, Credentials::new("a", "r")).unwrap()
}

fn delivery(event_id: &str, delivery_id: &str, ack_token: &str) -> Delivery {
    serde_json::from_value(json!({
        "delivery_id": delivery_id,
        "ack_token": ack_token,
        "attempt": 1,
        "event": {
            "id": event_id, "version": 1, "type": "message.created", "actor_id": "user",
            "channel_id": "c1", "occurred_at": "2026-12-12T00:00:00Z",
            "data": { "message_id": "m1", "response_path": "/api/app-responses/secret" }
        }
    }))
    .unwrap()
}

#[test]
fn event_types_match_the_published_schema() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../docs/app-events.schema.json")).unwrap();
    let names: Vec<&str> = schema["properties"]["event"]["properties"]["type"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(
        EVENT_TYPES,
        names.as_slice(),
        "run python3 scripts/sync-app-contracts.py"
    );
    let ts = include_str!("../../../sdk/src/events.ts");
    for name in EVENT_TYPES {
        assert!(
            ts.contains(&format!("\"{name}\"")),
            "{name} is missing from sdk/src/events.ts"
        );
    }
}

#[test]
fn debug_output_masks_ack_tokens_and_event_data() {
    let delivery = delivery("e", "d", "ack-secret");
    let debug = format!("{delivery:?}");
    assert!(!debug.contains("ack-secret"));
    assert!(!debug.contains("/api/app-responses/secret"));
    assert!(debug.contains("response_path"));
}

#[tokio::test]
async fn deduplicates_concurrent_deliveries_and_retries_failed_handlers() {
    let app = app("https://zoo.example");
    let calls = Arc::new(AtomicUsize::new(0));
    let handler = |calls: Arc<AtomicUsize>| {
        move |_: AppEvent| async move {
            calls.fetch_add(1, Ordering::SeqCst);
            tokio::task::yield_now().await;
            Ok::<_, BoxError>(())
        }
    };
    let first = delivery("event", "d1", "a1");
    let (a, b) = tokio::join!(
        app.dispatch(&first, handler(calls.clone())),
        app.dispatch(&first, handler(calls.clone()))
    );
    a.unwrap();
    b.unwrap();
    app.dispatch(&first, handler(calls.clone())).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    let second = delivery("second", "d2", "a2");
    let failed = app
        .dispatch(&second, |_| async {
            Err::<(), BoxError>("retry me".into())
        })
        .await;
    assert!(matches!(failed, Err(Error::Handler(_))));
    app.dispatch(&second, handler(calls.clone())).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_dropped_dispatch_lets_the_handler_finish() {
    let app = app("https://zoo.example");
    let calls = Arc::new(AtomicUsize::new(0));
    let (release_tx, release_rx) = oneshot::channel::<()>();
    let (done_tx, done_rx) = oneshot::channel::<()>();
    let event = delivery("dropped", "d1", "a1");
    let handler = {
        let calls = calls.clone();
        move |_: AppEvent| async move {
            release_rx.await.unwrap();
            calls.fetch_add(1, Ordering::SeqCst);
            done_tx.send(()).unwrap();
            Ok::<_, BoxError>(())
        }
    };
    // ハンドラーの途中で呼び出し側を捨てる（接続の終了・HTTP の要求の取り消しなど）。
    let dropped =
        tokio::time::timeout(Duration::from_millis(50), app.dispatch(&event, handler)).await;
    assert!(dropped.is_err());
    release_tx.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), done_rx)
        .await
        .expect("the handler runs to completion")
        .unwrap();
    // 処理済みとして覚えているので、再送ではハンドラーを呼ばない（処理中に残っていれば待ち続ける）。
    tokio::time::timeout(
        Duration::from_secs(5),
        app.dispatch(&event, counting(&calls)),
    )
    .await
    .expect("the redelivery does not wait for a dropped dispatch")
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_panicking_handler_fails_the_delivery_and_permits_a_retry() {
    let app = app("https://zoo.example");
    let event = delivery("panics", "d1", "a1");
    let panicked = app
        .dispatch(&event, |_| async {
            if true {
                panic!("handler bug");
            }
            Ok::<_, BoxError>(())
        })
        .await;
    assert!(matches!(panicked, Err(Error::Handler(_))), "{panicked:?}");
    let calls = Arc::new(AtomicUsize::new(0));
    tokio::time::timeout(
        Duration::from_secs(5),
        app.dispatch(&event, counting(&calls)),
    )
    .await
    .expect("the redelivery is not stuck on the panicked dispatch")
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

/// `has` の回数を数える記録。`fail_first` なら 1 回目の読み取りを、少し待ってから失敗させる。
/// 2 回目以降の読み取りは遅れて古い値（false）を返す（同じイベントの処理を共有していれば呼ばれない）。
struct CountingStore {
    reads: AtomicUsize,
    marks: AtomicUsize,
    fail_first: bool,
}

impl CountingStore {
    fn new(fail_first: bool) -> Arc<Self> {
        Arc::new(Self {
            reads: AtomicUsize::new(0),
            marks: AtomicUsize::new(0),
            fail_first,
        })
    }
}

impl EventStore for CountingStore {
    fn has<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<bool, BoxError>> {
        Box::pin(async move {
            let read = self.reads.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(if read == 0 { 50 } else { 200 })).await;
            if read == 0 && self.fail_first {
                return Err("store unavailable".into());
            }
            Ok(false)
        })
    }

    fn mark<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), BoxError>> {
        Box::pin(async move {
            self.marks.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    }
}

fn counting(
    calls: &Arc<AtomicUsize>,
) -> impl FnOnce(AppEvent) -> BoxFuture<'static, Result<(), BoxError>> + use<> {
    let calls = calls.clone();
    move |_| {
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
    }
}

#[tokio::test]
async fn a_delayed_stale_store_read_does_not_run_the_handler_twice() {
    let store = CountingStore::new(false);
    let app = ZooApp::builder("https://zoo.example", Credentials::new("a", "r"))
        .event_store(store.clone())
        .build()
        .unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let event = delivery("async-event", "d", "a");
    let (first, duplicate) = tokio::join!(app.dispatch(&event, counting(&calls)), async {
        // 1 回目の has() を待っている間に、同じイベントが届く。
        tokio::time::sleep(Duration::from_millis(10)).await;
        app.dispatch(&event, counting(&calls)).await
    });
    first.unwrap();
    duplicate.unwrap();
    app.dispatch(&event, counting(&calls)).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        store.reads.load(Ordering::SeqCst),
        1,
        "the duplicate shares the first read"
    );
    assert_eq!(store.marks.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn shares_a_failing_store_read_and_permits_a_later_retry() {
    let store = CountingStore::new(true);
    let app = ZooApp::builder("https://zoo.example", Credentials::new("a", "r"))
        .event_store(store.clone())
        .build()
        .unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let event = delivery("retry-store", "d", "a");
    let (a, b) = tokio::join!(app.dispatch(&event, counting(&calls)), async {
        tokio::time::sleep(Duration::from_millis(10)).await;
        app.dispatch(&event, counting(&calls)).await
    });
    assert!(matches!(a, Err(Error::EventStore(_))));
    assert!(matches!(b, Err(Error::EventStore(_))));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    app.dispatch(&event, counting(&calls)).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(store.reads.load(Ordering::SeqCst), 2);
}

/// 受け付けた接続ごとに、送る配信の列と、受け取った ACK を返す通路を持つ WebSocket サーバー。
struct SocketServer {
    url: String,
    connections: Arc<AtomicUsize>,
    acks: mpsc::UnboundedReceiver<(usize, Value)>,
}

/// `scripts[i]` は i 番目の接続に送るフレーム。`None` はそこで接続を閉じる合図。
async fn socket_server(scripts: Vec<Vec<Option<Value>>>) -> SocketServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/socket", listener.local_addr().unwrap());
    let connections = Arc::new(AtomicUsize::new(0));
    let (ack_tx, acks) = mpsc::unbounded_channel();
    let counter = connections.clone();
    let scripts = Arc::new(Mutex::new(scripts.into_iter()));
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let index = counter.fetch_add(1, Ordering::SeqCst);
            let script = scripts.lock().unwrap().next().unwrap_or_default();
            let ack_tx = ack_tx.clone();
            tokio::spawn(async move {
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                ws.send(Message::Text(
                    json!({"type":"hello","version":1,"installation_id":"i"})
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
                for frame in script {
                    // 前の配信の処理が終わってから次を送る（同時処理の共有はほかのテストで見る）。
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    match frame {
                        Some(frame) => ws
                            .send(Message::Text(frame.to_string().into()))
                            .await
                            .unwrap(),
                        None => {
                            // 送った配信の ACK を少し待ってから閉じる。
                            tokio::time::sleep(Duration::from_millis(200)).await;
                            while let Ok(Some(Ok(Message::Text(text)))) =
                                tokio::time::timeout(Duration::from_millis(50), ws.next()).await
                            {
                                let _ = ack_tx.send((index, serde_json::from_str(&text).unwrap()));
                            }
                            let _ = ws.close(None).await;
                            return;
                        }
                    }
                }
                while let Some(Ok(message)) = ws.next().await {
                    if let Message::Text(text) = message {
                        let _ = ack_tx.send((index, serde_json::from_str(&text).unwrap()));
                    }
                }
            });
        }
    });
    SocketServer {
        url,
        connections,
        acks,
    }
}

async fn ticket_server(socket_url: &str, status: u16) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/socket-ticket"))
        .respond_with(ResponseTemplate::new(status).set_body_json(
            json!({ "ticket": "zoo_ws_ticket", "expires_in": 30, "path": socket_url }),
        ))
        .mount(&server)
        .await;
    server
}

fn frame(event_id: &str, delivery_id: &str, ack_token: &str) -> Option<Value> {
    Some(serde_json::to_value(delivery(event_id, delivery_id, ack_token)).unwrap())
}

async fn next_ack(server: &mut SocketServer) -> (usize, Value) {
    tokio::time::timeout(Duration::from_secs(10), server.acks.recv())
        .await
        .expect("an ACK in time")
        .unwrap()
}

#[tokio::test]
async fn acknowledges_after_the_handler_and_deduplicates_redeliveries() {
    let mut socket = socket_server(vec![vec![
        frame("e1", "d1", "t1"),
        // 失敗する配信。ACK しないので、Zoo は別の試行として送り直す。
        frame("fail", "d2", "t2"),
        frame("e1", "d3", "t3"),
        frame("fail", "d4", "t4"),
    ]])
    .await;
    let tickets = ticket_server(&socket.url, 200).await;
    let app = app(&tickets.uri());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let attempts = Arc::new(AtomicUsize::new(0));
    let cancel = CancellationToken::new();
    let task = {
        let (calls, attempts, cancel) = (calls.clone(), attempts.clone(), cancel.clone());
        tokio::spawn(async move {
            app.connect(
                move |event: AppEvent| {
                    let calls = calls.clone();
                    let attempts = attempts.clone();
                    async move {
                        if event.id == "fail" && attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                            return Err::<(), BoxError>("first attempt fails".into());
                        }
                        calls.lock().unwrap().push(event.id);
                        Ok(())
                    }
                },
                cancel,
            )
            .await
        })
    };
    let mut acks = Vec::new();
    for _ in 0..3 {
        acks.push(next_ack(&mut socket).await.1);
    }
    let mut ids: Vec<_> = acks
        .iter()
        .map(|ack| ack["ack"].as_str().unwrap().to_owned())
        .collect();
    ids.sort();
    assert_eq!(
        ids,
        ["d1", "d3", "d4"],
        "d2 failed and must not be acknowledged"
    );
    for ack in &acks {
        let n = &ack["ack"].as_str().unwrap()[1..];
        assert_eq!(ack["ack_token"], format!("t{n}"));
    }
    let mut calls = calls.lock().unwrap().clone();
    calls.sort();
    assert_eq!(calls, ["e1", "fail"]);
    cancel.cancel();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(socket.connections.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn reports_connections_acknowledgements_and_failures_to_the_observer() {
    let mut socket = socket_server(vec![
        vec![frame("e1", "d1", "t1"), frame("fail", "d2", "t2"), None],
        vec![],
    ])
    .await;
    let tickets = ticket_server(&socket.url, 200).await;
    let observed = Arc::new(Mutex::new(Vec::new()));
    let sink = observed.clone();
    let app = ZooApp::builder(tickets.uri(), Credentials::new("a", "r"))
        .socket_observer(move |event| sink.lock().unwrap().push(event))
        .build()
        .unwrap();
    let cancel = CancellationToken::new();
    let task = {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            app.connect(
                |event: AppEvent| async move {
                    if event.id == "fail" {
                        return Err::<(), BoxError>("handler failed".into());
                    }
                    Ok(())
                },
                cancel,
            )
            .await
        })
    };
    assert_eq!(next_ack(&mut socket).await.1["ack"], "d1");
    // 2 本目の接続ができるまで待つ。
    tokio::time::timeout(Duration::from_secs(10), async {
        while socket.connections.load(Ordering::SeqCst) < 2
            || observed
                .lock()
                .unwrap()
                .iter()
                .filter(|e| **e == SocketEvent::Connected)
                .count()
                < 2
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    cancel.cancel();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let observed = observed.lock().unwrap().clone();
    assert_eq!(observed.first(), Some(&SocketEvent::Connected));
    assert!(observed.contains(&SocketEvent::Acknowledged {
        event_id: "e1".into(),
        event_type: "message.created".into(),
        attempt: 1,
        occurred_at: "2026-12-12T00:00:00Z".into(),
    }));
    assert!(observed.contains(&SocketEvent::NotAcknowledged {
        event_id: "fail".into(),
        event_type: "message.created".into(),
        attempt: 1,
    }));
    let disconnects = observed
        .iter()
        .filter(|e| matches!(e, SocketEvent::Disconnected { .. }))
        .count();
    assert_eq!(disconnects, 2, "{observed:?}");
    assert_eq!(
        observed.last(),
        Some(&SocketEvent::Disconnected { error: None })
    );
}

#[tokio::test]
async fn reconnects_with_a_new_ticket_after_the_socket_closes() {
    let mut socket = socket_server(vec![
        vec![frame("e1", "d1", "t1"), None],
        vec![frame("e2", "d2", "t2")],
    ])
    .await;
    let tickets = ticket_server(&socket.url, 200).await;
    let app = app(&tickets.uri());
    let cancel = CancellationToken::new();
    let (done_tx, done_rx) = oneshot::channel();
    let done_tx = Arc::new(Mutex::new(Some(done_tx)));
    let task = {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            app.connect(
                move |event: AppEvent| {
                    let done_tx = done_tx.clone();
                    async move {
                        if event.id == "e2"
                            && let Some(tx) = done_tx.lock().unwrap().take()
                        {
                            let _ = tx.send(());
                        }
                        Ok::<_, BoxError>(())
                    }
                },
                cancel,
            )
            .await
        })
    };
    assert_eq!(
        next_ack(&mut socket).await,
        (0, json!({ "ack": "d1", "ack_token": "t1" }))
    );
    tokio::time::timeout(Duration::from_secs(10), done_rx)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        next_ack(&mut socket).await,
        (1, json!({ "ack": "d2", "ack_token": "t2" }))
    );
    let tickets_requested = tickets
        .received_requests()
        .await
        .unwrap()
        .iter()
        .filter(|r| r.url.path() == "/api/apps/v1/socket-ticket")
        .count();
    assert_eq!(
        tickets_requested, 2,
        "each connection uses a new single-use ticket"
    );
    cancel.cancel();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn stops_when_the_app_is_no_longer_authorized() {
    let tickets = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/socket-ticket"))
        .respond_with(
            ResponseTemplate::new(403).set_body_json(json!({ "error": "App is disabled" })),
        )
        .expect(1)
        .mount(&tickets)
        .await;
    let app = app(&tickets.uri());
    let result = tokio::time::timeout(
        Duration::from_secs(5),
        app.connect(
            |_| async { Ok::<_, BoxError>(()) },
            CancellationToken::new(),
        ),
    )
    .await
    .unwrap();
    assert_eq!(result.unwrap_err().status(), Some(403));
}

#[tokio::test]
async fn cancellation_stops_reconnecting() {
    let tickets = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/apps/v1/socket-ticket"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({ "error": "unavailable" })))
        .mount(&tickets)
        .await;
    let app = app(&tickets.uri());
    let cancel = CancellationToken::new();
    let task = {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            app.connect(|_| async { Ok::<_, BoxError>(()) }, cancel)
                .await
        })
    };
    tokio::time::sleep(Duration::from_millis(1200)).await;
    cancel.cancel();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let attempts = tickets.received_requests().await.unwrap().len();
    assert!(
        (2..=4).contains(&attempts),
        "backs off between attempts: {attempts}"
    );
}

/// 時間を止めたランタイムで、何も返さない（ping にも pong を返さない）サーバーとの接続が、
/// 最後に届いてから 75 秒で切れたとみなされ、接続し直すことを確かめる。
#[tokio::test(start_paused = true)]
async fn reconnects_when_nothing_arrives_for_the_idle_timeout() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let socket_url = format!("ws://{}/socket", listener.local_addr().unwrap());
    let (accepted_tx, mut accepted) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _)) = listener.accept().await {
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            ws.send(Message::Text(
                json!({"type":"hello","version":1}).to_string().into(),
            ))
            .await
            .unwrap();
            let _ = accepted_tx.send(tokio::time::Instant::now());
            // 読まずに持ち続ける（ping に pong を返さない）。
            held.push(ws);
        }
    });
    let tickets = ticket_server(&socket_url, 200).await;
    // 止めた時間は、実際の通信を待つ間にも次の時刻へ進む。HTTP の時間制限・接続の再利用の
    // タイマーが時間を進めないよう、それらの無いクライアントを使う。
    let http = reqwest::Client::builder()
        .pool_max_idle_per_host(0)
        .pool_idle_timeout(None)
        .build()
        .unwrap();
    let app = ZooApp::builder(tickets.uri(), Credentials::new("a", "r"))
        .http_client(http)
        .build()
        .unwrap();
    let cancel = CancellationToken::new();
    let task = {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            app.connect(|_| async { Ok::<_, BoxError>(()) }, cancel)
                .await
        })
    };
    let first = accepted.recv().await.unwrap();
    let second = accepted.recv().await.unwrap();
    let gap = second - first;
    // 75 秒の期限 + 再接続の待ち（0.25〜0.5 秒）。ping の間隔で判定すると 90 秒になる。
    assert!(
        gap >= Duration::from_secs(75) && gap < Duration::from_secs(77),
        "{gap:?}"
    );
    cancel.cancel();
    task.await.unwrap().unwrap();
}
