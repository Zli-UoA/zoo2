//! メッセージ翻訳 API（`POST /api/translate`）の結合テスト。翻訳サーバー（llama.cpp）は wiremock で置き換える。

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{body_partial_json, body_string_contains, method, path},
};

struct Env {
    app: Router,
    db: toasty::Db,
}

async fn env(translate_url: Option<String>) -> Env {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    config.translate_url = translate_url;
    let db = init_db(&config.database_url).await.unwrap();
    let app = create_router(AppState::new(db.clone(), config));
    Env { app, db }
}

impl Env {
    async fn call(&self, actor: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method("POST")
            .uri("/api/translate")
            .header("content-type", "application/json")
            .header("X-Dev-User", actor)
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn post(&self, path: &str, actor: &str, body: Value) {
        let request = Request::builder()
            .method("POST")
            .uri(path)
            .header("content-type", "application/json")
            .header("X-Dev-User", actor)
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{path}");
    }

    async fn exec(&self, sql: &str, params: &[&str]) {
        let mut statement = toasty::sql::statement(sql);
        for p in params {
            statement = statement.bind(*p);
        }
        let mut db = self.db.clone();
        statement.exec(&mut db).await.unwrap();
    }

    async fn user(&self) -> String {
        let id = Uuid::new_v4().to_string();
        let name = format!("tr_{}", Uuid::new_v4().simple());
        self.post(
            "/api/users",
            &id,
            json!({"id": id, "user_name": name, "display_name": "Translate"}),
        )
        .await;
        id
    }

    async fn channel(&self, creator: &str, encrypted: bool) -> String {
        let id = Uuid::new_v4().to_string();
        self.post(
            "/api/channels",
            creator,
            json!({"id": id, "channel_name": format!("c-{}", Uuid::new_v4().simple()),
                "is_private": true, "encrypted": encrypted}),
        )
        .await;
        id
    }

    async fn message(&self, user: &str, channel: &str, content: &str) -> String {
        let id = Uuid::new_v4().to_string();
        self.exec(
            "INSERT INTO messages (id, user_id, channel_id, content) VALUES ($1, $2, $3, $4)",
            &[&id, user, channel, content],
        )
        .await;
        id
    }
}

fn completion(text: &str) -> ResponseTemplate {
    ResponseTemplate::new(200)
        .set_body_json(json!({"choices": [{"text": text, "finish_reason": "stop"}]}))
}

fn code(body: &Value) -> &str {
    body["code"].as_str().unwrap_or_default()
}

#[tokio::test]
async fn translates_a_message_keeping_mentions_and_urls_and_caches_it() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/completions"))
        .and(body_string_contains(
            "<|plamo:msg|>[[0]] 会議は [[1]] を見て<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>",
        ))
        .and(body_partial_json(json!({"temperature": 0})))
        .respond_with(completion(" [[0]] For the meeting, see [[1]]\n"))
        .expect(1)
        .mount(&server)
        .await;
    let env = env(Some(server.uri())).await;
    let alice = env.user().await;
    let channel = env.channel(&alice, false).await;
    let message = env
        .message(&alice, &channel, "@bob 会議は https://example.com/a を見て")
        .await;

    for _ in 0..2 {
        let (status, body) = env
            .call(&alice, json!({"message_id": message, "target_lang": "en"}))
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["data"]["translated_text"],
            "@bob For the meeting, see https://example.com/a"
        );
        assert_eq!(body["data"]["target_lang"], "en");
    }
    // 2 回目はキャッシュから返し、翻訳サーバーは 1 回だけ呼ばれる（`expect(1)`）。
}

#[tokio::test]
async fn the_cache_follows_the_form_and_the_current_content() {
    let server = MockServer::start().await;
    for (form, reply) in [("polite", "会議です。"), ("plain", "会議だ。")] {
        Mock::given(method("POST"))
            .and(path("/v1/completions"))
            .and(body_string_contains(format!(
                "<|plamo:val|>{form}<|plamo:msg|>"
            )))
            .and(body_string_contains("Meeting."))
            .respond_with(completion(reply))
            .expect(1)
            .mount(&server)
            .await;
    }
    Mock::given(method("POST"))
        .and(path("/v1/completions"))
        .and(body_string_contains("Meeting moved."))
        .respond_with(completion("会議は移動した。"))
        .expect(1)
        .mount(&server)
        .await;
    let env = env(Some(server.uri())).await;
    let alice = env.user().await;
    let channel = env.channel(&alice, false).await;
    let message = env.message(&alice, &channel, "Meeting.").await;
    let translate =
        |form: &'static str| json!({"message_id": message, "target_lang": "ja", "form": form});

    for (form, expected) in [
        ("polite", "会議です。"),
        ("plain", "会議だ。"),
        ("polite", "会議です。"),
    ] {
        let (status, body) = env.call(&alice, translate(form)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["data"]["translated_text"], expected);
    }
    // `updated_at` を変えずに本文だけ書き換えても（Slack 連携のメンションの書き換えなど）、古い訳を返さない。
    env.exec(
        "UPDATE messages SET content = 'Meeting moved.' WHERE id = $1",
        &[&message],
    )
    .await;
    let (status, body) = env.call(&alice, translate("plain")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["data"]["translated_text"], "会議は移動した。");
}

