//! 起動・接続・停止の流れ。
//!
//! 1. HTTP（`/healthz`・`/metrics`）を先に開く。接続の設定が無ければ、それだけで停止を待つ。
//! 2. DB に接続してマイグレーションを適用する（失敗したら間隔を空けて試し直す）。
//! 3. 資格情報を用意する（DB の値。DB が空か、DB の値が拒まれていて Secret が別の値なら bootstrap）。
//! 4. `GET /auth` で確かめてから WebSocket で接続し、イベントを処理して（リマインダー。[`crate::reminders`]）、
//!    ログとメトリクスに記録して ACK する。資格情報の更新は DB の行ロックで直列化する（[`Store::refresh`]）。
//!    定期的に `GET /auth` で確かめる。接続している間は、リマインダーの発火のループも動かす。
//! 5. SIGTERM では、新しい配信を断り（ACK せず、Zoo が再送する）、発火のループに新しい投稿を取らせず、
//!    処理中の配信の ACK と投稿中の発火を待ってから切断する。待つ間も受信を続ける（ACK の送信・pong の
//!    受信を止めない）。

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use zoo_app_sdk::{AppEvent, BoxError, Error as SdkError, SocketEvent, ZooApp};

use crate::config::{Config, Connection};
use crate::crypto::Cipher;
use crate::metrics::Metrics;
use crate::reminders::store::{Limits, ReminderStore};
use crate::reminders::{Reminders, Settings, fire};
use crate::state::{State, Status};
use crate::store::{Flushed, REFRESH_TOKEN_TTL_SECONDS, Refreshed, Seeded, Store, StoreError};

/// 人の対応を待つ状態（資格情報なし・失効・App の無効化）で、DB と Zoo を確かめ直す間隔。
const RECHECK: Duration = Duration::from_secs(300);
const INITIAL_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// 停止のときの最後の保存が失敗したときに、停止の期限まで試し直す間隔。
const FINAL_SAVE_RETRY: Duration = Duration::from_millis(200);
/// 停止で `/healthz`・`/metrics` のサーバーが接続を閉じ終わるのを待つ上限。
const HTTP_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

/// 起動した zoobot。
pub struct Running {
    pub http_addr: SocketAddr,
    pub status: Status,
    task: JoinHandle<anyhow::Result<()>>,
}

impl Running {
    /// 停止（`shutdown` の取り消し）まで待つ。
    pub async fn wait(self) -> anyhow::Result<()> {
        self.task.await?
    }
}

pub async fn start(config: Config, shutdown: CancellationToken) -> anyhow::Result<Running> {
    let metrics = Metrics::new();
    let initial = if config.connection.is_some() {
        State::Starting
    } else {
        State::Disabled
    };
    let status = Status::new(metrics, initial);
    let listener = TcpListener::bind(config.http_addr).await?;
    let http_addr = listener.local_addr()?;
    let http_stop = CancellationToken::new();
    let server = tokio::spawn(crate::health::serve(
        listener,
        status.clone(),
        http_stop.clone(),
    ));
    let supervisor_status = status.clone();
    let task = tokio::spawn(async move {
        let result = match config.connection.clone() {
            None => {
                tracing::warn!(
                    "ZOO_URL, DATABASE_URL and ZOOBOT_TOKEN_ENCRYPTION_KEY are not set; zoobot does not connect to Zoo"
                );
                shutdown.cancelled().await;
                Ok(())
            }
            Some(connection) => {
                if config.public_url.is_none() {
                    // 相対パスのリンクは Web・デスクトップでしか開けない（Android・TUI は絶対 URL だけをリンクにする）。
                    tracing::warn!(
                        "ZOOBOT_PUBLIC_URL is not set; message links in reminders are relative and cannot be opened on Android or the TUI"
                    );
                }
                Supervisor {
                    connection,
                    status: supervisor_status,
                    shutdown,
                    shutdown_grace: config.shutdown_grace,
                    credential_check: config.credential_check,
                    settings: Settings {
                        default_time_zone: config.default_time_zone.clone(),
                        public_url: config.public_url.clone(),
                        limits: Limits::default(),
                    },
                    unsaved_retry: config.unsaved_retry,
                    stop_deadline: OnceLock::new(),
                }
                .run()
                .await
            }
        };
        http_stop.cancel();
        // 開いたままの接続（keep-alive など）が残っても、停止を長く止めない。
        let mut server = server;
        match tokio::time::timeout(HTTP_SHUTDOWN_TIMEOUT, &mut server).await {
            Ok(Ok(Ok(()))) => result,
            Ok(Ok(Err(error))) => result.and(Err(error.into())),
            Ok(Err(error)) => result.and(Err(error.into())),
            Err(_) => {
                tracing::warn!(
                    "the /healthz and /metrics server did not stop in time; closing its connections"
                );
                server.abort();
                let _ = server.await;
                result
            }
        }
    });
    Ok(Running {
        http_addr,
        status,
        task,
    })
}

