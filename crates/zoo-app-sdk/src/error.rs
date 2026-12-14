//! SDK のエラー。トークン・チケット・応答用の URL を文字列に含めない。

use serde_json::Value;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

/// 利用者のコールバック（保存・`EventStore`・ハンドラー）が返すエラー。
pub type BoxError = Box<dyn std::error::Error + Send + Sync + 'static>;

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Zoo が返した失敗の応答（TypeScript の SDK の `ZooError`）。
#[derive(Debug, Clone)]
pub struct ZooError {
    /// HTTP ステータス。
    pub status: u16,
    /// 応答本文の `error`（無ければ SDK の既定の文）。
    pub message: String,
    /// 応答本文（`{error, code, ...}`）。JSON でなければ `Null`。
    pub body: Value,
    /// `Retry-After`（429 などで返る。秒）。
    pub retry_after: Option<Duration>,
}

impl ZooError {
    /// 本文の機械向けの `code`（`E2EE_STALE_EPOCH` など）。
    pub fn code(&self) -> Option<&str> {
        self.body.get("code").and_then(Value::as_str)
    }
}

impl fmt::Display for ZooError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Zoo API error {}: {}", self.status, self.message)
    }
}

impl std::error::Error for ZooError {}

/// 共有された処理（同じイベントの同時処理）の失敗。待っていた全員に同じものを返す。
#[derive(Debug, Clone)]
pub struct SharedError(pub Arc<dyn std::error::Error + Send + Sync + 'static>);

impl fmt::Display for SharedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl std::error::Error for SharedError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.0.source()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// Zoo が失敗の応答を返した。
    #[error(transparent)]
    Api(Box<ZooError>),
    /// 更新した資格情報の保存（`save_credentials`）に失敗した。更新した資格情報はメモリでは使い続け、
    /// 保存は次の API 呼び出しでやり直す。この呼び出しは更新後の資格情報で送り直していないので、同じ内容でやり直してよい。
    #[error("could not save refreshed app credentials")]
    SaveCredentials(#[source] BoxError),
    /// 通信に失敗した（URL は含めない）。
    #[error("HTTP request to Zoo failed")]
    Http(#[source] reqwest::Error),
    /// WebSocket の接続・送受信に失敗した。
    #[error("WebSocket connection to Zoo failed")]
    WebSocket(#[source] Box<tokio_tungstenite::tungstenite::Error>),
    /// WebSocket の接続の確立（Upgrade の応答）が期限までに終わらなかったか、接続後に一定時間、
    /// サーバーから何も届かなかった（ping への pong も含む）。
    #[error("WebSocket connection to Zoo timed out")]
    SocketTimeout,
    /// 応答の JSON を読めなかった。
    #[error("unexpected response from Zoo")]
    Decode(#[source] serde_json::Error),
    /// API のパス・`response_path`・`base_url` が不正。
    #[error("invalid input: {0}")]
    Invalid(&'static str),
    /// 401・429 の再試行を使い切った。
    #[error("Zoo API retry limit reached")]
    RetryLimit,
    /// 資格情報の更新の通信、または応答の読み取りに失敗した。同じ更新を待っていた呼び出しにも
    /// 同じものを返す（Zoo が失敗の応答を返したときは [`Error::Api`]）。`refresh_with` で置き換えた
    /// 更新の失敗（[`Error::RefreshWith`]）も、これに包んで返す。
    #[error("could not refresh app credentials")]
    Refresh(#[source] SharedError),
    /// `refresh_with` で置き換えた更新の処理が、Zoo の応答以外の理由（保存先の失敗など）で失敗した。
    /// 置き換えた処理の中で作って返す。
    #[error("credential refresh failed")]
    RefreshWith(#[source] BoxError),
    /// 資格情報の更新の処理が途中で止まった（ランタイムの停止など）。
    #[error("credential refresh was aborted")]
    RefreshAborted,
    /// イベントのハンドラーが失敗した（ACK しない。Zoo が再送する）。
    #[error("event handler failed")]
    Handler(#[source] SharedError),
    /// `EventStore` が失敗した（ACK しない）。
    #[error("event store failed")]
    EventStore(#[source] SharedError),
}

impl Error {
    pub(crate) fn http(error: reqwest::Error) -> Self {
        Self::Http(error.without_url())
    }

    /// Zoo の応答のステータス（[`Error::Api`] のときだけ）。
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Api(error) => Some(error.status),
            _ => None,
        }
    }

    /// Zoo の応答（[`Error::Api`] のときだけ）。
    pub fn api(&self) -> Option<&ZooError> {
        match self {
            Self::Api(error) => Some(error),
            _ => None,
        }
    }
}

impl From<ZooError> for Error {
    fn from(error: ZooError) -> Self {
        Self::Api(Box::new(error))
    }
}

impl From<tokio_tungstenite::tungstenite::Error> for Error {
    fn from(error: tokio_tungstenite::tungstenite::Error) -> Self {
        Self::WebSocket(Box::new(error))
    }
}
