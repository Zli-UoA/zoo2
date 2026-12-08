//! メッセージ翻訳 API（`POST /api/translate`）。翻訳そのものは `crate::translate`。
//!
//! - `message_id` を渡すと、そのメッセージの本文を訳す（受信メッセージの翻訳）。
//! - `channel_id` と `text` を渡すと、その本文を訳す（送信前の下書きの翻訳）。
//!
//! どちらも、閲覧できないチャンネルは 404（存在を推測させない）、暗号化チャンネルは 400
//! `E2EE_TRANSLATION_UNAVAILABLE`。暗号化チャンネルの本文をサーバーに送らせないため、下書きも受け付けない。
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderValue, StatusCode, header},
    middleware,
    routing::post,
};
use serde::{Deserialize, Serialize};

use crate::{
    auth::AuthUser,
    error::AppError,
    routes::{channel_pins::channel_visibility_sql, response::ApiResponse},
    state::AppState,
    translate::{self, Form},
};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TranslateRequest {
    pub target_lang: String,
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub channel_id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub form: Option<Form>,
}

#[derive(Debug, Serialize)]
pub struct TranslateResponse {
    pub translated_text: String,
    pub target_lang: String,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/translate", post(translate_handler))
        .layer(middleware::map_response(
            |mut response: axum::response::Response| async move {
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                response
            },
        ))
}

fn encrypted() -> AppError {
    AppError::Coded {
        status: StatusCode::BAD_REQUEST,
        code: "E2EE_TRANSLATION_UNAVAILABLE",
        message: "Messages in encrypted channels cannot be translated".into(),
        extra: Default::default(),
    }
}

fn too_long() -> AppError {
    let mut extra = serde_json::Map::new();
    extra.insert("limit".into(), translate::MAX_TEXT_CHARS.into());
    AppError::Coded {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        code: "TRANSLATION_TEXT_TOO_LONG",
        message: format!(
            "Text must be at most {} characters",
            translate::MAX_TEXT_CHARS
        ),
        extra,
    }
}

/// 訳す本文と、キャッシュのキー（受信メッセージのときだけ）。
struct Source {
    text: String,
    cache_key: Option<String>,
}

async fn translate_handler(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Json(body): Json<TranslateRequest>,
) -> Result<Json<ApiResponse<TranslateResponse>>, AppError> {
    translate::validate_target(&body.target_lang)?;
    let source = match (&body.message_id, &body.channel_id, &body.text) {
        (Some(message_id), None, None) => {
            message_source(&state, &auth_user.id, message_id, &body.target_lang).await?
        }
        (None, Some(channel_id), Some(text)) => {
            draft_source(&state, &auth_user.id, channel_id, text).await?
        }
        _ => {
            return Err(AppError::BadRequest(
                "Pass either message_id, or channel_id and text".into(),
            ));
        }
    };
    if source.text.chars().count() > translate::MAX_TEXT_CHARS {
        return Err(too_long());
    }
    let translated_text = translate::translate(
        state.config.translate_url.as_deref(),
        &source.text,
        &body.target_lang,
        body.form,
        source.cache_key,
    )
    .await?;
    Ok(Json(ApiResponse::new(
        TranslateResponse {
            translated_text,
            target_lang: body.target_lang,
        },
        None,
    )))
}

/// 受信メッセージの本文。主キーで 1 行だけ読み、同じ SELECT でチャンネルの閲覧権限と暗号化を確かめる。
async fn message_source(
    state: &AppState,
    user_id: &str,
    message_id: &str,
    target_lang: &str,
) -> Result<Source, AppError> {
    let not_found = || AppError::NotFound(format!("Message not found with id: {message_id}"));
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let guest = if crate::apps::events::guest(&mut tx, user_id).await? {
        "true"
    } else {
        "false"
    };
    let visibility = channel_visibility_sql("c", "$3", "$1");
    let sql = format!(
        "SELECT json_build_object('content', m.content, 'encrypted', c.encrypted, \
                'updated_at', m.updated_at)::text \
         FROM messages m JOIN channels c ON c.id = m.channel_id \
         WHERE m.id = $2 AND m.deleted_at IS NULL AND c.deleted_at IS NULL AND {visibility}"
    );
    let rows = crate::apps::query(&mut tx, &sql, &[user_id, message_id, guest]).await?;
    let _ = tx.rollback().await;
    let row = rows.first().ok_or_else(not_found)?;
    if row["encrypted"] == true {
        return Err(encrypted());
    }
    let text = row["content"].as_str().unwrap_or_default().to_owned();
    // 編集されたら訳し直す。
    let version = row["updated_at"].as_str().unwrap_or("");
    Ok(Source {
        text,
        cache_key: Some(format!("{message_id}\u{0}{version}\u{0}{target_lang}")),
    })
}

/// 送信前の下書き。チャンネルを閲覧でき、暗号化されていないときだけ受け付ける。
async fn draft_source(
    state: &AppState,
    user_id: &str,
    channel_id: &str,
    text: &str,
) -> Result<Source, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let guest = if crate::apps::events::guest(&mut tx, user_id).await? {
        "true"
    } else {
        "false"
    };
    let visibility = channel_visibility_sql("c", "$3", "$1");
    let sql = format!(
        "SELECT json_build_object('encrypted', c.encrypted)::text \
         FROM channels c \
         WHERE c.id = $2 AND c.deleted_at IS NULL AND {visibility}"
    );
    let rows = crate::apps::query(&mut tx, &sql, &[user_id, channel_id, guest]).await?;
    let _ = tx.rollback().await;
    let row = rows
        .first()
        .ok_or_else(|| AppError::NotFound(format!("Channel not found with id: {channel_id}")))?;
    if row["encrypted"] == true {
        return Err(encrypted());
    }
    Ok(Source {
        text: text.to_owned(),
        cache_key: None,
    })
}