/// セッション（1 回の認証と接続）の終わり方。
enum End {
    Shutdown,
    /// 401。資格情報が拒まれた（DB に `rejected_at` が付いていれば新しい bootstrap が要る）。
    Unauthorized,
    /// 403（承認待ち以外）。scope が足りないなど。
    Forbidden,
    /// 403 `APP_PENDING_APPROVAL`。資格情報は有効で、App が再承認を待っている。
    AwaitingApproval,
    /// 通信の失敗など。間隔を空けて試し直す。
    Failed(String),
}

fn classify(error: &SdkError) -> End {
    match error.status() {
        Some(401) => End::Unauthorized,
        Some(403) => forbidden(error),
        _ => End::Failed(error.to_string()),
    }
}

/// 403 を、承認待ち（資格情報は有効）とそれ以外に分ける。
fn forbidden(error: &SdkError) -> End {
    if error.api().and_then(|api| api.code()) == Some(PENDING_APPROVAL) {
        End::AwaitingApproval
    } else {
        End::Forbidden
    }
}

/// Zoo が、有効な資格情報に再承認待ちを知らせるエラーコード（docs/apps.md の「標準 App」）。
const PENDING_APPROVAL: &str = "APP_PENDING_APPROVAL";

enum Prepared {
    Ready(zoo_app_sdk::Credentials, i64),
    NoCredentials,
    Invalid,
}

struct Supervisor {
    connection: Connection,
    status: Status,
    shutdown: CancellationToken,
    shutdown_grace: Duration,
    credential_check: Duration,
    settings: Settings,
    unsaved_retry: Duration,
    /// 停止を待つ期限（停止の通知を最初に扱ったときから `shutdown_grace`）。ACK の待ちと、交換中の
    /// 資格情報の保存の待ちで共有する。
    stop_deadline: OnceLock<tokio::time::Instant>,
}

impl Supervisor {
    fn stop_deadline(&self) -> tokio::time::Instant {
        *self
            .stop_deadline
            .get_or_init(|| tokio::time::Instant::now() + self.shutdown_grace)
    }

    fn metrics(&self) -> &Metrics {
        self.status.metrics()
    }

    /// `duration` だけ待つ。停止なら false。
    async fn wait(&self, duration: Duration) -> bool {
        tokio::select! {
            _ = self.shutdown.cancelled() => false,
            _ = tokio::time::sleep(duration) => true,
        }
    }

