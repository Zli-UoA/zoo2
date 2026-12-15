//! App API のクライアント（TypeScript の SDK の `ZooApp`）。

use crate::error::{BoxError, Error, Result, SharedError, ZooError};
use crate::events::{Dedup, EventStore, SocketEvent};
use crate::types::{
    AuthInfo, Created, Credentials, PostGrant, PostMessage, Shape, SocketTicket, Surface,
};
use futures_util::future::BoxFuture;
use reqwest::header::{CONTENT_TYPE, RETRY_AFTER};
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::fmt;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::Duration;
use zoo_components::Document;

/// 401・429 を含めた 1 回の API 呼び出しの試行回数（TypeScript の SDK と同じ）。
const ATTEMPTS: usize = 3;
/// 429 の `Retry-After` を待つ上限。
const MAX_RETRY_AFTER: Duration = Duration::from_secs(60);

pub(crate) type SaveFn =
    dyn Fn(Credentials) -> BoxFuture<'static, std::result::Result<(), BoxError>> + Send + Sync;

pub(crate) type RefreshFn =
    dyn Fn(Credentials, TokenExchange) -> BoxFuture<'static, Result<Credentials>> + Send + Sync;

pub(crate) type ObserverFn = dyn Fn(SocketEvent) + Send + Sync;

/// 更新トークンを Zoo で交換する処理（`POST /api/apps/oauth/token`）。[`ZooAppBuilder::refresh_with`]
/// の中から呼ぶ。更新トークンは単回使用なので、交換した結果は必ず保存する。
#[derive(Clone)]
pub struct TokenExchange {
    http: reqwest::Client,
    base: String,
}

impl fmt::Debug for TokenExchange {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TokenExchange")
            .field("base_url", &self.base)
            .finish_non_exhaustive()
    }
}

impl TokenExchange {
    /// [`ZooApp`] を介さずに使うとき（保存先の管理ツールやテスト）の組み立て。`base_url` は Zoo の origin。
    pub fn new(base_url: &str, http: reqwest::Client) -> Self {
        Self {
            http,
            base: base_url.trim_end_matches('/').to_owned(),
        }
    }

    /// 更新トークンを新しい資格情報に交換する。Zoo が拒んだとき（失効・使用済み）は [`Error::Api`]
    /// （401 など）を返す。
    pub async fn exchange(&self, refresh_token: &str) -> Result<Credentials> {
        let response = self
            .http
            .post(format!("{}/api/apps/oauth/token", self.base))
            .json(&json!({ "grant_type": "refresh_token", "refresh_token": refresh_token }))
            .send()
            .await
            .map_err(Error::http)?;
        if !response.status().is_success() {
            return Err(api_error(response, "Could not refresh app credentials").await);
        }
        response.json().await.map_err(Error::http)
    }
}

pub(crate) struct Inner {
    /// 末尾の `/` を除いた origin（とパス）。
    pub(crate) base: String,
    pub(crate) http: reqwest::Client,
    /// Shape の継続購読（`live=true`・`live_sse=true`）用。応答を待ち続け、本文を読み続けるので、
    /// 全体の時間制限を付けない。単発の読み取りは `http`（全体 30 秒）を使う。
    shape_http: reqwest::Client,
    credentials: RwLock<Credentials>,
    /// 更新できたが保存に失敗した資格情報。次の API 呼び出しで保存をやり直す。
    unsaved: Mutex<Option<Credentials>>,
    /// 更新は単回使用なので、同時に 1 つだけ走らせる（保存のやり直しも、この中で行う）。
    refresh_lock: tokio::sync::Mutex<()>,
    /// 終わった更新の数（成功・失敗とも）。更新を待っている間に終わった更新があるかを見分ける。
    refreshes: AtomicU64,
    /// 最後の更新の失敗。その更新を待っていた呼び出しに同じ失敗を返す（同じ更新を繰り返さない）。
    refresh_failure: Mutex<Option<RefreshFailure>>,
    save: Option<Arc<SaveFn>>,
    refresher: Option<Arc<RefreshFn>>,
    pub(crate) observer: Option<Arc<ObserverFn>>,
    pub(crate) event_store: Option<Arc<dyn EventStore>>,
    pub(crate) dedup: Mutex<Dedup>,
}

