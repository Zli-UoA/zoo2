//! シェイプの行を型に変換する。Electric は値を Postgres のテキスト表現で送るため、
//! 真偽値は `"true"`/`"t"`、時刻はタイムゾーンなしの UTC 文字列で届く。

use anyhow::{Context, Result, anyhow};
use jiff::civil::DateTime;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{api::NotificationLevel, shape::Row};

pub trait FromRow: Sized {
    fn from_row(row: &Row) -> Result<Self>;
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Channel {
    pub id: String,
    pub channel_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub posting_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_user_id: Option<String>,
    pub description: Option<String>,
    pub is_private: bool,
    #[serde(default)]
    pub is_nsfw: bool,
    pub is_dm: bool,
    /// 暗号化チャンネル（作成時だけ指定でき、変わらない。docs/e2ee.md）。
    #[serde(default)]
    pub encrypted: bool,
    /// 暗号化チャンネルの `membership_epoch`（docs/e2ee.md の「membership_epoch と送信の順序」）。
    /// Electric は int8 を文字列で配る。平文のチャンネルや古いスキーマでは `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub membership_epoch: Option<u64>,
    pub archive_at: Option<DateTime>,
    pub deleted_at: Option<DateTime>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub user_name: String,
    pub display_name: String,
    pub is_bot: bool,
    pub bot_mentionable: bool,
    pub is_guest: bool,
    /// ステータスの文（docs/user-status.md）。未設定なら空。期限切れの判定は [`User::status_at`] で行う。
    #[serde(default)]
    pub status_text: String,
    /// ステータスの絵文字。Unicode の絵文字、`:name:`（カスタム絵文字）、`:@user_name:`（アカウント絵文字）。
    #[serde(default)]
    pub status_emoji: String,
    /// ステータスの期限（UTC）。None なら自動では消えない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_expires_at: Option<DateTime>,
    /// 本人のプロフィールの版。本人のプロフィールの保存ごとに増える（期限切れの清掃では増えない）。
    /// 本人の保存がこの行に反映済みかを、値ではなくこの版で判定する（docs/user-status.md）。
    #[serde(default)]
    pub profile_rev: i64,
}

/// 表示してよいステータス（期限切れを除き、端末の制御文字を取り除いたもの）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserStatus {
    /// 一覧に添える短い絵文字。Unicode に引けないカスタム絵文字は `:name:` の文字のまま。
    pub emoji: String,
    pub text: String,
    /// 期限（UTC）。
    pub expires_at: Option<DateTime>,
}

impl User {
    /// `now`（UTC）の時点で見せるステータス。期限切れ（`expires_at <= now`）や、文も絵文字も
    /// 空なら None。期限の処理がサーバーで遅れても、表示は端末の時計で消す。
    pub fn status_at(&self, now: DateTime) -> Option<UserStatus> {
        if self.status_expires_at.is_some_and(|at| at <= now) {
            return None;
        }
        let emoji = status_emoji_label(&self.status_emoji);
        let text = crate::text::sanitize_display(self.status_text.trim()).into_owned();
        if emoji.is_empty() && text.is_empty() {
            return None;
        }
        Some(UserStatus {
            emoji,
            text,
            expires_at: self.status_expires_at,
        })
    }
}

/// ステータスの絵文字を表示用の文字にする。`:name:` は Unicode の絵文字に引けたらそれを、
/// 引けなければ `:name:` のまま返す（カスタム・アカウント絵文字の画像は端末では出さない）。
/// Emoji Kitchen（`kitchen:1f431_1f600`、または `kitchen:🐱_😀`）は、元の2つの絵文字で書く。
pub fn status_emoji_label(emoji: &str) -> String {
    let emoji = emoji.trim();
    if let Some(label) = kitchen_label(emoji) {
        return label;
    }
    if let Some(name) = emoji
        .strip_prefix(':')
        .and_then(|rest| rest.strip_suffix(':'))
        .filter(|name| !name.is_empty() && !name.starts_with('@'))
        && let Some(unicode) = crate::mfm::unicode_shortcode(name)
    {
        return crate::text::sanitize_display(&unicode).into_owned();
    }
    crate::text::sanitize_display(emoji).into_owned()
}

