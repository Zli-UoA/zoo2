//! Native Android delivery. Provider credentials and registration tokens are never logged.
use super::NotificationPayload;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    sync::OnceLock,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";

#[cfg(test)]
tokio::task_local! {
    pub(super) static MOCK_AUTH: (String, String);
}

pub struct FcmConfig {
    pub project_id: String,
    email: String,
    key: EncodingKey,
    cache_key: Vec<u8>,
}

#[derive(Deserialize)]
struct ServiceAccount {
    project_id: String,
    client_email: String,
    private_key: String,
}

impl FcmConfig {
    pub(super) fn validate_project(project: &str) -> anyhow::Result<()> {
        anyhow::ensure!(
            !project.is_empty()
                && project.len() <= 100
                && project
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-'),
            "Invalid FCM_PROJECT_ID"
        );
        Ok(())
    }

    pub fn from_env() -> anyhow::Result<Option<Self>> {
        #[cfg(test)]
        if let Ok(config) = MOCK_AUTH.try_with(|(raw, _)| Self::parse(raw)) {
            return config;
        }
        Self::parse(&std::env::var("FCM_SERVICE_ACCOUNT_JSON").unwrap_or_default())
    }

    fn parse(raw: &str) -> anyhow::Result<Option<Self>> {
        if raw.is_empty() {
            return Ok(None);
        }
        let account: ServiceAccount = serde_json::from_str(raw)
            .map_err(|_| anyhow::anyhow!("Invalid FCM_SERVICE_ACCOUNT_JSON"))?;
        Self::validate_project(&account.project_id)?;
        anyhow::ensure!(
            account.client_email.ends_with(".iam.gserviceaccount.com"),
            "Invalid FCM service account email"
        );
        let key = EncodingKey::from_rsa_pem(account.private_key.as_bytes())
            .map_err(|_| anyhow::anyhow!("Invalid FCM service account private key"))?;
        jsonwebtoken::encode(&Header::new(Algorithm::RS256), &json!({}), &key)
            .map_err(|_| anyhow::anyhow!("Invalid FCM service account private key"))?;
        Ok(Some(Self {
            project_id: account.project_id,
            email: account.client_email,
            key,
            cache_key: Sha256::digest(raw.as_bytes()).to_vec(),
        }))
    }

    pub(super) async fn access_token(&self, client: &reqwest::Client) -> anyhow::Result<String> {
        struct CachedToken {
            key: Vec<u8>,
            token: String,
            until: Instant,
        }
        static CACHE: OnceLock<Mutex<Option<CachedToken>>> = OnceLock::new();
        let mut cache = CACHE.get_or_init(|| Mutex::new(None)).lock().await;
        if let Some(cached) = cache
            .as_ref()
            .filter(|v| v.key == self.cache_key && v.until > Instant::now())
        {
            return Ok(cached.token.clone());
        }
        #[derive(Serialize)]
        struct Claims<'a> {
            iss: &'a str,
            scope: &'a str,
            aud: &'a str,
            iat: u64,
            exp: u64,
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let assertion = jsonwebtoken::encode(
            &Header::new(Algorithm::RS256),
            &Claims {
                iss: &self.email,
                scope: "https://www.googleapis.com/auth/firebase.messaging",
                aud: TOKEN_URL,
                iat: now,
                exp: now + 3600,
            },
            &self.key,
        )
        .map_err(|_| anyhow::anyhow!("FCM OAuth assertion failed"))?;
        let token_url = TOKEN_URL;
        #[cfg(test)]
        let token_url = MOCK_AUTH
            .try_with(|(_, url)| url.clone())
            .unwrap_or_else(|_| token_url.to_owned());
        let response = client
            .post(token_url)
            .form(&[
                ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
                ("assertion", assertion.as_str()),
            ])
            .send()
            .await?;
        anyhow::ensure!(
            response.status().is_success(),
            "FCM OAuth token exchange failed"
        );
        #[derive(Deserialize)]
        struct Token {
            access_token: String,
            expires_in: u64,
        }
        let token: Token = response.json().await?;
        anyhow::ensure!(!token.access_token.is_empty(), "Empty FCM OAuth token");
        let until =
            Instant::now() + Duration::from_secs(token.expires_in.min(3600).saturating_sub(60));
        *cache = Some(CachedToken {
            key: self.cache_key.clone(),
            token: token.access_token.clone(),
            until,
        });
        Ok(token.access_token)
    }

