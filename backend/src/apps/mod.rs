//! External applications HTTP wiring and platform adapters.
pub mod api;
pub mod circuit;
pub mod delivery;
pub mod dispatcher_api;
pub mod e2ee;
pub mod events;
pub mod grants;
pub mod management;
mod ports;
pub mod resources;
pub mod ui;
pub mod zap;

pub(crate) use crate::db::{one, query};
use crate::{auth::AuthUser, error::AppError, state::AppState};
pub use citadel_apps::{
    ADDRESSED_SCOPE, DEFAULT_RATE_LIMIT_PER_MINUTE, E2EE_DEVICE_SCOPE, EVENTS, Manifest, Principal,
    SCOPES, UNJOINED_SCOPE, audit, bot_can_chat, hash, secret, validate_https,
};
pub use citadel_apps::{dispatch_metrics, mcp_oauth};
use serde::Deserialize;
use serde_json::{Value, json};

fn message_not_found() -> AppError {
    citadel_apps::message_not_found().into()
}

/// メッセージを主キーで引く。無いときは [`message_not_found`]（toasty の「行が無い」を 500 にしない）。
pub async fn message_or_not_found(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
) -> Result<crate::models::Message, AppError> {
    crate::models::Message::get_by_id(tx, id)
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                message_not_found()
            } else {
                AppError::from(err)
            }
        })
}
/// App API（`/api/apps/v1/*`）で、axum の抽出（`Json`・`Query`・`Path`）がハンドラーの前に返す既定の拒否
/// （必須項目の欠落・未知の項目・型の不一致の 422、Content-Type の誤りの 415、壊れた JSON などの text/plain の
/// 400）を、OpenAPI どおりの 400 と JSON の `Error`（`{"error": …}`）にそろえる。入力の検査（必須・未知の項目、
/// 型）は各ハンドラーの型のまま保ち、応答の形だけを変える。ハンドラーが返す誤り（JSON）は変えない。
///
/// 作り直した応答にも、元の応答のヘッダー（本文の種類と長さを除く）を残し、[`no_store`] を適用する。どのルートにも
/// 一致しない `/api/apps/v1/*`（404・405）など、`Cache-Control` の無い応答には `private, no-store` を付ける
/// （ルートが付けた値は変えない）。
pub async fn app_api_rejections(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::http::{StatusCode, header};
    let app_api = request.uri().path().starts_with("/api/apps/v1/");
    let response = next.run(request).await;
    if !app_api {
        return response;
    }
    let rejection = matches!(
        response.status(),
        StatusCode::BAD_REQUEST
            | StatusCode::UNPROCESSABLE_ENTITY
            | StatusCode::UNSUPPORTED_MEDIA_TYPE
    ) && response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/plain"));
    if !rejection {
        if response.headers().contains_key(header::CACHE_CONTROL) {
            return response;
        }
        return no_store(response).await;
    }
    let (parts, body) = response.into_parts();
    // 拒否の本文は短い説明文（どの項目が誤りか）。上限を超える本文は拒否ではないので、そのまま返さず文言を固定する。
    let message = match axum::body::to_bytes(body, 16 * 1024).await {
        Ok(bytes) if !bytes.is_empty() => String::from_utf8_lossy(&bytes).into_owned(),
        _ => "Invalid request".to_owned(),
    };
    let mut converted = axum::response::IntoResponse::into_response(AppError::BadRequest(message));
    let own: Vec<_> = converted.headers().keys().cloned().collect();
    for (name, value) in parts.headers.iter() {
        if name != header::CONTENT_TYPE && name != header::CONTENT_LENGTH && !own.contains(name) {
            converted.headers_mut().append(name, value.clone());
        }
    }
    no_store(converted).await
}
pub async fn no_store(response: axum::response::Response) -> axum::response::Response {
    use crate::routes::response::{CachePolicy, sensitive};
    if matches!(
        response.extensions().get::<CachePolicy>(),
        Some(CachePolicy::PrivateRevalidate)
    ) {
        return response;
    }
    sensitive(response).await
}

impl From<citadel_core::ResourceError> for AppError {
    fn from(error: citadel_core::ResourceError) -> Self {
        match error {
            citadel_core::ResourceError::Database(error) => error.into(),
            error => Self::Internal(error.into()),
        }
    }
}

impl From<citadel_media::ResourceError> for AppError {
    fn from(error: citadel_media::ResourceError) -> Self {
        match error {
            citadel_media::ResourceError::Database(error) => error.into(),
            error => Self::Internal(error.into()),
        }
    }
}

pub async fn human(tx: &mut toasty::Transaction<'_>, actor: &AuthUser) -> Result<(), AppError> {
    human_by_id(tx, &actor.id).await
}
pub async fn human_by_id(tx: &mut toasty::Transaction<'_>, user: &str) -> Result<(), AppError> {
    Ok(citadel_apps::human_by_id(tx, user).await?)
}
pub async fn can_manage(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    actor: &AuthUser,
    id: &str,
) -> Result<Value, AppError> {
    let state = axum::extract::FromRef::from_ref(state);
    Ok(citadel_apps::can_manage(tx, &state, &actor.clone().into(), id).await?)
}
pub async fn can_view(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    actor: &AuthUser,
    id: &str,
) -> Result<Value, AppError> {
    let state = axum::extract::FromRef::from_ref(state);
    Ok(citadel_apps::can_view(tx, &state, &actor.clone().into(), id).await?)
}

pub(crate) fn router(state: &AppState) -> axum::Router<AppState> {
    let state = axum::extract::FromRef::from_ref(state);
    axum::Router::new()
        .merge(citadel_apps::management::router())
        .merge(citadel_apps::oauth::router())
        .merge(citadel_apps::mcp_oauth::consent_routes())
        .merge(citadel_apps::delivery::router(&state))
        .merge(citadel_apps::ui::router(&state))
        .merge(citadel_apps::grants::router(&state))
        .merge(citadel_apps::files::router(&state))
        .merge(citadel_apps::events::router())
        .merge(citadel_apps::resources::router(&state))
        .layer(axum::middleware::map_response(record_error))
        .with_state(state)
}

async fn record_error(mut response: axum::response::Response) -> axum::response::Response {
    if let Some(kind) = response
        .extensions_mut()
        .remove::<citadel_apps::error::ErrorKind>()
    {
        crate::metrics::record_app_error(crate::telemetry::service_name(), kind.0);
    }
    response
}