/// Emoji Kitchen の値を `左 + 右` の表示にする。2つの実在する絵文字でなければ None。
pub fn kitchen_label(emoji: &str) -> Option<String> {
    let pair = emoji.trim().strip_prefix("kitchen:")?;
    crate::mfm::unicode_shortcode(&format!("kitchen_{pair}")).or_else(|| {
        let (left, right) = pair.split_once('_')?;
        (emojis::get(left).is_some() && emojis::get(right).is_some())
            .then(|| format!("{left} + {right}"))
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChannelUser {
    pub user_id: String,
    pub channel_id: String,
}

/// 自分自身のチャンネルごとの通知設定（`channel_notification_settings` Shape）。
///
/// メンバー一覧には設定の列を配らないため、設定はこの行からのみ読む。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChannelNotificationSettingRow {
    pub user_id: String,
    pub channel_id: String,
    /// 未知の値や列が無い移行中のスキーマでは `mentions` として扱う。
    #[serde(default = "default_notification_level")]
    pub notification_level: String,
}

fn default_notification_level() -> String {
    NotificationLevel::Mentions.as_str().to_string()
}

/// 自分がピン留めしたチャンネル・DM と、その並び順（`user_pinned_channels`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UserPinnedChannel {
    pub user_id: String,
    pub channel_id: String,
    pub position: i64,
    pub created_at: DateTime,
    pub updated_at: DateTime,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub id: String,
    pub user_id: String,
    pub channel_id: String,
    pub content: String,
    pub card: Option<String>,
    /// メッセージ部品（Discord Components V2 形式の JSON）。[`Message::components_document`] で読む。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub components: Option<String>,
    /// 部品を付けたアプリの ID。ボタンなどを押したとき、このアプリに送る。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_origin_id: Option<String>,
    pub mcp_app_name: Option<String>,
    pub created_at: DateTime,
    pub updated_at: Option<DateTime>,
    pub deleted_at: Option<DateTime>,
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_reactions: Option<Vec<Reaction>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_attachments: Option<Vec<Attachment>>,
    #[serde(default)]
    pub thread_archive_at: Option<DateTime>,
    /// 暗号化チャンネルのメッセージの Megolm の暗号文（`messages.ciphertext`。docs/e2ee.md の
    /// 「messages.ciphertext の形式」）。平文のメッセージと、削除した行では `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ciphertext: Option<Value>,
    /// 暗号化して送ったときの `membership_epoch`。平文のメッセージ（暗号化に切り替える前の行を含む）では `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
    /// 版の番号（編集のたびにサーバーが 1 増やす）。
    #[serde(default)]
    pub revision: u64,
    /// `message` か `emote`（`messages.message_kind`）。古いスキーマでは `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_kind: Option<String>,
    /// App のブロック（JSON）。本文の代わりにカードを描く投稿かの判定に使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_blocks: Option<String>,
    /// 転送（引用）したメッセージの ID の配列。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_message_ids: Option<Value>,
}

impl Message {
    /// メッセージ部品を読む。`components` が無く、旧形式の `card` だけがある行（移行前）は、
    /// 旧形式から作る。壊れていれば None（本文を表示する）。
    pub fn components_document(&self) -> Option<zoo_components::Document> {
        if let Some(json) = self.components.as_deref().filter(|s| !s.trim().is_empty()) {
            return zoo_components::Document::parse(json);
        }
        let card: Value = serde_json::from_str(self.card.as_deref()?).ok()?;
        let doc = zoo_components::legacy::cards(&card);
        (!doc.components.is_empty()).then_some(doc)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Reaction {
    pub id: String,
    pub message_id: String,
    pub user_id: String,
    pub emoji: String,
    pub created_at: DateTime,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Attachment {
    pub id: String,
    pub message_id: Option<String>,
    pub uploader_id: String,
    pub channel_id: String,
    pub file_name: String,
    pub file_size: i64,
    pub content_type: String,
    pub storage_key: String,
    #[serde(default)]
    pub is_sensitive: bool,
    pub created_at: DateTime,
}

/// 自分あての通知。プロキシが `notification_events` の `source = 'channel'` だけを返すので、
/// チャンネルは必ずある。メッセージは、不在着信 (`missed_call`) だけない。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Notification {
    pub id: String,
    pub user_id: String,
    pub actor_id: String,
    pub channel_id: String,
    pub message_id: Option<String>,
    /// `mention`、`reply`、`dm`、`reaction` など。backend の `notifications.rs` を参照。
    pub notification_type: String,
    #[serde(default)]
    pub in_app_only: bool,
    pub is_read: bool,
    pub created_at: DateTime,
    /// 投稿者名や本文の抜粋など、表示用に backend が詰めた JSON。
    pub display_data: Option<Value>,
}

/// 通話の招待（呼び出し）。呼び出し中 (`pending`) の行だけが Shape に届く（docs/calls.md）。
///
/// 時刻は Electric の `timestamptz`（`2026-11-14 10:00:00.123+00`）のまま持つ。
/// 読むときは [`crate::notify::parse_timestamptz`] を使う。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallInvite {
    pub id: String,
    pub channel_id: String,
    pub inviter_id: String,
    pub invitee_id: String,
    pub status: String,
    pub created_at: String,
    pub expires_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardField {
    pub title: String,
    pub value: String,
    #[serde(default)]
    pub short: Option<bool>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub code: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardData {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub context: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub badge: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub fields: Option<Vec<CardField>>,
}

/// JSON 文字列から 1 個または複数の CardData をパースする。
/// 旧形式（`messages.card`）。新しいクライアントは [`Message::components_document`] を使う。
pub fn parse_message_cards(value: &str) -> Vec<CardData> {
    if value.trim().is_empty() {
        return Vec::new();
    }
    // {"cards": [...]} 形式のパース
    if let Ok(wrapper) = serde_json::from_str::<CardsWrapper>(value) {
        let cards = wrapper.cards;
        if !cards.is_empty() {
            return cards;
        }
    }
    // 単一 CardData 形式のパース
    if let Ok(card) = serde_json::from_str::<CardData>(value) {
        let title = card.title.trim();
        if !title.is_empty() {
            return vec![card];
        }
    }
    Vec::new()
}

#[derive(Deserialize)]
struct CardsWrapper {
    cards: Vec<CardData>,
}

impl FromRow for Channel {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            id: text(row, "id")?,
            channel_name: text(row, "channel_name")?,
            posting_policy: opt_text(row, "posting_policy"),
            created_user_id: opt_text(row, "created_user_id"),
            description: opt_text(row, "description"),
            is_private: boolean(row, "is_private")?,
            is_nsfw: opt_boolean(row, "is_nsfw")?.unwrap_or(false),
            // 古いスキーマには is_dm がないため、無ければ通常のチャンネルとして扱う。
            is_dm: opt_boolean(row, "is_dm")?.unwrap_or(false),
            // 古いスキーマには encrypted がないため、無ければ平文のチャンネルとして扱う。
            encrypted: opt_boolean(row, "encrypted")?.unwrap_or(false),
            membership_epoch: opt_unsigned(row, "membership_epoch")?,
            archive_at: opt_time(row, "archive_at")?,
            deleted_at: opt_time(row, "deleted_at")?,
        })
    }
}

impl FromRow for User {
    fn from_row(row: &Row) -> Result<Self> {
        let mut status_text = opt_text(row, "status_text").unwrap_or_default();
        let mut status_emoji = opt_text(row, "status_emoji").unwrap_or_default();
        let raw_expiry = opt_text(row, "status_expires_at").filter(|value| !value.is_empty());
        let status_expires_at = raw_expiry
            .as_deref()
            .and_then(crate::notify::parse_timestamptz);
        // 読めない期限は「期限なし」にせず、ステータスを出さない（消えるはずの表示を残さない）。
        // 名前は使うので、行は捨てない。
        if raw_expiry.is_some() && status_expires_at.is_none() {
            status_text.clear();
            status_emoji.clear();
        }
        Ok(Self {
            id: text(row, "id")?,
            user_name: text(row, "user_name")?,
            display_name: opt_text(row, "display_name").unwrap_or_default(),
            is_bot: opt_boolean(row, "is_bot")?.unwrap_or(false),
            bot_mentionable: opt_boolean(row, "bot_mentionable")?.unwrap_or(false),
            is_guest: opt_boolean(row, "is_guest")?.unwrap_or(false),
            status_text,
            status_emoji,
            status_expires_at,
            profile_rev: opt_integer(row, "profile_rev")?.unwrap_or(0),
        })
    }
}

impl FromRow for UserPinnedChannel {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            user_id: text(row, "user_id")?,
            channel_id: text(row, "channel_id")?,
            position: integer(row, "position")?,
            created_at: time(row, "created_at")?,
            updated_at: time(row, "updated_at")?,
        })
    }
}

