//! RFC 8291 encrypted notification payloads with RFC 8292 VAPID authentication.
pub mod fcm;
#[cfg(test)]
mod web_owner_tests;
pub mod worker;
use crate::{
    apps,
    error::AppError,
    models::{Channel, Message, Notification, PushSubscription, User},
    state::AppState,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub struct PushConfig {
    pub public_key: String,
    private_key: EncodingKey,
    subject: String,
}

impl PushConfig {
    fn validate_public(public: &str) -> anyhow::Result<()> {
        use openssl::{
            bn::BigNumContext,
            ec::{EcGroup, EcPoint},
            nid::Nid,
        };
        const INVALID: &str = "VAPID_PUBLIC_KEY must be an uncompressed P-256 base64url public key";
        anyhow::ensure!(public.len() == 87, INVALID);
        let bytes = URL_SAFE_NO_PAD
            .decode(public)
            .map_err(|_| anyhow::anyhow!(INVALID))?;
        anyhow::ensure!(bytes.len() == 65 && bytes[0] == 4, INVALID);
        let group = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1)?;
        let mut ctx = BigNumContext::new()?;
        let point =
            EcPoint::from_bytes(&group, &bytes, &mut ctx).map_err(|_| anyhow::anyhow!(INVALID))?;
        anyhow::ensure!(point.is_on_curve(&group, &mut ctx)?, INVALID);
        Ok(())
    }

    pub fn from_env() -> anyhow::Result<Option<Self>> {
        let public = std::env::var("VAPID_PUBLIC_KEY").unwrap_or_default();
        let private = std::env::var("VAPID_PRIVATE_KEY").unwrap_or_default();
        let subject = std::env::var("VAPID_SUBJECT").unwrap_or_default();
        Self::parse(public, private, subject)
    }

    fn parse(public: String, private: String, subject: String) -> anyhow::Result<Option<Self>> {
        if public.is_empty() && private.is_empty() && subject.is_empty() {
            return Ok(None);
        }
        Self::validate_public(&public)?;
        anyhow::ensure!(
            subject.starts_with("mailto:") || subject.starts_with("https://"),
            "VAPID_SUBJECT must be a mailto: or https: contact"
        );
        let private_key = EncodingKey::from_ec_pem(private.as_bytes()).map_err(|_| {
            anyhow::anyhow!("VAPID_PRIVATE_KEY must be an EC P-256 PEM private key")
        })?;
        jsonwebtoken::encode(
            &Header::new(Algorithm::ES256),
            &serde_json::json!({}),
            &private_key,
        )
        .map_err(|_| anyhow::anyhow!("VAPID_PRIVATE_KEY must be a PKCS#8 P-256 PEM private key"))?;
        Ok(Some(Self {
            public_key: public,
            private_key,
            subject,
        }))
    }
}

/// Prevent authenticated clients from using push delivery for arbitrary server-side requests.
pub fn validate_endpoint(endpoint: &str) -> Result<Url, AppError> {
    let url =
        Url::parse(endpoint).map_err(|_| AppError::BadRequest("Invalid push endpoint".into()))?;
    let host = url.host_str().unwrap_or_default();
    let allowed = matches!(
        host,
        "fcm.googleapis.com"
            | "android.googleapis.com"
            | "updates.push.services.mozilla.com"
            | "web.push.apple.com"
    ) || (host.ends_with(".notify.windows.com")
        && host.len() > ".notify.windows.com".len());
    if endpoint.len() > 4096
        || url.scheme() != "https"
        || !allowed
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return Err(AppError::BadRequest("Unsupported push endpoint".into()));
    }
    Ok(url)
}

#[derive(Serialize)]
struct Claims<'a> {
    aud: String,
    exp: u64,
    sub: &'a str,
}

#[derive(Deserialize)]
pub struct SubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

impl SubscriptionKeys {
    pub fn validate(&self) -> anyhow::Result<()> {
        let (public, auth) = self.decode()?;
        // Importing/encrypting also rejects invalid points on the P-256 curve.
        ece::encrypt(&public, &auth, b"validation")?;
        Ok(())
    }

    fn decode(&self) -> anyhow::Result<(Vec<u8>, Vec<u8>)> {
        anyhow::ensure!(
            self.p256dh.len() <= 88 && self.auth.len() <= 24,
            "Invalid push keys"
        );
        let public = URL_SAFE_NO_PAD.decode(&self.p256dh)?;
        let auth = URL_SAFE_NO_PAD.decode(&self.auth)?;
        anyhow::ensure!(
            public.len() == 65 && public[0] == 4 && auth.len() == 16,
            "Invalid push keys"
        );
        Ok((public, auth))
    }

    fn encrypt(&self, payload: &NotificationPayload) -> anyhow::Result<Vec<u8>> {
        let (public, auth) = self.decode()?;
        let body = ece::encrypt(&public, &auth, &serde_json::to_vec(payload)?)?;
        anyhow::ensure!(body.len() <= MAX_PUSH_BYTES, "Push payload is too large");
        Ok(body)
    }

    /// 暗号化チャンネルの通知で、暗号文を入れると上限を超えるなら、暗号文を外して送る。
    /// Service Worker は暗号文がなければ「新しいメッセージ」のまま出す（docs/e2ee.md の「Web Push」）。
    fn encrypt_fitting(&self, payload: &NotificationPayload) -> anyhow::Result<Vec<u8>> {
        match self.encrypt(payload) {
            Err(_) if payload.e2ee.is_some() => self.encrypt(&payload.without_ciphertext()),
            result => result,
        }
    }
}

/// 暗号化した Push の本文の上限（RFC 8030 の 4096 バイト。RFC 8291 の暗号化のあとの長さ）。
pub const MAX_PUSH_BYTES: usize = 4096;

#[derive(Clone, Serialize)]
pub struct NotificationPayload {
    title: String,
    body: String,
    url: String,
    tag: String,
    #[serde(rename = "notificationType")]
    notification_type: String,
    /// 暗号化チャンネルの通知だけに付ける。Service Worker がこれを復号して本文を出す (#365)。
    #[serde(skip_serializing_if = "Option::is_none")]
    e2ee: Option<EncryptedPush>,
    /// 通話の招待 (`call_invite` / `call_invite_end`) だけに付ける、招待の id。
    #[serde(rename = "inviteId", skip_serializing_if = "Option::is_none")]
    invite_id: Option<String>,
    #[serde(skip)]
    android_preview: Option<AndroidPreview>,
}

#[derive(Clone)]
struct AndroidPreview {
    actor: String,
    channel: String,
    avatar_url: Option<String>,
    image_id: Option<String>,
}

