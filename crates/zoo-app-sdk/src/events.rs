//! イベントの受信: 重複排除（`dispatch`）と WebSocket での受信・ACK・再接続（`connect`）。

use crate::client::{Inner, ObserverFn, ZooApp};
use crate::error::{BoxError, Error, Result, SharedError};
use crate::types::{AppEvent, Delivery};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use futures_util::{Sink, SinkExt, StreamExt};
use serde_json::json;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::sync::{Arc, PoisonError};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::{Instant, MissedTickBehavior};
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_util::sync::CancellationToken;

/// プロセス内で覚えておく処理済みのイベント ID の数（TypeScript の SDK と同じ）。
const SEEN_LIMIT: usize = 1000;
const INITIAL_BACKOFF: Duration = Duration::from_millis(500);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
/// 接続中に ping を送る間隔。サーバーは ping に pong を返す。
const PING_INTERVAL: Duration = Duration::from_secs(30);
/// 最後に届いてからこの間なにも届かなければ（pong も含む）、切れたとみなして接続し直す。
/// ping の間隔とは別に、期限の時刻で判定する。
const IDLE_TIMEOUT: Duration = Duration::from_secs(75);
/// 接続の確立（TCP・TLS・Upgrade の応答）を待つ上限。過ぎたら切れたとみなして接続し直す。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// この時間より長く続いた接続が切れたときだけ、バックオフを初めに戻す。接続してすぐ切られる
/// 状態（Upgrade 後のセッションの確認の失敗など）が続くときは、待ち時間を延ばし続ける。
const STABLE_CONNECTION: Duration = Duration::from_secs(30);
/// どの [`FRAME_WINDOW`] をとっても、送るフレーム（ACK と ping の合計）をこの数までにする。上限までは
/// 間を空けずに送り、超える分だけ待たせる。Zoo は 1 秒に 20 を超えるフレームを受けると接続を閉じる
/// （`backend/domains/apps/src/delivery.rs` の `FrameBudget`）ので、1 フレームの余裕を残す。
const FRAME_LIMIT: usize = 19;
/// フレームを数える窓。Zoo の窓（1 秒）より 100 ミリ秒長くし、届くまでの揺れで受信の時刻が詰まっても
/// Zoo の 1 秒に [`FRAME_LIMIT`] を超えて入らないようにする。1 秒あたり約 17.3 フレームを送れるので、
/// Zoo が 1 秒に最大 16 件を配信し続けても、その ACK と ping（30 秒ごと）の待ち行列は伸びない。
const FRAME_WINDOW: Duration = Duration::from_millis(1100);
/// 止めるときに Close を送るのを待つ上限。
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

/// 再起動をまたいでイベントの重複を除く、永続の記録（TypeScript の SDK の `EventStore`）。
///
/// `has` はハンドラーの前、`mark` はハンドラーが成功した後に呼ぶ。どちらかが失敗すると ACK せず、
/// Zoo が再送する。副作用そのものも冪等にしておく。
pub trait EventStore: Send + Sync + 'static {
    fn has<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, std::result::Result<bool, BoxError>>;
    fn mark<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, std::result::Result<(), BoxError>>;
}

/// WebSocket の受信の状態の通知（[`crate::ZooAppBuilder::socket_observer`]）。監視（接続の有無・ACK の遅れ）に使う。
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum SocketEvent {
    /// WebSocket が接続した。
    Connected,
    /// 接続していた WebSocket が切れた。`error` は切れた理由（秘密の値は含まない）。
    /// 取り消しやサーバーからの正常な切断では `None`。
    Disconnected { error: Option<String> },
    /// 配信を処理して ACK を送り終えた（重複排除で処理を省いた配信も含む）。送信の間隔の制御で
    /// 待った後に知らせる。
    Acknowledged {
        event_id: String,
        event_type: String,
        /// Zoo の試行の回数（1 が初回。2 以上は再送）。
        attempt: u32,
        /// イベントの発生時刻（RFC 3339）。ACK までの遅れの計測に使う。
        occurred_at: String,
    },
    /// ハンドラーは成功したが、ACK を送る前に接続が切れた（停止・切断・送信の失敗）ので、ACK を
    /// 捨てた（Zoo が再送し、重複排除で済ませる）。
    AckDropped {
        event_id: String,
        event_type: String,
        attempt: u32,
    },
    /// ハンドラーか `EventStore` が失敗して、ACK しなかった（Zoo が再送する）。
    NotAcknowledged {
        event_id: String,
        event_type: String,
        attempt: u32,
    },
}