#[tokio::test]
async fn incomplete_translations_are_errors_and_not_cached() {
    let server = MockServer::start().await;
    // 生成の上限で打ち切られた訳。
    Mock::given(method("POST"))
        .and(body_string_contains("Long."))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"choices": [{"text": "長", "finish_reason": "length"}]})),
        )
        .expect(2)
        .mount(&server)
        .await;
    // 終了理由の無い応答は、最後まで訳したと確かめられない。
    Mock::given(method("POST"))
        .and(body_string_contains("No reason."))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"choices": [{"text": "理由", "finish_reason": null}]})),
        )
        .expect(2)
        .mount(&server)
        .await;
    // URL の目印が落ちた訳。
    Mock::given(method("POST"))
        .and(body_string_contains("See [[0]]"))
        .respond_with(completion("見て"))
        .expect(1)
        .mount(&server)
        .await;
    let env = env(Some(server.uri())).await;
    let alice = env.user().await;
    let channel = env.channel(&alice, false).await;
    let message = env.message(&alice, &channel, "Long.").await;
    let no_reason = env.message(&alice, &channel, "No reason.").await;

    for id in [&message, &message, &no_reason, &no_reason] {
        let (status, body) = env
            .call(&alice, json!({"message_id": id, "target_lang": "ja"}))
            .await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(code(&body), "TRANSLATION_INCOMPLETE");
    }
    let (status, body) = env
        .call(
            &alice,
            json!({"channel_id": channel, "text": "See https://example.com/a", "target_lang": "ja"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(code(&body), "TRANSLATION_INCOMPLETE");
}

#[tokio::test]
async fn translates_a_draft_with_the_japanese_form() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/completions"))
        .and(body_string_contains(
            "<|plamo:val|>ja<|plamo:key|>form<|plamo:val|>polite<|plamo:msg|>",
        ))
        .respond_with(completion("こんにちは。"))
        .expect(1)
        .mount(&server)
        .await;
    let env = env(Some(server.uri())).await;
    let alice = env.user().await;
    let channel = env.channel(&alice, false).await;
    let (status, body) = env
        .call(
            &alice,
            json!({"channel_id": channel, "text": "Hello.", "target_lang": "ja", "form": "polite"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["data"]["translated_text"], "こんにちは。");
}

#[tokio::test]
async fn refuses_what_the_user_cannot_read_or_encrypted_channels() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(completion("x"))
        .expect(0)
        .mount(&server)
        .await;
    let env = env(Some(server.uri())).await;
    let alice = env.user().await;
    let mallory = env.user().await;
    let private = env.channel(&alice, false).await;
    let message = env.message(&alice, &private, "secret").await;

    // 非公開チャンネルのメンバーでなければ、メッセージもチャンネルも 404。
    let (status, _) = env
        .call(
            &mallory,
            json!({"message_id": message, "target_lang": "en"}),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = env
        .call(
            &mallory,
            json!({"channel_id": private, "text": "hi", "target_lang": "en"}),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 暗号化チャンネルは、メッセージも下書きも受け付けない。
    let encrypted = env.channel(&alice, true).await;
    let encrypted_message = Uuid::new_v4().to_string();
    env.exec(
        "INSERT INTO messages (id, user_id, channel_id, content, ciphertext, epoch) VALUES ($1, $2, $3, '', $4::jsonb, 0)",
        &[
            &encrypted_message,
            &alice,
            &encrypted,
            r#"{"algorithm":"m.megolm.v1.aes-sha2","ciphertext":"c"}"#,
        ],
    )
    .await;
    let (status, body) = env
        .call(
            &alice,
            json!({"message_id": encrypted_message, "target_lang": "en"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(code(&body), "E2EE_TRANSLATION_UNAVAILABLE");
    let (status, body) = env
        .call(
            &alice,
            json!({"channel_id": encrypted, "text": "hi", "target_lang": "en"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(code(&body), "E2EE_TRANSLATION_UNAVAILABLE");
}

#[tokio::test]
async fn validates_the_request() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(completion("x"))
        .expect(0)
        .mount(&server)
        .await;
    let env = env(Some(server.uri())).await;
    let alice = env.user().await;
    let channel = env.channel(&alice, false).await;

    // 広東語などの対応していない訳先
    let (status, _) = env
        .call(
            &alice,
            json!({"channel_id": channel, "text": "hi", "target_lang": "yue"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // message_id と text の両方、またはどちらもない
    let (status, _) = env
        .call(
            &alice,
            json!({"message_id": Uuid::new_v4().to_string(), "channel_id": channel, "text": "hi", "target_lang": "en"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = env.call(&alice, json!({"target_lang": "en"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 長すぎる本文
    let long = "あ".repeat(backend::translate::MAX_TEXT_CHARS + 1);
    let (status, body) = env
        .call(
            &alice,
            json!({"channel_id": channel, "text": long, "target_lang": "en"}),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(code(&body), "TRANSLATION_TEXT_TOO_LONG");
}

#[tokio::test]
async fn unavailable_without_a_translation_server() {
    let env = env(None).await;
    let alice = env.user().await;
    let channel = env.channel(&alice, false).await;
    let (status, _) = env
        .call(
            &alice,
            json!({"channel_id": channel, "text": "hi", "target_lang": "en"}),
        )
        .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn upstream_errors_are_bad_gateway() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&server)
        .await;
    let env = env(Some(server.uri())).await;
    let alice = env.user().await;
    let channel = env.channel(&alice, false).await;
    let (status, _) = env
        .call(
            &alice,
            json!({"channel_id": channel, "text": "hi", "target_lang": "en"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}