/// 暗号化チャンネルの通知に付ける、受信端末が復号に使う値。どれもサーバーが元から持つ値で、
/// 平文を含まない（`ciphertext` は Megolm の暗号文のまま）。
#[derive(Clone, Serialize)]
pub struct EncryptedPush {
    /// 通知の宛先。Service Worker が、このユーザーの暗号ストアを選ぶのに使う。
    recipient_id: String,
    /// zoo-crypto の `EncryptedMessage` と同じ形の、メッセージの行（受信時の検証の照合に使う）。
    message: EncryptedRow,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct EncryptedRow {
    channel_id: String,
    message_id: String,
    parent_id: Option<String>,
    user_id: String,
    message_kind: String,
    epoch: i64,
    revision: i64,
    ciphertext: serde_json::Value,
}

impl NotificationPayload {
    fn without_ciphertext(&self) -> Self {
        Self {
            e2ee: None,
            ..self.clone()
        }
    }
}

/// 暗号化チャンネルの Web Push の本文。
pub const ENCRYPTED_MESSAGE_BODY: &str = "新しいメッセージ";
/// 本文が空で転送（引用）のみを含む平文メッセージの Web Push 本文。
pub const FORWARDED_MESSAGE_BODY: &str = "メッセージを転送しました";

#[derive(Serialize)]
pub(crate) struct NotificationPreview {
    pub title: String,
    pub body: String,
    #[serde(rename = "notificationType")]
    pub notification_type: String,
}

impl NotificationPreview {
    pub(crate) fn new(
        notification: &Notification,
        name: &str,
        channel_name: &str,
        is_dm: bool,
        visible_content: Option<&str>,
    ) -> Self {
        let name: String = name.chars().take(60).collect();
        let title = if is_dm {
            name
        } else {
            format!(
                "{name} · #{}",
                channel_name.chars().take(60).collect::<String>()
            )
        };
        let body = if notification.message_id.is_none() {
            "不在着信"
        } else {
            visible_content.unwrap_or(ENCRYPTED_MESSAGE_BODY)
        };
        Self {
            title,
            body: body.chars().take(240).collect(),
            notification_type: notification.notification_type.clone(),
        }
    }
}

fn notification_payload(
    notification: &Notification,
    actor: &User,
    channel: &Channel,
    message: Option<&Message>,
    has_forwards: bool,
) -> NotificationPayload {
    let visible_body = message.filter(|_| !channel.encrypted).map(|message| {
        if message.content.trim().is_empty() && has_forwards {
            FORWARDED_MESSAGE_BODY
        } else {
            message.content.as_str()
        }
    });
    let preview = NotificationPreview::new(
        notification,
        display_name(actor),
        &channel.channel_name,
        channel.is_dm,
        visible_body,
    );
    let url = match message {
        Some(message) => format!("/channels/{}?message={}", channel.id, message.id),
        None => format!("/channels/{}", channel.id),
    };
    NotificationPayload {
        title: preview.title,
        body: preview.body,
        url,
        tag: format!("zoo-{}", notification.id),
        notification_type: preview.notification_type,
        e2ee: None,
        invite_id: None,
        android_preview: None,
    }
}

/// 暗号化チャンネルのメッセージの、受信端末が復号に使う列を読む。暗号文がない（削除済みなど）なら `None`。
async fn encrypted_push(
    db: &mut toasty::Db,
    notification: &Notification,
    message: &Message,
) -> anyhow::Result<Option<EncryptedPush>> {
    let mut tx = db.transaction().await?;
    let row = crate::apps::query(
        &mut tx,
        "SELECT json_build_object('ciphertext', ciphertext, 'epoch', epoch, 'revision', revision,
            'message_kind', message_kind)::text
         FROM messages WHERE id = $1 AND deleted_at IS NULL AND ciphertext IS NOT NULL",
        &[&message.id],
    )
    .await?
    .into_iter()
    .next();
    tx.commit().await?;
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(Some(EncryptedPush {
        recipient_id: notification.user_id.clone(),
        message: EncryptedRow {
            channel_id: message.channel_id.clone(),
            message_id: message.id.clone(),
            parent_id: message.parent_id.clone(),
            user_id: message.user_id.clone(),
            message_kind: row["message_kind"].as_str().unwrap_or("message").to_owned(),
            epoch: row["epoch"].as_i64().unwrap_or(0),
            revision: row["revision"].as_i64().unwrap_or(0),
            ciphertext: row["ciphertext"].clone(),
        },
    }))
}

/// 通知から、Web Push で送る内容を作る。メッセージが消えていれば `None`。
async fn build_payload(
    db: &mut toasty::Db,
    notification: &Notification,
) -> anyhow::Result<Option<NotificationPayload>> {
    let Some(message_id) = notification.message_id.as_deref() else {
        // メッセージを持たない通知は不在着信だけ。
        if notification.notification_type == "missed_call" {
            return missed_call_payload(db, notification).await.map(Some);
        }
        return Ok(None);
    };
    let Some(message) = Message::filter(Message::fields().id().eq(message_id))
        .first()
        .exec(db)
        .await?
    else {
        return Ok(None);
    };
    if message.deleted_at.is_some() {
        return Ok(None);
    }
    let actor = User::get_by_id(db, notification.actor_id.as_str()).await?;
    let channel = Channel::get_by_id(db, notification.channel_id.as_str()).await?;
    let has_forwards = if !channel.encrypted && message.content.trim().is_empty() {
        let rows = toasty::sql::query(
            "SELECT json_build_object('has', forwarded_message_ids IS NOT NULL AND jsonb_typeof(forwarded_message_ids) = 'array' AND jsonb_array_length(forwarded_message_ids) > 0)::text FROM messages WHERE id = $1",
        )
        .bind(message.id.as_str())
        .exec(db)
        .await?;
        rows.into_iter()
            .next()
            .and_then(|row| match row {
                toasty::stmt::Value::Record(r) => match r.fields.into_iter().next() {
                    Some(toasty::stmt::Value::String(s)) => {
                        serde_json::from_str::<serde_json::Value>(&s)
                            .ok()
                            .and_then(|v| v["has"].as_bool())
                    }
                    _ => None,
                },
                _ => None,
            })
            .unwrap_or(false)
    } else {
        false
    };
    let mut payload =
        notification_payload(notification, &actor, &channel, Some(&message), has_forwards);
    if channel.encrypted {
        payload.e2ee = encrypted_push(db, notification, &message).await?;
    }
    Ok(Some(payload))
}