    /// True only for an explicitly unregistered token; configuration errors must not delete devices.
    pub(super) async fn send(
        &self,
        client: &reqwest::Client,
        mut body: Value,
        deadline: (u32, Option<u64>),
        access: &str,
    ) -> anyhow::Result<bool> {
        set_deadline(&mut body, deadline);

        let url = format!(
            "https://fcm.googleapis.com/v1/projects/{}/messages:send",
            self.project_id
        );
        #[cfg(test)]
        let url = MOCK_AUTH
            .try_with(|(_, base)| format!("{base}/send"))
            .unwrap_or(url);
        post_message(client, &url, access, &body).await
    }
}

fn set_deadline(body: &mut Value, (ttl, expires): (u32, Option<u64>)) {
    body["message"]["android"]["ttl"] = json!(format!("{ttl}s"));
    if let Some(expires) = expires {
        body["message"]["data"]["expiresAt"] = json!(expires.to_string());
    }
}

pub(super) fn read_message(endpoint: &str, user: &str, read: &Value) -> anyhow::Result<Value> {
    let (token, binding) =
        registration(endpoint).ok_or_else(|| anyhow::anyhow!("Invalid Android registration"))?;
    let mut data = json!({"binding":binding,"userId":user,"notificationType":"notification_read"});
    for field in ["notificationIds", "channelId", "messageId", "readThrough"] {
        if let Some(value) = read[field].as_str() {
            data[field] = json!(value);
        }
    }
    let body =
        json!({"message":{"token":token,"android":{"priority":"NORMAL","ttl":"300s"},"data":data}});
    anyhow::ensure!(
        data_len(&body)? <= MAX_FCM_DATA_BYTES,
        "Oversized read receipt"
    );
    Ok(body)
}

pub(super) fn prepare_message(
    endpoint: &str,
    user: &str,
    payload: &NotificationPayload,
) -> anyhow::Result<Value> {
    let (token, binding) =
        registration(endpoint).ok_or_else(|| anyhow::anyhow!("Invalid Android registration"))?;
    // Size the payload before acquiring the send fence. The final query supplies the deadline.
    let ttl = match payload.notification_type.as_str() {
        "call_invite" => super::CALL_INVITE_TTL_SECONDS,
        "call_invite_end" => 60,
        _ => 300,
    };
    fitting_message(token, binding, user, payload, ttl)
}

/// FCM の data の上限（バイト）。
const MAX_FCM_DATA_BYTES: usize = 4096;

fn data_len(body: &Value) -> anyhow::Result<usize> {
    Ok(serde_json::to_vec(&body["message"]["data"])?.len())
}

/// 送る FCM のメッセージ。暗号文を入れると data の上限を超えるなら、暗号文を外す（Web Push の `encrypt_fitting`
/// と同じ。Android は「新しいメッセージ」のまま出す）。外しても超えるならエラー。
fn fitting_message(
    token: &str,
    binding: &str,
    user: &str,
    payload: &NotificationPayload,
    ttl: u32,
) -> anyhow::Result<Value> {
    let mut body = message(token, binding, user, payload, ttl);
    if data_len(&body)? > MAX_FCM_DATA_BYTES
        && let Some(data) = body["message"]["data"].as_object_mut()
    {
        for key in ["senderId", "channelId", "canReply"] {
            data.remove(key);
        }
    }
    if payload.e2ee.is_some() && data_len(&body)? > MAX_FCM_DATA_BYTES {
        body["message"]["data"]
            .as_object_mut()
            .unwrap()
            .remove("e2ee");
    }
    if data_len(&body)? > MAX_FCM_DATA_BYTES
        && let Some(data) = body["message"]["data"].as_object_mut()
    {
        data.remove("reaction");
    }
    anyhow::ensure!(
        data_len(&body)? <= MAX_FCM_DATA_BYTES,
        "FCM data payload too large"
    );
    Ok(body)
}