/// Zoo の App API のクライアント。`Clone` は同じ資格情報と重複排除の状態を共有する。
#[derive(Clone)]
pub struct ZooApp {
    pub(crate) inner: Arc<Inner>,
}

impl fmt::Debug for ZooApp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ZooApp")
            .field("base_url", &self.inner.base)
            .finish_non_exhaustive()
    }
}

/// [`ZooApp`] の組み立て。
pub struct ZooAppBuilder {
    base_url: String,
    credentials: Credentials,
    save: Option<Arc<SaveFn>>,
    refresher: Option<Arc<RefreshFn>>,
    observer: Option<Arc<ObserverFn>>,
    event_store: Option<Arc<dyn EventStore>>,
    http: Option<reqwest::Client>,
}

impl fmt::Debug for ZooAppBuilder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ZooAppBuilder")
            .field("base_url", &self.base_url)
            .finish_non_exhaustive()
    }
}

impl ZooAppBuilder {
    /// 更新した資格情報を保存する処理。
    ///
    /// 更新した資格情報は、保存の成否にかかわらずメモリに反映する（古いリフレッシュトークンは
    /// 更新で使い切っているため）。保存に失敗すると、更新のきっかけになった呼び出しは
    /// [`Error::SaveCredentials`] を返し、保存は次の API 呼び出しの前にやり直す。
    pub fn save_credentials<F, Fut, E>(mut self, save: F) -> Self
    where
        F: Fn(Credentials) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = std::result::Result<(), E>> + Send + 'static,
        E: Into<BoxError>,
    {
        self.save = Some(Arc::new(move |credentials| {
            let future = save(credentials);
            Box::pin(async move { future.await.map_err(Into::into) })
        }));
        self
    }

    /// 資格情報の更新そのものを置き換える。複数のプロセスで資格情報を共有するときに、更新を外部のロック
    /// （DB の行ロックなど）で直列化し、保存と同じ場所で行うために使う。
    ///
    /// 401 を受けると、そのとき使っていた資格情報（`stale`）と [`TokenExchange`] を渡して呼ぶ。
    /// 返した資格情報を以後の呼び出しに使う。プロセス内では、これまでどおり同時に 1 回だけ呼ぶ。
    /// 設定すると [`ZooAppBuilder::save_credentials`] は呼ばない（保存もこの処理が行う）。
    /// 保存先の失敗など、Zoo の応答以外の失敗は [`Error::RefreshWith`] で返す（Zoo が交換を拒んだ
    /// ときは [`TokenExchange::exchange`] の [`Error::Api`] をそのまま返す）。失敗したときは古い
    /// 資格情報のままにし、保存のやり直しは行わない。失敗は、同じ更新を待っていた呼び出しにも
    /// 返す（[`Error::Api`] はそのまま、それ以外は [`Error::Refresh`] に包む）。
    pub fn refresh_with<F, Fut>(mut self, refresh: F) -> Self
    where
        F: Fn(Credentials, TokenExchange) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Credentials>> + Send + 'static,
    {
        self.refresher = Some(Arc::new(move |stale, exchange| {
            Box::pin(refresh(stale, exchange))
        }));
        self
    }

    /// WebSocket の接続・切断・ACK を知らせる処理（監視用）。受信の処理の中で同期的に呼ぶので、
    /// 待たずに戻る（メトリクスの更新やログ程度にする）。
    pub fn socket_observer<F>(mut self, observer: F) -> Self
    where
        F: Fn(SocketEvent) + Send + Sync + 'static,
    {
        self.observer = Some(Arc::new(observer));
        self
    }

    /// 再起動をまたいでイベントの重複を除く、永続の記録。
    pub fn event_store(mut self, store: Arc<dyn EventStore>) -> Self {
        self.event_store = Some(store);
        self
    }