    async fn run(self) -> anyhow::Result<()> {
        let cipher = Cipher::new(self.connection.encryption_key);
        let mut backoff = INITIAL_BACKOFF;
        let store = loop {
            let attempt = async {
                let store = Store::connect(&self.connection.database_url, cipher.clone())
                    .await?
                    .with_unsaved_gauge(self.metrics().credentials_unsaved.clone())
                    // 停止の通知を受けたら、すぐに新しい交換を止める。SDK の更新は呼び出し元の終了後も別の
                    // タスクで続くので、行ロックを待っていた更新が、停止の後に交換を始めないようにする。
                    .with_stop_token(self.shutdown.clone());
                store.migrate().await?;
                Ok::<_, crate::store::StoreError>(store)
            };
            // 接続・マイグレーション（advisory lock を待つことがある）の途中でも、停止で抜ける。
            let attempted = tokio::select! {
                _ = self.shutdown.cancelled() => return Ok(()),
                attempted = attempt => attempted,
            };
            match attempted {
                Ok(store) => break store,
                Err(error) => {
                    self.storage_failed(&error, State::Starting);
                    if !self.wait(backoff).await {
                        return Ok(());
                    }
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                }
            }
        };
        let saver = tokio::spawn(save_unsaved_credentials(store.clone(), self.unsaved_retry));
        let reminders = Arc::new(Reminders::new(
            ReminderStore::new(store.pool().clone()),
            self.settings.clone(),
            self.metrics().clone(),
        ));
        let result = self.sessions(&store, &reminders).await;
        // 保存のやり直しのタスクが終わる（`unsaved` のロックを放す）まで待ってから、最後の保存を試す。
        saver.abort();
        let _ = saver.await;
        store.stop_exchanges();
        // 停止の前に交換を始めた更新は、SDK のタスクで続いている。古い更新トークンは使い切っているので、
        // 停止の期限までは、新しい資格情報を保存し終えるのを待つ。
        let deadline = self.stop_deadline();
        if tokio::time::timeout_at(deadline, store.wait_for_exchange())
            .await
            .is_err()
        {
            tracing::error!(
                "zoobot stopped while saving its refreshed app credentials; a new token may be required"
            );
        }
        // 保存できていない資格情報があれば、止まる前に、停止の期限まで保存を試す（保存のやり直しの
        // タスクは止めた）。有無はロックを待たずに見るので、ほかの処理がロックを持っていても見落とさない。
        // 1 回の試みは行ロックの待ちを `lock_timeout`（5 秒）で打ち切るので、失敗しても期限までは
        // 間を空けて試し直す（行ロックが 5 秒より後に外れても保存できる）。
        if store.has_unsaved() {
            let saved = tokio::time::timeout_at(deadline, async {
                loop {
                    match store.flush_unsaved().await {
                        Ok(flushed) => return flushed,
                        Err(error) => {
                            tracing::warn!(error = %error, "zoobot could not save its refreshed app credentials while stopping; retrying");
                            tokio::time::sleep(FINAL_SAVE_RETRY).await;
                        }
                    }
                }
            })
            .await;
            match saved {
                Ok(Flushed::Saved) => {
                    tracing::info!("zoobot saved its refreshed app credentials before stopping")
                }
                Ok(_) => {}
                Err(_) => tracing::error!(
                    "zoobot stopped without saving its refreshed app credentials; a new token may be required"
                ),
            }
        }
        // 停止で途中で捨てた問い合わせ（ロック待ちなど）の接続があっても、閉じるのを待ち続けない。
        if tokio::time::timeout(Duration::from_secs(5), store.close())
            .await
            .is_err()
        {
            tracing::warn!("zoobot stopped before its database connections closed");
        }
        result
    }

    /// DB の失敗を記録する。待っても直らない失敗（checksum の不一致・復号の失敗）は `storage_error` に、
    /// それ以外は `otherwise` にする。どちらも呼び出し側が間隔（最大 60 秒）を空けて試し直す。
    fn storage_failed(&self, error: &StoreError, otherwise: State) {
        if error.needs_operator() {
            tracing::error!(
                error = %error,
                "zoobot cannot use its database until an operator fixes it (see apps/zoobot/README.md); retrying"
            );
            self.status.set(State::StorageError);
        } else {
            tracing::warn!(error = %error, "zoobot could not use its database; retrying");
            self.status.set(otherwise);
        }
    }

    async fn prepare(&self, store: &Store) -> Result<Prepared, StoreError> {
        // 前の接続で更新して保存できなかった資格情報があれば、先に保存する。保存できなければ、DB の値
        // （交換済みで使えない）ではなく、メモリの資格情報で接続する（Zoo が拒んだものなら失効として待つ）。
        if let Err(error) = store.flush_unsaved().await {
            if store.unsaved_rejected().await {
                tracing::warn!(error = %error, "zoobot cannot save that Zoo rejected its unsaved app credentials yet");
                return Ok(Prepared::Invalid);
            }
            if let Some((credentials, refresh_expires_at)) = store.unsaved_with_expiry().await {
                tracing::warn!(error = %error, "zoobot still cannot save its refreshed app credentials; using them from memory");
                return Ok(Prepared::Ready(credentials, refresh_expires_at));
            }
        }
        if let Some(bootstrap) = &self.connection.bootstrap {
            match store.seed(bootstrap).await? {
                Seeded::Inserted => {
                    tracing::info!("stored the bootstrap app credentials in an empty database")
                }
                Seeded::Replaced => {
                    tracing::info!("replaced rejected app credentials with a new bootstrap token")
                }
                Seeded::ReplacedUnreadable => tracing::warn!(
                    "the stored app credentials could not be decrypted with ZOOBOT_TOKEN_ENCRYPTION_KEY; replaced them with the bootstrap token"
                ),
                Seeded::DifferentSecretIgnored => tracing::warn!(
                    "the bootstrap token differs from the stored credentials, but those are still valid; using the stored credentials (revoke the old credential to switch)"
                ),
                Seeded::SameSecret | Seeded::Exhausted => {}
            }
        }
        Ok(match store.load().await? {
            None => Prepared::NoCredentials,
            Some(stored) if stored.rejected => Prepared::Invalid,
            Some(stored) => {
                let expires = stored.refresh_expires_at();
                Prepared::Ready(stored.credentials, expires)
            }
        })
    }