async fn post_message(
    client: &reqwest::Client,
    url: &str,
    access: &str,
    body: &Value,
) -> anyhow::Result<bool> {
    let response = client
        .post(url)
        .bearer_auth(access)
        .json(body)
        .send()
        .await?;
    if response.status().is_success() {
        return Ok(false);
    }
    let status = response.status();
    let error: Value = response.json().await.unwrap_or(Value::Null);
    if is_unregistered(&error) {
        return Ok(true);
    }
    anyhow::bail!("FCM provider rejected delivery (HTTP {})", status.as_u16())
}

/// A binding changes on logout/account switch, so delayed pushes cannot cross sessions.
pub(crate) const DM_CALLS_SUFFIX: &str = ":dm-calls";

pub(super) fn accepts_notification(endpoint: &str, kind: &str) -> bool {
    match kind {
        "missed_call" => false,
        "call_invite" | "call_invite_end" => {
            endpoint.ends_with(DM_CALLS_SUFFIX) && registration(endpoint).is_some()
        }
        // `all` 設定で届く通常投稿 (#620)。ほかの通常通知と同じく、通常の購読へ送る。
        "channel_message" => true,
        _ => true,
    }
}

pub fn registration(endpoint: &str) -> Option<(&str, &str)> {
    let endpoint = endpoint.strip_suffix(DM_CALLS_SUFFIX).unwrap_or(endpoint);
    let (token, binding) = endpoint.strip_prefix("fcm:")?.rsplit_once(':')?;
    if token.is_empty()
        || token.len() > 4096
        || !token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_:".contains(&c))
        || uuid::Uuid::parse_str(binding).is_err()
    {
        return None;
    }
    Some((token, binding))
}

fn message(
    token: &str,
    binding: &str,
    user: &str,
    payload: &NotificationPayload,
    ttl: u32,
) -> Value {
    // Data-only messages reach FirebaseMessagingService in the foreground and after process death.
    // 暗号化チャンネルの通知には、Web Push と同じ `e2ee`（Megolm の暗号文と照合に使う行の値）を JSON の文字列で
    // 入れる（FCM の data の値は文字列だけ）。端末が自分の暗号ストアで復号して本文を出す（#510）。どれもサーバーが
    // 元から持つ値で、平文は入らない。
    let mut data = json!({"binding": binding, "userId": user, "title": payload.title,
        "body": payload.body, "url": payload.url, "tag": payload.tag,
        "notificationType": payload.notification_type});
    if let Some(id) = &payload.invite_id {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        data["inviteId"] = json!(id);
        data["expiresAt"] = json!((now + u64::from(ttl)).to_string());
    }
    if let Some(e2ee) = &payload.e2ee {
        data["e2ee"] = json!(serde_json::to_string(e2ee).unwrap_or_default());
    }
    if let Some(preview) = &payload.android_preview {
        if payload.e2ee.is_none()
            && let Some((actor, channel)) = &preview.sender
            && !actor.is_empty()
            && !channel.is_empty()
        {
            // Scope the opaque Person key to this installation and conversation.
            let key = Sha256::digest(format!("{binding}/{channel}/{actor}"));
            data["senderId"] = json!(URL_SAFE_NO_PAD.encode(key));
            data["channelId"] = json!(channel);
            if matches!(
                payload.notification_type.as_str(),
                "dm" | "mention" | "reply" | "channel_message" | "keyword"
            ) {
                data["canReply"] = json!("true");
            }
        }
        if payload.notification_type == "reaction"
            && payload.e2ee.is_none()
            && let Some(key) = &preview.reaction
        {
            data["reaction"] = json!(key);
        }
        if let Some(at) = preview.message_at {
            data["messageAt"] = json!(at.to_string());
            if preview.is_root {
                data["isRoot"] = json!("true");
            }
        }
        data["actor"] = json!(preview.actor);
        data["channelName"] = json!(preview.channel);
        if let Some(avatar) = &preview.avatar_url {
            data["avatarUrl"] = json!(avatar);
        }
        if let Some(image) = &preview.image_id {
            data["imageId"] = json!(image);
        }
    }
    let priority = if payload.notification_type == "call_invite_end" {
        "NORMAL"
    } else {
        "HIGH"
    };
    json!({"message": {"token": token, "android": {"priority": priority, "ttl": format!("{ttl}s")},
        "data": data}})
}