#[derive(Clone)]
enum Failure {
    Handler(SharedError),
    Store(SharedError),
}

type Pending = Shared<BoxFuture<'static, std::result::Result<(), Failure>>>;

/// 処理済みの直近のイベント ID と、処理中のイベントの共有の処理。
#[derive(Default)]
pub(crate) struct Dedup {
    seen: HashSet<String>,
    order: VecDeque<String>,
    in_flight: HashMap<String, Pending>,
}

impl Dedup {
    fn remember(&mut self, id: String) {
        if self.seen.insert(id.clone()) {
            self.order.push_back(id);
        }
        while self.order.len() > SEEN_LIMIT {
            if let Some(old) = self.order.pop_front() {
                self.seen.remove(&old);
            }
        }
    }
}

fn shared(error: BoxError) -> SharedError {
    SharedError(Arc::from(error))
}

/// 処理中の予約。落とすと（成功・失敗・panic のどれでも）予約を外し、成功なら処理済みとして覚える。
/// 外すのと覚えるのを 1 つのロックの中で行い、どちらにも無い隙間を作らない。
struct InFlight {
    inner: Arc<Inner>,
    key: String,
    succeeded: bool,
}

impl Drop for InFlight {
    fn drop(&mut self) {
        let mut dedup = self
            .inner
            .dedup
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        dedup.in_flight.remove(&self.key);
        if self.succeeded {
            dedup.remember(std::mem::take(&mut self.key));
        }
    }
}

/// 1 件の処理の本体: 処理済みの確認、`EventStore` の確認、ハンドラー、`EventStore` への記録。
async fn process<F, Fut, E>(
    inner: &Inner,
    key: &str,
    event: AppEvent,
    handler: F,
) -> std::result::Result<(), Failure>
where
    F: FnOnce(AppEvent) -> Fut,
    Fut: Future<Output = std::result::Result<(), E>>,
    E: Into<BoxError>,
{
    let seen = inner
        .dedup
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .seen
        .contains(key);
    if seen {
        return Ok(());
    }
    if let Some(store) = &inner.event_store
        && store
            .has(key)
            .await
            .map_err(|e| Failure::Store(shared(e)))?
    {
        return Ok(());
    }
    handler(event)
        .await
        .map_err(|e| Failure::Handler(shared(e.into())))?;
    if let Some(store) = &inner.event_store {
        store
            .mark(key)
            .await
            .map_err(|e| Failure::Store(shared(e)))?;
    }
    Ok(())
}

impl ZooApp {
    fn observe(&self, event: SocketEvent) {
        if let Some(observer) = &self.inner.observer {
            observer(event);
        }
    }

