//! backend の REST API。読み取りは Electric のシェイプで行うため、ここは書き込みと
//! シェイプにない情報 (自分、既読、入力中、スレッド一覧) だけを扱う。

use anyhow::Result;
use reqwest::Method;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::http::{Credentials, TokenPersistenceReport, error_for_status};

mod apps;
mod e2ee;
mod rpc;
pub use apps::{
    AppClientContext, AppCommand, MessageShortcut, NotSent, Uncertain, is_web_whitespace,
    parse_app_command, trim_like_web,
};
pub use e2ee::{
    DeviceTarget, KEYS_CLAIM_BATCH, REAUTH_HEADER, TO_DEVICE_BATCH, json_u64, stale_epoch,
    stale_revision,
};
pub use rpc::{KeywordChange, NotificationKeyword};

#[derive(Clone)]
pub struct ApiClient {
    http: reqwest::Client,
    base_url: String,
    credentials: Credentials,
    typing_write: std::sync::Arc<tokio::sync::Mutex<()>>,
}

pub use zoo2_client_types::api::{
    ChannelNotificationSettings, ChannelNotificationSettingsUpdate, Me, NotificationLevel,
};

/// `GET /api/channel-read-states` の1件。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ReadState {
    pub channel_id: String,
    pub has_unread: bool,
    /// 最後に読んだ位置の時刻 (UTC)。一度も読んでいなければ `None`。未読の線を置くのに使う。
    #[serde(default)]
    pub last_read_at: Option<String>,
    /// 自分以外の未読ルート投稿数 (最大1000)。
    #[serde(default)]
    pub unread_count: u32,
    /// 上限に達して件数が切り詰められているか。
    #[serde(default)]
    pub unread_count_truncated: bool,
    /// 最古の未読投稿時刻 (UTC)。未読がなければ `None`。
    #[serde(default)]
    pub first_unread_at: Option<String>,
}

/// 閲覧権限で絞り込まれた `GET /api/threads` の1件。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ThreadSummary {
    pub id: String,
    pub channel_id: String,
    pub content: String,
    pub thread_archive_at: Option<String>,
    pub reply_count: u64,
}

/// スレッド一覧の1ページ。次ページは `next_cursor` をそのまま渡す。
#[derive(Debug, Clone, Deserialize)]
pub struct ThreadPage {
    pub items: Vec<ThreadSummary>,
    pub next_cursor: Option<String>,
}

/// `GET /api/search` の種類。`All`（既定）はメッセージとファイルをまとめて探す。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SearchKind {
    #[default]
    All,
    Messages,
    Files,
    Notes,
}

/// `GET /api/search` の絞り込み。期間は `YYYY-MM-DD`（UTC のその日の 0 時）か、オフセット付きの時刻
/// （RFC 3339。端末の日付の 0 時）。`after` は含み、`before` は含まない。送信者とチャンネルは、どれか
/// （空なら絞らない。最大 20 個）。`exclude_bots` はボット（アプリ）の投稿を除き、`involving_me` は自分が
/// 参加中の会話（所属するチャンネル・DM、参加しているスレッド、メンションされたスレッド）に絞る。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SearchFilters {
    pub user_ids: Vec<String>,
    pub channel_ids: Vec<String>,
    pub after: Option<String>,
    pub before: Option<String>,
    pub exclude_bots: bool,
    pub involving_me: bool,
}

impl SearchKind {
    fn as_query(self) -> &'static str {
        match self {
            SearchKind::All => "all",
            SearchKind::Messages => "messages",
            SearchKind::Files => "files",
            SearchKind::Notes => "notes",
        }
    }
}

/// 全文検索の 1 件（docs/search.md）。種類によって埋まる列が違う。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SearchItem {
    /// メッセージ・添付・ノートの ID。
    pub id: String,
    /// `message`・`file`・`note`。
    #[serde(default)]
    pub kind: Option<String>,
    pub channel_id: String,
    pub channel_name: String,
    #[serde(default)]
    pub is_dm: bool,
    /// スレッドの返信なら親の ID（メッセージ・ファイル）。
    #[serde(default)]
    pub parent_id: Option<String>,
    /// 添付が付いているメッセージ（ファイル）。
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub user_id: Option<String>,
    /// 投稿者の表示名（メッセージ・ファイル）。
    #[serde(default, deserialize_with = "author_name")]
    pub author: Option<String>,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    pub snippet: String,
    pub created_at: String,
}

fn author_name<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<String>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(d)?;
    Ok(value.and_then(|v| {
        v.get("display_name")
            .or_else(|| v.get("user_name"))
            .and_then(|n| n.as_str())
            .map(str::to_string)
    }))
}

/// 検索の 1 ページ。`items` が少なくても `next_cursor` があれば古い月が残っている。
#[derive(Debug, Clone, Deserialize)]
pub struct SearchPage {
    pub items: Vec<SearchItem>,
    pub next_cursor: Option<String>,
    /// どの月（`YYYY-MM`）まで見たか。
    #[serde(default)]
    pub searched_until: Option<String>,
}

/// ピン留めの 1 行（`GET /api/channel-pins`）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct PinnedChannel {
    pub channel_id: String,
    pub position: i64,
    /// アーカイブ中のチャンネルのピン。位置は保ち、表示だけを止める。
    #[serde(default)]
    pub archived: bool,
}

/// 自分のピン留めと、並びの版。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ChannelPins {
    pub pins: Vec<PinnedChannel>,
    pub version: i64,
}

/// `GET /api/channels/{id}/typing`
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TypingUser {
    pub id: String,
    pub display_name: String,
}

/// `POST /api/attachments/presign`
#[derive(Debug, Clone, Deserialize)]
pub struct PresignAttachmentResponse {
    pub attachment_id: String,
    pub upload_url: String,
    pub storage_key: String,
}

/// `GET /api/attachments/{id}/url`
#[derive(Debug, Clone, Deserialize)]
pub struct AttachmentUrlResponse {
    pub id: String,
    pub download_url: String,
    pub file_name: String,
    pub file_size: i64,
    pub content_type: String,
}

/// `POST /api/channels` で作成されたチャンネル
#[derive(Debug, Clone, Deserialize)]
pub struct CreatedChannel {
    pub id: String,
    pub channel_name: String,
    pub description: Option<String>,
    pub is_private: bool,
    /// 暗号化チャンネルか（docs/e2ee.md の「暗号化チャンネル」）。暗号化を求めたのに `false` なら送信しない。
    #[serde(default)]
    pub encrypted: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct MyProfile {
    /// 表示名とユーザー名。[`ApiClient::user_profile`]（名簿にいない相手）で使う。
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub user_name: Option<String>,
    /// timestamptz の JSON 文字列。`notify::parse_dnd_until` で読む。
    #[serde(default)]
    pub dnd_until: Option<String>,
    /// ステータス（docs/user-status.md）。`update_status` の応答でも使う。
    #[serde(default)]
    pub status_text: Option<String>,
    #[serde(default)]
    pub status_emoji: Option<String>,
    /// timestamptz の JSON 文字列。期限なしなら None。
    #[serde(default)]
    pub status_expires_at: Option<String>,
    /// 実効の在席（`active` / `away`）。手動の離席中は `away`（docs/user-status.md）。
    #[serde(default)]
    pub presence: Option<String>,
    /// 手動の設定（`auto` / `away`）。
    #[serde(default)]
    pub presence_override: Option<String>,
    /// 本人のプロフィールの版（docs/user-status.md）。保存のたびに増える。旧サーバーでは None。
    #[serde(default)]
    pub profile_rev: Option<i64>,
    /// IANA のタイムゾーン（docs/user-status.md）。全員に公開する。未設定なら None。
    #[serde(default)]
    pub time_zone: Option<String>,
    /// 本人だけに返る、タイムゾーンを自動で設定するか。旧サーバーでは None（タイムゾーンを送らない）。
    #[serde(default)]
    pub time_zone_automatic: Option<bool>,
}

/// `PATCH /api/users/me/profile` の 409 `profile_conflict`。`base_rev` より後に別の保存が確定して
/// いたので、何も書いていない。`profile` は今の自分のプロフィール。
#[derive(Debug, thiserror::Error)]
#[error("先に別の保存が確定しました")]
pub struct ProfileConflict {
    pub profile: MyProfile,
}

/// `POST /api/presence/heartbeat` の応答。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct HeartbeatReply {
    /// 手動の離席中（他の端末で設定した場合も）だけ `away`、ほかは `active`。
    #[serde(default)]
    pub presence: Option<String>,
    /// 書き込んだ時点の実効の在席。行ロックを待つ間に期限が切れていれば、手動でなくても
    /// `away`（自動の離席）。旧サーバーは返さない。
    #[serde(default)]
    pub effective_presence: Option<String>,
}

/// `POST /api/presence/query` の対象。ゲストは相手と共有するチャンネルを添える。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
pub struct PresenceTarget {
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
}