fn is_unregistered(error: &Value) -> bool {
    error["error"]["details"].as_array().is_some_and(|details| {
        details.iter().any(|detail| {
            detail["@type"] == "type.googleapis.com/google.firebase.fcm.v1.FcmError"
                && detail["errorCode"] == "UNREGISTERED"
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configuration_is_optional_but_malformed_values_fail_closed() {
        assert!(FcmConfig::parse("").unwrap().is_none());
        assert!(FcmConfig::parse("{}").is_err());
        assert!(FcmConfig::parse(r#"{"project_id":"../evil","client_email":"test.iam.gserviceaccount.com","private_key":"secret"}"#).is_err());
    }

    #[test]
    fn startup_rejects_public_keys_and_accepts_signing_private_keys() {
        let rsa = openssl::rsa::Rsa::generate(2048).unwrap();
        let key = openssl::pkey::PKey::from_rsa(rsa).unwrap();
        let account = |pem: Vec<u8>| {
            json!({
            "project_id": "test-project", "client_email": "test@test-project.iam.gserviceaccount.com",
            "private_key": String::from_utf8(pem).unwrap(),
        }).to_string()
        };
        assert!(FcmConfig::parse(&account(key.public_key_to_pem().unwrap())).is_err());
        assert!(
            FcmConfig::parse(&account(key.private_key_to_pem_pkcs8().unwrap()))
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn registration_rejects_urls_empty_tokens_and_invalid_bindings() {
        let binding = uuid::Uuid::new_v4().to_string();
        let endpoint = format!("fcm:device:token_123:{binding}");
        assert_eq!(
            registration(&endpoint),
            Some(("device:token_123", binding.as_str()))
        );
        for invalid in ["fcm::bad", "https://localhost/", "fcm:token:bad"] {
            assert!(registration(invalid).is_none());
        }
        assert!(registration(&format!("fcm:https://localhost:{binding}")).is_none());
        assert!(registration(&format!("fcm:{}:{binding}", "a".repeat(4097))).is_none());
    }

    #[test]
    fn only_opted_in_subscriptions_receive_dm_invites_and_ends() {
        let endpoint = format!("fcm:test:{}", uuid::Uuid::new_v4());
        let opted_in = format!("{endpoint}{DM_CALLS_SUFFIX}");
        assert_eq!(registration(&endpoint), registration(&opted_in));
        for kind in ["call_invite", "call_invite_end"] {
            assert!(!accepts_notification(&endpoint, kind));
            assert!(accepts_notification(&opted_in, kind));
            assert!(!accepts_notification("fcm:invalid:dm-calls", kind));
        }
        assert!(accepts_notification(&endpoint, "mention"));
        assert!(accepts_notification(&endpoint, "channel_message"));
        assert!(accepts_notification(&endpoint, "keyword"));
        assert!(!accepts_notification(&opted_in, "missed_call"));
    }

    #[test]
    fn only_unregistered_tokens_are_removed() {
        assert!(!is_unregistered(&json!({"error":{"status":"NOT_FOUND"}})));
        assert!(!is_unregistered(
            &json!({"error":{"details":[{"errorCode":"INVALID_ARGUMENT"}]}})
        ));
        assert!(is_unregistered(
            &json!({"error":{"details":[{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"UNREGISTERED"}]}})
        ));
    }

    fn encrypted_payload(ciphertext_len: usize) -> NotificationPayload {
        NotificationPayload {
            title: "Actor".into(),
            body: "新しいメッセージ".into(),
            url: "/channels/channel?message=message".into(),
            tag: "zoo-notification".into(),
            notification_type: "dm".into(),
            e2ee: Some(super::super::EncryptedPush {
                recipient_id: "00000000-0000-4000-8000-000000000001".into(),
                message: super::super::EncryptedRow {
                    channel_id: "00000000-0000-4000-8000-000000000002".into(),
                    message_id: "00000000-0000-4000-8000-000000000003".into(),
                    parent_id: None,
                    user_id: "00000000-0000-4000-8000-000000000004".into(),
                    message_kind: "message".into(),
                    epoch: 3,
                    revision: 1,
                    ciphertext: json!({"algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "A".repeat(ciphertext_len)}),
                },
            }),
            invite_id: None,
            android_preview: None,
        }
    }

    /// 暗号化チャンネルの通知は、Web Push と同じ `e2ee` を JSON の文字列で入れる（#510）。本文は「新しいメッセージ」のまま。
    #[test]
    fn encrypted_notifications_carry_the_ciphertext_for_the_device() {
        let body =
            fitting_message("token", "binding", "user", &encrypted_payload(64), 300).unwrap();
        let data = &body["message"]["data"];
        assert_eq!(data["body"], "新しいメッセージ");
        let e2ee: Value = serde_json::from_str(data["e2ee"].as_str().unwrap()).unwrap();
        assert_eq!(e2ee["recipient_id"], "00000000-0000-4000-8000-000000000001");
        assert_eq!(e2ee["message"]["epoch"], 3);
        assert_eq!(e2ee["message"]["revision"], 1);
        assert_eq!(e2ee["message"]["ciphertext"]["ciphertext"], "A".repeat(64));
    }

    /// 暗号文を入れると data の上限を超えるなら、暗号文を外して送る。
    #[test]
    fn oversized_ciphertext_is_dropped_to_fit_the_data_limit() {
        let body =
            fitting_message("token", "binding", "user", &encrypted_payload(5000), 300).unwrap();
        assert!(body["message"]["data"].get("e2ee").is_none());
        assert_eq!(body["message"]["data"]["body"], "新しいメッセージ");
        assert!(data_len(&body).unwrap() <= MAX_FCM_DATA_BYTES);
    }

    #[test]
    fn reaction_key_preserves_the_post_and_is_omitted_for_encrypted_content() {
        let mut payload = encrypted_payload(100);
        payload.notification_type = "reaction".into();
        payload.android_preview = Some(super::super::AndroidPreview {
            sender: Some(("actor-id".into(), "channel".into())),
            is_root: false,
            message_at: None,
            actor: "Alice".into(),
            channel: "General".into(),
            avatar_url: None,
            image_id: None,
            reaction: Some("🎉".into()),
        });
        let send = |p: &NotificationPayload| {
            message("token", "binding", "user", p, 300)["message"]["data"].clone()
        };
        assert!(send(&payload).get("reaction").is_none());
        assert!(send(&payload).get("senderId").is_none());
        payload.e2ee = None;
        payload.body = "Post".into();
        assert_eq!(send(&payload)["reaction"], "🎉");
        assert_eq!(send(&payload)["body"], "Post");
        assert!(send(&payload).get("canReply").is_none());
    }

    #[test]
    fn high_priority_data_carries_account_binding_without_browser_payload() {
        let payload = NotificationPayload {
            title: "Actor".into(),
            body: "Message".into(),
            url: "/channels/channel?message=message".into(),
            tag: "zoo-notification".into(),
            notification_type: "dm".into(),
            e2ee: None,
            invite_id: None,
            android_preview: Some(super::super::AndroidPreview {
                sender: Some(("actor-id".into(), "channel".into())),
                reaction: None,
                is_root: true,
                message_at: Some(1234),
                actor: "Actor".into(),
                channel: "General".into(),
                avatar_url: Some("https://zoo.example/avatar.png".into()),
                image_id: Some("attachment-id".into()),
            }),
        };
        let body = message("token", "binding", "user", &payload, 300);
        assert_eq!(body["message"]["android"]["priority"], "HIGH");
        assert_eq!(body["message"]["data"]["binding"], "binding");
        assert_eq!(body["message"]["data"]["userId"], "user");
        assert!(body["message"].get("notification").is_none());
        assert!(body["message"]["data"].get("e2ee").is_none());
        let data = &body["message"]["data"];
        assert_eq!(data["channelId"], "channel");
        assert_eq!(data["canReply"], "true");
        let mut keyword = payload.clone();
        keyword.notification_type = "keyword".into();
        let keyword = message("token", "binding", "user", &keyword, 300);
        assert_eq!(keyword["message"]["data"]["notificationType"], "keyword");
        assert_eq!(keyword["message"]["data"]["canReply"], "true");
        assert!(data["senderId"].is_string());
        assert_ne!(data["senderId"], "actor-id");
        let mut renamed = payload.clone();
        renamed.android_preview.as_mut().unwrap().actor = "New name".into();
        assert_eq!(
            message("token", "binding", "user", &renamed, 300)["message"]["data"]["senderId"],
            data["senderId"]
        );
        assert_eq!(body["message"]["data"]["actor"], "Actor");
        assert_eq!(body["message"]["data"]["messageAt"], "1234");
        assert_eq!(body["message"]["data"]["isRoot"], "true");
        assert_eq!(body["message"]["data"]["imageId"], "attachment-id");
        assert!(
            serde_json::to_value(&payload)
                .unwrap()
                .get("android_preview")
                .is_none()
        );
    }
    #[test]
    fn call_invite_carries_its_short_ttl_and_identifier() {
        let payload = NotificationPayload {
            title: "Caller".into(),
            body: "Incoming call".into(),
            url: "/channels/dm?call_invite=invite".into(),
            tag: "zoo-call-invite".into(),
            notification_type: "call_invite".into(),
            e2ee: None,
            invite_id: Some("invite".into()),
            android_preview: None,
        };
        let mut body = message("token", "binding", "user", &payload, 30);
        set_deadline(&mut body, (17, Some(1950000017)));
        assert_eq!(body["message"]["data"]["expiresAt"], "1950000017");
        assert_eq!(body["message"]["android"]["ttl"], "17s");
        assert_eq!(body["message"]["data"]["inviteId"], "invite");
        assert!(
            body["message"]["data"]["expiresAt"]
                .as_str()
                .unwrap()
                .parse::<u64>()
                .is_ok()
        );
    }

    #[test]
    fn call_end_is_normal_priority() {
        let payload = NotificationPayload {
            title: String::new(),
            body: String::new(),
            url: "/channels/dm".into(),
            tag: "zoo-call-invite".into(),
            notification_type: "call_invite_end".into(),
            e2ee: None,
            invite_id: Some("invite".into()),
            android_preview: None,
        };
        let body = message("token", "binding", "user", &payload, 60);
        assert_eq!(body["message"]["android"]["priority"], "NORMAL");
    }

    #[tokio::test]
    async fn http_delivery_authenticates_and_preserves_devices_on_project_errors() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{body_json, header, method, path},
        };
        let server = MockServer::start().await;
        let mut body = json!({"message":{"token":"test-device-token","data":{"binding":"test-binding"},"android":{"ttl":"300s"}}});
        set_deadline(&mut body, (13, None));
        assert_eq!(body["message"]["android"]["ttl"], "13s");
        let client = super::super::push_client().unwrap();
        for (status, response, expected) in [
            (200, json!({"name":"projects/test/messages/1"}), Some(false)),
            (
                404,
                json!({"error":{"details":[{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"UNREGISTERED"}]}}),
                Some(true),
            ),
            (404, json!({"error":{"status":"NOT_FOUND"}}), None),
            (401, json!({"error":{"status":"UNAUTHENTICATED"}}), None),
        ] {
            server.reset().await;
            Mock::given(method("POST"))
                .and(path("/v1/projects/test/messages:send"))
                .and(header("authorization", "Bearer test-oauth-token"))
                .and(body_json(&body))
                .respond_with(ResponseTemplate::new(status).set_body_json(response))
                .expect(1)
                .mount(&server)
                .await;
            let result = post_message(
                &client,
                &format!("{}/v1/projects/test/messages:send", server.uri()),
                "test-oauth-token",
                &body,
            )
            .await;
            match expected {
                Some(value) => assert_eq!(result.unwrap(), value),
                None => assert!(result.is_err()),
            }
        }
    }
}
