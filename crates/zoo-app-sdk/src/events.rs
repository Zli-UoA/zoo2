//! イベントの受信: 重複排除（`dispatch`）と WebSocket での受信・ACK・再接続（`connect`）。

use crate::client::{Inner, ZooApp};
use crate::error::{BoxError, Error, Result, SharedError};
use crate::types::{AppEvent, Delivery};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::sync::{Arc, PoisonError};
use std::time::Duration;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;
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
    /// 配信を処理して ACK を送った（重複排除で処理を省いた配信も含む）。
    Acknowledged {
        event_id: String,
        event_type: String,
        /// Zoo の試行の回数（1 が初回。2 以上は再送）。
        attempt: u32,
        /// イベントの発生時刻（RFC 3339）。ACK までの遅れの計測に使う。
        occurred_at: String,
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
    /// 成功すれば処理済みとして覚える。ハンドラーが panic したときは [`Error::Handler`] を返し、
    /// 再送では処理し直す。tokio のランタイムの中で呼ぶ。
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
            match dedup.in_flight.get(&id) {
                Some(pending) => pending.clone(),
                None => {
                    // 永続の記録を読む前に ID を予約する（遅い・失敗した読み取りも共有する）。
                    // 予約の解除はタスクの中のガードが行うので、呼び出し側が捨てられても、
                    // ハンドラーが panic しても残らない。ロックを持ったまま予約するので、
                    // タスクが先に終わっても解除が予約より先になることはない。
                    let inner = self.inner.clone();
                    let event = delivery.event.clone();
                    let key = id.clone();
                    let task = tokio::spawn(async move {
                        let mut guard = InFlight {
                            inner: inner.clone(),
                            key: key.clone(),
                            succeeded: false,
                        };
                        let result = process(&inner, &key, event, handler).await;
                        guard.succeeded = result.is_ok();
                        result
                    });
                    let pending = async move {
                        task.await.unwrap_or_else(|error| {
                            let message = if error.is_panic() {
                                "event handler panicked"
                            } else {
                                "event handler was aborted"
                            };
                            Err(Failure::Handler(shared(message.into())))
                        })
                    }
                    .boxed()
                    .shared();
                    dedup.in_flight.insert(id, pending.clone());
                    pending
                }
            }
        };
        pending.await.map_err(|failure| match failure {
            Failure::Handler(e) => Error::Handler(e),
            Failure::Store(e) => Error::EventStore(e),
        })
    }

    /// WebSocket でイベントを受け続ける。ハンドラーが成功してから ACK する（失敗は ACK せず、Zoo が再送する）。
    ///
    /// 切断されると、指数バックオフ（0.5 秒から最大 30 秒、ジッター付き）で接続し直す。`cancel` で止めると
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
            match self.run_socket(&handler, &cancel, &mut backoff).await {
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
        backoff: &mut Duration,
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
        let (socket, _) = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            socket = tokio_tungstenite::connect_async(url.as_str()) => socket?,
        };
        *backoff = INITIAL_BACKOFF;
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
        let (mut sink, mut stream) = socket.split();
        let (ack_tx, mut ack_rx) = tokio::sync::mpsc::unbounded_channel::<(String, SocketEvent)>();
        let mut ping = tokio::time::interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL);
        let mut last_frame = Instant::now();
        loop {
            tokio::select! {
                _ = cancel.cancelled() => {
                    let _ = sink.send(Message::Close(None)).await;
                    return Ok(());
                }
                Some((ack, acknowledged)) = ack_rx.recv() => {
                    sink.send(Message::Text(ack.into())).await?;
                    self.observe(acknowledged);
                }
                _ = ping.tick() => sink.send(Message::Ping(Default::default())).await?,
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
                                let ack = json!({ "ack": delivery.delivery_id, "ack_token": delivery.ack_token }).to_string();
                                let event_type = delivery.event.event_type.clone();
                                let attempt = delivery.attempt;
                                match app.dispatch(&delivery, move |event| handler(event)).await {
                                    // 切断後の ACK は捨てる（Zoo が再送し、重複排除で済ませる）。
                                    Ok(()) => drop(ack_tx.send((ack, SocketEvent::Acknowledged {
                                        event_id: delivery.event.id.clone(),
                                        event_type,
                                        attempt,
                                        occurred_at: delivery.event.occurred_at.clone(),
                                    }))),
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
