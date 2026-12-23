use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use citadel_slack::events::{MAX_BODY, Outcome, Receiver};

use crate::{error::AppError, state::AppState};

pub use citadel_slack::events::verify_signature;

pub fn router() -> Router<AppState> {
    Router::new().route(
        "/api/slack/events",
        post(receive).layer(DefaultBodyLimit::max(MAX_BODY)),
    )
}

async fn receive(
    State(s): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, AppError> {
    let slack = &s.config.slack;
    let receiver = Receiver::new(
        slack.signing_secret.as_deref(),
        slack.app_id.as_deref(),
        slack.team_id.as_deref(),
        slack.events_enabled(),
    );
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let outcome = receiver
        .receive(
            &s.db,
            get("x-slack-request-timestamp"),
            get("x-slack-signature"),
            &body,
        )
        .await?;
    Ok(match outcome {
        Outcome::Ignored => StatusCode::OK.into_response(),
        Outcome::Challenge(challenge) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            challenge,
        )
            .into_response(),
        Outcome::Accepted(payload) => {
            super::migration_notice::dispatch(
                &s,
                &payload,
                headers.contains_key("x-slack-retry-num"),
            );
            StatusCode::OK.into_response()
        }
    })
}