    /// 1 件の配信を処理する。同じイベント ID の処理は、このクライアントの中で 1 つにまとめる
    /// （同時に届いたものは同じ結果を待つ）。直近 1,000 件と `EventStore` で処理済みのものは、
    /// ハンドラーを呼ばずに成功を返す。HTTP で受けた配信にも使える。
    ///
    /// 処理は tokio のタスクで行うので、返る `Future` を途中で捨ててもハンドラーは最後まで動き、
    /// 成功すれば処理済みとして覚える。ハンドラーが panic したとき（タスクが動く前に捨てられたときも）は
    /// [`Error::Handler`] を返し、再送では処理し直す。tokio のランタイムの中で呼ぶ。
    pub async fn dispatch<F, Fut, E>(&self, delivery: &Delivery, handler: F) -> Result<()>
    where
        F: FnOnce(AppEvent) -> Fut + Send + 'static,
        Fut: Future<Output = std::result::Result<(), E>> + Send + 'static,
        E: Into<BoxError>,
    {
        let id = delivery.event.id.clone();
        let pending = {
            let mut dedup = self
                .inner
                .dedup
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if dedup.seen.contains(&id) {
                return Ok(());
            }
            if let Some(pending) = dedup.in_flight.get(&id) {
                pending.clone()
            } else {
                // 永続の記録を読む前に ID を予約する（遅い・失敗した読み取りも共有する）。
                // 結果はタスクから通路で受け取るので、タスクを作る前に予約できる。
                let (done_tx, done_rx) = oneshot::channel();
                let pending = async move {
                    done_rx.await.unwrap_or_else(|_| {
                        Err(Failure::Handler(shared(
                            "event handler panicked or was aborted".into(),
                        )))
                    })
                }
                .boxed()
                .shared();
                dedup.in_flight.insert(id.clone(), pending.clone());
                drop(dedup);
                // 予約を外すガードは、予約の後（ロックを放した後）に作ってタスクに渡す。タスクが
                // 一度も動かずに捨てられても（ランタイムの停止など）、ハンドラーが panic しても、
                // ガードが落ちて予約を外し、待っている呼び出しには失敗が届く。
                let guard = InFlight {
                    inner: self.inner.clone(),
                    key: id,
                    succeeded: false,
                };
                let event = delivery.event.clone();
                tokio::spawn(async move {
                    let mut guard = guard;
                    let result = process(&guard.inner, &guard.key, event, handler).await;
                    guard.succeeded = result.is_ok();
                    // 処理済みとして覚えてから結果を渡す（再送が処理中にも処理済みにも無い隙間を作らない）。
                    drop(guard);
                    let _ = done_tx.send(result);
                });
                pending
            }
        };
        pending.await.map_err(|failure| match failure {
            Failure::Handler(e) => Error::Handler(e),
            Failure::Store(e) => Error::EventStore(e),
        })
    }

    /// WebSocket でイベントを受け続ける。ハンドラーが成功してから ACK する（失敗は ACK せず、Zoo が再送する）。
    ///
    /// 切断されると、指数バックオフ（0.5 秒から最大 30 秒、ジッター付き）で接続し直す。バックオフは、
    /// 30 秒より長く続いた接続が切れたときだけ初めに戻す。`cancel` で止めると
    /// `Ok(())` を返す。チケットの取得が 401・403（資格情報の失効・App の無効化）になったときはエラーを返す。
    /// 再起動をまたぐ重複排除には [`EventStore`] を設定する。
    pub async fn connect<H, Fut, E>(&self, handler: H, cancel: CancellationToken) -> Result<()>
    where
        H: Fn(AppEvent) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = std::result::Result<(), E>> + Send + 'static,
        E: Into<BoxError> + 'static,
    {
        let handler = Arc::new(handler);
        let mut backoff = INITIAL_BACKOFF;
        while !cancel.is_cancelled() {
            let mut connected_at = None;
            let result = self.run_socket(&handler, &cancel, &mut connected_at).await;
            if connected_at.is_some_and(|at: Instant| at.elapsed() >= STABLE_CONNECTION) {
                backoff = INITIAL_BACKOFF;
            }
            match result {
                Ok(()) => {}
                Err(Error::Api(error)) if matches!(error.status, 401 | 403) => {
                    return Err(Error::Api(error));
                }
                Err(error) => {
                    tracing::warn!(error = %error, "Zoo event socket failed; reconnecting")
                }
            }
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = tokio::time::sleep(jitter(backoff)) => {}
            }
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
        Ok(())
    }