    /// 使う HTTP クライアント。既定では、API と Shape の単発の読み取りは接続 10 秒・全体 30 秒、
    /// Shape の継続購読（`live=true`・`live_sse=true`）は応答と本文を待ち続けるので接続 10 秒だけの
    /// 時間制限にする。指定したクライアントは継続購読にも使うので、継続購読をするなら全体の時間制限
    /// （`timeout`）を付けないでおく。
    pub fn http_client(mut self, client: reqwest::Client) -> Self {
        self.http = Some(client);
        self
    }

    pub fn build(self) -> Result<ZooApp> {
        let url = reqwest::Url::parse(&self.base_url).map_err(|_| Error::Invalid("base_url"))?;
        if !matches!(url.scheme(), "http" | "https")
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(Error::Invalid("base_url"));
        }
        let (http, shape_http) = match self.http {
            Some(http) => (http.clone(), http),
            None => {
                let builder =
                    || reqwest::Client::builder().connect_timeout(Duration::from_secs(10));
                (
                    builder()
                        .timeout(Duration::from_secs(30))
                        .build()
                        .map_err(Error::http)?,
                    builder().build().map_err(Error::http)?,
                )
            }
        };
        Ok(ZooApp {
            inner: Arc::new(Inner {
                base: self.base_url.trim_end_matches('/').to_owned(),
                http,
                shape_http,
                credentials: RwLock::new(self.credentials),
                unsaved: Mutex::new(None),
                refresh_lock: tokio::sync::Mutex::new(()),
                refreshes: AtomicU64::new(0),
                refresh_failure: Mutex::new(None),
                save: self.save,
                refresher: self.refresher,
                observer: self.observer,
                event_store: self.event_store,
                dedup: Mutex::new(Dedup::default()),
            }),
        })
    }
}

impl ZooApp {
    /// `base_url` は Zoo の origin（例: `https://zoo.example`）。
    pub fn builder(base_url: impl Into<String>, credentials: Credentials) -> ZooAppBuilder {
        ZooAppBuilder {
            base_url: base_url.into(),
            credentials,
            save: None,
            refresher: None,
            observer: None,
            event_store: None,
            http: None,
        }
    }

    pub fn new(base_url: impl Into<String>, credentials: Credentials) -> Result<Self> {
        Self::builder(base_url, credentials).build()
    }

    /// いま使っている資格情報。
    pub fn credentials(&self) -> Credentials {
        self.inner.current()
    }

    /// `/api/apps/v1` 以下の API を呼ぶ。401 では資格情報を更新し、429 では `Retry-After`（最大 60 秒）
    /// を待って、合わせて 3 回まで試す。`{data, txid}` の応答は `data` を返す。
    pub async fn request<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T> {
        if !path.starts_with('/') || path.starts_with("//") {
            return Err(Error::Invalid("an API path starting with / is required"));
        }
        let url = format!("{}/api/apps/v1{path}", self.inner.base);
        self.retry_save().await;
        for attempt in 0..ATTEMPTS {
            let access = self.inner.current().access_token;
            let mut request = self
                .inner
                .http
                .request(method.clone(), &url)
                .bearer_auth(&access)
                .header(CONTENT_TYPE, "application/json");
            if let Some(body) = body {
                request = request.json(body);
            }
            let response = request.send().await.map_err(Error::http)?;
            let last = attempt + 1 == ATTEMPTS;
            match response.status() {
                StatusCode::UNAUTHORIZED if !last => {
                    self.refresh(access).await?;
                    continue;
                }
                StatusCode::TOO_MANY_REQUESTS if !last => {
                    let wait = retry_after(&response)
                        .unwrap_or(Duration::from_secs(1))
                        .min(MAX_RETRY_AFTER);
                    tokio::time::sleep(wait).await;
                    continue;
                }
                _ => return decode(response, "Zoo API request failed").await,
            }
        }
        Err(Error::RetryLimit)
    }

    /// 資格情報を更新する。同時に呼ばれても更新は 1 回だけ行い、その結果（失敗も）を待っていた
    /// 呼び出しで共有する。呼び出し側が取り消されても、更新（単回使用）と保存は最後まで行う。
    async fn refresh(&self, used_access: String) -> Result<()> {
        let inner = self.inner.clone();
        // 更新の順番を待つ前に数えておき、待っている間に終わった更新の結果を使う。
        let seen = inner.refreshes.load(Ordering::SeqCst);
        tokio::spawn(async move { inner.refresh(&used_access, seen).await })
            .await
            .map_err(|_| Error::RefreshAborted)?
    }