/// `POST /api/presence/query` の結果の 1 件。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct PresenceRow {
    pub user_id: String,
    pub presence: String,
}

#[derive(Debug, Deserialize)]
struct PresenceRows {
    #[serde(default)]
    users: Vec<PresenceRow>,
}

/// 在席の照会・更新の要求の期限。遅い応答で次の要求を止め続けない。
const PRESENCE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// 書き込み API の `{data, txid}`。`txid` が null のときは何も変わっていない。
#[derive(Debug, Deserialize)]
struct Envelope<T = Value> {
    data: Option<T>,
    txid: Option<String>,
}

#[derive(Serialize)]
struct NewMessage<'a> {
    id: &'a str,
    channel_id: &'a str,
    content: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attachment_ids: Option<Vec<String>>,
}

fn emoji_names(rows: &[Value]) -> std::collections::HashSet<String> {
    let mut names = std::collections::HashSet::new();
    for row in rows {
        if let Some(name) = row["name"].as_str() {
            names.insert(name.to_owned());
        }
        if let Some(aliases) = row["aliases"].as_array() {
            for alias in aliases {
                if let Some(name) = alias.as_str() {
                    names.insert(name.to_owned());
                }
            }
        }
    }
    names
}

impl ApiClient {
    pub fn new(http: reqwest::Client, base_url: &str, credentials: Credentials) -> Self {
        Self {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
            credentials,
            typing_write: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<reqwest::Response> {
        let timeout = (method == Method::GET).then(|| std::time::Duration::from_secs(10));
        self.send_with_timeout(method, path, body, timeout).await
    }

    /// `timeout` は、接続から応答の本文を読み終えるまでの期限（reqwest の `RequestBuilder::timeout`）。
    async fn send_with_timeout(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        timeout: Option<std::time::Duration>,
    ) -> Result<reqwest::Response> {
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.base_url))
            .header(reqwest::header::ACCEPT, "application/json");
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let request = self.credentials.apply(request).await?;
        error_for_status(request.send().await?).await
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        Ok(self.send(Method::GET, path, None).await?.json().await?)
    }

    /// 書き込みを送り、シェイプで反映を待つための txid を返す。
    async fn write(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Option<String>> {
        let envelope: Envelope = self.send(method, path, body).await?.json().await?;
        Ok(envelope.txid)
    }

    /// 通話の参加者から、ユーザーの表示名を引く（`GET /api/channels/{id}/call`）。呼んだ人は通話に
    /// 入っているので、users の Shape を購読していないクライアントが、着信の相手の名前を知るために使う。
    /// 見つからなければ `None`。
    pub async fn call_participant_name(
        &self,
        channel_id: &str,
        user_id: &str,
    ) -> Result<Option<String>> {
        let value: Value = self
            .get(&format!("/api/channels/{}/call", segment(channel_id)))
            .await?;
        Ok(value["participants"].as_array().and_then(|participants| {
            participants
                .iter()
                .find(|p| p["user_id"].as_str() == Some(user_id))
                .and_then(|p| {
                    ["display_name", "user_name"]
                        .iter()
                        .filter_map(|key| p[*key].as_str())
                        .find(|name| !name.is_empty())
                        .map(str::to_string)
                })
        }))
    }

    /// 通話の招待を拒否する（`POST /api/call-invites/{id}/decline`）。すでに終わっていた招待
    /// （404・409）は、拒否できたのと同じに扱う。
    pub async fn decline_call_invite(&self, invite_id: &str) -> Result<()> {
        let path = format!("/api/call-invites/{invite_id}/decline");
        match self.send(Method::POST, &path, None).await {
            Ok(_) => Ok(()),
            Err(err) => match err.downcast_ref::<crate::http::HttpError>() {
                Some(crate::http::HttpError::Status { status, .. })
                    if matches!(status.as_u16(), 404 | 409) =>
                {
                    Ok(())
                }
                _ => Err(err),
            },
        }
    }

    pub async fn account_profiles(&self) -> Result<zoo2_client_types::accounts::AccountProfiles> {
        let value: Value = self.get("/api/emoji-accounts").await?;
        let profiles: Vec<zoo2_client_types::accounts::AccountProfile> =
            serde_json::from_value(value["accounts"].clone())?;
        Ok(profiles
            .into_iter()
            .map(|p| (p.username.clone(), p))
            .collect())
    }

    pub async fn emoji_catalog(
        &self,
    ) -> Result<(
        std::collections::HashMap<String, String>,
        std::collections::HashSet<String>,
    )> {
        let (standard, custom) = tokio::join!(
            self.get::<Value>("/api/emoji-shortcodes"),
            self.get::<Vec<Value>>("/api/emojis")
        );
        // Custom names must still win when the standard service is unavailable.
        let shortcodes = standard
            .ok()
            .and_then(|value| serde_json::from_value(value["shortcodes"].clone()).ok())
            .unwrap_or_default();
        Ok((shortcodes, emoji_names(&custom?)))
    }
    /// カスタム絵文字の名前が前回（`etag`）から変わったときだけ、名前の集合と新しい ETag を返す。
    /// 変更がなければ `None`（304）。標準ショートコードの更新とは独立に呼ぶ。
    pub async fn emoji_names_if_changed(
        &self,
        etag: Option<&str>,
    ) -> Result<Option<(std::collections::HashSet<String>, Option<String>)>> {
        let mut request = self
            .http
            .get(format!("{}/api/emojis", self.base_url))
            .header(reqwest::header::ACCEPT, "application/json")
            .timeout(std::time::Duration::from_secs(10));
        if let Some(etag) = etag {
            request = request.header(reqwest::header::IF_NONE_MATCH, etag);
        }
        let response = self.credentials.apply(request).await?.send().await?;
        if response.status() == reqwest::StatusCode::NOT_MODIFIED {
            return Ok(None);
        }
        let response = error_for_status(response).await?;
        let etag = response
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let custom: Vec<Value> = response.json().await?;
        Ok(Some((emoji_names(&custom), etag)))
    }

    /// 標準のショートコード辞書（`/api/emoji-shortcodes`）。
    pub async fn emoji_shortcodes(&self) -> Result<std::collections::HashMap<String, String>> {
        let value: Value = self.get("/api/emoji-shortcodes").await?;
        Ok(serde_json::from_value(value["shortcodes"].clone())?)
    }

    /// 共有カタログの再検証を依頼する（`POST /api/emojis/sync`）。
    pub async fn sync_emojis(&self) -> Result<()> {
        self.send_with_timeout(
            Method::POST,
            "/api/emojis/sync",
            None,
            Some(std::time::Duration::from_secs(30)),
        )
        .await?;
        Ok(())
    }

    /// Administrator settings for newly created accounts.
    pub async fn default_channels(&self) -> Result<Value> {
        self.get("/api/workspace/default-channels").await
    }

    pub async fn set_default_channels(&self, channel_ids: &[String]) -> Result<Value> {
        Ok(self
            .send(
                Method::PATCH,
                "/api/workspace/default-channels",
                Some(json!({"channel_ids":channel_ids})),
            )
            .await?
            .json()
            .await?)
    }

    pub async fn me(&self) -> Result<Me> {
        self.get("/api/users/me").await
    }

    pub async fn finish_token_tasks(&self) -> TokenPersistenceReport {
        self.credentials.finish_token_tasks().await
    }

    pub async fn token_persistence_report(&self) -> TokenPersistenceReport {
        self.credentials.persistence_report().await
    }

    /// E2EE の要求の期限。応答が止まっても、端末の管理（暗号ストアのロックを持つ）が
    /// 止まったままにならないようにする。
    const E2EE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

    /// E2EE の要求を送り、応答の封筒 `{data, txid}` の `data` を返す。
    ///
    /// エラーは [`crate::http::ApiError`] にする（401 を除く）。端末が消された候補は、409
    /// `E2EE_DEVICE_EXISTS` と 404 `E2EE_DEVICE_NOT_FOUND` のようにコードで見分けるため
    /// （docs/e2ee.md の「端末が削除されていたとき」）。
    async fn write_data(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let envelope: Envelope = self
            .send_e2ee(method, path, body, None)
            .await?
            .json()
            .await?;
        Ok(envelope.data.unwrap_or(Value::Null))
    }

    /// `POST /api/e2ee/devices`：端末を登録する（docs/e2ee.md の「端末とワンタイム鍵」）。
    /// 応答の `one_time_key_counts` と `unused_fallback_key_types` を含む端末の行を返す。
    pub async fn e2ee_register_device(&self, body: Value) -> Result<Value> {
        self.write_data(Method::POST, "/api/e2ee/devices", Some(body))
            .await
    }

    /// `POST /api/e2ee/keys/upload`。鍵が空なら、今の数を読むだけになる。
    pub async fn e2ee_upload_keys(
        &self,
        device_id: &str,
        one_time_keys: Value,
        fallback_keys: Value,
    ) -> Result<Value> {
        self.write_data(
            Method::POST,
            "/api/e2ee/keys/upload",
            Some(serde_json::json!({
                "device_id": device_id,
                "one_time_keys": one_time_keys,
                "fallback_keys": fallback_keys,
            })),
        )
        .await
    }

    /// `POST /api/e2ee/keys/query`（封筒なしの JSON）。一度に 50 人までにする。
    ///
    /// 応答の `device_keys`、`master_keys`、`self_signing_keys`、`user_signing_keys`、`tofu_pins` は
    /// ユーザーごとにまとめ、`signatures` はつなげる（送信端末の検証に使う。docs/e2ee.md の「受信時の検証」）。
    pub async fn e2ee_query_keys(&self, user_ids: &[String]) -> Result<Value> {
        const BY_USER: [&str; 5] = [
            "device_keys",
            "master_keys",
            "self_signing_keys",
            "user_signing_keys",
            "tofu_pins",
        ];
        let mut merged: serde_json::Map<String, Value> = BY_USER
            .iter()
            .map(|field| (field.to_string(), Value::Object(Default::default())))
            .collect();
        let mut signatures = Vec::new();
        for chunk in user_ids.chunks(50) {
            let response: Value = self
                .send_with_timeout(
                    Method::POST,
                    "/api/e2ee/keys/query",
                    Some(serde_json::json!({ "user_ids": chunk })),
                    Some(Self::E2EE_TIMEOUT),
                )
                .await?
                .json()
                .await?;
            for field in BY_USER {
                if let (Some(Value::Object(users)), Some(Value::Object(into))) =
                    (response.get(field), merged.get_mut(field))
                {
                    into.extend(users.clone());
                }
            }
            if let Some(Value::Array(rows)) = response.get("signatures") {
                signatures.extend(rows.iter().cloned());
            }
        }
        merged.insert("signatures".into(), Value::Array(signatures));
        Ok(Value::Object(merged))
    }

    /// `POST /api/e2ee/to_device/ack`。一度に 1000 件までにする。
    pub async fn e2ee_ack_to_device(&self, device_id: &str, ids: &[String]) -> Result<()> {
        for chunk in ids.chunks(1000) {
            self.write_data(
                Method::POST,
                "/api/e2ee/to_device/ack",
                Some(serde_json::json!({ "device_id": device_id, "ids": chunk })),
            )
            .await?;
        }
        Ok(())
    }

    /// `GET /api/e2ee/devices`：自分の、削除されていない端末の `device_id`（封筒なしの配列）。
    /// 配列でない、または `device_id` のない要素があれば、一覧を取れなかったものとしてエラーにする。
    pub async fn e2ee_device_ids(&self) -> Result<Vec<String>> {
        let value: Value = self
            .send_e2ee(Method::GET, "/api/e2ee/devices", None, None)
            .await?
            .json()
            .await?;
        let devices = value
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("端末の一覧が配列ではありません"))?;
        devices
            .iter()
            .map(|device| {
                device
                    .get("device_id")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or_else(|| anyhow::anyhow!("端末の一覧に device_id のない要素があります"))
            })
            .collect()
    }