    async fn run_socket<H, Fut, E>(
        &self,
        handler: &Arc<H>,
        cancel: &CancellationToken,
        connected_at: &mut Option<Instant>,
    ) -> Result<()>
    where
        H: Fn(AppEvent) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = std::result::Result<(), E>> + Send + 'static,
        E: Into<BoxError> + 'static,
    {
        let ticket = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            ticket = self.socket_ticket() => ticket?,
        };
        let mut url = reqwest::Url::parse(&self.inner.base)
            .and_then(|base| base.join(&ticket.path))
            .map_err(|_| Error::Invalid("socket path"))?;
        let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
        url.set_scheme(scheme)
            .map_err(|()| Error::Invalid("socket path"))?;
        url.query_pairs_mut().append_pair("ticket", &ticket.ticket);
        let connecting = tokio::time::timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::connect_async(url.as_str()),
        );
        let (socket, _) = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            socket = connecting => socket.map_err(|_| Error::SocketTimeout)??,
        };
        *connected_at = Some(Instant::now());
        self.observe(SocketEvent::Connected);
        let result = self.receive(socket, handler, cancel).await;
        self.observe(SocketEvent::Disconnected {
            error: result.as_ref().err().map(ToString::to_string),
        });
        result
    }

    async fn receive<H, Fut, E>(
        &self,
        socket: tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        handler: &Arc<H>,
        cancel: &CancellationToken,
    ) -> Result<()>
    where
        H: Fn(AppEvent) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = std::result::Result<(), E>> + Send + 'static,
        E: Into<BoxError> + 'static,
    {
        let (sink, mut stream) = socket.split();
        let (ack_tx, ack_rx) = mpsc::unbounded_channel::<Ack>();
        // 送信は別のタスクで行い、送信が滞っている間も受信の期限とキャンセルを見る。このタスクを
        // 抜けるとき（期限切れ・エラー）は送信のタスクも捨てる（送信の途中のソケットは使わない）。
        let stop = cancel.child_token();
        let mut writer = AbortOnDrop(tokio::spawn(write_frames(sink, ack_rx, stop.clone())));
        let mut last_frame = Instant::now();
        loop {
            tokio::select! {
                _ = cancel.cancelled() => {
                    // 送信のタスクは Close を送って（上限付き）終わる。
                    let _ = (&mut writer.0).await;
                    return Ok(());
                }
                written = &mut writer.0 => {
                    // 送信に失敗した。止めたとき（`cancel`）は Ok で終わる。
                    return written.unwrap_or(Ok(()));
                }
                _ = tokio::time::sleep_until(last_frame + IDLE_TIMEOUT) => {
                    return Err(Error::SocketTimeout);
                }
                frame = stream.next() => {
                    last_frame = Instant::now();
                    match frame {
                        None | Some(Ok(Message::Close(_))) => return Ok(()),
                        Some(Err(error)) => return Err(error.into()),
                        Some(Ok(Message::Text(text))) => {
                            let Some(delivery) = read_delivery(&text) else {
                                continue;
                            };
                            let app = self.clone();
                            let handler = handler.clone();
                            let ack_tx = ack_tx.clone();
                            tokio::spawn(async move {
                                let frame = json!({ "ack": delivery.delivery_id, "ack_token": delivery.ack_token }).to_string();
                                let event_type = delivery.event.event_type.clone();
                                let attempt = delivery.attempt;
                                match app.dispatch(&delivery, move |event| handler(event)).await {
                                    // 切断後の ACK は捨てる（Zoo が再送し、重複排除で済ませる）。捨てたことは
                                    // `Ack` が落ちるときに `AckDropped` で知らせる。
                                    Ok(()) => drop(ack_tx.send(Ack {
                                        frame,
                                        event_id: delivery.event.id.clone(),
                                        event_type,
                                        attempt,
                                        occurred_at: delivery.event.occurred_at.clone(),
                                        observer: app.inner.observer.clone(),
                                        sent: false,
                                    })),
                                    Err(error) => {
                                        tracing::warn!(
                                            event_id = %delivery.event.id,
                                            delivery_id = %delivery.delivery_id,
                                            error = %error,
                                            "Zoo event was not acknowledged"
                                        );
                                        app.observe(SocketEvent::NotAcknowledged {
                                            event_id: delivery.event.id.clone(),
                                            event_type,
                                            attempt,
                                        });
                                    }
                                }
                            });
                        }
                        Some(Ok(_)) => {}
                    }
                }
            }
        }
    }
}

/// 送る ACK。送り終えたら [`SocketEvent::Acknowledged`] を知らせ、送れずに落ちたとき（切断・送信の
/// 失敗・停止で待ち行列に残ったもの）は [`SocketEvent::AckDropped`] を知らせる。
pub(crate) struct Ack {
    frame: String,
    event_id: String,
    event_type: String,
    attempt: u32,
    occurred_at: String,
    observer: Option<Arc<ObserverFn>>,
    sent: bool,
}