impl FromRow for ChannelUser {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            user_id: text(row, "user_id")?,
            channel_id: text(row, "channel_id")?,
        })
    }
}

impl FromRow for ChannelNotificationSettingRow {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            user_id: text(row, "user_id")?,
            channel_id: text(row, "channel_id")?,
            // 列が無い移行中のスキーマや、将来増えた値でも行全体を捨てない。
            notification_level: opt_text(row, "notification_level")
                .and_then(|value| {
                    NotificationLevel::parse(&value).map(|level| level.as_str().into())
                })
                .unwrap_or_else(default_notification_level),
        })
    }
}

impl FromRow for Message {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            id: text(row, "id")?,
            user_id: text(row, "user_id")?,
            channel_id: text(row, "channel_id")?,
            content: opt_text(row, "content").unwrap_or_default(),
            card: opt_text(row, "card"),
            components: opt_text(row, "components"),
            app_origin_id: opt_text(row, "app_origin_id"),
            mcp_app_name: opt_text(row, "mcp_app_name"),
            created_at: time(row, "created_at")?,
            updated_at: opt_time(row, "updated_at")?,
            deleted_at: opt_time(row, "deleted_at")?,
            parent_id: opt_text(row, "parent_id"),
            display_reactions: display_reactions(row)?,
            display_attachments: display_attachments(row)?,
            thread_archive_at: opt_time(row, "thread_archive_at")?,
            ciphertext: opt_json(row, "ciphertext")?,
            epoch: opt_unsigned(row, "epoch")?,
            revision: opt_unsigned(row, "revision")?.unwrap_or(0),
            message_kind: opt_text(row, "message_kind"),
            app_blocks: opt_text(row, "app_blocks"),
            forwarded_message_ids: opt_json(row, "forwarded_message_ids")?,
        })
    }
}

