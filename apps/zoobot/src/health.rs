//! `/healthz`（状態の JSON）と `/metrics`（Prometheus）。

use axum::extract::State as Extract;
use axum::http::header::CONTENT_TYPE;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use crate::state::Status;

pub fn router(status: Status) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/metrics", get(metrics))
        .with_state(status)
}

/// プロセスが応答できれば 200。Zoo への接続の可否は `status` で示す（未設定・資格情報の失効でも
/// 再起動では直らないので、liveness を失敗させない）。
async fn healthz(Extract(status): Extract<Status>) -> impl IntoResponse {
    Json(json!({
        "status": status.get().as_str(),
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn metrics(Extract(status): Extract<Status>) -> impl IntoResponse {
    (
        [(CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
        status.metrics().render(),
    )
}

pub async fn serve(
    listener: TcpListener,
    status: Status,
    stop: CancellationToken,
) -> std::io::Result<()> {
    axum::serve(listener, router(status))
        .with_graceful_shutdown(stop.cancelled_owned())
        .await
}