    /// `DELETE /api/e2ee/devices/{device_id}`。削除済みでも成功する（冪等）。
    pub async fn e2ee_delete_device(&self, device_id: &str) -> Result<()> {
        self.write_data(
            Method::DELETE,
            &format!("/api/e2ee/devices/{device_id}"),
            None,
        )
        .await?;
        Ok(())
    }

    /// 全文検索（`GET /api/search`）。暗号化チャンネルは対象外。
    pub async fn search(
        &self,
        kind: SearchKind,
        query: &str,
        filters: &SearchFilters,
        cursor: Option<&str>,
    ) -> Result<SearchPage> {
        let mut path = format!("/api/search?type={}&q={}", kind.as_query(), segment(query));
        let user_ids = (!filters.user_ids.is_empty()).then(|| filters.user_ids.join(","));
        let channel_ids = (!filters.channel_ids.is_empty()).then(|| filters.channel_ids.join(","));
        for (name, value) in [
            ("user_id", &user_ids),
            ("channel_id", &channel_ids),
            ("after", &filters.after),
            ("before", &filters.before),
        ] {
            if let Some(value) = value {
                path.push_str(&format!("&{name}={}", segment(value)));
            }
        }
        if filters.exclude_bots {
            path.push_str("&exclude_bots=true");
        }
        if filters.involving_me {
            path.push_str("&involving_me=true");
        }
        if let Some(cursor) = cursor {
            path.push_str(&format!("&cursor={}", segment(cursor)));
        }
        self.get(&path).await
    }

    pub async fn threads(&self, archived: bool, before: Option<&str>) -> Result<ThreadPage> {
        self.thread_page(archived, before, None).await
    }

    pub async fn thread_page(
        &self,
        archived: bool,
        before: Option<&str>,
        through: Option<&str>,
    ) -> Result<ThreadPage> {
        let mut path = format!("/api/threads?archived={archived}");
        if let Some(cursor) = before {
            path.push_str(&format!("&before={}", segment(cursor)));
        }
        if let Some(cursor) = through {
            path.push_str(&format!("&through={}", segment(cursor)));
        }
        self.get(&path).await
    }

    /// Thread membership does not grant channel access. Joining is available
    /// without having sent a message; leaving persists across reopen operations.
    /// The three operations ask for the answer without the participant count and list
    /// (`participants=none`): these clients never show them, and reading them costs O(P).
    pub async fn join_thread(&self, id: &str) -> Result<Option<String>> {
        self.write(
            Method::POST,
            &format!("/api/threads/{}/join?participants=none", segment(id)),
            None,
        )
        .await
    }

    pub async fn leave_thread(&self, id: &str) -> Result<Option<String>> {
        self.write(
            Method::POST,
            &format!("/api/threads/{}/leave?participants=none", segment(id)),
            None,
        )
        .await
    }

    pub async fn unarchive_thread(&self, id: &str) -> Result<Option<String>> {
        let path = format!("/api/threads/{}/unarchive?participants=none", segment(id));
        self.write(Method::POST, &path, None).await
    }

    /// `GET /api/users/me/profile` のうち、クライアントが使う部分。
    /// `dnd_until` は `preferences:read` の scope がないと返らない (None になる)。
    pub async fn my_profile(&self) -> Result<MyProfile> {
        self.get("/api/users/me/profile").await
    }

    /// `GET /api/users/{id}/profile`。名簿（users Shape）にいない相手のステータスを、詳細を
    /// 開いたときだけ読む（docs/user-status.md）。閲覧してよいかはサーバーが確認し、期限切れは
    /// 空のステータスで返る。
    pub async fn user_profile(&self, id: &str) -> Result<MyProfile> {
        self.get(&format!("/api/users/{}/profile", segment(id)))
            .await
    }

    /// `PATCH /api/users/me/profile` で自分のステータスを保存する（docs/user-status.md）。
    /// 旧 App の部分更新と混ざらないよう、文・絵文字・期限の 3 つを必ず一緒に送る。消すときは
    /// `("", "", None)`。`expires_at` は RFC 3339。過去の期限はサーバーが 400 で拒む。
    /// `base_rev` は編集を始めた値の `profile_rev`。その後に別の保存が確定していれば、サーバーは
    /// 何も書かずに 409 を返し、[`ProfileConflict`] になる。
    pub async fn update_status(
        &self,
        text: &str,
        emoji: &str,
        expires_at: Option<String>,
        base_rev: i64,
    ) -> Result<MyProfile> {
        let body = json!({
            "status_text": text,
            "status_emoji": emoji,
            "status_expires_at": expires_at,
            "base_rev": base_rev,
        });
        self.patch_profile(body).await
    }

    /// 自分のタイムゾーン（IANA 名）を保存する（docs/user-status.md）。`automatic` を付けると自動と
    /// 手動を名前と一緒に切り替える。付けなければ端末が検出した値で、サーバーは自動のときだけ
    /// 反映する（手動の値を遅れて届いた検出で上書きしない）。未知の名前と固定オフセットは 400。
    /// タイムゾーンは版の対象ではないので `base_rev` は送らない。
    pub async fn update_time_zone(
        &self,
        time_zone: &str,
        automatic: Option<bool>,
    ) -> Result<MyProfile> {
        let mut body = json!({ "time_zone": time_zone });
        if let Some(automatic) = automatic {
            body["time_zone_automatic"] = json!(automatic);
        }
        self.patch_profile(body).await
    }

    /// `PATCH /api/users/me/profile`。409 `profile_conflict` は [`ProfileConflict`] にする。
    async fn patch_profile(&self, body: Value) -> Result<MyProfile> {
        match self
            .send_coded(Method::PATCH, "/api/users/me/profile", Some(body))
            .await
        {
            Ok(response) => Ok(response.json().await?),
            Err(err) => {
                let current = err
                    .downcast_ref::<crate::http::ApiError>()
                    .filter(|e| {
                        e.status == reqwest::StatusCode::CONFLICT
                            && e.body["error"] == "profile_conflict"
                    })
                    .and_then(|e| serde_json::from_value(e.body["profile"].clone()).ok());
                match current {
                    Some(profile) => Err(ProfileConflict { profile }.into()),
                    None => Err(err),
                }
            }
        }
    }