/// 通知 `notification` について、Web Push の暗号化（RFC 8291）の前の本文の JSON を返す（結合テスト用）。
/// 送る本文は、これを購読ごとに暗号化したもの（上限を超えるなら `e2ee` を外す。`encrypt_fitting`）。
pub async fn payload_json(
    db: &mut toasty::Db,
    notification: &Notification,
) -> anyhow::Result<Option<serde_json::Value>> {
    Ok(build_payload(db, notification)
        .await?
        .map(|payload| serde_json::to_value(payload).expect("文字列と JSON だけの構造体")))
}

/// Run only after commit. Delivery errors must never roll back a message or expose endpoint URLs.
pub async fn dispatch(state: AppState, notifications: Vec<Notification>) {
    dispatch_db(state.db, notifications).await;
}

/// `dispatch` の、`AppState` を持たない呼び出し元 (定期処理) 向け。
pub async fn dispatch_db(db: toasty::Db, notifications: Vec<Notification>) {
    if notifications.is_empty() {
        return;
    }
    if worker::dedicated() {
        return;
    }
    crate::apns::dispatch(db.clone(), notifications.clone());
    tokio::spawn(async move {
        if deliver(db, notifications).await.is_err() {
            tracing::warn!("Web Push delivery failed");
        }
    });
}

async fn deliver(mut db: toasty::Db, notifications: Vec<Notification>) -> anyhow::Result<()> {
    let config = PushConfig::from_env()?;
    let android = fcm::FcmConfig::from_env()?;
    if config.is_none() && android.is_none() {
        return Ok(());
    }
    let client = push_client()?;
    for notification in notifications {
        let Some(mut payload) = build_payload(&mut db, &notification).await? else {
            continue;
        };
        if android.is_some() && notification.message_id.is_some() {
            match android_preview(&mut db, &notification).await {
                Ok(preview) => payload.android_preview = preview,
                Err(_) => tracing::warn!("Android push preview unavailable"),
            }
        }
        push_to_user(
            &client,
            config.as_ref(),
            android.as_ref(),
            &mut db,
            Source::Event(&notification),
            &payload,
            &Delivery::NORMAL,
        )
        .await?;
    }
    Ok(())
}

