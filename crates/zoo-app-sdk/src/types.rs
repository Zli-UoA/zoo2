//! App API の入出力とイベントの型。秘密の値（トークン・チケット・`ack_token`・`trigger_id`）は
//! `Debug` に出さない。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;
use zoo_components::Document;

const MASK: &str = "<redacted>";

/// App の資格情報。更新は単回使用なので、更新のたびに保存し直す（`save_credentials`）。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Credentials {
    pub access_token: String,
    pub refresh_token: String,
    /// アクセストークンの有効秒数（発行時の値。Zoo は 3600 を返す）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in: Option<u64>,
}

impl Credentials {
    pub fn new(access_token: impl Into<String>, refresh_token: impl Into<String>) -> Self {
        Self {
            access_token: access_token.into(),
            refresh_token: refresh_token.into(),
            expires_in: None,
        }
    }
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Credentials")
            .field("access_token", &MASK)
            .field("refresh_token", &MASK)
            .field("expires_in", &self.expires_in)
            .finish()
    }
}

/// `GET /api/apps/v1/auth` の応答。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AuthInfo {
    pub app_id: String,
    pub installation_id: String,
    /// 操作主体（Bot トークンでは Bot のユーザー）。
    pub user_id: String,
    #[serde(default)]
    pub bot_user_id: Option<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub delegated: bool,
}

/// 作成した資源の ID（メッセージ・DM）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Created {
    pub id: String,
}

/// 投稿の種類。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageKind {
    Message,
    Emote,
}

/// `POST /api/apps/v1/messages` の入力。
///
/// `id` は冪等キー（UUID）。省略すると [`crate::ZooApp::post_message`] が作り、401・429 の再試行でも
/// 同じ値を送る。呼び出しをまたいで再送するときは、呼び出し側で `id` を決めて渡す。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PostMessage {
    pub channel_id: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<MessageKind>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub broadcast: bool,
    /// `metadata:write` が要る。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    /// Bot が参加していない公開チャンネルへ投稿するときの根拠（`messages:write.unjoined`）。
    /// Bot が参加しているチャンネルでは Zoo が使わない（回数も数えない）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<PostContext>,
    /// 通知とプッシュを作らずに投稿する。Bot と 1 人だけの DM に限る（それ以外は 403
    /// `SILENT_TARGET_UNSUPPORTED`）。
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub silent: bool,
}

/// 参加していないチャンネルへの書き込みの根拠（`docs/apps.md` の「参加していないチャンネルへの投稿」）。
/// `event_id`（配信された対話イベント。最初の配信から 15 分・3 回）か `grant_id`（投稿許可。400 日）の
/// どちらか一方。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PostContext {
    EventId(String),
    GrantId(String),
}

/// `POST /api/apps/v1/post-grants` の応答（投稿許可）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct PostGrant {
    pub id: String,
    pub channel_id: String,
    /// 許可を作った利用者（イベントを起こした利用者）。投稿制限はこの利用者で確かめる。
    pub granted_by: String,
    #[serde(default)]
    pub source_event_id: Option<String>,
    /// RFC 3339 の時刻。
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub revoked_at: Option<String>,
}

impl PostMessage {
    pub fn new(channel_id: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            channel_id: channel_id.into(),
            content: content.into(),
            parent_id: None,
            id: None,
            kind: None,
            broadcast: false,
            metadata: None,
            context: None,
            silent: false,
        }
    }

    /// スレッドに返信する。
    pub fn in_thread(mut self, parent_id: impl Into<String>) -> Self {
        self.parent_id = Some(parent_id.into());
        self
    }

    /// 冪等キーを決める（UUID）。
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    /// 参加していないチャンネルへの書き込みの根拠を付ける（`messages:write.unjoined`）。
    pub fn with_context(mut self, context: PostContext) -> Self {
        self.context = Some(context);
        self
    }

    /// 通知を出さずに投稿する（Bot と 1 人だけの DM）。
    pub fn silent(mut self) -> Self {
        self.silent = true;
        self
    }
}