    async fn sessions(&self, store: &Store, reminders: &Arc<Reminders>) -> anyhow::Result<()> {
        let mut backoff = INITIAL_BACKOFF;
        while !self.shutdown.is_cancelled() {
            // `storage_error` は、試し直しの間も（直るまで）変えない。
            if self.status.get() != State::StorageError {
                self.status.set(State::Starting);
            }
            // 行ロックの待ち（別のトランザクションが資格情報の行を持ったまま）の途中でも、停止で抜ける。
            let prepared = tokio::select! {
                _ = self.shutdown.cancelled() => break,
                prepared = self.prepare(store) => prepared,
            };
            let prepared = match prepared {
                Ok(prepared) => {
                    if self.status.get() == State::StorageError {
                        self.status.set(State::Starting);
                    }
                    prepared
                }
                Err(error) => {
                    self.storage_failed(&error, State::Reconnecting);
                    if !self.wait(backoff).await {
                        break;
                    }
                    backoff = (backoff * 2).min(MAX_BACKOFF);
                    continue;
                }
            };
            let (credentials, refresh_expires) = match prepared {
                Prepared::Ready(credentials, expires) => (credentials, expires),
                Prepared::NoCredentials => {
                    tracing::warn!(
                        "no app credentials: issue a token for zoobot and set ZOOBOT_BOOTSTRAP_ACCESS_TOKEN and ZOOBOT_BOOTSTRAP_REFRESH_TOKEN"
                    );
                    self.metrics().credentials_valid.set(0);
                    self.metrics().refresh_expires.set(0);
                    self.status.set(State::NoCredentials);
                    if !self.wait(RECHECK).await {
                        break;
                    }
                    continue;
                }
                Prepared::Invalid => {
                    tracing::error!(
                        "Zoo rejected the stored app credentials: issue a new token for zoobot, update the bootstrap secret and restart"
                    );
                    self.metrics().credentials_valid.set(0);
                    self.status.set(State::CredentialsInvalid);
                    if !self.wait(RECHECK).await {
                        break;
                    }
                    continue;
                }
            };
            self.metrics().refresh_expires.set(refresh_expires);
            let (end, authenticated) = self.session(store, reminders, credentials).await;
            if authenticated {
                backoff = INITIAL_BACKOFF;
            }
            match end {
                End::Shutdown => break,
                End::Unauthorized => {
                    self.metrics().credentials_valid.set(0);
                    tracing::warn!("Zoo rejected the app credentials");
                    // DB に `rejected_at` が付いていれば、次の prepare が bootstrap の置き換えか失効を判断する。
                }
                End::Forbidden => {
                    tracing::error!("Zoo refused zoobot (403); an administrator must fix the app");
                    self.status.set(State::AppDisabled);
                    if !self.wait(RECHECK).await {
                        break;
                    }
                    continue;
                }
                // 資格情報は有効なまま（rejected_at を付けない）。承認の後、同じ資格情報で接続し直す。
                End::AwaitingApproval => {
                    tracing::warn!(
                        "zoobot is awaiting approval in Zoo (403 APP_PENDING_APPROVAL); an administrator must approve it"
                    );
                    self.status.set(State::AwaitingApproval);
                    if !self.wait(RECHECK).await {
                        break;
                    }
                    continue;
                }
                End::Failed(error) => {
                    tracing::warn!(error = %error, "zoobot lost its connection to Zoo; retrying");
                }
            }
            self.status.set(State::Reconnecting);
            if !self.wait(backoff).await {
                break;
            }
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
        self.status.set(State::Stopping);
        Ok(())
    }

    /// 1 回の認証と接続。戻り値の 2 つ目は、認証まで成功したか。
    async fn session(
        &self,
        store: &Store,
        reminders: &Arc<Reminders>,
        credentials: zoo_app_sdk::Credentials,
    ) -> (End, bool) {
        let in_flight = InFlight::default();
        // WebSocket の接続状態（発火のループは接続している間だけ動く）。
        let (connected_tx, connected) = tokio::sync::watch::channel(false);
        let app = match self.build_app(store, credentials, &in_flight, connected_tx) {
            Ok(app) => app,
            Err(error) => return (End::Failed(error.to_string()), false),
        };
        let auth = tokio::select! {
            _ = self.shutdown.cancelled() => return (End::Shutdown, false),
            auth = app.auth() => auth,
        };
        match auth {
            Ok(info) => {
                self.metrics().credentials_valid.set(1);
                if let Some(bot) = &info.bot_user_id {
                    reminders.set_bot_user(bot);
                }
                tracing::info!(
                    app_id = %info.app_id,
                    installation_id = %info.installation_id,
                    bot_user_id = info.bot_user_id.as_deref().unwrap_or(""),
                    "zoobot authenticated with Zoo"
                );
            }
            Err(error) => return (classify(&error), false),
        }
        self.status.set(State::Reconnecting);

        // 発火のループは、認証できたセッションの間に、WebSocket が接続している間だけ動かす（投稿に資格情報が
        // 要る。切断中は Zoo の障害の間に再試行の上限を使い切らないよう待つ）。
        let fire_stop = CancellationToken::new();
        let fire_task = tokio::spawn(fire::run(
            reminders.clone(),
            app.clone(),
            fire_stop.clone(),
            connected,
        ));

        let connect_cancel = CancellationToken::new();
        let handler = {
            let in_flight = in_flight.clone();
            let metrics = self.metrics().clone();
            let reminders = reminders.clone();
            let app = app.clone();
            move |event: AppEvent| {
                let in_flight = in_flight.clone();
                let metrics = metrics.clone();
                let reminders = reminders.clone();
                let app = app.clone();
                async move {
                    if !in_flight.insert(&event.id, &metrics) {
                        return Err::<(), BoxError>(
                            "zoobot is stopping; Zoo will redeliver the event".into(),
                        );
                    }
                    // 本文・`data` の値はログに出さない。
                    tracing::info!(
                        event_id = %event.id,
                        event_type = %event.event_type,
                        channel_id = event.channel_id.as_deref().unwrap_or(""),
                        actor_id = event.actor_id.as_deref().unwrap_or(""),
                        occurred_at = %event.occurred_at,
                        "zoobot received an event"
                    );
                    if let Err(error) = reminders.handle(&app, &event).await {
                        // ACK しない（Zoo が再送する。処理は冪等）。ACK 待ちからは NotAcknowledged で外れる。
                        tracing::warn!(
                            event_id = %event.id,
                            event_type = %event.event_type,
                            error = %error,
                            status = match &error {
                                crate::reminders::HandleError::Zoo(e) => e.status().unwrap_or(0),
                                crate::reminders::HandleError::Db(_) => 0,
                            },
                            "zoobot could not handle an event; Zoo will redeliver it"
                        );
                        return Err(Box::new(error) as BoxError);
                    }
                    Ok(())
                }
            }
        };
        let mut shutdown_started = None;
        let connect = app.connect(handler, connect_cancel.clone());
        tokio::pin!(connect);
        let checks = credential_checks(app.clone(), self.credential_check, self.metrics().clone());
        tokio::pin!(checks);

        let end = tokio::select! {
            result = &mut connect => match result {
                Err(error) => classify(&error),
                Ok(()) => End::Failed("the event connection ended".into()),
            },
            end = &mut checks => {
                connect_cancel.cancel();
                let _ = connect.await;
                end
            }
            _ = self.shutdown.cancelled() => {
                self.status.set(State::Stopping);
                in_flight.close();
                // 発火のループにも、新しい投稿を取らせない（投稿中のものは下で待つ）。
                fire_stop.cancel();
                shutdown_started = Some(tokio::time::Instant::now());
                // 待つ間も接続を動かし続ける（受信の期限・pong・送信のタスクの結果を見る）。接続が先に
                // 終わったら（切断）、残りの ACK は送られないので待たない。
                let ended = tokio::select! {
                    drained = in_flight.drain(
                        self.stop_deadline().saturating_duration_since(tokio::time::Instant::now()),
                    ) => {
                        if !drained {
                            tracing::warn!(
                                pending = in_flight.len(),
                                "zoobot stopped before acknowledging every event; Zoo will redeliver them"
                            );
                        }
                        false
                    }
                    _ = &mut connect => true,
                };
                if !ended {
                    connect_cancel.cancel();
                    let _ = connect.await;
                }
                End::Shutdown
            }
        };
        self.metrics().socket_connected.set(0);
        // 発火のループに新しい投稿を取らせず、投稿中のものを待つ（打ち切った投稿はリースの後に再試行される）。
        // 停止では、処理中の配信を待つ間（上）も投稿は進んでいるので、停止の開始から数えて上限までにする。
        fire_stop.cancel();
        let deadline =
            shutdown_started.unwrap_or_else(tokio::time::Instant::now) + self.shutdown_grace;
        let mut fire_task = fire_task;
        if tokio::time::timeout_at(deadline, &mut fire_task)
            .await
            .is_err()
        {
            // JoinHandle を捨てるだけではタスクが動き続け、次のセッションのループと重なるので、止める。
            fire_task.abort();
            let _ = fire_task.await;
            tracing::warn!(
                "zoobot stopped while posting a reminder; it will be retried with the same id"
            );
        }
        (end, true)
    }

    fn build_app(
        &self,
        store: &Store,
        credentials: zoo_app_sdk::Credentials,
        in_flight: &InFlight,
        connected: tokio::sync::watch::Sender<bool>,
    ) -> zoo_app_sdk::Result<ZooApp> {
        let refresher = {
            let store = store.clone();
            let metrics = self.metrics().clone();
            move |stale: zoo_app_sdk::Credentials, exchange: zoo_app_sdk::TokenExchange| {
                let store = store.clone();
                let metrics = metrics.clone();
                async move {
                    match store.refresh(&stale, &exchange).await {
                        Ok((credentials, outcome)) => {
                            let result = match outcome {
                                Refreshed::Exchanged => {
                                    metrics
                                        .refresh_expires
                                        .set(now_unix() + REFRESH_TOKEN_TTL_SECONDS);
                                    tracing::info!("zoobot refreshed its app credentials");
                                    "refreshed"
                                }
                                Refreshed::Unsaved => {
                                    metrics
                                        .refresh_expires
                                        .set(now_unix() + REFRESH_TOKEN_TTL_SECONDS);
                                    tracing::error!(
                                        "zoobot refreshed its app credentials but could not save them; keeping them in memory and retrying the save"
                                    );
                                    "unsaved"
                                }
                                Refreshed::Adopted => "adopted",
                            };
                            metrics.refreshes.with_label_values(&[result]).inc();
                            Ok(credentials)
                        }
                        Err(error) => {
                            let result = if error.status() == Some(401) {
                                metrics.credentials_valid.set(0);
                                "rejected"
                            } else {
                                "error"
                            };
                            metrics.refreshes.with_label_values(&[result]).inc();
                            tracing::warn!(error = %error, result, "zoobot could not refresh its app credentials");
                            Err(error)
                        }
                    }
                }
            }
        };
        let observer = {
            let status = self.status.clone();
            let in_flight = in_flight.clone();
            move |event: SocketEvent| {
                match &event {
                    SocketEvent::Connected => {
                        connected.send_replace(true);
                    }
                    SocketEvent::Disconnected { .. } => {
                        connected.send_replace(false);
                    }
                    _ => {}
                }
                observe(&status, &in_flight, event)
            }
        };
        ZooApp::builder(self.connection.zoo_url.clone(), credentials)
            .refresh_with(refresher)
            .socket_observer(observer)
            .build()
    }
}

fn observe(status: &Status, in_flight: &InFlight, event: SocketEvent) {
    let metrics = status.metrics();
    match event {
        SocketEvent::Connected => {
            metrics.socket_connected.set(1);
            metrics.socket_connections.inc();
            if status.get() != State::Stopping {
                status.set(State::Connected);
            }
            tracing::info!("zoobot connected to the Zoo event socket");
        }
        SocketEvent::Disconnected { error } => {
            metrics.socket_connected.set(0);
            metrics
                .socket_disconnects
                .with_label_values(&[if error.is_some() { "error" } else { "closed" }])
                .inc();
            // 切断後の ACK は送られない（Zoo が再送する）ので、待たない。
            in_flight.clear(metrics);
            if status.get() != State::Stopping {
                status.set(State::Reconnecting);
                tracing::warn!(
                    error = error.as_deref().unwrap_or(""),
                    "zoobot was disconnected from the Zoo event socket; reconnecting"
                );
            }
        }
        SocketEvent::Acknowledged {
            event_id,
            event_type,
            attempt,
            occurred_at,
        } => {
            in_flight.remove(&event_id, metrics);
            metrics
                .events
                .with_label_values(&[Metrics::event_label(&event_type), "acked"])
                .inc();
            if attempt > 1 {
                metrics.redeliveries.inc();
            }
            let now = jiff::Timestamp::now();
            if let Ok(occurred) = occurred_at.parse::<jiff::Timestamp>() {
                let delay = now.duration_since(occurred).as_secs_f64().max(0.0);
                metrics.ack_delay.observe(delay);
            }
            metrics.last_ack.set(now.as_second());
        }
        SocketEvent::NotAcknowledged {
            event_id,
            event_type,
            ..
        } => {
            in_flight.remove(&event_id, metrics);
            metrics
                .events
                .with_label_values(&[Metrics::event_label(&event_type), "not_acked"])
                .inc();
        }
        // 処理したが、ACK の前に接続が切れた（切断後に終わったハンドラーを含む）。Zoo が再送する。
        SocketEvent::AckDropped {
            event_id,
            event_type,
            ..
        } => {
            in_flight.remove(&event_id, metrics);
            metrics
                .events
                .with_label_values(&[Metrics::event_label(&event_type), "ack_dropped"])
                .inc();
        }
        _ => {}
    }
}

/// 定期的な `GET /auth`。アクセストークンが切れていれば、ここで更新される（更新トークンも入れ替わる）。
async fn credential_checks(app: ZooApp, interval: Duration, metrics: Metrics) -> End {
    let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
    loop {
        ticker.tick().await;
        match app.auth().await {
            Ok(_) => {
                metrics.credential_checks.with_label_values(&["ok"]).inc();
                metrics.credentials_valid.set(1);
            }
            Err(error) => match error.status() {
                Some(401) => {
                    metrics
                        .credential_checks
                        .with_label_values(&["unauthorized"])
                        .inc();
                    return End::Unauthorized;
                }
                Some(403) => {
                    metrics
                        .credential_checks
                        .with_label_values(&["forbidden"])
                        .inc();
                    return forbidden(&error);
                }
                _ => {
                    metrics
                        .credential_checks
                        .with_label_values(&["error"])
                        .inc();
                    tracing::warn!(error = %error, "zoobot could not check its app credentials");
                }
            },
        }
    }
}

/// Zoo で更新したが DB に保存できなかった資格情報の保存を、間隔を空けてやり直す。
/// `zoobot_credentials_unsaved` は、Store が保存の経路によらず更新する。
async fn save_unsaved_credentials(store: Store, interval: Duration) {
    let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
    loop {
        ticker.tick().await;
        match store.flush_unsaved().await {
            Ok(Flushed::Nothing) => {}
            Ok(Flushed::Saved) => {
                tracing::info!("zoobot saved its refreshed app credentials");
            }
            Ok(Flushed::Superseded) => {
                tracing::warn!(
                    "the stored app credentials were replaced while zoobot could not save its refreshed ones; the stored ones are used from the next connection"
                );
            }
            Err(error) => {
                tracing::warn!(error = %error, "zoobot still cannot save its refreshed app credentials");
            }
        }
    }
}

fn now_unix() -> i64 {
    jiff::Timestamp::now().as_second()
}

/// ハンドラーが処理して、まだ ACK を送っていない配信（イベント ID）。停止のときに ACK を待つ。
/// 停止の判定（`closed`）と登録を同じロックの中で行い、閉じた後に登録されたものを待ち漏らさない。
/// ゲージも同じロックの中で更新し、並んだ更新の順序が入れ替わって実際の件数とずれないようにする。
#[derive(Clone, Default)]
struct InFlight(Arc<Mutex<InFlightState>>);

#[derive(Default)]
struct InFlightState {
    ids: HashSet<String>,
    closed: bool,
}

impl InFlight {
    fn with<T>(&self, f: impl FnOnce(&mut InFlightState) -> T) -> T {
        f(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }

    /// ACK 待ちに加える。停止を始めた後（`close` の後）なら加えずに false を返す。
    fn insert(&self, id: &str, metrics: &Metrics) -> bool {
        self.with(|state| {
            if state.closed {
                return false;
            }
            state.ids.insert(id.to_owned());
            metrics.handlers_in_flight.set(state.ids.len() as i64);
            true
        })
    }

    fn remove(&self, id: &str, metrics: &Metrics) {
        self.with(|state| {
            state.ids.remove(id);
            metrics.handlers_in_flight.set(state.ids.len() as i64);
        });
    }

    fn clear(&self, metrics: &Metrics) {
        self.with(|state| {
            state.ids.clear();
            metrics.handlers_in_flight.set(0);
        });
    }

    /// 新しい配信を受け付けないようにする。この後は `insert` が false を返す。
    fn close(&self) {
        self.with(|state| state.closed = true);
    }

    fn len(&self) -> usize {
        self.with(|state| state.ids.len())
    }

    /// 空になるまで待つ。`limit` を過ぎたら false。
    async fn drain(&self, limit: Duration) -> bool {
        tokio::time::timeout(limit, async {
            while self.len() > 0 {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn api_error(status: u16, body: serde_json::Value) -> SdkError {
        zoo_app_sdk::ZooError {
            status,
            message: "refused".into(),
            body,
            retry_after: None,
        }
        .into()
    }

    /// 承認待ち（403 `APP_PENDING_APPROVAL`）は、資格情報の拒否（401。`rejected_at` を付けて止まる）とも、
    /// ほかの 403 とも分ける。承認待ちは資格情報を残して確かめ直し、承認の後に同じ資格情報で接続し直す。
    #[test]
    fn pending_approval_is_not_a_credential_rejection() {
        let pending = api_error(
            403,
            serde_json::json!({"error": "awaiting", "code": "APP_PENDING_APPROVAL"}),
        );
        assert!(matches!(classify(&pending), End::AwaitingApproval));
        let forbidden = api_error(403, serde_json::json!({"error": "Missing scope"}));
        assert!(matches!(classify(&forbidden), End::Forbidden));
        let rejected = api_error(
            401,
            serde_json::json!({"error": "Invalid or consumed OAuth grant"}),
        );
        assert!(matches!(classify(&rejected), End::Unauthorized));
        assert_eq!(State::AwaitingApproval.as_str(), "awaiting_approval");
        assert!(State::ALL.contains(&State::AwaitingApproval));
    }

    /// 停止を始めた後のハンドラーは ACK 待ちに加えず、ゲージも実際の件数に合わせる。
    #[test]
    fn closed_in_flight_rejects_new_handlers() {
        let metrics = Metrics::new();
        let in_flight = InFlight::default();
        assert!(in_flight.insert("before", &metrics));
        in_flight.close();
        assert!(!in_flight.insert("after", &metrics));
        assert_eq!(in_flight.len(), 1);
        assert_eq!(metrics.handlers_in_flight.get(), 1);
        in_flight.remove("before", &metrics);
        assert_eq!(metrics.handlers_in_flight.get(), 0);
    }

    /// 切断後に終わったハンドラーの配信は、ACK を捨てた通知で「ACK 待ち」から外す。
    #[test]
    fn dropped_acks_leave_no_handlers_in_flight() {
        let status = Status::new(Metrics::new(), State::Connected);
        let in_flight = InFlight::default();
        observe(
            &status,
            &in_flight,
            SocketEvent::Disconnected { error: None },
        );
        // 切断の後に動いたハンドラー。
        assert!(in_flight.insert("late", status.metrics()));
        assert_eq!(status.metrics().handlers_in_flight.get(), 1);
        observe(
            &status,
            &in_flight,
            SocketEvent::AckDropped {
                event_id: "late".into(),
                event_type: "message.created".into(),
                attempt: 1,
            },
        );
        assert_eq!(in_flight.len(), 0);
        assert_eq!(status.metrics().handlers_in_flight.get(), 0);
        assert!(
            status
                .metrics()
                .render()
                .contains("zoobot_events_total{result=\"ack_dropped\",type=\"message.created\"} 1")
        );
    }
}
