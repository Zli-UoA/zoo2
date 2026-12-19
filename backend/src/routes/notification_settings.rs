//! チャンネルごとの通知設定 (#620)。
//!
//! 設定は `user_channel_notification_settings` が正本で、本人の行だけを読み書きする。
//! `channel_user.notification_level` は旧アプリ互換用の列で、実際の設定は読まない。
//! チャンネルが存在し未削除で、自分の参加行がある場合だけ応答し、それ以外は 404
//! (非公開チャンネルや他人の設定の存在も推測させない)。

use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderValue, header},
    middleware,
    response::Response,
    routing::get,
};

use crate::{auth::AuthUser, error::AppError, routes::response::ApiResponse, state::AppState};

pub use citadel_notify::settings::{
    NotificationSettingsResponse, UpdateNotificationSettingsRequest,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/channels/{id}/notification-settings",
            get(get_notification_settings).patch(update_notification_settings),
        )
        .layer(middleware::map_response(
            |mut response: Response| async move {
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                response
            },
        ))
}

async fn get_notification_settings(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<NotificationSettingsResponse>, AppError> {
    Ok(Json(
        citadel_notify::settings::get_notification_settings(
            &mut state.db.clone(),
            &auth_user.id,
            &channel_id,
        )
        .await?,
    ))
}

async fn update_notification_settings(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(channel_id): Path<String>,
    Json(payload): Json<UpdateNotificationSettingsRequest>,
) -> Result<Json<ApiResponse<NotificationSettingsResponse>>, AppError> {
    let (setting, txid) = citadel_notify::settings::update_notification_settings(
        &mut state.db.clone(),
        &auth_user.id,
        &channel_id,
        payload.level,
    )
    .await?;
    Ok(Json(ApiResponse::new(setting, txid)))
}