fn display_reactions(row: &Row) -> Result<Option<Vec<Reaction>>> {
    let display = match row.get("display_data") {
        Some(Value::String(raw)) => serde_json::from_str::<Value>(raw)?,
        Some(value) => value.clone(),
        None => return Ok(None),
    };
    let Some(reactions) = display.get("reactions").and_then(Value::as_array) else {
        return Ok(None);
    };
    reactions
        .iter()
        .map(|value| Reaction::from_row(value.as_object().context("Invalid display reaction")?))
        .collect::<Result<Vec<_>>>()
        .map(Some)
}

fn display_attachments(row: &Row) -> Result<Option<Vec<Attachment>>> {
    let display = match row.get("display_data") {
        Some(Value::String(raw)) => serde_json::from_str::<Value>(raw)?,
        Some(value) => value.clone(),
        None => return Ok(None),
    };
    let Some(attachments) = display.get("attachments").and_then(Value::as_array) else {
        return Ok(None);
    };
    attachments
        .iter()
        .map(|value| Attachment::from_row(value.as_object().context("Invalid display attachment")?))
        .collect::<Result<Vec<_>>>()
        .map(Some)
}

impl FromRow for Reaction {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            id: text(row, "id")?,
            message_id: text(row, "message_id")?,
            user_id: text(row, "user_id")?,
            emoji: text(row, "emoji")?,
            created_at: time(row, "created_at")?,
        })
    }
}

impl FromRow for Attachment {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            id: text(row, "id")?,
            message_id: opt_text(row, "message_id"),
            uploader_id: text(row, "uploader_id")?,
            channel_id: text(row, "channel_id")?,
            file_name: text(row, "file_name")?,
            file_size: integer(row, "file_size")?,
            content_type: text(row, "content_type")?,
            storage_key: text(row, "storage_key")?,
            is_sensitive: opt_boolean(row, "is_sensitive")?.unwrap_or(false),
            created_at: time(row, "created_at")?,
        })
    }
}