    /// 在席の POST。認証の準備（トークンの更新を待つ間を含む）から応答の本文を読み終えるまでを、
    /// [`PRESENCE_TIMEOUT`] の 1 つの期限で待つ（遅い更新で古い在席を出し続けない）。トークンの
    /// 更新は、待つのをやめても続く（`TokenManager`）。
    async fn presence_post<T: DeserializeOwned>(&self, path: &str, body: Value) -> Result<T> {
        self.presence_post_within(path, body, PRESENCE_TIMEOUT)
            .await
    }

    async fn presence_post_within<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Value,
        timeout: std::time::Duration,
    ) -> Result<T> {
        tokio::time::timeout(timeout, async {
            Ok(self
                .send_with_timeout(Method::POST, path, Some(body), None)
                .await?
                .json()
                .await?)
        })
        .await
        .map_err(|_| anyhow::anyhow!("{path} did not answer within {timeout:?}"))?
    }

    /// `POST /api/presence/heartbeat`。サーバーの期限は要求を受けた時から数えるので、送る時刻は
    /// 認証の準備（トークンの更新）を待った後に決める。`remaining` はその時刻を受け取り、無操作
    /// 60 分までの残り（1..=3600）を返す。待つ間にリースや無操作の期限が切れていたら None を返し、
    /// 送らない（`Ok(None)`）。送った時刻と残り秒数（送らなかったか、送る前に失敗したら None）と、
    /// 応答を返す。期限は [`presence_post`](Self::presence_post) と同じく全体で 1 つ。
    pub async fn presence_heartbeat(
        &self,
        remaining: impl FnOnce(std::time::SystemTime) -> Option<u32> + Send,
    ) -> (
        Option<(std::time::SystemTime, u32)>,
        Result<Option<HeartbeatReply>>,
    ) {
        const PATH: &str = "/api/presence/heartbeat";
        let mut sent = None;
        let result = tokio::time::timeout(PRESENCE_TIMEOUT, async {
            let request = self
                .http
                .request(Method::POST, format!("{}{PATH}", self.base_url))
                .header(reqwest::header::ACCEPT, "application/json");
            let request = self.credentials.apply(request).await?;
            let at = std::time::SystemTime::now();
            let Some(seconds) = remaining(at) else {
                return Ok(None);
            };
            sent = Some((at, seconds));
            let request = request.json(&json!({ "remaining_seconds": seconds }));
            Ok(Some(
                error_for_status(request.send().await?)
                    .await?
                    .json()
                    .await?,
            ))
        })
        .await
        .map_err(|_| anyhow::anyhow!("{PATH} did not answer within {PRESENCE_TIMEOUT:?}"))
        .and_then(|result| result);
        (sent, result)
    }

    /// `POST /api/presence/query`。最大 100 件。存在しない相手と閲覧できない相手は結果に含まれない。
    pub async fn query_presence(&self, targets: &[PresenceTarget]) -> Result<Vec<PresenceRow>> {
        let body = json!({ "users": targets });
        let rows: PresenceRows = self.presence_post("/api/presence/query", body).await?;
        Ok(rows.users)
    }

    /// 手動の離席（`away`）と自動判定への復帰（`auto`）。保存後の本人の設定を返す。
    /// `base_rev` は表示していた設定の `profile_rev`（分からなければ None で送らない）。その後に
    /// 別の保存が確定していれば [`ProfileConflict`] になる。
    pub async fn set_presence_override(
        &self,
        presence: &str,
        base_rev: Option<i64>,
    ) -> Result<MyProfile> {
        let mut body = json!({ "presence": presence });
        if let Some(rev) = base_rev {
            body["base_rev"] = json!(rev);
        }
        self.patch_profile(body).await
    }

    /// 通知の一時停止。`until` は RFC 3339、None で再開する。保存後の本人の設定を返す。
    /// `base_rev` は [`Self::set_presence_override`] と同じ。
    pub async fn set_dnd_until(
        &self,
        until: Option<String>,
        base_rev: Option<i64>,
    ) -> Result<MyProfile> {
        let mut body = json!({ "dnd_until": until });
        if let Some(rev) = base_rev {
            body["base_rev"] = json!(rev);
        }
        self.patch_profile(body).await
    }

    /// `id` はクライアントで採番する (frontend と同じく、送信直後の行と突き合わせるため)。
    pub async fn send_message(
        &self,
        id: &str,
        channel_id: &str,
        content: &str,
        parent_id: Option<&str>,
    ) -> Result<Option<String>> {
        self.send_message_with_attachments(id, channel_id, content, parent_id, None)
            .await
    }

    /// Slack と旧クライアントの転送元を、閲覧権限を確認して一括取得する。
    pub async fn resolve_forwards(
        &self,
        ids: &[String],
    ) -> Result<std::collections::HashMap<String, Value>> {
        #[derive(Deserialize)]
        struct Response {
            data: Items,
        }
        #[derive(Deserialize)]
        struct Items {
            items: std::collections::HashMap<String, Value>,
        }
        let response: Response = self
            .send_with_timeout(
                Method::POST,
                "/api/messages/forwards/resolve",
                Some(json!({"ids": ids})),
                Some(std::time::Duration::from_secs(10)),
            )
            .await?
            .json()
            .await?;
        Ok(response.data.items)
    }

    /// 返信を送り、サーバーが確定した親 ID も返す。移行中は子スレッドへの返信が
    /// 最上位の親へ正規化されるため、呼び出し側は表示先をこの親へ移す。
    pub async fn send_reply(
        &self,
        id: &str,
        channel_id: &str,
        content: &str,
        parent_id: &str,
    ) -> Result<(Option<String>, Option<String>)> {
        self.send_message_resolved(id, channel_id, content, Some(parent_id), None)
            .await
    }

    /// 添付付きでも使える送信。`txid` と、サーバーが確定した親 ID を返す。
    pub async fn send_message_resolved(
        &self,
        id: &str,
        channel_id: &str,
        content: &str,
        parent_id: Option<&str>,
        attachment_ids: Option<Vec<String>>,
    ) -> Result<(Option<String>, Option<String>)> {
        let body = serde_json::to_value(NewMessage {
            id,
            channel_id,
            content,
            parent_id,
            attachment_ids,
        })?;
        let envelope: Envelope = self
            .send(Method::POST, "/api/messages", Some(body))
            .await?
            .json()
            .await?;
        let resolved = envelope
            .data
            .as_ref()
            .and_then(|data| data.get("parent_id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        Ok((envelope.txid, resolved))
    }

    /// 添付ファイル ID を含むメッセージ送信。
    pub async fn send_message_with_attachments(
        &self,
        id: &str,
        channel_id: &str,
        content: &str,
        parent_id: Option<&str>,
        attachment_ids: Option<Vec<String>>,
    ) -> Result<Option<String>> {
        let body = serde_json::to_value(NewMessage {
            id,
            channel_id,
            content,
            parent_id,
            attachment_ids,
        })?;
        self.write(Method::POST, "/api/messages", Some(body)).await
    }

    /// 添付ファイルの署名付きアップロード URL を発行する。
    pub async fn presign_attachment(
        &self,
        channel_id: &str,
        file_name: &str,
        file_size: i64,
        content_type: &str,
    ) -> Result<PresignAttachmentResponse> {
        let body = json!({
            "channel_id": channel_id,
            "file_name": file_name,
            "file_size": file_size,
            "content_type": content_type,
        });
        let envelope: Envelope<PresignAttachmentResponse> = self
            .send(Method::POST, "/api/attachments/presign", Some(body))
            .await?
            .json()
            .await?;
        envelope
            .data
            .ok_or_else(|| anyhow::anyhow!("Presign レスポンスにデータがありません"))
    }

    /// 署名付き URL へバイナリデータをアップロードする。
    pub async fn upload_attachment_bytes(
        &self,
        upload_url: &str,
        content_type: &str,
        bytes: Vec<u8>,
    ) -> Result<()> {
        let response = self
            .http
            .put(upload_url)
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(bytes)
            .send()
            .await?;
        error_for_status(response).await?;
        Ok(())
    }

    /// 添付ファイルの署名付きダウンロード URL を取得する。
    pub async fn get_attachment_url(&self, attachment_id: &str) -> Result<AttachmentUrlResponse> {
        let path = format!("/api/attachments/{}/url", segment(attachment_id));
        let envelope: Envelope<AttachmentUrlResponse> = self.get(&path).await?;
        envelope
            .data
            .ok_or_else(|| anyhow::anyhow!("Attachment URL レスポンスにデータがありません"))
    }

    /// チャンネルを作成する。
    pub async fn create_channel(
        &self,
        id: Option<&str>,
        channel_name: &str,
        description: Option<&str>,
        is_private: bool,
    ) -> Result<(CreatedChannel, Option<String>)> {
        let mut body = json!({
            "channel_name": channel_name,
            "description": description,
            "is_private": is_private,
        });
        if let Some(id_val) = id {
            body["id"] = json!(id_val);
        }
        let envelope: Envelope<CreatedChannel> = self
            .send(Method::POST, "/api/channels", Some(body))
            .await?
            .json()
            .await?;
        let channel = envelope
            .data
            .ok_or_else(|| anyhow::anyhow!("作成されたチャンネルのデータがありません"))?;
        Ok((channel, envelope.txid))
    }

    /// 暗号化チャンネルを作る（`POST /api/channels` の `encrypted: true`。非公開のときだけ作れる）。
    /// エラーは [`crate::http::ApiError`]（403 `E2EE_DISABLED` などを `code` で分けるため）。
    pub async fn create_encrypted_channel(
        &self,
        channel_name: &str,
        description: Option<&str>,
    ) -> Result<(CreatedChannel, Option<String>)> {
        let body = json!({
            "channel_name": channel_name,
            "description": description,
            "is_private": true,
            "encrypted": true,
        });
        let envelope: Envelope<CreatedChannel> = self
            .send_coded(Method::POST, "/api/channels", Some(body))
            .await?
            .json()
            .await?;
        let channel = envelope
            .data
            .ok_or_else(|| anyhow::anyhow!("作成されたチャンネルのデータがありません"))?;
        Ok((channel, envelope.txid))
    }

    /// DM を作るか、あれば返す（`POST /api/dms`）。1 対 1 DM（自分自身との DM を含む）は同じ 2 人で
    /// 1 つに統一され、既存の平文 DM があれば `encrypted: true` で暗号化へ切り替え、既存の暗号化 DM
    /// があれば `encrypted: false` でもそれを返す。エラーは [`crate::http::ApiError`]。
    pub async fn create_dm(
        &self,
        target_user_ids: &[String],
        encrypted: bool,
    ) -> Result<(CreatedChannel, Option<String>)> {
        let body = json!({ "target_user_ids": target_user_ids, "encrypted": encrypted });
        let envelope: Envelope<CreatedChannel> = self
            .send_coded(Method::POST, "/api/dms", Some(body))
            .await?
            .json()
            .await?;
        let channel = envelope
            .data
            .ok_or_else(|| anyhow::anyhow!("DM のデータがありません"))?;
        Ok((channel, envelope.txid))
    }

    /// 主 DB からチャンネル情報を読み取り専用で取得する（`GET /api/channels/{id}`）。
    /// 暗号化の切り替え結果が不明な DM を開き直したときに、退出済みの相手を再参加させずに
    /// 現在の暗号化状態を確認するために使う。応答が止まっても確認中フラグが永久に残らないよう
    /// 通常の GET と同じく 10 秒の期限を付ける。
    pub async fn channel(&self, channel_id: &str) -> Result<CreatedChannel> {
        let path = format!("/api/channels/{}", segment(channel_id));
        Ok(self
            .send_coded_with_timeout(
                Method::GET,
                &path,
                None,
                Some(std::time::Duration::from_secs(10)),
            )
            .await?
            .json()
            .await?)
    }

    /// [`Self::send`] と同じだが、エラーを [`crate::http::ApiError`] にする。
    async fn send_coded(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<reqwest::Response> {
        self.send_coded_with_timeout(method, path, body, None).await
    }

    async fn send_coded_with_timeout(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        timeout: Option<std::time::Duration>,
    ) -> Result<reqwest::Response> {
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.base_url))
            .header(reqwest::header::ACCEPT, "application/json");
        if let Some(timeout) = timeout {
            request = request.timeout(timeout);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let request = self.credentials.apply(request).await?;
        crate::http::error_for_status_coded(request.send().await?).await
    }

    pub async fn edit_message(&self, id: &str, content: &str) -> Result<Option<String>> {
        let path = format!("/api/messages/{}", segment(id));
        self.write(Method::PATCH, &path, Some(json!({ "content": content })))
            .await
    }

    pub async fn delete_message(&self, id: &str) -> Result<Option<String>> {
        let path = format!("/api/messages/{}", segment(id));
        self.write(Method::DELETE, &path, None).await
    }

    pub async fn add_reaction(
        &self,
        reaction_id: &str,
        message_id: &str,
        emoji: &str,
    ) -> Result<Option<String>> {
        let path = format!("/api/messages/{}/reactions", segment(message_id));
        let body = json!({ "id": reaction_id, "emoji": emoji });
        self.write(Method::POST, &path, Some(body)).await
    }

    pub async fn remove_reaction(&self, message_id: &str, emoji: &str) -> Result<Option<String>> {
        let path = format!(
            "/api/messages/{}/reactions?emoji={}",
            segment(message_id),
            segment(emoji)
        );
        self.write(Method::DELETE, &path, None).await
    }

    pub async fn join_channel(&self, channel_id: &str) -> Result<Option<String>> {
        let path = format!("/api/channels/{}/join", segment(channel_id));
        self.write(Method::POST, &path, None).await
    }

    pub async fn leave_channel(&self, channel_id: &str) -> Result<Option<String>> {
        let path = format!("/api/channels/{}/leave", segment(channel_id));
        self.write(Method::POST, &path, None).await
    }

    /// チャンネルごとの通知レベル。設定の正本は `user_channel_notification_settings` で、
    /// Shape の `channel_notification_settings` と同じ値。
    /// `channel_user.notification_level` は旧アプリ互換列で、実際の設定は入らない。
    pub async fn get_channel_notification_settings(
        &self,
        channel_id: &str,
    ) -> Result<ChannelNotificationSettings> {
        let path = format!(
            "/api/channels/{}/notification-settings",
            segment(channel_id)
        );
        self.get(&path).await
    }

    /// 通知レベルを変え、シェイプで反映を待つための txid を返す。
    pub async fn set_channel_notification_level(
        &self,
        channel_id: &str,
        level: NotificationLevel,
    ) -> Result<Option<String>> {
        let path = format!(
            "/api/channels/{}/notification-settings",
            segment(channel_id)
        );
        let body = serde_json::to_value(ChannelNotificationSettingsUpdate { level })?;
        self.write(Method::PATCH, &path, Some(body)).await
    }

    /// 自分のピン留めと、並びの版。
    pub async fn channel_pins(&self) -> Result<ChannelPins> {
        self.get("/api/channel-pins").await
    }

    /// チャンネルをピン留めする。成功したら新しい版を返す。409 `CHANNEL_PINS_CONFLICT` は
    /// [`crate::http::ApiError`] として返るので、`channel_pins()` で最新の版を取ってやり直せる。
    pub async fn pin_channel(&self, channel_id: &str, expected_version: i64) -> Result<i64> {
        let body = json!({
            "channel_id": channel_id,
            "expected_version": expected_version,
        });
        self.pin_write(Method::POST, "/api/channel-pins", Some(body))
            .await
    }

    /// ピン留めを解除する。成功したら新しい版を返す（解除する行がなくても版は変わらない）。
    pub async fn unpin_channel(&self, channel_id: &str, expected_version: i64) -> Result<i64> {
        let path = format!(
            "/api/channel-pins/{}?expected_version={}",
            segment(channel_id),
            expected_version
        );
        self.pin_write(Method::DELETE, &path, None).await
    }

    /// ピンの並びを保存する。`channel_ids` は、いまピン留めされている有効なチャンネルの
    /// 完全な並びでなければならない（追加・削除には使えない）。
    pub async fn reorder_channel_pins(
        &self,
        channel_ids: &[String],
        expected_version: i64,
    ) -> Result<i64> {
        let body = json!({
            "channel_ids": channel_ids,
            "expected_version": expected_version,
        });
        self.pin_write(Method::PATCH, "/api/channel-pins/order", Some(body))
            .await
    }

    async fn pin_write(&self, method: Method, path: &str, body: Option<Value>) -> Result<i64> {
        let envelope: Envelope<Value> = self.send_coded(method, path, body).await?.json().await?;
        envelope
            .data
            .and_then(|data| data["version"].as_i64())
            .ok_or_else(|| anyhow::anyhow!("ピン留めの応答に版がありません"))
    }

    pub async fn read_states(&self) -> Result<Vec<ReadState>> {
        self.get("/api/channel-read-states").await
    }

    /// `message_id` はチャンネルの最新のルートメッセージ。既読位置は前にしか進まない。
    pub async fn mark_read(&self, channel_id: &str, message_id: &str) -> Result<Option<String>> {
        let path = format!("/api/channels/{}/read-state", segment(channel_id));
        self.write(
            Method::POST,
            &path,
            Some(json!({ "message_id": message_id })),
        )
        .await
    }

    pub async fn read_notifications(&self, ids: &[String]) -> Result<()> {
        for batch in ids.chunks(500) {
            self.write(
                Method::POST,
                "/api/notifications/read",
                Some(json!({ "ids": batch })),
            )
            .await?;
        }
        Ok(())
    }

    /// 入力中の状態を送る。backend は6秒で失効させるので、入力中は数秒おきに送り直す。
    pub async fn set_typing(
        &self,
        channel_id: &str,
        parent_id: Option<&str>,
        session_id: &str,
        active: bool,
    ) -> Result<()> {
        // Repeated renewals may be skipped while a previous write is pending. Stops must
        // wait for it, so a slow start cannot arrive after the lease was stopped.
        let _guard = if active {
            match self.typing_write.try_lock() {
                Ok(guard) => guard,
                Err(_) => return Ok(()),
            }
        } else {
            self.typing_write.lock().await
        };
        let path = format!("/api/channels/{}/typing", segment(channel_id));
        let body = json!({ "parent_id": parent_id, "session_id": session_id, "active": active });
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            self.send(Method::POST, &path, Some(body)),
        )
        .await??;
        Ok(())
    }

    /// 自分以外の入力中ユーザー。
    pub async fn typing(
        &self,
        channel_id: &str,
        parent_id: Option<&str>,
    ) -> Result<Vec<TypingUser>> {
        let mut path = format!("/api/channels/{}/typing", segment(channel_id));
        if let Some(parent_id) = parent_id {
            path.push_str(&format!("?parent_id={}", segment(parent_id)));
        }
        self.get(&path).await
    }
}

