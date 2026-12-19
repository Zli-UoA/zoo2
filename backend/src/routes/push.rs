use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    auth::AuthUser,
    error::AppError,
    push::{SubscriptionRequest, save_subscription, worker},
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new().route("/api/push/config", get(config)).route(
        "/api/push/subscriptions",
        post(subscribe).put(replace_fcm).delete(unsubscribe),
    )
}

async fn config(_actor: AuthUser) -> Result<Json<Value>, AppError> {
    let config = worker::public_key().map_err(AppError::Internal)?;
    let android = worker::project().map_err(AppError::Internal)?;
    Ok(Json(
        json!({"publicKey": config, "fcmDmCalls": android.is_some(), "fcmAtomicRegistration": true, "fcmProjectId": android}),
    ))
}

#[derive(Deserialize)]
struct UnsubscribeRequest {
    endpoint: String,
}

async fn subscribe(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(body): Json<SubscriptionRequest>,
) -> Result<Json<Value>, AppError> {
    save_subscription(&mut state.db.clone(), &actor.id, body, false).await?;
    Ok(Json(json!({"ok": true})))
}

async fn replace_fcm(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(body): Json<SubscriptionRequest>,
) -> Result<Json<Value>, AppError> {
    save_subscription(&mut state.db.clone(), &actor.id, body, true).await?;
    Ok(Json(json!({"ok": true})))
}

async fn unsubscribe(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(body): Json<UnsubscribeRequest>,
) -> Result<Json<Value>, AppError> {
    crate::push::unsubscribe(&mut state.db.clone(), &actor.id, &body.endpoint).await?;
    Ok(Json(json!({"ok": true})))
}