impl Ack {
    fn sent(mut self) {
        self.sent = true;
        if let Some(observer) = &self.observer {
            observer(SocketEvent::Acknowledged {
                event_id: std::mem::take(&mut self.event_id),
                event_type: std::mem::take(&mut self.event_type),
                attempt: self.attempt,
                occurred_at: std::mem::take(&mut self.occurred_at),
            });
        }
    }
}

impl Drop for Ack {
    fn drop(&mut self) {
        if !self.sent
            && let Some(observer) = &self.observer
        {
            observer(SocketEvent::AckDropped {
                event_id: std::mem::take(&mut self.event_id),
                event_type: std::mem::take(&mut self.event_type),
                attempt: self.attempt,
            });
        }
    }
}

#[cfg(test)]
impl From<String> for Ack {
    fn from(frame: String) -> Self {
        Self {
            frame,
            event_id: String::new(),
            event_type: String::new(),
            attempt: 1,
            occurred_at: String::new(),
            observer: None,
            sent: false,
        }
    }
}

/// 落とすとタスクを止める。
struct AbortOnDrop<T>(JoinHandle<T>);

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// 送ったフレームの時刻（直近 [`FRAME_WINDOW`] の分）。上限に達するまでは待たずに送り、超える分だけ
/// 窓の中で最も古いフレームが [`FRAME_WINDOW`] 前になるまで待たせる。
#[derive(Default)]
struct FrameBudget {
    sent: VecDeque<Instant>,
}

impl FrameBudget {
    /// 次のフレームを送ってよい時刻。
    fn next_slot(&mut self, now: Instant) -> Instant {
        while self
            .sent
            .front()
            .is_some_and(|&at| at + FRAME_WINDOW <= now)
        {
            self.sent.pop_front();
        }
        match self.sent.front() {
            Some(&oldest) if self.sent.len() >= FRAME_LIMIT => oldest + FRAME_WINDOW,
            _ => now,
        }
    }

    /// 送り終えた時刻を記録する（送り始めより遅いので、受け手での間隔を短く見積もらない）。
    fn record(&mut self, at: Instant) {
        self.sent.push_back(at);
        while self.sent.len() > FRAME_LIMIT {
            self.sent.pop_front();
        }
    }
}

/// ACK と ping を送る。どの [`FRAME_WINDOW`] も [`FRAME_LIMIT`] フレームまでにする（Zoo の受信の上限を
/// 超えない）。
/// `stop` で止めると、送信の途中でなければ Close を送って（[`CLOSE_TIMEOUT`] まで）終わる。
async fn write_frames<S>(
    mut sink: S,
    mut acks: mpsc::UnboundedReceiver<Ack>,
    stop: CancellationToken,
) -> Result<()>
where
    S: Sink<Message, Error = tungstenite::Error> + Unpin,
{
    let mut ping = tokio::time::interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut budget = FrameBudget::default();
    loop {
        let (message, ack) = tokio::select! {
            _ = stop.cancelled() => break,
            Some(ack) = acks.recv() => (Message::Text(ack.frame.clone().into()), Some(ack)),
            _ = ping.tick() => (Message::Ping(Default::default()), None),
        };
        let slot = budget.next_slot(Instant::now());
        let send = async {
            tokio::time::sleep_until(slot).await;
            sink.send(message).await
        };
        tokio::select! {
            // 送信の途中で止めたソケットには Close も送らない（呼び出し側が捨てる）。
            _ = stop.cancelled() => return Ok(()),
            sent = send => sent?,
        }
        budget.record(Instant::now());
        if let Some(ack) = ack {
            ack.sent();
        }
    }
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, sink.send(Message::Close(None))).await;
    Ok(())
}

