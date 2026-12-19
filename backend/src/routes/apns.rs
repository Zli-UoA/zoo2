use crate::{
    apns::{Registration, Revocation},
    auth::AuthUser,
    error::AppError,
    state::AppState,
};
use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/push/apns/config", get(config))
        .route("/api/push/apns/subscriptions", post(subscribe))
        .route("/api/push/apns/revoke", post(revoke))
        .route("/api/push/apns/test", post(test_device))
}

async fn config(_actor: AuthUser) -> Result<Json<Value>, AppError> {
    Ok(Json(json!({
        "voip": true,
        "sandbox": crate::push::worker::apns_enabled("sandbox").map_err(AppError::Internal)?,
        "production": crate::push::worker::apns_enabled("production").map_err(AppError::Internal)?,
    })))
}

async fn subscribe(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(body): Json<Registration>,
) -> Result<Json<Value>, AppError> {
    let id = crate::apns::subscribe(&mut state.db.clone(), &actor.id, body).await?;
    Ok(Json(json!({"id": id})))
}

#[derive(Deserialize)]
struct TestRequest {
    #[serde(flatten)]
    device: Revocation,
    test_id: String,
}

async fn test_device(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(request): Json<TestRequest>,
) -> Result<Json<Value>, AppError> {
    if request.test_id.len() != 36 || uuid::Uuid::try_parse(&request.test_id).is_err() {
        return Err(AppError::BadRequest(
            "テスト通知のIDが正しくありません".into(),
        ));
    }
    let mut db = state.db.clone();
    let (device, key) =
        crate::apns::reserve_test(&mut db, &actor.id, &request.device, &request.test_id).await?;
    if let Some(key) = key {
        crate::push::worker::wait_test(&mut db, key).await?;
    } else {
        crate::apns::test_device(&mut db, &device, &request.test_id).await?;
    }
    Ok(Json(json!({"ok": true})))
}

async fn revoke(
    State(state): State<AppState>,
    Json(body): Json<Revocation>,
) -> Result<Json<Value>, AppError> {
    crate::apns::revoke(&mut state.db.clone(), body).await?;
    Ok(Json(json!({"ok":true})))
}
