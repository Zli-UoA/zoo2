//! イベントの受信: 重複排除（`dispatch`）と WebSocket での受信・ACK・再接続（`connect`）。

use crate::client::ZooApp;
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
/// 届くものが無い間に ping を送る間隔。サーバーは ping に pong を返す。
const PING_INTERVAL: Duration = Duration::from_secs(30);
/// この間なにも届かなければ（pong も含む）、切れたとみなして接続し直す。
const IDLE_TIMEOUT: Duration = Duration::from_secs(75);

/// 再起動をまたいでイベントの重複を除く、永続の記録（TypeScript の SDK の `EventStore`）。
///
/// `has` はハンドラーの前、`mark` はハンドラーが成功した後に呼ぶ。どちらかが失敗すると ACK せず、
/// Zoo が再送する。副作用そのものも冪等にしておく。
pub trait EventStore: Send + Sync + 'static {
    fn has<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, std::result::Result<bool, BoxError>>;
    fn mark<'a>(&'a self, event_id: &'a str) -> BoxFuture<'a, std::result::Result<(), BoxError>>;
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

impl ZooApp {
    /// 1 件の配信を処理する。同じイベント ID の処理は、このクライアントの中で 1 つにまとめる
    /// （同時に届いたものは同じ結果を待つ）。直近 1,000 件と `EventStore` で処理済みのものは、
    /// ハンドラーを呼ばずに成功を返す。HTTP で受けた配信にも使える。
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
                    let inner = self.inner.clone();
                    let event = delivery.event.clone();
                    let key = id.clone();
                    let pending = async move {
                        let result = async {
                            let seen = inner
                                .dedup
                                .lock()
                                .unwrap_or_else(PoisonError::into_inner)
                                .seen
                                .contains(&key);
                            if seen {
                                return Ok(());
                            }
                            if let Some(store) = &inner.event_store
                                && store
                                    .has(&key)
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
                                    .mark(&key)
                                    .await
                                    .map_err(|e| Failure::Store(shared(e)))?;
                            }
                            Ok(())
                        }
                        .await;
                        let mut dedup = inner.dedup.lock().unwrap_or_else(PoisonError::into_inner);
                        if result.is_ok() {
                            dedup.remember(key.clone());
                        }
                        dedup.in_flight.remove(&key);
                        result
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
        let (mut sink, mut stream) = socket.split();
        let (ack_tx, mut ack_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let mut ping = tokio::time::interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL);
        let mut last_frame = Instant::now();
        loop {
            tokio::select! {
                _ = cancel.cancelled() => {
                    let _ = sink.send(Message::Close(None)).await;
                    return Ok(());
                }
                Some(ack) = ack_rx.recv() => sink.send(Message::Text(ack.into())).await?,
                _ = ping.tick() => {
                    if last_frame.elapsed() >= IDLE_TIMEOUT {
                        return Err(Error::SocketTimeout);
                    }
                    sink.send(Message::Ping(Default::default())).await?;
                }
                frame = stream.next() => {
                    last_frame = Instant::now();
                    match frame {
                        None | Some(Ok(Message::Close(_))) => return Ok(()),
                        Some(Err(error)) => return Err(error.into()),
                        Some(Ok(Message::Text(text))) => {
                            // hello・goodbye・presence などの制御は配信ではないので読み飛ばす。
                            let Ok(delivery) = serde_json::from_str::<Delivery>(&text) else {
                                continue;
                            };
                            let app = self.clone();
                            let handler = handler.clone();
                            let ack_tx = ack_tx.clone();
                            tokio::spawn(async move {
                                let ack = json!({ "ack": delivery.delivery_id, "ack_token": delivery.ack_token }).to_string();
                                match app.dispatch(&delivery, move |event| handler(event)).await {
                                    // 切断後の ACK は捨てる（Zoo が再送し、重複排除で済ませる）。
                                    Ok(()) => drop(ack_tx.send(ack)),
                                    Err(error) => tracing::warn!(
                                        event_id = %delivery.event.id,
                                        delivery_id = %delivery.delivery_id,
                                        error = %error,
                                        "Zoo event was not acknowledged"
                                    ),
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