/// 届いた文字のフレームを配信として読む。hello・goodbye・presence などの制御は配信ではないので
/// 読み飛ばす。`delivery_id` があるのに配信として読めないもの（Zoo との形の食い違い）は、ACK できず
/// 再送が続くので警告を出す。本文や読み取りのエラーの文は秘密の値を含みうるので出さない。
fn read_delivery(text: &str) -> Option<Delivery> {
    let value: serde_json::Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!(
                category = ?error.classify(),
                "Zoo sent a WebSocket frame that is not JSON; ignoring it"
            );
            return None;
        }
    };
    let delivery_id = value.get("delivery_id")?.as_str().map(str::to_owned);
    match serde_json::from_value::<Delivery>(value) {
        Ok(delivery) => Some(delivery),
        Err(error) => {
            tracing::warn!(
                delivery_id = delivery_id.as_deref().unwrap_or("<not a string>"),
                category = ?error.classify(),
                "Zoo sent a delivery this SDK could not read; it is not acknowledged"
            );
            None
        }
    }
}

/// 待ち時間を半分〜そのままの範囲でずらし、多数の App が同時に接続し直さないようにする。
fn jitter(base: Duration) -> Duration {
    let fraction = (uuid::Uuid::new_v4().as_u128() % 1000) as f64 / 1000.0;
    base.mul_f64(0.5 + fraction / 2.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jitter_stays_within_half_and_full() {
        for _ in 0..100 {
            let wait = jitter(Duration::from_secs(10));
            assert!(wait >= Duration::from_secs(5) && wait <= Duration::from_secs(10));
        }
    }

    #[test]
    fn reads_deliveries_and_skips_control_frames() {
        assert!(read_delivery(r#"{"type":"hello","version":1}"#).is_none());
        assert!(read_delivery("not json").is_none());
        assert!(read_delivery(r#"{"delivery_id":"d","ack_token":"secret"}"#).is_none());
    }

    /// 送れないまま止まる送信先（相手が読まない・書き込みが滞る）。
    struct StalledSink;

    impl Sink<Message> for StalledSink {
        type Error = tungstenite::Error;
        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
        fn start_send(
            self: std::pin::Pin<&mut Self>,
            _: Message,
        ) -> std::result::Result<(), Self::Error> {
            unreachable!("never ready")
        }
        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
    }

    #[tokio::test(start_paused = true)]
    async fn stopping_ends_a_stalled_send() {
        let (acks, ack_rx) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let writer = tokio::spawn(write_frames(StalledSink, ack_rx, stop.clone()));
        acks.send("ack".to_owned().into()).unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!writer.is_finished(), "the send is stalled");
        stop.cancel();
        tokio::time::timeout(CLOSE_TIMEOUT, writer)
            .await
            .expect("stopping does not wait for the stalled send")
            .unwrap()
            .unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn the_close_frame_waits_only_briefly() {
        let (_acks, ack_rx) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let writer = tokio::spawn(write_frames(StalledSink, ack_rx, stop.clone()));
        stop.cancel();
        let started = Instant::now();
        tokio::time::timeout(CLOSE_TIMEOUT * 2, writer)
            .await
            .expect("the Close frame has a time limit")
            .unwrap()
            .unwrap();
        assert!(started.elapsed() <= CLOSE_TIMEOUT);
    }

    type Sent = Arc<std::sync::Mutex<Vec<(Instant, Message)>>>;

    /// 送ったフレームと、その時刻を記録する送信先。
    fn recording_sink() -> (impl Sink<Message, Error = tungstenite::Error> + Unpin, Sent) {
        let sent = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = Box::pin(futures_util::sink::unfold(
            sent.clone(),
            |sent, message: Message| async move {
                sent.lock().unwrap().push((Instant::now(), message));
                Ok::<_, tungstenite::Error>(sent)
            },
        ));
        (sink, sent)
    }

    /// どの `FRAME_WINDOW` の窓にも `FRAME_LIMIT` を超えるフレームが無いことを確かめる。
    fn assert_within_budget(times: &[Instant]) {
        for (i, &start) in times.iter().enumerate() {
            let in_window = times[i..]
                .iter()
                .take_while(|&&at| at < start + FRAME_WINDOW)
                .count();
            assert!(
                in_window <= FRAME_LIMIT,
                "{in_window} frames within 1 second"
            );
        }
    }

    /// Zoo が滞留を 1 秒に 16 件ずつ配信し続けても、その ACK と ping の待ち行列が伸びず、
    /// どの ACK も 3 秒のリースのうちに送れる。
    #[tokio::test(start_paused = true)]
    async fn acks_keep_up_with_the_full_delivery_rate() {
        let (sink, sent) = recording_sink();
        let (acks, ack_rx) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let writer = tokio::spawn(write_frames(sink, ack_rx, stop.clone()));
        let start = Instant::now();
        let mut queued = HashMap::new();
        // ping（30 秒ごと）が 2 回入る 65 秒の間、毎秒 16 件の ACK を出す。
        for second in 0..65u64 {
            tokio::time::sleep_until(start + Duration::from_secs(second)).await;
            for i in 0..16 {
                let ack = format!("{second}-{i}");
                queued.insert(ack.clone(), Instant::now());
                acks.send(ack.into()).unwrap();
            }
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
        stop.cancel();
        writer.await.unwrap().unwrap();

        let sent = sent.lock().unwrap();
        let frames: Vec<_> = sent
            .iter()
            .filter(|(_, message)| !matches!(message, Message::Close(_)))
            .collect();
        let pings = frames
            .iter()
            .filter(|(_, message)| matches!(message, Message::Ping(_)))
            .count();
        assert_eq!(pings, 2);
        let mut slowest = Duration::ZERO;
        let mut slowest_at_the_end = Duration::ZERO;
        for (at, message) in &frames {
            if let Message::Text(ack) = message {
                let delay = *at - queued[ack.as_str()];
                slowest = slowest.max(delay);
                if *at - start >= Duration::from_secs(60) {
                    slowest_at_the_end = slowest_at_the_end.max(delay);
                }
            }
        }
        assert_eq!(frames.len() - pings, 65 * 16, "every ACK is sent");
        // 窓の上限まで間を空けずに送るので、待つのは 1 秒ごとの塊の一部だけで、1 秒を超えない。
        assert!(slowest < Duration::from_secs(1), "{slowest:?}");
        // 遅れは積み上がらない（最後の数秒も初めと同じ範囲に収まる）。
        assert!(
            slowest_at_the_end < Duration::from_secs(1),
            "{slowest_at_the_end:?}"
        );
        assert_within_budget(&frames.iter().map(|(at, _)| *at).collect::<Vec<_>>());
    }

    /// 上限を超える分だけを待たせ、どの 1 秒も上限までにする。
    #[tokio::test(start_paused = true)]
    async fn frames_over_the_budget_wait_for_the_window() {
        let (sink, sent) = recording_sink();
        let (acks, ack_rx) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let writer = tokio::spawn(write_frames(sink, ack_rx, stop.clone()));
        let start = Instant::now();
        for i in 0..40 {
            acks.send(i.to_string().into()).unwrap();
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
        stop.cancel();
        writer.await.unwrap().unwrap();

        let sent = sent.lock().unwrap();
        let times: Vec<_> = sent
            .iter()
            .filter(|(_, message)| matches!(message, Message::Text(_)))
            .map(|(at, _)| *at)
            .collect();
        assert_eq!(times.len(), 40);
        let after = |window: u32| {
            times
                .iter()
                .filter(|&&at| at - start >= FRAME_WINDOW * window)
                .count()
        };
        assert_eq!(
            times.len() - after(1),
            FRAME_LIMIT,
            "the first window is sent at once"
        );
        assert_eq!(after(1) - after(2), FRAME_LIMIT, "the next window waits");
        assert_eq!(after(2), 40 - 2 * FRAME_LIMIT);
        assert_within_budget(&times);
    }

    #[test]
    fn remembers_only_the_latest_event_ids() {
        let mut dedup = Dedup::default();
        for i in 0..=SEEN_LIMIT {
            dedup.remember(i.to_string());
        }
        assert_eq!(dedup.seen.len(), SEEN_LIMIT);
        assert!(!dedup.seen.contains("0"));
        assert!(dedup.seen.contains(&SEEN_LIMIT.to_string()));
    }
}