impl FromRow for CallInvite {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            id: text(row, "id")?,
            channel_id: text(row, "channel_id")?,
            inviter_id: text(row, "inviter_id")?,
            invitee_id: text(row, "invitee_id")?,
            status: text(row, "status")?,
            created_at: text(row, "created_at")?,
            expires_at: text(row, "expires_at")?,
        })
    }
}

impl FromRow for Notification {
    fn from_row(row: &Row) -> Result<Self> {
        Ok(Self {
            id: text(row, "id")?,
            user_id: text(row, "user_id")?,
            actor_id: text(row, "actor_id")?,
            channel_id: text(row, "channel_id")?,
            message_id: opt_text(row, "message_id"),
            notification_type: text(row, "notification_type")?,
            in_app_only: opt_boolean(row, "in_app_only")?.unwrap_or(false),
            is_read: opt_boolean(row, "is_read")?.unwrap_or(false),
            created_at: time(row, "created_at")?,
            display_data: opt_json(row, "display_data")?,
        })
    }
}

/// jsonb の列。Electric は JSON の文字列で送るため、文字列ならパースする。
fn opt_json(row: &Row, column: &str) -> Result<Option<Value>> {
    match row.get(column) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => serde_json::from_str(raw)
            .map(Some)
            .with_context(|| format!("列 {column} が JSON ではありません")),
        Some(other) => Ok(Some(other.clone())),
    }
}

fn opt_integer(row: &Row, column: &str) -> Result<Option<i64>> {
    match row.get(column) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(num)) => num
            .as_i64()
            .ok_or_else(|| anyhow!("列 {column} が整数ではありません: {num}"))
            .map(Some),
        Some(Value::String(s)) => s
            .parse::<i64>()
            .map(Some)
            .map_err(|e| anyhow!("列 {column} が整数ではありません: {s} ({e})")),
        Some(other) => Err(anyhow!("列 {column} が整数ではありません: {other}")),
    }
}

/// 0 以上の int8 の列（`membership_epoch`、`epoch`、`revision`）。
fn opt_unsigned(row: &Row, column: &str) -> Result<Option<u64>> {
    opt_integer(row, column)?
        .map(|value| u64::try_from(value).map_err(|_| anyhow!("列 {column} が負の数です: {value}")))
        .transpose()
}

fn integer(row: &Row, column: &str) -> Result<i64> {
    opt_integer(row, column)?.ok_or_else(|| anyhow!("列 {column} がありません"))
}

fn opt_text(row: &Row, column: &str) -> Option<String> {
    match row.get(column)? {
        Value::String(value) => Some(value.clone()),
        Value::Null => None,
        other => Some(other.to_string()),
    }
}

fn text(row: &Row, column: &str) -> Result<String> {
    opt_text(row, column).ok_or_else(|| anyhow!("列 {column} がありません"))
}

fn opt_boolean(row: &Row, column: &str) -> Result<Option<bool>> {
    match row.get(column) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(Value::String(value)) => match value.as_str() {
            "true" | "t" => Ok(Some(true)),
            "false" | "f" => Ok(Some(false)),
            other => Err(anyhow!("列 {column} が真偽値ではありません: {other}")),
        },
        Some(other) => Err(anyhow!("列 {column} が真偽値ではありません: {other}")),
    }
}

fn boolean(row: &Row, column: &str) -> Result<bool> {
    opt_boolean(row, column)?.ok_or_else(|| anyhow!("列 {column} がありません"))
}

fn opt_time(row: &Row, column: &str) -> Result<Option<DateTime>> {
    opt_text(row, column)
        .map(|value| {
            parse_time(&value).with_context(|| format!("列 {column} が時刻ではありません: {value}"))
        })
        .transpose()
}

fn time(row: &Row, column: &str) -> Result<DateTime> {
    opt_time(row, column)?.ok_or_else(|| anyhow!("列 {column} がありません"))
}