async fn android_preview(
    db: &mut toasty::Db,
    notice: &Notification,
) -> anyhow::Result<Option<AndroidPreview>> {
    let mut tx = db.transaction().await?;
    let row = crate::apps::query(&mut tx, "
        SELECT json_build_object(
          'actor', COALESCE(NULLIF(u.display_name::text, ''), u.user_name),
          'channel', CASE WHEN c.is_dm THEN '' ELSE c.channel_name END,
          'avatar_url', CASE WHEN NOT c.encrypted THEN u.avatar_url END,
          'image_id', CASE WHEN NOT c.encrypted AND NOT c.is_private AND NOT c.is_dm AND NOT c.is_nsfw
            AND $3 <> 'reaction' THEN (
              SELECT a.id FROM attachments a
              JOIN home_posts p ON p.id = a.message_id AND p.channel_id = c.id AND p.deleted_at IS NULL
              WHERE a.channel_id = c.id AND a.message_id = m.id AND NOT a.is_sensitive
                AND a.file_size <= 4194304
                AND a.content_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')
              ORDER BY a.created_at, a.id LIMIT 1
            ) END
        )::text
        FROM messages m JOIN channels c ON c.id = m.channel_id
        JOIN users u ON u.id = $2
        WHERE m.id = $1 AND m.deleted_at IS NULL AND c.deleted_at IS NULL",
        &[notice.message_id.as_deref().unwrap_or_default(), &notice.actor_id, &notice.notification_type],
    ).await?.into_iter().next();
    Ok(row.map(|row| AndroidPreview {
        actor: row["actor"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(60)
            .collect(),
        channel: row["channel"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(60)
            .collect(),
        avatar_url: row["avatar_url"]
            .as_str()
            .filter(|url| url.starts_with("https://") && url.len() <= 512)
            .map(str::to_owned),
        image_id: row["image_id"].as_str().map(str::to_owned),
    }))
}

pub(crate) fn push_client() -> anyhow::Result<reqwest::Client> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

/// Web Push の送り方。通話の着信は、短い TTL と `Urgency: high` で送る。
struct Delivery {
    ttl: u32,
    urgent: bool,
    /// 送り終えていなければならない時刻。各購読への送信の直前に、残りの時間を TTL にする
    /// （前の購読への送信に時間がかかっても、期限の過ぎた着信を届けないため）。
    expires: Option<std::time::Instant>,
}

impl Delivery {
    fn remaining_ttl(&self) -> u32 {
        self.expires.map_or(self.ttl, |expires| {
            expires
                .saturating_duration_since(std::time::Instant::now())
                .as_secs() as u32
        })
    }

    const NORMAL: Self = Self {
        ttl: 300,
        urgent: false,
        expires: None,
    };
}

fn web_registration_match(subscription: &PushSubscription) -> toasty::stmt::Expr<bool> {
    let fields = PushSubscription::fields();
    fields
        .id()
        .eq(&subscription.id)
        .and(fields.user_id().eq(&subscription.user_id))
        .and(fields.endpoint().eq(&subscription.endpoint))
        .and(fields.created_at().eq(subscription.created_at))
        .and(match &subscription.p256dh {
            Some(key) => fields.p256dh().eq(key.as_str()),
            None => fields.p256dh().is_none(),
        })
        .and(match &subscription.auth_secret {
            Some(key) => fields.auth_secret().eq(key.as_str()),
            None => fields.auth_secret().is_none(),
        })
}

#[cfg(test)]
async fn send_current_web_push(
    db: &mut dyn toasty::db::Executor,
    subscription: &PushSubscription,
    send: impl Future<Output = anyhow::Result<Option<reqwest::Response>>>,
) -> anyhow::Result<Option<reqwest::Response>> {
    if PushSubscription::filter(web_registration_match(subscription))
        .first()
        .exec(db)
        .await?
        .is_none()
    {
        return Ok(None);
    }
    send.await
}

async fn handle_web_push_response(
    db: &mut dyn toasty::db::Executor,
    subscription: &PushSubscription,
    response: reqwest::Response,
) -> anyhow::Result<()> {
    let status = response.status();
    if matches!(status.as_u16(), 404 | 410) {
        PushSubscription::filter(web_registration_match(subscription))
            .delete()
            .exec(db)
            .await?;
    } else {
        anyhow::ensure!(
            status.is_success(),
            "Web Pushの配信先が通知を受け付けませんでした"
        );
    }
    Ok(())
}

enum Source<'a> {
    Event(&'a Notification),
    Call(&'a CallInvitePush, bool),
}

impl Source<'_> {
    async fn ttl(
        &self,
        db: &mut toasty::Db,
        sub: &PushSubscription,
        delivery: &Delivery,
    ) -> anyhow::Result<(u32, Option<u64>)> {
        let mut tx = db.transaction().await?;
        let row = self.allowed_in(&mut tx, sub).await?;
        let timer = std::time::Instant::now();
        Ok(match row {
            None => (0, None),
            Some(value) => (
                remaining(&value, timer, delivery.remaining_ttl()),
                value["expires"].as_u64(),
            ),
        })
    }

    async fn allowed_in(
        &self,
        tx: &mut toasty::Transaction<'_>,
        sub: &PushSubscription,
    ) -> anyhow::Result<Option<serde_json::Value>> {
        let args: [&str; 6] = match self {
            Self::Event(n) => [
                &n.user_id,
                &n.channel_id,
                &n.actor_id,
                &n.id,
                n.message_id.as_deref().unwrap_or_default(),
                "event",
            ],
            Self::Call(i, end) => [
                &i.invitee_id,
                &i.channel_id,
                &i.inviter_id,
                &i.id,
                "",
                if *end { "end" } else { "start" },
            ],
        };
        // 送信前の一つのスナップショットで権限と対象を照合する。
        let mut params = args.to_vec();
        let created = sub.created_at.to_string();
        params.extend([
            sub.id.as_str(),
            sub.endpoint.as_str(),
            created.as_str(),
            sub.p256dh.as_deref().unwrap_or(""),
            sub.auth_secret.as_deref().unwrap_or(""),
        ]);
        let rows=apps::query(tx,"
            SELECT json_build_object('expires',CASE WHEN $6='start' THEN floor(extract(epoch FROM i.expires_at)) END,
                'remaining',CASE WHEN $6='start' THEN extract(epoch FROM i.expires_at-clock_timestamp())
                    WHEN $6='event' THEN extract(epoch FROM n.created_at)+300-extract(epoch FROM clock_timestamp()) END)::text
            FROM users u JOIN channels c ON c.id=$2
            JOIN push_subscriptions p ON p.id=$7 AND p.user_id=u.id AND p.endpoint=$8
              AND p.created_at=$9::text::timestamp AND p.p256dh IS NOT DISTINCT FROM NULLIF($10,'')
              AND p.auth_secret IS NOT DISTINCT FROM NULLIF($11,'')
            LEFT JOIN user_channel_notification_settings s ON s.user_id=u.id AND s.channel_id=c.id
            LEFT JOIN call_invites i ON i.id=(CASE WHEN $6<>'event' THEN $4 END)::uuid
                AND i.invitee_id=u.id AND i.channel_id=c.id AND i.inviter_id=$3
            LEFT JOIN notification_events n ON $6='event' AND n.id=$4 AND n.user_id=$1 AND n.channel_id=$2
            LEFT JOIN messages m ON m.id=n.message_id AND m.channel_id=n.channel_id AND m.deleted_at IS NULL
            WHERE u.id=$1 AND NOT u.is_deactivated
            AND (c.deleted_at IS NULL OR ($6='end' AND p.endpoint NOT LIKE 'fcm:%'))
            AND ($6='end' OR NOT c.is_private AND NOT c.is_dm AND NOT u.is_guest OR EXISTS(
                SELECT 1 FROM channel_user WHERE user_id=u.id AND channel_id=c.id))
            AND ($6='end' OR NOT EXISTS(SELECT 1 FROM user_event_settings WHERE user_id=u.id AND dnd_until>now()))
            AND CASE WHEN $6='event' THEN (n.created_at+interval '5 minutes'>clock_timestamp() AT TIME ZONE 'UTC'
                  AND NOT n.message_deleted
                  AND n.actor_id=$3 AND n.message_id IS NOT DISTINCT FROM NULLIF($5,'')
                  AND CASE WHEN n.notification_type IN ('mention','missed_call') THEN true
                           WHEN n.notification_type='channel_message' THEN s.notification_level='all'
                           ELSE coalesce(s.notification_level,'mentions')<>'mute' END
                  AND (m.id IS NOT NULL OR n.notification_type='missed_call'))
            WHEN $6='end' THEN i.status<>'pending'
                AND ((p.endpoint LIKE 'fcm:%' AND c.is_dm) OR (p.endpoint NOT LIKE 'fcm:%' AND p.p256dh IS NOT NULL AND p.auth_secret IS NOT NULL))
            ELSE c.archive_at IS NULL AND i.status='pending' AND i.expires_at>clock_timestamp() END", &params).await?;
        Ok(rows.into_iter().next())
    }
}

// The DB already counted pool and query waits. Age its sample from receipt.
fn remaining(row: &serde_json::Value, timer: std::time::Instant, cap: u32) -> u32 {
    row["remaining"].as_f64().map_or(cap, |seconds| {
        ((seconds - timer.elapsed().as_secs_f64()) as u32).min(cap)
    })
}

fn delivery_window(check: anyhow::Result<(u32, Option<u64>)>) -> (u32, Option<u64>) {
    check.unwrap_or_else(|_| {
        worker::record(false, false);
        tracing::warn!("Push registration check failed");
        (0, None)
    })
}

/// 1 人のユーザーの、すべての購読へ送る。
async fn push_to_user(
    client: &reqwest::Client,
    config: Option<&PushConfig>,
    android: Option<&fcm::FcmConfig>,
    db: &mut toasty::Db,
    source: Source<'_>,
    payload: &NotificationPayload,
    delivery: &Delivery,
) -> anyhow::Result<()> {
    let user_id = match source {
        Source::Event(n) => n.user_id.as_str(),
        Source::Call(i, _) => i.invitee_id.as_str(),
    };
    let subscriptions = PushSubscription::filter(PushSubscription::fields().user_id().eq(user_id))
        .exec(db)
        .await?;
    for subscription in subscriptions {
        if subscription.endpoint.starts_with("fcm:") {
            if let Some(android) = android.filter(|_| {
                fcm::accepts_notification(&subscription.endpoint, &payload.notification_type)
            }) {
                let Ok(access) = android.access_token(client).await else {
                    worker::record(false, false);
                    continue;
                };
                let Ok(body) = fcm::prepare_message(&subscription.endpoint, user_id, payload)
                else {
                    worker::record(false, false);
                    tracing::warn!("Android push preparation failed");
                    continue;
                };
                let (ttl, expires) = delivery_window(source.ttl(db, &subscription, delivery).await);
                if ttl == 0 {
                    continue;
                }
                match android.send(client, body, (ttl, expires), &access).await {
                    Ok(true) => {
                        worker::record(false, true);
                        PushSubscription::filter(web_registration_match(&subscription))
                            .delete()
                            .exec(db)
                            .await?;
                    }
                    Ok(false) => worker::record(true, false),
                    Err(_) => {
                        worker::record(false, false);
                        tracing::warn!("Android push delivery failed")
                    }
                }
            }
            continue;
        }
        let Some(config) = config else {
            continue;
        };
        let Ok(endpoint) = validate_endpoint(&subscription.endpoint) else {
            continue;
        };
        let body = match (
            subscription.p256dh.clone(),
            subscription.auth_secret.clone(),
        ) {
            (Some(p256dh), Some(auth)) => {
                match (SubscriptionKeys { p256dh, auth }).encrypt_fitting(payload) {
                    Ok(body) => Some(body),
                    Err(_) => {
                        tracing::warn!("Invalid Web Push encryption keys");
                        continue;
                    }
                }
            }
            // Older registrations receive a generic alert until the browser refreshes its keys.
            _ => None,
        };
        let request = web_request(client, config, endpoint, body, delivery)?;
        let (ttl, _) = delivery_window(source.ttl(db, &subscription, delivery).await);
        if ttl == 0 {
            continue;
        }
        let result = request.header("TTL", ttl.to_string()).send().await;
        match result {
            Ok(response) => {
                worker::record(
                    response.status().is_success(),
                    matches!(response.status().as_u16(), 404 | 410),
                );
                if handle_web_push_response(db, &subscription, response)
                    .await
                    .is_err()
                {
                    tracing::warn!("Web Pushの配信結果を処理できませんでした");
                }
            }
            Err(_) => {
                worker::record(false, false);
                tracing::warn!("Web Pushの購読確認または配信に失敗しました")
            }
        }
    }
    Ok(())
}

fn display_name(user: &User) -> &str {
    if user.display_name.is_empty() {
        &user.user_name
    } else {
        &user.display_name
    }
}

/// 不在着信の Web Push の本文。
async fn missed_call_payload(
    db: &mut toasty::Db,
    notification: &Notification,
) -> anyhow::Result<NotificationPayload> {
    let actor = User::get_by_id(db, notification.actor_id.as_str()).await?;
    let channel = Channel::get_by_id(db, notification.channel_id.as_str()).await?;
    Ok(notification_payload(
        notification,
        &actor,
        &channel,
        None,
        false,
    ))
}

/// 通話の招待の、Web Push に必要な値。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CallInvitePush {
    pub id: String,
    pub channel_id: String,
    pub inviter_id: String,
    pub invitee_id: String,
}

/// 招待の着信を、呼ばれた人の Push 購読へ送る。コミットの後に呼ぶ。失敗しても呼び出しは続く。
/// `sfu_enabled` は通話の SFU が有効か（SFU の部屋では iOS の着信を送らないため）。
pub async fn dispatch_call_invites(
    db: toasty::Db,
    invites: Vec<CallInvitePush>,
    sfu_enabled: bool,
) {
    if invites.is_empty() {
        return;
    }
    if worker::dedicated() {
        return;
    }
    crate::apns::dispatch_call_invites(db.clone(), invites.clone(), sfu_enabled);
    tokio::spawn(async move {
        if deliver_call_invites(db, invites, false).await.is_err() {
            tracing::warn!("Push call invite delivery failed");
        }
    });
}

/// 招待が終わった (応答・拒否・取り消し・不在) ことを、出ている通知を閉じるために送る。
pub async fn dispatch_call_invite_ends(db: toasty::Db, invites: Vec<CallInvitePush>) {
    if invites.is_empty() {
        return;
    }
    if worker::dedicated() {
        return;
    }
    tokio::spawn(async move {
        if deliver_call_invites(db, invites, true).await.is_err() {
            tracing::warn!("Push call invite end delivery failed");
        }
    });
}

fn call_invite_tag(invite_id: &str) -> String {
    format!("zoo-call-{invite_id}")
}

fn call_invite_end_notification(
    invite: &CallInvitePush,
    channel_is_dm: bool,
) -> (NotificationPayload, bool) {
    (
        NotificationPayload {
            title: String::new(),
            body: String::new(),
            url: String::new(),
            tag: call_invite_tag(&invite.id),
            notification_type: "call_invite_end".into(),
            e2ee: None,
            invite_id: Some(invite.id.clone()),
            android_preview: None,
        },
        channel_is_dm,
    )
}

async fn deliver_call_invites(
    mut db: toasty::Db,
    invites: Vec<CallInvitePush>,
    end: bool,
) -> anyhow::Result<()> {
    let config = PushConfig::from_env()?;
    let android = fcm::FcmConfig::from_env()?;
    if config.is_none() && android.is_none() {
        return Ok(());
    }
    let client = push_client()?;
    let started = std::time::Instant::now();
    for invite in invites {
        // 1 件の失敗（ユーザーやチャンネルが引けない、送信のエラー）で、後続の招待を止めない。
        let result: anyhow::Result<()> = async {
            let mut android_for_invite = android.as_ref();
            let payload = if end {
                let channel_is_dm = android_for_invite.is_some()
                    && Channel::get_by_id(&mut db, invite.channel_id.as_str())
                        .await
                        .is_ok_and(|channel| channel.is_dm);
                let (payload, send_android) = call_invite_end_notification(&invite, channel_is_dm);
                android_for_invite = android_for_invite.filter(|_| send_android);
                payload
            } else {
                let actor = User::get_by_id(&mut db, invite.inviter_id.as_str()).await?;
                let channel = Channel::get_by_id(&mut db, invite.channel_id.as_str()).await?;
                android_for_invite = android_for_invite.filter(|_| channel.is_dm);
                let name: String = display_name(&actor).chars().take(60).collect();
                NotificationPayload {
                    title: if channel.is_dm {
                        name
                    } else {
                        format!(
                            "{name} · #{}",
                            channel.channel_name.chars().take(60).collect::<String>()
                        )
                    },
                    body: if channel.is_dm {
                        "着信".into()
                    } else {
                        "通話に招待されています".into()
                    },
                    url: format!("/channels/{}?call_invite={}", channel.id, invite.id),
                    tag: call_invite_tag(&invite.id),
                    notification_type: "call_invite".into(),
                    e2ee: None,
                    invite_id: Some(invite.id.clone()),
                    android_preview: None,
                }
            };
            let delivery = Delivery {
                ttl: if end { 60 } else { CALL_INVITE_TTL_SECONDS },
                urgent: true,
                // 着信は、招待の期限までに送れた購読にだけ送る（期限の過ぎた着信を、あとから出さない）。
                expires: (!end).then_some(
                    started + std::time::Duration::from_secs(u64::from(CALL_INVITE_TTL_SECONDS)),
                ),
            };
            push_to_user(
                &client,
                config.as_ref(),
                android_for_invite,
                &mut db,
                Source::Call(&invite, end),
                &payload,
                &delivery,
            )
            .await?;
            Ok(())
        }
        .await;
        if result.is_err() {
            tracing::warn!("Push call invite delivery failed for one invite");
        }
    }
    Ok(())
}

/// 招待の有効な長さ。Web Push の TTL にも使い、期限の過ぎた着信が後から届かないようにする。
pub const CALL_INVITE_TTL_SECONDS: u32 = 30;

#[cfg(test)]
async fn send(
    client: &reqwest::Client,
    config: &PushConfig,
    endpoint: Url,
    body: Option<Vec<u8>>,
) -> anyhow::Result<reqwest::Response> {
    Ok(
        web_request(client, config, endpoint, body, &Delivery::NORMAL)?
            .header("TTL", "300")
            .send()
            .await?,
    )
}

fn web_request(
    client: &reqwest::Client,
    config: &PushConfig,
    endpoint: Url,
    body: Option<Vec<u8>>,
    delivery: &Delivery,
) -> anyhow::Result<reqwest::RequestBuilder> {
    let claims = Claims {
        aud: endpoint.origin().ascii_serialization(),
        exp: SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() + 3600,
        sub: &config.subject,
    };
    let token = jsonwebtoken::encode(&Header::new(Algorithm::ES256), &claims, &config.private_key)?;
    let request = client.post(endpoint).header(
        "Authorization",
        format!("vapid t={token}, k={}", config.public_key),
    );
    let request = if delivery.urgent {
        request.header("Urgency", "high")
    } else {
        request
    };
    let request = match body {
        Some(body) => request
            .header("Content-Encoding", "aes128gcm")
            .header("Content-Type", "application/octet-stream")
            .body(body),
        None => request.header("Content-Length", "0"),
    };
    Ok(request)
}

#[cfg(test)]
mod tests {
    #[test]
    fn ending_a_public_channel_invite_keeps_web_delivery_only() {
        let invite = super::CallInvitePush {
            id: "invite".into(),
            channel_id: "channel".into(),
            inviter_id: "caller".into(),
            invitee_id: "recipient".into(),
        };

        let (payload, send_android) = super::call_invite_end_notification(&invite, false);
        assert!(!send_android);
        assert_eq!(payload.notification_type, "call_invite_end");
        assert!(payload.url.is_empty());
        assert_eq!(payload.invite_id.as_deref(), Some("invite"));

        let (_, send_android) = super::call_invite_end_notification(&invite, true);
        assert!(send_android);
    }

    #[test]
    fn expired_delivery_has_no_ttl() {
        let delivery = super::Delivery {
            expires: Some(std::time::Instant::now()),
            ..super::Delivery::NORMAL
        };
        assert_eq!(delivery.remaining_ttl(), 0);
    }

    use super::*;
    #[test]
    fn endpoint_validation_prevents_ssrf() {
        for endpoint in [
            "http://fcm.googleapis.com/a",
            "https://127.0.0.1/a",
            "https://fcm.googleapis.com.evil.example/a",
            "https://user@fcm.googleapis.com/a",
            "https://fcm.googleapis.com:444/a",
            "https://fcm.googleapis.com/a#b",
            "https://evil.example/?next=https://web.push.apple.com",
        ] {
            assert!(validate_endpoint(endpoint).is_err(), "{endpoint}");
        }
        for endpoint in [
            "https://fcm.googleapis.com/fcm/send/test",
            "https://updates.push.services.mozilla.com/wpush/v2/test",
            "https://web.push.apple.com/test",
            "https://wns2.notify.windows.com/test",
        ] {
            assert!(validate_endpoint(endpoint).is_ok(), "{endpoint}");
        }
    }
    // Public test fixture only; never use this key for a deployment.
    pub(super) const TEST_PRIVATE: &str = r#"-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgNTLZ8xmO7ci3rc/O
pup2/Pw9uu5tLby4HMstZjD7D1ShRANCAAR2MMTJH8KJftvWJgrrjFBsR1QfP++g
UdVeohAJI+VGOla+3dFZIArucgJHO20BQX3Hq4rjyEPc7QUhgmYVRhCf
-----END PRIVATE KEY-----
"#;
    const TEST_PUBLIC_PEM: &str = r#"-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEdjDEyR/CiX7b1iYK64xQbEdUHz/v
oFHVXqIQCSPlRjpWvt3RWSAK7nICRzttAUF9x6uK48hD3O0FIYJmFUYQnw==
-----END PUBLIC KEY-----
"#;
    pub(super) const TEST_PUBLIC: &str =
        "BHYwxMkfwol-29YmCuuMUGxHVB8_76BR1V6iEAkj5UY6Vr7d0VkgCu5yAkc7bQFBfceriuPIQ9ztBSGCZhVGEJ8";

    #[test]
    fn config_requires_complete_settings_and_a_p256_private_key() {
        assert!(
            PushConfig::parse("".into(), "".into(), "".into())
                .unwrap()
                .is_none()
        );
        assert!(
            PushConfig::parse(
                TEST_PUBLIC.into(),
                "".into(),
                "mailto:test@example.com".into()
            )
            .is_err()
        );
        assert!(
            PushConfig::parse(
                "invalid".into(),
                TEST_PRIVATE.into(),
                "mailto:test@example.com".into()
            )
            .is_err()
        );
        assert!(
            PushConfig::parse(TEST_PUBLIC.into(), TEST_PRIVATE.into(), "invalid".into()).is_err()
        );
        assert!(
            PushConfig::parse(
                TEST_PUBLIC.into(),
                TEST_PRIVATE.into(),
                "mailto:test@example.com".into()
            )
            .unwrap()
            .is_some()
        );
    }

    #[tokio::test]
    async fn sends_empty_web_push_with_verifiable_vapid_claims() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_string, header, method},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(header("TTL", "300"))
            .and(body_string(""))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;
        let config = PushConfig::parse(
            TEST_PUBLIC.into(),
            TEST_PRIVATE.into(),
            "mailto:test@example.com".into(),
        )
        .unwrap()
        .unwrap();
        let response = send(
            &reqwest::Client::new(),
            &config,
            Url::parse(&server.uri()).unwrap(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(response.status().as_u16(), 201);
        let requests = server.received_requests().await.unwrap();
        let auth = requests[0]
            .headers
            .get("authorization")
            .unwrap()
            .to_str()
            .unwrap();
        let token = auth
            .strip_prefix("vapid t=")
            .unwrap()
            .split(", k=")
            .next()
            .unwrap();
        assert!(auth.ends_with(TEST_PUBLIC));
        let mut validation = jsonwebtoken::Validation::new(Algorithm::ES256);
        validation.set_audience(&[&server.uri()]);
        let key = jsonwebtoken::DecodingKey::from_ec_pem(TEST_PUBLIC_PEM.as_bytes()).unwrap();
        let claims = jsonwebtoken::decode::<serde_json::Value>(token, &key, &validation)
            .unwrap()
            .claims;
        assert_eq!(claims["sub"], "mailto:test@example.com");
        assert_eq!(claims["aud"], server.uri());
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert!(claims["exp"].as_u64().unwrap() <= now + 3600);
    }
    #[tokio::test]
    async fn encrypted_push_delivers_readable_notification_payload_to_the_subscribed_browser() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{header, method},
        };
        let (receiver, auth) = ece::generate_keypair_and_auth_secret().unwrap();
        let keys = SubscriptionKeys {
            p256dh: URL_SAFE_NO_PAD.encode(receiver.pub_as_raw().unwrap()),
            auth: URL_SAFE_NO_PAD.encode(auth),
        };
        keys.validate().unwrap();
        let payload = NotificationPayload {
            title: "Alice · #general".into(),
            body: "こんにちは、Bob!".into(),
            url: "/channels/123?message=456".into(),
            tag: "zoo-notification".into(),
            notification_type: "mention".into(),
            e2ee: None,
            invite_id: None,
            android_preview: None,
        };
        let encrypted = keys.encrypt(&payload).unwrap();
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(header("Content-Encoding", "aes128gcm"))
            .and(header("Content-Type", "application/octet-stream"))
            .respond_with(ResponseTemplate::new(201))
            .expect(1)
            .mount(&server)
            .await;
        let config = PushConfig::parse(
            TEST_PUBLIC.into(),
            TEST_PRIVATE.into(),
            "mailto:test@example.com".into(),
        )
        .unwrap()
        .unwrap();
        send(
            &reqwest::Client::new(),
            &config,
            Url::parse(&server.uri()).unwrap(),
            Some(encrypted),
        )
        .await
        .unwrap();
        let requests = server.received_requests().await.unwrap();
        let decoded = ece::decrypt(
            &receiver.raw_components().unwrap(),
            &auth,
            &requests[0].body,
        )
        .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&decoded).unwrap(),
            serde_json::to_value(payload).unwrap()
        );
        assert!(
            !(SubscriptionKeys {
                p256dh: "invalid".into(),
                auth: "invalid".into()
            })
            .validate()
            .is_ok()
        );
    }
    #[test]
    fn payload_previews_unicode_messages_and_links_to_the_correct_message() {
        use serde_json::json;
        let now = crate::models::now_utc_millis();
        let actor: User = serde_json::from_value(json!({
            "id":"actor", "user_name":"alice", "display_name":"Alice", "is_bot":false,
            "created_at":now, "updated_at":null
        }))
        .unwrap();
        let mut channel: Channel = serde_json::from_value(json!({
            "id":"channel", "channel_name":"general", "description":null, "created_user_id":"actor",
            "is_private":false, "is_nsfw":false, "is_dm":false, "created_at":now, "updated_at":null, "archive_at":null, "deleted_at":null
        })).unwrap();
        let message: Message = serde_json::from_value(json!({
            "id":"message", "user_id":"actor", "channel_id":"channel", "content":"こんにちは🦊".repeat(100),
            "card":null, "created_at":now, "updated_at":null, "deleted_at":null, "parent_id":null
        })).unwrap();
        let notification: Notification = serde_json::from_value(json!({
            "id":"notification", "user_id":"recipient", "actor_id":"actor", "channel_id":"channel",
            "message_id":"message", "notification_type":"mention", "is_read":false, "created_at":now
        }))
        .unwrap();
        let payload = notification_payload(&notification, &actor, &channel, Some(&message), false);
        assert_eq!(payload.title, "Alice · #general");
        assert_eq!(
            payload.body,
            message.content.chars().take(240).collect::<String>()
        );
        assert_eq!(payload.url, "/channels/channel?message=message");
        let (receiver, auth) = ece::generate_keypair_and_auth_secret().unwrap();
        let keys = SubscriptionKeys {
            p256dh: URL_SAFE_NO_PAD.encode(receiver.pub_as_raw().unwrap()),
            auth: URL_SAFE_NO_PAD.encode(auth),
        };
        assert!(keys.encrypt(&payload).unwrap().len() <= 4096);
        let mut forward_only = message.clone();
        forward_only.content = "".into();
        assert_eq!(
            notification_payload(&notification, &actor, &channel, Some(&forward_only), true).body,
            FORWARDED_MESSAGE_BODY
        );
        assert_eq!(
            notification_payload(&notification, &actor, &channel, Some(&forward_only), false).body,
            ""
        );
        assert_eq!(
            notification_payload(&notification, &actor, &channel, Some(&message), true).body,
            message.content.chars().take(240).collect::<String>()
        );
        channel.is_dm = true;
        assert_eq!(
            notification_payload(&notification, &actor, &channel, Some(&message), false).title,
            "Alice"
        );
        channel.encrypted = true;
        assert_eq!(
            notification_payload(&notification, &actor, &channel, Some(&message), false).body,
            ENCRYPTED_MESSAGE_BODY
        );
        assert_eq!(
            notification_payload(&notification, &actor, &channel, Some(&forward_only), true).body,
            ENCRYPTED_MESSAGE_BODY
        );
    }

    /// `channel_message` は既存の通知ペイロードの union (`notificationType`) を変更せず、
    /// 暗号化チャンネルでは既存の「新しいメッセージ」プレースホルダを使う (#620)。
    #[test]
    fn channel_message_uses_the_existing_payload_shape() {
        use serde_json::json;
        let now = crate::models::now_utc_millis();
        let actor: User = serde_json::from_value(json!({
            "id":"actor", "user_name":"alice", "display_name":"Alice", "is_bot":false,
            "created_at":now, "updated_at":null
        }))
        .unwrap();
        let mut channel: Channel = serde_json::from_value(json!({
            "id":"channel", "channel_name":"general", "description":null, "created_user_id":"actor",
            "is_private":false, "is_nsfw":false, "is_dm":false, "created_at":now, "updated_at":null,
            "archive_at":null, "deleted_at":null
        }))
        .unwrap();
        let message: Message = serde_json::from_value(json!({
            "id":"message", "user_id":"actor", "channel_id":"channel", "content":"こんにちは",
            "card":null, "created_at":now, "updated_at":null, "deleted_at":null, "parent_id":null
        }))
        .unwrap();
        let notification: Notification = serde_json::from_value(json!({
            "id":"notification", "user_id":"recipient", "actor_id":"actor", "channel_id":"channel",
            "message_id":"message", "notification_type":"channel_message", "is_read":false, "created_at":now
        }))
        .unwrap();
        channel.encrypted = true;
        let encrypted =
            notification_payload(&notification, &actor, &channel, Some(&message), false);
        let value = serde_json::to_value(&encrypted).unwrap();
        assert_eq!(value["notificationType"], "channel_message");
        assert_eq!(value["body"], ENCRYPTED_MESSAGE_BODY);
        assert_eq!(value["url"], "/channels/channel?message=message");
        channel.encrypted = false;
        let plain = notification_payload(&notification, &actor, &channel, Some(&message), false);
        assert_eq!(plain.body, "こんにちは");
        assert_eq!(
            serde_json::to_value(plain).unwrap()["notificationType"],
            "channel_message"
        );
    }

    fn encrypted_payload(ciphertext_len: usize) -> NotificationPayload {
        NotificationPayload {
            title: "Alice · #secret".into(),
            body: ENCRYPTED_MESSAGE_BODY.into(),
            url: "/channels/c?message=m".into(),
            tag: "zoo-n".into(),
            notification_type: "mention".into(),
            invite_id: None,
            android_preview: None,
            e2ee: Some(EncryptedPush {
                recipient_id: "00000000-0000-4000-8000-000000000001".into(),
                message: EncryptedRow {
                    channel_id: "00000000-0000-4000-8000-000000000002".into(),
                    message_id: "00000000-0000-4000-8000-000000000003".into(),
                    parent_id: None,
                    user_id: "00000000-0000-4000-8000-000000000004".into(),
                    message_kind: "message".into(),
                    epoch: 3,
                    revision: 0,
                    ciphertext: serde_json::json!({
                        "algorithm": "m.megolm.v1.aes-sha2",
                        "sender_key": "k".repeat(43),
                        "device_id": "00000000-0000-4000-8000-000000000005",
                        "session_id": "s".repeat(43),
                        "ciphertext": "c".repeat(ciphertext_len),
                    }),
                },
            }),
        }
    }

    fn decrypt_push(
        receiver: &ece::EcKeyComponents,
        auth: &[u8],
        body: &[u8],
    ) -> serde_json::Value {
        assert!(body.len() <= MAX_PUSH_BYTES);
        serde_json::from_slice(&ece::decrypt(receiver, auth, body).unwrap()).unwrap()
    }

    #[test]
    fn encrypted_channels_send_the_ciphertext_only_while_it_fits() {
        let (receiver, auth) = ece::generate_keypair_and_auth_secret().unwrap();
        let keys = SubscriptionKeys {
            p256dh: URL_SAFE_NO_PAD.encode(receiver.pub_as_raw().unwrap()),
            auth: URL_SAFE_NO_PAD.encode(auth),
        };
        let components = receiver.raw_components().unwrap();

        // 収まるなら暗号文を付けて送る（本文は「新しいメッセージ」のまま）
        let small = encrypted_payload(1000);
        let sent = decrypt_push(&components, &auth, &keys.encrypt_fitting(&small).unwrap());
        assert_eq!(sent["body"], ENCRYPTED_MESSAGE_BODY);
        assert_eq!(
            sent["e2ee"]["recipient_id"],
            "00000000-0000-4000-8000-000000000001"
        );
        assert_eq!(sent["e2ee"]["message"]["epoch"], 3);
        assert_eq!(sent["e2ee"]["message"]["message_kind"], "message");
        assert_eq!(
            sent["e2ee"]["message"]["parent_id"],
            serde_json::Value::Null
        );
        assert_eq!(
            sent["e2ee"]["message"]["ciphertext"],
            small.e2ee.as_ref().unwrap().message.ciphertext
        );

        // 上限を超えるなら、暗号文を外して「新しいメッセージ」だけを送る
        let large = encrypted_payload(4000);
        assert!(keys.encrypt(&large).is_err());
        let sent = decrypt_push(&components, &auth, &keys.encrypt_fitting(&large).unwrap());
        assert_eq!(sent["body"], ENCRYPTED_MESSAGE_BODY);
        assert!(sent.get("e2ee").is_none(), "{sent}");

        // 平文チャンネルは e2ee を付けない
        let mut plain = encrypted_payload(0);
        plain.e2ee = None;
        let sent = decrypt_push(&components, &auth, &keys.encrypt_fitting(&plain).unwrap());
        assert!(sent.get("e2ee").is_none(), "{sent}");
    }

    /// 本物の Megolm の暗号文で、どのくらいの本文まで暗号文を付けて送れるか（docs/e2ee.md の
    /// 「Web Push の復号」の目安。長いタイトルと、メンション 1 人のとき）。
    #[test]
    fn megolm_ciphertext_fits_bodies_up_to_about_600_japanese_characters() {
        use zoo_crypto::{
            DeviceAccount, Mentions, MessageContent, OutboundSession, OutgoingMessage,
        };
        let account = DeviceAccount::new(
            "00000000-0000-4000-8000-000000000004",
            "00000000-0000-4000-8000-000000000005",
        )
        .unwrap();
        let (receiver, auth) = ece::generate_keypair_and_auth_secret().unwrap();
        let keys = SubscriptionKeys {
            p256dh: URL_SAFE_NO_PAD.encode(receiver.pub_as_raw().unwrap()),
            auth: URL_SAFE_NO_PAD.encode(auth),
        };
        let fits = |chars: usize| {
            let mut outbound = OutboundSession::new("00000000-0000-4000-8000-000000000002", 3, 0);
            let ciphertext = outbound
                .encrypt(
                    &account,
                    &OutgoingMessage {
                        message_id: "00000000-0000-4000-8000-000000000003".into(),
                        parent_id: None,
                        revision: 0,
                        content: MessageContent {
                            body: "あ".repeat(chars),
                            format: "mfm".into(),
                            kind: "message".into(),
                        },
                        mentions: Mentions {
                            user_ids: vec!["00000000-0000-4000-8000-000000000001".into()],
                            ..Mentions::default()
                        },
                        attachments: Vec::new(),
                    },
                )
                .unwrap();
            let mut payload = encrypted_payload(0);
            payload.title = format!("{} · #{}", "名".repeat(60), "チ".repeat(60));
            payload.e2ee.as_mut().unwrap().message.ciphertext = ciphertext;
            keys.encrypt(&payload).is_ok()
        };
        assert!(fits(550));
        assert!(!fits(700));
    }
}