    /// 前の更新で保存に失敗した資格情報があれば、保存をやり直す。失敗しても呼び出しは続ける
    /// （メモリの資格情報は有効なので）。次の呼び出しでまたやり直す。
    async fn retry_save(&self) {
        if self.inner.pending_save().is_none() {
            return;
        }
        let inner = self.inner.clone();
        let saved = tokio::spawn(async move { inner.retry_save().await }).await;
        if let Ok(Err(error)) = saved {
            tracing::warn!(error = %error, "Could not save refreshed Zoo app credentials; retrying on the next request");
        }
    }

    /// 資格情報を更新する（更新トークンを交換し、保存する）。承認済みの scope が増えたあと、期限内のアクセス
    /// トークンの scope が古いままのときに使う。同時に呼ばれても、更新は 1 回だけ行う。
    pub async fn refresh_credentials(&self) -> Result<()> {
        let access = self.inner.current().access_token;
        self.refresh(access).await
    }

    /// 接続の確認（`GET /auth`）。
    pub async fn auth(&self) -> Result<AuthInfo> {
        self.request(Method::GET, "/auth", None).await
    }

    /// 投稿する。`id`（冪等キー）を省略すると UUID を作る。
    pub async fn post_message(&self, mut input: PostMessage) -> Result<Created> {
        if input.id.is_none() {
            input.id = Some(uuid::Uuid::new_v4().to_string());
        }
        let body = to_value(&input)?;
        self.request(Method::POST, "/messages", Some(&body)).await
    }

    /// 自分の投稿の本文を変える。
    pub async fn update_message(&self, id: &str, content: &str) -> Result<Value> {
        let path = format!("/messages/{}", encode(id));
        self.request(Method::PATCH, &path, Some(&json!({ "content": content })))
            .await
    }

    pub async fn delete_message(&self, id: &str) -> Result<Value> {
        let path = format!("/messages/{}", encode(id));
        self.request(Method::DELETE, &path, None).await
    }

    /// リアクションを付ける（`reactions:write`。`emoji` は `:name:` かユニコードの絵文字）。
    pub async fn add_reaction(&self, message_id: &str, emoji: &str) -> Result<Value> {
        let path = format!("/messages/{}/reactions", encode(message_id));
        self.request(Method::POST, &path, Some(&json!({ "emoji": emoji })))
            .await
    }

    pub async fn remove_reaction(&self, message_id: &str, emoji: &str) -> Result<Value> {
        let path = format!(
            "/messages/{}/reactions?emoji={}",
            encode(message_id),
            encode(emoji)
        );
        self.request(Method::DELETE, &path, None).await
    }

    /// 自分の投稿にメッセージ部品を付ける。
    pub async fn set_components(&self, message_id: &str, document: &Document) -> Result<Value> {
        let path = format!("/messages/{}/components", encode(message_id));
        self.request(Method::POST, &path, Some(&to_value(document)?))
            .await
    }

    /// ホーム・モーダル・本人だけに見える一時メッセージを出す（`ui:write`）。
    pub async fn publish(&self, surface: &Surface) -> Result<Value> {
        self.request(Method::POST, "/surfaces", Some(&to_value(surface)?))
            .await
    }

    /// 対話イベント（`event_id`）から、そのチャンネルへの投稿許可を作る（`messages:write.unjoined`）。
    /// 同じイベントからは同じ許可が返る。
    pub async fn create_post_grant(&self, event_id: &str) -> Result<PostGrant> {
        let body = json!({ "event_id": event_id });
        self.request(Method::POST, "/post-grants", Some(&body))
            .await
    }

    /// 投稿許可を取り消す。
    pub async fn revoke_post_grant(&self, id: &str) -> Result<Value> {
        let path = format!("/post-grants/{}", encode(id));
        self.request(Method::DELETE, &path, None).await
    }

