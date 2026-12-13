//! zoo2 の外部 App・Bot 向け Rust SDK。TypeScript の SDK（`sdk/`）と同じ挙動にする。
//!
//! - [`ZooApp`]: App API（`/api/apps/v1`）の呼び出し。401 で資格情報を 1 回だけ更新して再試行し、
//!   更新は同時に 1 つだけ走らせる。更新後は `save_credentials` で保存する。
//! - [`ZooApp::connect`]: WebSocket でイベントを受け、ハンドラーの成功後に ACK する。切断時は接続し直す。
//! - [`ZooApp::dispatch`]: イベント ID での重複排除（直近 1,000 件と [`EventStore`]）。
//! - [`verify_signature`]: HTTP 配信の署名の検証。
//! - メッセージ部品は [`zoo_components`] をそのまま使う（[`components`]）。
//!
//! 仕様は `docs/apps.md`、API は `docs/apps.openapi.json`、イベントは `docs/app-events.schema.json`。

mod client;
mod error;
mod event_types;
mod events;
mod signature;
mod types;

pub use client::{TokenExchange, ZooApp, ZooAppBuilder};
pub use error::{BoxError, Error, Result, SharedError, ZooError};
pub use event_types::EVENT_TYPES;
pub use events::{EventStore, SocketEvent};
pub use reqwest::Method;
pub use signature::{verify_signature, verify_signature_at};
pub use tokio_util::sync::CancellationToken;
pub use types::{
    AppEvent, AuthInfo, Created, Credentials, Delivery, MessageKind, PostContext, PostGrant,
    PostMessage, Shape, SocketTicket, Surface, SurfaceKind,
};

/// メッセージ部品（Discord Components V2 形式）のモデルと検証。
pub use zoo_components as components;
/// 信頼できない文字を MFM として解釈させない（`<plain>` で囲む）。TypeScript の SDK の `plain()`。
pub use zoo_components::legacy::plain;
pub use zoo_components::{Component, Document, IS_COMPONENTS_V2};