/// サーフェスの種類。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SurfaceKind {
    Home,
    Modal,
    Ephemeral,
}

/// `POST /api/apps/v1/surfaces` の入力（`ui:write`）。部品は `document` の `flags` と `components`。
#[derive(Clone, PartialEq, Serialize)]
pub struct Surface {
    pub kind: SurfaceKind,
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    /// モーダルを開くときに要る、対話イベントの `trigger_id`（3 秒・単回使用の秘密の値）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_id: Option<String>,
    #[serde(flatten)]
    pub document: Document,
}

impl fmt::Debug for Surface {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Surface")
            .field("kind", &self.kind)
            .field("user_id", &self.user_id)
            .field("channel_id", &self.channel_id)
            .field("trigger_id", &self.trigger_id.as_ref().map(|_| MASK))
            .field("document", &self.document)
            .finish()
    }
}

/// `POST /api/apps/v1/socket-ticket` の応答。チケットは 30 秒・単回使用。
#[derive(Clone, Deserialize)]
pub struct SocketTicket {
    pub ticket: String,
    pub path: String,
    #[serde(default)]
    pub expires_in: Option<u64>,
}

impl fmt::Debug for SocketTicket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SocketTicket")
            .field("ticket", &MASK)
            .field("path", &self.path)
            .field("expires_in", &self.expires_in)
            .finish()
    }
}

/// 読み取りの Shape（`/api/apps/v1/shapes/{shape}`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    Messages,
    Channels,
    Users,
    ChannelUsers,
    MessageReactions,
}

impl Shape {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Messages => "messages",
            Self::Channels => "channels",
            Self::Users => "users",
            Self::ChannelUsers => "channel_users",
            Self::MessageReactions => "message_reactions",
        }
    }
}

/// 配信されるイベント（`docs/app-events.schema.json` の `event`）。
///
/// `data` は対話イベントの `trigger_id`・`response_path` などの秘密の値を含みうるので、
/// `Debug` にはキーの名前だけを出す。
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct AppEvent {
    pub id: String,
    pub version: u8,
    #[serde(rename = "type")]
    pub event_type: String,
    pub actor_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject_user_id: Option<String>,
    /// RFC 3339 の時刻。
    #[serde(default)]
    pub occurred_at: String,
    #[serde(default)]
    pub data: Map<String, Value>,
    /// イベント直下の変更前の値（スキーマが許す形）。現行の Zoo は `data.previous` に入れるので、
    /// 読むときは両方を見る [`AppEvent::previous_data`] を使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<Value>,
}

impl AppEvent {
    /// `data` の文字列の値。
    pub fn data_str(&self, key: &str) -> Option<&str> {
        self.data.get(key).and_then(Value::as_str)
    }

    /// 変更前の値（`message.updated` など）。現行の Zoo が入れる `data.previous` を優先し、
    /// 無ければイベント直下の `previous` を返す。どちらも無いか `null` なら `None`。
    pub fn previous_data(&self) -> Option<&Value> {
        let present = |value: &&Value| !value.is_null();
        self.data
            .get("previous")
            .filter(present)
            .or_else(|| self.previous.as_ref().filter(present))
    }
}

impl fmt::Debug for AppEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppEvent")
            .field("id", &self.id)
            .field("version", &self.version)
            .field("type", &self.event_type)
            .field("actor_id", &self.actor_id)
            .field("channel_id", &self.channel_id)
            .field("subject_user_id", &self.subject_user_id)
            .field("occurred_at", &self.occurred_at)
            .field("data_keys", &self.data.keys().collect::<Vec<_>>())
            .finish_non_exhaustive()
    }
}

/// 1 回の配信。ACK は `delivery_id` と `ack_token`（この試行だけに有効な秘密の値）で返す。
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Delivery {
    pub delivery_id: String,
    pub ack_token: String,
    pub event: AppEvent,
    pub attempt: u32,
}

impl fmt::Debug for Delivery {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Delivery")
            .field("delivery_id", &self.delivery_id)
            .field("ack_token", &MASK)
            .field("event", &self.event)
            .field("attempt", &self.attempt)
            .finish()
    }
}
