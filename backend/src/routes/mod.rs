pub mod apns;
pub mod attachments;
pub mod bubble_chat;
pub mod call_invites;
pub mod call_sfu;
pub mod calls;
pub mod channel_notes;
pub mod channel_pins;
pub mod channel_webhooks;
pub mod channels;
pub mod default_channels;
pub mod dms;
pub mod e2ee;
pub mod e2ee_channels;
pub mod e2ee_convert;
pub mod e2ee_cross_signing;
pub mod e2ee_key_backup;
pub mod e2ee_reauth;
pub mod e2ee_secret_storage;
pub mod forwards;
pub mod health;
pub mod home;
pub mod home_images;
pub mod home_live;
pub mod messages;
pub mod notification_settings;
pub mod notifications;
pub mod pbx;
pub mod phone_sessions;
pub mod push;
pub mod read_states;
pub mod response;
pub mod search;
pub mod shape_limit;
pub mod shapes;
pub mod sip;
pub mod telemetry;
pub mod theme_topics;
pub mod threads;
pub mod translate;
pub mod typing;
pub mod users;
pub mod webhooks;

use axum::{
    Router,
    http::{HeaderName, HeaderValue, Method, header},
    middleware,
};
use tower_http::cors::CorsLayer;

mod rpc;

use crate::state::AppState;

pub fn create_router(state: AppState) -> Router {
    create_router_with_integrations(state, crate::integrations::Modes::default())
}

pub fn create_router_with_integrations(
    state: AppState,
    modes: crate::integrations::Modes,
) -> Router {
    // 環境変数 `CORS_ALLOWED_ORIGINS` 由来の許可リストのみ受け付ける。
    // 不正な値は無視し、許可リストが空ならクロスオリジンは一切許可しない。
    let allowed_origins: Vec<HeaderValue> = state
        .config
        .cors_allowed_origins
        .iter()
        .filter_map(|origin| HeaderValue::from_bytes(origin.as_bytes()).ok())
        .collect();

    let cors = CorsLayer::new()
        .allow_origin(allowed_origins)
        // REST (GET/POST/PATCH/DELETE) と Shape の SSE (GET) のみ
        .allow_methods([
            Method::GET,
            Method::HEAD,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        // dev の `X-Dev-User`, Bearer の `Authorization`, JSON 書き込みの `Content-Type`,
        // E2EE の直前の再認証の `X-Zoo-Reauth`（docs/e2ee.md の「クロス署名」）,
        // 鍵バックアップのアップロードの証明の `X-Zoo-Backup-Proof`（docs/e2ee.md の鍵バックアップの API）,
        // OpenTelemetry のトレースコンテキスト伝播 (`traceparent`, `tracestate`)
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            header::IF_NONE_MATCH,
            HeaderName::from_static("x-dev-user"),
            HeaderName::from_static(e2ee_reauth::REAUTH_HEADER),
            HeaderName::from_static("x-zoo-backup-proof"),
            HeaderName::from_static("traceparent"),
            HeaderName::from_static("tracestate"),
            HeaderName::from_static("connect-protocol-version"),
            HeaderName::from_static("connect-timeout-ms"),
            HeaderName::from_static("idempotency-key"),
            HeaderName::from_static("x-user-agent"),
            HeaderName::from_static("x-grpc-web"),
            HeaderName::from_static("grpc-timeout"),
        ])
        .expose_headers([
            header::ETAG,
            header::RETRY_AFTER,
            HeaderName::from_static("grpc-status"),
            HeaderName::from_static("grpc-message"),
            HeaderName::from_static("grpc-status-details-bin"),
            HeaderName::from_static("electric-handle"),
            HeaderName::from_static("electric-offset"),
            HeaderName::from_static("electric-schema"),
            HeaderName::from_static("electric-cursor"),
            HeaderName::from_static("electric-up-to-date"),
            HeaderName::from_static("electric-chunk-last-offset"),
        ]);

    Router::new()
        .merge(health::router())
        .merge(default_channels::router())
        .merge(theme_topics::router())
        .merge(home::router())
        .merge(crate::integrations::router(modes))
        .merge(crate::apps::management::router())
        .merge(crate::apps::zap::router())
        .merge(crate::apps::api::router())
        .merge(crate::apps::e2ee::router())
        .merge(crate::apps::oauth::router())
        .merge(crate::apps::mcp_oauth::consent_routes())
        .merge(crate::apps::delivery::router())
        .merge(crate::apps::ui::router())
        .merge(crate::apps::grants::router())
        .merge(crate::apps::files::router())
        .merge(crate::apps::events::router())
        .merge(crate::apps::resources::router())
        .merge(channel_webhooks::router())
        .merge(channel_notes::router())
        .merge(channel_pins::router())
        .merge(users::router())
        .nest_service("/api/rpc", rpc::service(state.clone()))
        .merge(channels::router())
        .merge(notification_settings::router())
        .merge(dms::router())
        .merge(e2ee::router())
        .merge(e2ee_channels::router())
        .merge(e2ee_convert::router())
        .merge(e2ee_cross_signing::router())
        .merge(e2ee_secret_storage::router())
        .merge(e2ee_key_backup::router())
        .merge(forwards::router())
        .merge(messages::router())
        .merge(threads::router())
        .merge(search::router())
        .merge(attachments::router())
        .merge(typing::router())
        .merge(bubble_chat::router())
        .merge(calls::router())
        .merge(call_sfu::router())
        .merge(sip::router())
        .merge(phone_sessions::router())
        .merge(pbx::router())
        .merge(notifications::router())
        .merge(push::router())
        .merge(apns::router())
        .merge(read_states::router())
        .merge(shapes::router())
        .merge(telemetry::router())
        .merge(translate::router())
        .layer(middleware::from_fn(crate::apps::app_api_rejections))
        .layer(middleware::from_fn(response::api_cache_default))
        .layer(middleware::from_fn(
            crate::telemetry::http_telemetry_middleware,
        ))
        .layer(cors)
        .with_state(state)
}