    /// 1 人との DM を開く（`dm:write`）。
    pub async fn open_dm(&self, user_id: &str) -> Result<Created> {
        let body = json!({ "target_user_ids": [user_id] });
        self.request(Method::POST, "/dms", Some(&body)).await
    }

    /// 対話イベントの `response_path`（15 分・単回使用）に一時メッセージを返す。
    /// トークンはパスに入っているので、`Authorization` は付けない。
    pub async fn respond(&self, response_path: &str, document: &Document) -> Result<Value> {
        let token = response_path
            .strip_prefix("/api/app-responses/")
            .filter(|token| {
                !token.is_empty()
                    && token
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
            .ok_or(Error::Invalid("response_path"))?;
        let url = format!("{}/api/app-responses/{token}", self.inner.base);
        let response = self
            .inner
            .http
            .post(url)
            .json(&to_value(document)?)
            .send()
            .await
            .map_err(Error::http)?;
        decode(response, "Zoo API request failed").await
    }

    /// Shape（Electric の読み取り）を 1 回読む。401 では 1 回だけ更新してやり直す。
    ///
    /// 単発の読み取りは、既定のクライアントでは API と同じく全体 30 秒で打ち切る。継続購読
    /// （`live=true`・`live_sse=true`）は応答と本文を待ち続けられるよう、全体の時間制限を付けない
    /// （接続 10 秒だけ）。継続購読に期限が要るなら呼び出し側で付ける。
    pub async fn shape(&self, shape: Shape, params: &[(&str, &str)]) -> Result<reqwest::Response> {
        let url = format!("{}/api/apps/v1/shapes/{}", self.inner.base, shape.as_str());
        let http = if is_live(params) {
            &self.inner.shape_http
        } else {
            &self.inner.http
        };
        self.retry_save().await;
        for attempt in 0..2 {
            let access = self.inner.current().access_token;
            let response = http
                .get(&url)
                .query(params)
                .bearer_auth(&access)
                .send()
                .await
                .map_err(Error::http)?;
            if response.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                self.refresh(access).await?;
                continue;
            }
            if !response.status().is_success() {
                return Err(api_error(response, "Shape request failed").await);
            }
            return Ok(response);
        }
        Err(Error::RetryLimit)
    }

    /// WebSocket のチケット（30 秒・単回使用）。通常は [`ZooApp::connect`] が使う。
    pub async fn socket_ticket(&self) -> Result<SocketTicket> {
        self.request(Method::POST, "/socket-ticket", None).await
    }
}

impl Inner {
    pub(crate) fn current(&self) -> Credentials {
        self.credentials
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// `seen` は、更新の順番を待ち始める前に終わっていた更新の数。
    async fn refresh(&self, used_access: &str, seen: u64) -> Result<()> {
        let _guard = self.refresh_lock.lock().await;
        let current = self.current();
        // 待っている間に別の呼び出しが更新していれば、それを使う。
        if current.access_token != used_access {
            return Ok(());
        }
        // 待っている間に終わった更新が失敗していれば、同じ失敗を返す。その更新の後に来た呼び出しは
        // 更新をやり直す。
        if self.refreshes.load(Ordering::SeqCst) != seen
            && let Some(failure) = self.last_refresh_failure()
        {
            return Err(failure.error());
        }
        let exchange = TokenExchange {
            http: self.http.clone(),
            base: self.base.clone(),
        };
        let refreshed = match &self.refresher {
            // 交換と保存は refresher が行う。失敗したら古い資格情報のままにする。
            Some(refresher) => refresher(current, exchange).await,
            None => exchange.exchange(&current.refresh_token).await,
        };
        let failure = match refreshed {
            Ok(credentials) => {
                *self
                    .credentials
                    .write()
                    .unwrap_or_else(PoisonError::into_inner) = credentials.clone();
                self.finish_refresh(None);
                self.set_pending_save(None);
                if self.refresher.is_some() {
                    return Ok(());
                }
                // 古いリフレッシュトークンは使い切ったので、保存の成否にかかわらず新しい資格情報を使う。
                return self.save(credentials).await;
            }
            Err(Error::Api(error)) => RefreshFailure::Api(error),
            Err(error) => RefreshFailure::Other(SharedError(Arc::new(error))),
        };
        self.finish_refresh(Some(failure.clone()));
        Err(failure.error())
    }

    /// 更新の結果を記録する。更新の順番を持ったまま呼ぶ。
    fn finish_refresh(&self, failure: Option<RefreshFailure>) {
        *self
            .refresh_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = failure;
        self.refreshes.fetch_add(1, Ordering::SeqCst);
    }

    fn last_refresh_failure(&self) -> Option<RefreshFailure> {
        self.refresh_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn pending_save(&self) -> Option<Credentials> {
        self.unsaved
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn set_pending_save(&self, credentials: Option<Credentials>) {
        *self.unsaved.lock().unwrap_or_else(PoisonError::into_inner) = credentials;
    }

    /// 保存する。失敗したら、次の呼び出しでやり直すために残す。
    async fn save(&self, credentials: Credentials) -> Result<()> {
        let Some(save) = &self.save else {
            return Ok(());
        };
        if let Err(error) = save(credentials.clone()).await {
            self.set_pending_save(Some(credentials));
            return Err(Error::SaveCredentials(error));
        }
        Ok(())
    }

    async fn retry_save(&self) -> Result<()> {
        let _guard = self.refresh_lock.lock().await;
        // 待っている間に、別の呼び出しが保存し直したか、さらに更新していれば何もしない。
        match self.pending_save() {
            Some(credentials) => {
                self.set_pending_save(None);
                self.save(credentials).await
            }
            None => Ok(()),
        }
    }
}

/// 更新の失敗。待っていた呼び出しにも同じものを返せるよう、複製できる形で持つ。
#[derive(Clone)]
enum RefreshFailure {
    Api(Box<ZooError>),
    Other(SharedError),
}

impl RefreshFailure {
    fn error(&self) -> Error {
        match self {
            Self::Api(error) => Error::Api(error.clone()),
            Self::Other(error) => Error::Refresh(error.clone()),
        }
    }
}

/// Shape の継続購読（`live`・`live_sse` のどちらかが `false` 以外）か。
///
/// バックエンドはクエリを `HashMap` で受け、同じキーが複数あれば最後の値を使う。判定を合わせるため、
/// それぞれのキーの最後の値だけを見る。
fn is_live(params: &[(&str, &str)]) -> bool {
    let last = |name: &str| {
        params
            .iter()
            .rev()
            .find(|&&(key, _)| key == name)
            .map(|&(_, value)| value)
    };
    ["live", "live_sse"]
        .into_iter()
        .any(|name| last(name).is_some_and(|value| value != "false"))
}

fn to_value<T: serde::Serialize>(value: &T) -> Result<Value> {
    serde_json::to_value(value).map_err(Error::Decode)
}

fn retry_after(response: &reqwest::Response) -> Option<Duration> {
    let value = response.headers().get(RETRY_AFTER)?.to_str().ok()?;
    value.trim().parse::<u64>().ok().map(Duration::from_secs)
}

/// 失敗の応答を [`ZooError`] にする。本文の `error` があればそれを、無ければ `fallback` を使う。
async fn api_error(response: reqwest::Response, fallback: &str) -> Error {
    let status = response.status().as_u16();
    let retry_after = retry_after(&response);
    let body = match response.bytes().await {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        Err(_) => Value::Null,
    };
    let message = match body.get("error") {
        Some(Value::String(message)) => message.clone(),
        Some(other) => other.to_string(),
        None => fallback.to_owned(),
    };
    ZooError {
        status,
        message,
        body,
        retry_after,
    }
    .into()
}

async fn decode<T: DeserializeOwned>(response: reqwest::Response, fallback: &str) -> Result<T> {
    if !response.status().is_success() {
        return Err(api_error(response, fallback).await);
    }
    let bytes = response.bytes().await.map_err(Error::http)?;
    let value: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).map_err(Error::Decode)?
    };
    let value = match value {
        Value::Object(mut object) if object.contains_key("txid") && object.contains_key("data") => {
            object.remove("data").unwrap_or(Value::Null)
        }
        other => other,
    };
    serde_json::from_value(value).map_err(Error::Decode)
}

/// パスの 1 区間・クエリの値に入れる（`encodeURIComponent` と同じく、非予約文字以外を % にする）。
fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Credentials;
    use wiremock::matchers::{method, path, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn tells_live_subscriptions_from_single_reads() {
        assert!(!is_live(&[("offset", "-1")]));
        assert!(!is_live(&[("offset", "-1"), ("live", "false")]));
        assert!(is_live(&[("offset", "0_0"), ("live", "true")]));
        assert!(is_live(&[("offset", "0_0"), ("live_sse", "true")]));
    }

    /// 同じキーが複数あるときは、バックエンドと同じく最後の値で判定する。
    #[test]
    fn uses_the_last_value_of_duplicated_live_keys() {
        assert!(!is_live(&[
            ("offset", "-1"),
            ("live", "true"),
            ("live", "false")
        ]));
        assert!(!is_live(&[
            ("offset", "-1"),
            ("live_sse", "true"),
            ("live_sse", "false"),
        ]));
        assert!(is_live(&[
            ("offset", "0_0"),
            ("live", "false"),
            ("live", "true")
        ]));
        assert!(is_live(&[
            ("offset", "0_0"),
            ("live", "true"),
            ("live", "false"),
            ("live_sse", "true"),
        ]));
    }

    /// 単発の読み取り（`offset=-1`）はすぐ返し、それ以外（`offset=now`）は応答を止める Shape。
    /// 止まった応答は Mock のサーバー側（実時間）で 1 時間待つ。
    async fn stalling_shape_server() -> MockServer {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/channels"))
            .and(query_param("offset", "-1"))
            .respond_with(ResponseTemplate::new(200).set_body_string("[]"))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/apps/v1/shapes/channels"))
            .and(query_param("offset", "now"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_string("[]")
                    .set_delay(Duration::from_secs(3600)),
            )
            .mount(&server)
            .await;
        server
    }

    fn app(server: &MockServer) -> ZooApp {
        ZooApp::new(
            server.uri(),
            Credentials {
                access_token: "zat_test".into(),
                refresh_token: "zrt_test".into(),
                expires_in: None,
            },
        )
        .unwrap()
    }

    /// 接続を作ってから時間を止める（止めた時間の中で接続を待つと、接続の期限が先に切れる）。
    async fn warm_up(app: &ZooApp, live: &[(&str, &str)]) {
        let params = [&[("offset", "-1")], live].concat();
        let response = app.shape(Shape::Channels, &params).await.unwrap();
        response.bytes().await.unwrap();
    }

    #[tokio::test]
    async fn a_single_shape_read_times_out_after_30_seconds() {
        let server = stalling_shape_server().await;
        let app = app(&server);
        warm_up(&app, &[]).await;
        tokio::time::pause();
        let started = tokio::time::Instant::now();
        let error = tokio::time::timeout(
            Duration::from_secs(60),
            app.shape(Shape::Channels, &[("offset", "now")]),
        )
        .await
        .expect("a single read has a deadline")
        .unwrap_err();
        assert!(
            matches!(&error, Error::Http(e) if e.is_timeout()),
            "{error:?}"
        );
        assert!(started.elapsed() >= Duration::from_secs(30));
    }

    #[tokio::test]
    async fn a_live_shape_subscription_has_no_overall_deadline() {
        let server = stalling_shape_server().await;
        let app = app(&server);
        warm_up(&app, &[("live", "true")]).await;
        tokio::time::pause();
        let waiting = tokio::time::timeout(
            Duration::from_secs(600),
            app.shape(Shape::Channels, &[("offset", "now"), ("live", "true")]),
        )
        .await;
        assert!(waiting.is_err(), "a live subscription keeps waiting");
    }

    #[test]
    fn encodes_path_segments_like_encode_uri_component() {
        assert_eq!(encode("abc-123"), "abc-123");
        assert_eq!(encode("a/b?c"), "a%2Fb%3Fc");
        assert_eq!(encode(":+1:"), "%3A%2B1%3A");
        assert_eq!(encode("👍"), "%F0%9F%91%8D");
    }
}