/// `2026-11-01 12:34:56.789` と `2026-11-01T12:34:56.789` の両方を受け付ける。
fn parse_time(value: &str) -> Result<DateTime> {
    Ok(value.replacen(' ', "T", 1).parse()?)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn row(value: Value) -> Row {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn parses_electric_text_values() {
        let channel = Channel::from_row(&row(json!({
            "id": "c1", "channel_name": "general", "description": null,
            "is_private": "f", "is_nsfw": "t", "is_dm": "true", "archive_at": "2026-11-01 01:02:03.456",
            "deleted_at": null, "encrypted": "t", "membership_epoch": "3"
        })))
        .unwrap();
        assert!(channel.encrypted);
        assert_eq!(channel.membership_epoch, Some(3));
        assert!(!channel.is_private);
        assert!(channel.is_nsfw);
        assert!(channel.is_dm);
        assert_eq!(
            channel.archive_at.unwrap().to_string(),
            "2026-11-01T01:02:03.456"
        );
    }

    #[test]
    fn parses_encrypted_message_columns() {
        let message = Message::from_row(&row(json!({
            "id": "m1", "user_id": "u1", "channel_id": "c1", "content": "",
            "created_at": "2026-11-01 01:02:03", "ciphertext": "{\"algorithm\":\"m.megolm.v1.aes-sha2\"}",
            "epoch": "4", "revision": "2", "message_kind": "emote"
        })))
        .unwrap();
        assert_eq!(
            message.ciphertext,
            Some(json!({ "algorithm": "m.megolm.v1.aes-sha2" }))
        );
        assert_eq!(message.epoch, Some(4));
        assert_eq!(message.revision, 2);
        assert_eq!(message.message_kind.as_deref(), Some("emote"));

        let plain = Message::from_row(&row(json!({
            "id": "m2", "user_id": "u1", "channel_id": "c1", "content": "hi",
            "created_at": "2026-11-01 01:02:03", "ciphertext": null, "epoch": null
        })))
        .unwrap();
        assert_eq!(plain.ciphertext, None);
        assert_eq!(plain.epoch, None);
        assert_eq!(plain.revision, 0);
        assert!(
            Message::from_row(&row(json!({
                "id": "m3", "user_id": "u1", "channel_id": "c1",
                "created_at": "2026-11-01 01:02:03", "revision": "-1"
            })))
            .is_err()
        );
    }

    #[test]
    fn ignores_unknown_columns_and_defaults_optional_ones() {
        let message = Message::from_row(&row(json!({
            "id": "m1", "user_id": "u1", "channel_id": "c1", "content": "hi",
            "created_at": "2026-11-01T00:00:00", "app_blocks": "[]", "broadcast": "false"
        })))
        .unwrap();
        assert_eq!(message.parent_id, None);
        assert_eq!(message.thread_archive_at, None);
        assert_eq!(message.updated_at, None);

        let channel = Channel::from_row(&row(json!({
            "id": "c1", "channel_name": "general", "is_private": false
        })))
        .unwrap();
        assert!(!channel.is_dm);
        assert!(!channel.is_nsfw);
        assert!(!channel.encrypted);
    }

    #[test]
    fn user_status_hides_expired_and_sanitizes() {
        let user = |expires: Value| {
            User::from_row(&row(json!({
                "id": "u1", "user_name": "alice", "status_text": " 会議中\u{1b}[2J ",
                "status_emoji": "📅", "status_expires_at": expires
            })))
            .unwrap()
        };
        let now: DateTime = "2026-12-27T03:00:00".parse().unwrap();
        let active = user(json!("2026-12-27 03:15:00+00"));
        assert_eq!(
            active.status_expires_at,
            Some("2026-12-27T03:15:00".parse().unwrap())
        );
        let status = active.status_at(now).unwrap();
        assert_eq!(status.emoji, "📅");
        assert_eq!(status.text, "会議中\u{FFFD}[2J");
        // 期限ちょうどと、それ以降は表示しない。
        assert_eq!(
            active.status_at("2026-12-27T03:15:00".parse().unwrap()),
            None
        );
        assert_eq!(user(json!("2026-12-27 12:00:00+09")).status_at(now), None);
        assert!(user(Value::Null).status_at(now).is_some());
        assert_eq!(user(json!("nonsense")).status_at(now), None);

        let empty = User::from_row(&row(json!({ "id": "u2", "user_name": "bob" }))).unwrap();
        assert_eq!(empty.status_text, "");
        assert_eq!(empty.status_at(now), None);
    }

    #[test]
    fn status_emoji_label_keeps_custom_codes_as_text() {
        assert_eq!(status_emoji_label("🎉"), "🎉");
        assert_eq!(status_emoji_label(":@alice:"), ":@alice:");
        assert_eq!(
            status_emoji_label(":zoo_party_parrot_x:"),
            ":zoo_party_parrot_x:"
        );
        assert_eq!(status_emoji_label(""), "");
        // Web が保存するコードポイント形式と、絵文字そのままの形式の Emoji Kitchen。
        assert_eq!(status_emoji_label("kitchen:1f431_1f600"), "🐱 + 😀");
        assert_eq!(status_emoji_label("kitchen:🐱_🌙"), "🐱 + 🌙");
        assert_eq!(kitchen_label("kitchen:"), None);
        assert_eq!(kitchen_label("kitchen:1f431_1f600_1f600"), None);
        assert_eq!(kitchen_label("kitchen:invalid"), None);
    }

    #[test]
    fn channel_user_ignores_unknown_columns() {
        let member = ChannelUser::from_row(&row(json!({
            "user_id": "u1", "channel_id": "c1", "joined_at": "2026-11-01 00:00:00"
        })))
        .unwrap();
        assert_eq!(member.user_id, "u1");
        assert_eq!(member.channel_id, "c1");
    }

    #[test]
    fn notification_setting_defaults_level_and_ignores_unknown_values() {
        let old = ChannelNotificationSettingRow::from_row(&row(json!({
            "user_id": "u1", "channel_id": "c1"
        })))
        .unwrap();
        assert_eq!(old.notification_level, "mentions");

        let muted = ChannelNotificationSettingRow::from_row(&row(json!({
            "user_id": "u1", "channel_id": "c1", "notification_level": "mute", "future": 1
        })))
        .unwrap();
        assert_eq!(muted.notification_level, "mute");

        let unknown = ChannelNotificationSettingRow::from_row(&row(json!({
            "user_id": "u1", "channel_id": "c1", "notification_level": "later"
        })))
        .unwrap();
        assert_eq!(unknown.notification_level, "mentions");
    }

    #[test]
    fn rejects_missing_or_malformed_values() {
        assert!(User::from_row(&row(json!({ "id": "u1" }))).is_err());
        assert!(
            Channel::from_row(&row(
                json!({ "id": "c", "channel_name": "n", "is_private": "maybe" })
            ))
            .is_err()
        );
        assert!(
            Reaction::from_row(&row(json!({
                "id": "r", "message_id": "m", "user_id": "u", "emoji": "👍", "created_at": "yesterday"
            })))
            .is_err()
        );
    }

    #[test]
    fn parses_attachment_and_message_card() {
        let attachment = Attachment::from_row(&row(json!({
            "id": "att1",
            "message_id": "m1",
            "uploader_id": "u1",
            "channel_id": "c1",
            "file_name": "photo.png",
            "file_size": 12345,
            "content_type": "image/png",
            "storage_key": "keys/photo.png",
            "is_sensitive": "t",
            "created_at": "2026-11-01 12:00:00"
        })))
        .unwrap();
        assert_eq!(attachment.id, "att1");
        assert!(attachment.is_sensitive);
        assert_eq!(attachment.file_size, 12345);
        assert_eq!(attachment.content_type, "image/png");

        let message = Message::from_row(&row(json!({
            "id": "m1", "user_id": "u1", "channel_id": "c1", "content": "hello",
            "card": "{\"title\":\"zoo2\",\"url\":\"https://zoo2.app\"}",
            "created_at": "2026-11-01T00:00:00"
        })))
        .unwrap();
        assert_eq!(
            message.card.as_deref(),
            Some("{\"title\":\"zoo2\",\"url\":\"https://zoo2.app\"}")
        );

        // 移行前の行は、旧形式のカードから部品を作る
        let doc = message.components_document().unwrap();
        assert!(doc.hides_content());
        assert!(doc.fallback_text(100).contains("[zoo2](https://zoo2.app)"));

        let message = Message::from_row(&row(json!({
            "id": "m2", "user_id": "u1", "channel_id": "c1", "content": "fallback",
            "components": "{\"flags\":32768,\"components\":[{\"type\":10,\"content\":\"hi\"}]}",
            "app_origin_id": "app1",
            "created_at": "2026-11-01T00:00:00"
        })))
        .unwrap();
        assert_eq!(message.app_origin_id.as_deref(), Some("app1"));
        assert_eq!(
            message.components_document().unwrap().fallback_text(100),
            "hi"
        );
    }
}
