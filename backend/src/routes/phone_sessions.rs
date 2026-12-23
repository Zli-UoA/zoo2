//! Authenticated WebRTC control for private server-side SIP registrations.
use crate::{auth::AuthUser, error::AppError, state::AppState};
use axum::{
    Json, Router,
    extract::{Path, State},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::post,
};
use citadel_calls::phone_sessions::{self, Command};
use serde_json::json;
use std::{convert::Infallible, time::Duration};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/phone/sessions/{id}/stream", post(events))
        .route("/api/phone/sessions/{id}/command", post(command))
}
async fn command(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<Command>,
) -> Result<impl IntoResponse, AppError> {
    phone_sessions::command(
        &state.db,
        &state.phone_http_client,
        &state.config.phone_gateway,
        &user.id,
        id,
        body,
    )
    .await?;
    Ok(super::sip::private(json!({"data":{},"txid":null})))
}

async fn events(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    let mut receive = phone_sessions::events(
        &state.db,
        &state.phone_http_client,
        &state.config.phone_gateway,
        &user.id,
        id,
    )
    .await?;
    let stream =
        futures_util::stream::poll_fn(move |cx| receive.poll_recv(cx)).map(|(event, data)| {
            Ok::<_, Infallible>(Event::default().event(event).data(data.to_string()))
        });
    use futures_util::StreamExt;
    let mut response = Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("ping"),
        )
        .into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response.headers_mut().insert(
        "x-accel-buffering",
        axum::http::HeaderValue::from_static("no"),
    );
    Ok(response)
}