/// パスとクエリに埋め込む値をエスケープする。
fn segment(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

#[cfg(test)]
mod tests {
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{body_json, header, method, path, query_param},
    };

    use super::*;
    use crate::http::ApiError;
    use crate::http::HttpError;

    /// 認証の準備（トークンの更新）が終わらないトークン。
    struct SlowBearer;

    impl crate::http::BearerSource for SlowBearer {
        fn bearer(
            &self,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String>> + Send + '_>>
        {
            Box::pin(std::future::pending())
        }
    }

    #[tokio::test]
    async fn presence_requests_count_waiting_for_credentials_against_their_deadline() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"users": []})))
            .expect(0)
            .mount(&server)
            .await;
        let api = ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Bearer(std::sync::Arc::new(SlowBearer)),
        );
        let started = std::time::Instant::now();
        let err = api
            .presence_post_within::<PresenceRows>(
                "/api/presence/query",
                json!({"users": []}),
                std::time::Duration::from_millis(200),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("did not answer"), "{err:?}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    /// 認証の準備（トークンの更新）に時間がかかるトークン。
    struct DelayedBearer(std::time::Duration);

    impl crate::http::BearerSource for DelayedBearer {
        fn bearer(
            &self,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String>> + Send + '_>>
        {
            let delay = self.0;
            Box::pin(async move {
                tokio::time::sleep(delay).await;
                Ok("token".to_owned())
            })
        }
    }

    #[tokio::test]
    async fn a_heartbeat_reports_the_time_it_was_sent_after_waiting_for_credentials() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/presence/heartbeat"))
            .and(header("authorization", "Bearer token"))
            .and(body_json(json!({"remaining_seconds": 42})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"presence": "active"})))
            .expect(1)
            .mount(&server)
            .await;
        let api = ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Bearer(std::sync::Arc::new(DelayedBearer(
                std::time::Duration::from_millis(300),
            ))),
        );
        let started = std::time::SystemTime::now();
        let (sent, reply) = api
            .presence_heartbeat(|at| {
                // 残り秒数は、認証を待った後の送る時刻で数える。
                assert!(
                    at.duration_since(started).unwrap() >= std::time::Duration::from_millis(300)
                );
                Some(42)
            })
            .await;
        assert_eq!(reply.unwrap().unwrap().presence.as_deref(), Some("active"));
        let (at, seconds) = sent.unwrap();
        assert_eq!(seconds, 42);
        assert!(at.duration_since(started).unwrap() >= std::time::Duration::from_millis(300));
    }

    #[tokio::test]
    async fn a_heartbeat_whose_lease_ran_out_while_waiting_for_credentials_is_not_sent() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"presence": "active"})))
            .expect(0)
            .mount(&server)
            .await;
        let api = ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Bearer(std::sync::Arc::new(DelayedBearer(
                std::time::Duration::from_millis(50),
            ))),
        );
        let (sent, reply) = api.presence_heartbeat(|_| None).await;
        assert!(sent.is_none());
        assert!(reply.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_slow_presence_answer_counts_against_the_same_deadline() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"presence": "active"}))
                    .set_delay(std::time::Duration::from_secs(3)),
            )
            .mount(&server)
            .await;
        let started = std::time::Instant::now();
        let err = client(&server)
            .presence_post_within::<HeartbeatReply>(
                "/api/presence/heartbeat",
                json!({}),
                std::time::Duration::from_millis(200),
            )
            .await
            .unwrap_err();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "{err:?}"
        );
    }

    fn client(server: &MockServer) -> ApiClient {
        ApiClient::new(
            reqwest::Client::new(),
            &format!("{}/", server.uri()),
            Credentials::Dev("u1".into()),
        )
    }

    #[tokio::test]
    async fn slow_typing_renewals_do_not_overlap_and_stop_follows_the_start() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/channels/c1/typing"))
            .respond_with(
                ResponseTemplate::new(204).set_delay(std::time::Duration::from_millis(30)),
            )
            .expect(2)
            .mount(&server)
            .await;
        let api = client(&server);
        let first_api = api.clone();
        let first =
            tokio::spawn(async move { first_api.set_typing("c1", None, "session", true).await });
        while server.received_requests().await.unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        api.set_typing("c1", None, "session", true).await.unwrap();
        api.set_typing("c1", None, "session", false).await.unwrap();
        first.await.unwrap().unwrap();
        let requests = server.received_requests().await.unwrap();
        assert_eq!(requests[0].body_json::<Value>().unwrap()["active"], true);
        assert_eq!(requests[1].body_json::<Value>().unwrap()["active"], false);
    }

    #[tokio::test]
    async fn update_status_sends_the_base_revision_and_reads_conflicts() {
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(header("X-Dev-User", "u1"))
            .and(body_json(json!({
                "status_text": "会議中",
                "status_emoji": "📅",
                "status_expires_at": "2026-12-27T03:15:00Z", "base_rev": 4,
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id": "u1", "status_text": "会議中", "status_emoji": "📅",
                "status_expires_at": "2026-12-27T03:15:00+00:00", "presence_override": null,
                "profile_rev": 5,
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(body_json(json!({
                "status_text": "", "status_emoji": "", "status_expires_at": null, "base_rev": 5,
            })))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({
                "error": "profile_conflict", "code": "profile_conflict",
                "profile": {"id": "u1", "status_text": "他の端末", "status_emoji": "", "profile_rev": 6},
            })))
            .expect(1)
            .mount(&server)
            .await;
        let api = client(&server);
        let saved = api
            .update_status("会議中", "📅", Some("2026-12-27T03:15:00Z".into()), 4)
            .await
            .unwrap();
        assert_eq!(saved.status_text.as_deref(), Some("会議中"));
        assert_eq!(saved.profile_rev, Some(5));
        assert_eq!(
            saved.status_expires_at.as_deref(),
            Some("2026-12-27T03:15:00+00:00")
        );
        // 先に別の保存が確定していたら、今のプロフィールを持つ ProfileConflict になる。
        let err = api.update_status("", "", None, 5).await.unwrap_err();
        let conflict = err.downcast_ref::<ProfileConflict>().unwrap();
        assert_eq!(conflict.profile.status_text.as_deref(), Some("他の端末"));
        assert_eq!(conflict.profile.profile_rev, Some(6));
        server.verify().await;
    }

    #[tokio::test]
    async fn presence_requests_send_the_documented_bodies() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/presence/heartbeat"))
            .and(body_json(json!({"remaining_seconds": 3570})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"presence": "away"})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/presence/query"))
            .and(body_json(json!({"users": [
                {"user_id": "u2", "channel_id": "d1"},
                {"user_id": "u3"},
            ]})))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"users": [{"user_id": "u2", "presence": "active"}]})),
            )
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(body_json(json!({"presence": "away", "base_rev": 3})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id": "u1", "presence": "away", "presence_override": "away", "dnd_until": null,
                "profile_rev": 4,
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(body_json(json!({"dnd_until": null})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id": "u1"})))
            .expect(1)
            .mount(&server)
            .await;
        // 版が古ければ、サーバーは何も書かずに今の設定を返す。
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .and(body_json(json!({"dnd_until": null, "base_rev": 2})))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({
                "error": "profile_conflict",
                "profile": {"id": "u1", "presence_override": "auto", "profile_rev": 5},
            })))
            .expect(1)
            .mount(&server)
            .await;
        let api = client(&server);
        let (_, reply) = api.presence_heartbeat(|_| Some(3570)).await;
        let reply = reply.unwrap().unwrap();
        assert_eq!(reply.presence.as_deref(), Some("away"));
        let rows = api
            .query_presence(&[
                PresenceTarget {
                    user_id: "u2".into(),
                    channel_id: Some("d1".into()),
                },
                PresenceTarget {
                    user_id: "u3".into(),
                    channel_id: None,
                },
            ])
            .await
            .unwrap();
        assert_eq!(
            rows,
            vec![PresenceRow {
                user_id: "u2".into(),
                presence: "active".into()
            }]
        );
        let profile = api.set_presence_override("away", Some(3)).await.unwrap();
        assert_eq!(profile.presence_override.as_deref(), Some("away"));
        assert_eq!(profile.profile_rev, Some(4));
        // 版が分からなければ `base_rev` を送らない。
        api.set_dnd_until(None, None).await.unwrap();
        let err = api.set_dnd_until(None, Some(2)).await.unwrap_err();
        let conflict = err.downcast_ref::<ProfileConflict>().expect("409 は競合");
        assert_eq!(conflict.profile.profile_rev, Some(5));
        server.verify().await;
    }

    #[tokio::test]
    async fn update_status_reports_a_rejected_expiry() {
        let server = MockServer::start().await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(400)
                    .set_body_json(json!({"error": "Status expiry must be in the future"})),
            )
            .mount(&server)
            .await;
        let err = client(&server)
            .update_status("x", "", Some("2000-01-01T00:00:00Z".into()), 0)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("400") || err.to_string().contains("future"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn administrator_can_read_and_clear_default_channels() {
        let server = MockServer::start().await;
        let settings = json!({"channel_ids":[], "channels":[]});
        Mock::given(method("GET"))
            .and(path("/api/workspace/default-channels"))
            .and(header("X-Dev-User", "u1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(&settings))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/workspace/default-channels"))
            .and(body_json(json!({"channel_ids":[]})))
            .respond_with(ResponseTemplate::new(200).set_body_json(&settings))
            .expect(1)
            .mount(&server)
            .await;
        let api = client(&server);
        assert_eq!(api.default_channels().await.unwrap(), settings);
        assert_eq!(api.set_default_channels(&[]).await.unwrap(), settings);
    }

    #[tokio::test]
    async fn custom_names_survive_standard_dictionary_failure() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/emoji-shortcodes"))
            .respond_with(ResponseTemplate::new(502))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/emojis"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {"name":"smile", "aliases":["custom_alias"]}
            ])))
            .mount(&server)
            .await;
        let (standard, custom) = client(&server).emoji_catalog().await.unwrap();
        assert!(standard.is_empty());
        assert!(custom.contains("smile"));
        assert!(custom.contains("custom_alias"));
    }

    #[tokio::test]
    async fn send_reply_returns_the_parent_the_server_resolved() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(
                    json!({ "data": { "id": "x", "parent_id": "root" }, "txid": "7" }),
                ),
            )
            .mount(&server)
            .await;
        let (txid, parent) = client(&server)
            .send_reply("x", "c1", "hi", "child")
            .await
            .unwrap();
        assert_eq!(txid.as_deref(), Some("7"));
        assert_eq!(parent.as_deref(), Some("root"));
    }

    #[tokio::test]
    async fn resolves_forward_sources_in_one_authenticated_batch() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/messages/forwards/resolve"))
            .and(header("X-Dev-User", "u1"))
            .and(body_json(json!({"ids":["a","b"]})))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"data":{"items":{
                    "a":{"status":"unavailable"},"b":{"status":"deleted"}
                }}})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let items = client(&server)
            .resolve_forwards(&["a".into(), "b".into()])
            .await
            .unwrap();
        assert_eq!(items["a"]["status"], "unavailable");
        assert_eq!(items["b"]["status"], "deleted");
    }

    #[tokio::test]
    async fn send_message_posts_body_with_dev_user_and_returns_txid() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .and(header("X-Dev-User", "u1"))
            .and(body_json(json!({
                "id": "m1", "channel_id": "c1", "content": "hi", "parent_id": "p1"
            })))
            .respond_with(
                ResponseTemplate::new(201)
                    .set_body_json(json!({ "data": { "id": "m1" }, "txid": "42" })),
            )
            .expect(1)
            .mount(&server)
            .await;

        let txid = client(&server)
            .send_message("m1", "c1", "hi", Some("p1"))
            .await
            .unwrap();
        assert_eq!(txid.as_deref(), Some("42"));
    }

    #[tokio::test]
    async fn remove_reaction_escapes_emoji_in_query() {
        let server = MockServer::start().await;
        Mock::given(method("DELETE"))
            .and(path("/api/messages/m1/reactions"))
            .and(query_param("emoji", "👍"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "data": {}, "txid": null })),
            )
            .expect(1)
            .mount(&server)
            .await;

        let txid = client(&server).remove_reaction("m1", "👍").await.unwrap();
        assert_eq!(txid, None);
    }

    #[tokio::test]
    async fn searches_with_escaped_query_and_cursor() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/search"))
            .and(wiremock::matchers::query_param("type", "files"))
            .and(wiremock::matchers::query_param("q", "会議 資料&x"))
            .and(wiremock::matchers::query_param("cursor", "{\"m\":1}"))
            .and(wiremock::matchers::query_param("user_id", "u1,u2"))
            .and(wiremock::matchers::query_param("exclude_bots", "true"))
            .and(wiremock::matchers::query_param("involving_me", "true"))
            .and(wiremock::matchers::query_param("after", "2026-11-01"))
            .and(header("X-Dev-User", "u1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"items":[
                {"id":"a1","message_id":"m1","channel_id":"c1","channel_name":"general","is_dm":false,
                 "parent_id":null,"user_id":"u2","author":{"id":"u2","user_name":"bob","display_name":"Bob"},
                 "file_name":"議事録.pdf","snippet":"議事録.pdf","created_at":"2026-11-21T01:02:03.456"}
            ],"next_cursor":null,"searched_until":"2025-12"})))
            .expect(1)
            .mount(&server)
            .await;
        let page = client(&server)
            .search(
                SearchKind::Files,
                "会議 資料&x",
                &SearchFilters {
                    user_ids: vec!["u1".into(), "u2".into()],
                    after: Some("2026-11-01".into()),
                    exclude_bots: true,
                    involving_me: true,
                    ..Default::default()
                },
                Some("{\"m\":1}"),
            )
            .await
            .unwrap();
        assert_eq!(page.items[0].author.as_deref(), Some("Bob"));
        assert_eq!(page.items[0].message_id.as_deref(), Some("m1"));
        assert_eq!(page.searched_until.as_deref(), Some("2025-12"));
        assert!(page.next_cursor.is_none());
    }

    #[tokio::test]
    async fn lists_threads_and_reopens_with_the_authenticated_api() {
        let server = MockServer::start().await;
        Mock::given(method("GET")).and(path("/api/threads")).and(wiremock::matchers::query_param("archived", "false"))
            .and(header("X-Dev-User", "u1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"items":[
                {"id":"reply1","channel_id":"c1","content":"Nested thread","reply_count":2,"thread_archive_at":null}
            ],"next_cursor":null}))).expect(1).mount(&server).await;
        Mock::given(method("POST"))
            .and(path("/api/threads/reply1/unarchive"))
            .and(header("X-Dev-User", "u1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(
                json!({"data":{"id":"reply1","thread_archive_at":null},"txid":"43"}),
            ))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/threads"))
            .and(wiremock::matchers::query_param("archived", "true"))
            .and(wiremock::matchers::query_param("before", "cursor /"))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"items":[],"next_cursor":null})),
            )
            .expect(1)
            .mount(&server)
            .await;
        let api = client(&server);
        assert!(
            api.threads(true, Some("cursor /"))
                .await
                .unwrap()
                .items
                .is_empty()
        );
        let threads = api.threads(false, None).await.unwrap();
        assert_eq!(threads.items[0].reply_count, 2);
        assert!(threads.items[0].thread_archive_at.is_none());
        assert_eq!(
            api.unarchive_thread(&threads.items[0].id)
                .await
                .unwrap()
                .as_deref(),
            Some("43")
        );
    }

    #[tokio::test]
    async fn call_invite_calls() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/channels/c1/call"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "participants": [
                    {"user_id": "u2", "user_name": "bob", "display_name": "Bob"},
                    {"user_id": "u3", "user_name": "carol", "display_name": ""},
                ]
            })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/call-invites/i1/decline"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"ok": true})))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/call-invites/i2/decline"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({"error": "gone"})))
            .expect(1)
            .mount(&server)
            .await;
        let api = client(&server);
        assert_eq!(
            api.call_participant_name("c1", "u2")
                .await
                .unwrap()
                .as_deref(),
            Some("Bob")
        );
        // 表示名が空なら、user_name
        assert_eq!(
            api.call_participant_name("c1", "u3")
                .await
                .unwrap()
                .as_deref(),
            Some("carol")
        );
        assert_eq!(api.call_participant_name("c1", "u9").await.unwrap(), None);
        api.decline_call_invite("i1").await.unwrap();
        // すでに終わっていた招待（409）は、拒否できたのと同じ
        api.decline_call_invite("i2").await.unwrap();
    }

    #[tokio::test]
    async fn reads_me_and_read_states() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/users/me"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id": "u1", "user_name": "alice", "display_name": "Alice",
                "is_bot": false, "created_at": "2026-11-01T00:00:00", "is_admin": false
            })))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/channel-read-states"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!([
                {
                    "channel_id": "c1", "last_read_at": null, "has_unread": true,
                    "unread_count": 2, "unread_count_truncated": false,
                    "first_unread_at": "2026-01-01T00:00:00Z"
                }
            ])))
            .mount(&server)
            .await;

        let api = client(&server);
        assert_eq!(api.me().await.unwrap().user_name, "alice");
        assert_eq!(
            api.read_states().await.unwrap(),
            vec![ReadState {
                channel_id: "c1".into(),
                has_unread: true,
                last_read_at: None,
                unread_count: 2,
                unread_count_truncated: false,
                first_unread_at: Some("2026-01-01T00:00:00Z".into()),
            }]
        );
    }

    #[tokio::test]
    async fn reads_and_changes_channel_notification_level() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/channels/c1/notification-settings"))
            .and(header("X-Dev-User", "u1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "level": "mentions" })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/channels/c1/notification-settings"))
            .and(body_json(json!({ "level": "mute" })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({ "data": { "level": "mute" }, "txid": "7" })),
            )
            .expect(1)
            .mount(&server)
            .await;

        let api = client(&server);
        assert_eq!(
            api.get_channel_notification_settings("c1")
                .await
                .unwrap()
                .level,
            NotificationLevel::Mentions
        );
        assert_eq!(
            api.set_channel_notification_level("c1", NotificationLevel::Mute)
                .await
                .unwrap()
                .as_deref(),
            Some("7")
        );
    }

    #[tokio::test]
    async fn maps_error_body_and_unauthorized() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/channels/c1/join"))
            .respond_with(
                ResponseTemplate::new(404).set_body_json(json!({ "error": "Channel not found" })),
            )
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/channels/c1/leave"))
            .respond_with(ResponseTemplate::new(401))
            .mount(&server)
            .await;

        let api = client(&server);
        let err = api.join_channel("c1").await.unwrap_err();
        match err.downcast_ref::<HttpError>() {
            Some(HttpError::Status {
                status, message, ..
            }) => {
                assert_eq!(status.as_u16(), 404);
                assert_eq!(message, "Channel not found");
            }
            other => panic!("unexpected error: {other:?}"),
        }
        let err = api.leave_channel("c1").await.unwrap_err();
        assert!(matches!(
            err.downcast_ref::<HttpError>(),
            Some(HttpError::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn device_errors_keep_the_code_and_lists_own_devices() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/e2ee/devices"))
            .respond_with(ResponseTemplate::new(409).set_body_json(
                json!({ "error": "The device ID is already used", "code": "E2EE_DEVICE_EXISTS" }),
            ))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/e2ee/keys/upload"))
            .respond_with(ResponseTemplate::new(404).set_body_json(
                json!({ "error": "Device not found", "code": "E2EE_DEVICE_NOT_FOUND" }),
            ))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/e2ee/to_device/ack"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/e2ee/devices"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!([{ "device_id": "d1" }, { "device_id": "d2" }])),
            )
            .mount(&server)
            .await;

        let api = client(&server);
        let err = api.e2ee_register_device(json!({})).await.unwrap_err();
        assert!(crate::http::ApiError::has_code(&err, "E2EE_DEVICE_EXISTS"));
        assert_eq!(
            crate::http::ApiError::status_of(&err),
            Some(reqwest::StatusCode::CONFLICT)
        );
        let err = api
            .e2ee_upload_keys("d1", json!({}), json!({}))
            .await
            .unwrap_err();
        assert!(crate::http::ApiError::has_code(
            &err,
            "E2EE_DEVICE_NOT_FOUND"
        ));
        // コードのない 404 は、状態だけを読める。
        let err = api
            .e2ee_ack_to_device("d1", &["1".into()])
            .await
            .unwrap_err();
        assert!(!crate::http::ApiError::has_code(
            &err,
            "E2EE_DEVICE_NOT_FOUND"
        ));
        assert_eq!(
            crate::http::ApiError::status_of(&err),
            Some(reqwest::StatusCode::NOT_FOUND)
        );
        assert_eq!(api.e2ee_device_ids().await.unwrap(), vec!["d1", "d2"]);
    }

    #[tokio::test]
    async fn typing_sends_scope_and_lists_others() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/channels/c1/typing"))
            .and(body_json(
                json!({ "parent_id": null, "session_id": "s1", "active": true }),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "ok": true })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("GET"))
            .and(path("/api/channels/c1/typing"))
            .and(query_param("parent_id", "p1"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!([{ "id": "u2", "display_name": "Bob" }])),
            )
            .mount(&server)
            .await;

        let api = client(&server);
        api.set_typing("c1", None, "s1", true).await.unwrap();
        let users = api.typing("c1", Some("p1")).await.unwrap();
        assert_eq!(users[0].display_name, "Bob");
    }

    #[tokio::test]
    async fn send_message_with_attachments_and_presign_and_create_channel() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .and(body_json(json!({
                "id": "m1", "channel_id": "c1", "content": "with attachment",
                "attachment_ids": ["att1"]
            })))
            .respond_with(
                ResponseTemplate::new(201)
                    .set_body_json(json!({ "data": { "id": "m1" }, "txid": "99" })),
            )
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("POST"))
            .and(path("/api/attachments/presign"))
            .and(body_json(json!({
                "channel_id": "c1", "file_name": "pic.png", "file_size": 1024, "content_type": "image/png"
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "attachment_id": "att1",
                    "upload_url": "https://s3.example.com/upload",
                    "storage_key": "keys/pic.png"
                }
            })))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("GET"))
            .and(path("/api/attachments/att1/url"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": {
                    "id": "att1",
                    "download_url": "https://s3.example.com/download",
                    "file_name": "pic.png",
                    "file_size": 1024,
                    "content_type": "image/png"
                }
            })))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("POST"))
            .and(path("/api/channels"))
            .and(body_json(json!({
                "channel_name": "dev", "description": "Dev channel", "is_private": false
            })))
            .respond_with(ResponseTemplate::new(201).set_body_json(json!({
                "data": {
                    "id": "c_new",
                    "channel_name": "dev",
                    "description": "Dev channel",
                    "is_private": false
                },
                "txid": "100"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let api = client(&server);

        let txid = api
            .send_message_with_attachments(
                "m1",
                "c1",
                "with attachment",
                None,
                Some(vec!["att1".into()]),
            )
            .await
            .unwrap();
        assert_eq!(txid.as_deref(), Some("99"));

        let presign = api
            .presign_attachment("c1", "pic.png", 1024, "image/png")
            .await
            .unwrap();
        assert_eq!(presign.attachment_id, "att1");
        assert_eq!(presign.upload_url, "https://s3.example.com/upload");

        let url_info = api.get_attachment_url("att1").await.unwrap();
        assert_eq!(url_info.download_url, "https://s3.example.com/download");

        let (created, txid) = api
            .create_channel(None, "dev", Some("Dev channel"), false)
            .await
            .unwrap();
        assert_eq!(created.id, "c_new");
        assert_eq!(created.channel_name, "dev");
        assert_eq!(txid.as_deref(), Some("100"));
    }

    #[tokio::test]
    async fn pin_writes_send_the_version_and_keep_the_conflict_code() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/channel-pins"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "pins": [{ "channel_id": "c1", "position": 0 }],
                "version": 4
            })))
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/api/channel-pins"))
            .and(body_json(json!({
                "channel_id": "c2",
                "expected_version": 4
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "version": 5 },
                "txid": "10"
            })))
            .mount(&server)
            .await;
        Mock::given(method("DELETE"))
            .and(path("/api/channel-pins/c1"))
            .and(query_param("expected_version", "5"))
            .respond_with(ResponseTemplate::new(409).set_body_json(json!({
                "error": "conflict",
                "code": "CHANNEL_PINS_CONFLICT",
                "version": 6,
                "pins": []
            })))
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/channel-pins/order"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "data": { "version": 7 },
                "txid": "11"
            })))
            .mount(&server)
            .await;

        let api = client(&server);
        let pins = api.channel_pins().await.unwrap();
        assert_eq!(pins.version, 4);
        assert_eq!(pins.pins[0].channel_id, "c1");
        assert_eq!(api.pin_channel("c2", 4).await.unwrap(), 5);
        assert_eq!(
            api.reorder_channel_pins(&["c1".into()], 5).await.unwrap(),
            7
        );

        let err = api.unpin_channel("c1", 5).await.unwrap_err();
        assert!(ApiError::has_code(&err, "CHANNEL_PINS_CONFLICT"));
        assert_eq!(
            ApiError::status_of(&err),
            Some(reqwest::StatusCode::CONFLICT)
        );
    }
}
