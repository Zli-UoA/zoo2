//! Private SIP directory. Asterisk can read this directory through the server-only realtime adapter.
use crate::{
    auth::{AuthUser, rbac::is_workspace_admin},
    error::AppError,
    state::AppState,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, header},
    routing::{get, post},
};
use serde_json::{Value, json};

use citadel_calls::{phone_sessions, sip};
use sip::LineInput;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/sip/lines", get(list).post(create))
        .route("/api/sip/lines/{id}", post(update).delete(remove))
        .route("/api/sip/lines/{id}/connect", post(connect))
        .route("/api/sip/lines/{id}/authorize", post(authorize))
}

pub(crate) fn private(value: Value) -> (HeaderMap, Json<Value>) {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    (headers, Json(value))
}
async fn admin(
    tx: &mut toasty::Transaction<'_>,
    state: &AppState,
    user: &AuthUser,
) -> Result<bool, AppError> {
    is_workspace_admin(tx, &user.id, state.config.dev_auth_enabled).await
}
async fn list(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<(HeaderMap, Json<Value>), AppError> {
    if state.config.sip_encryption_key.is_none() {
        return Ok(private(json!({"enabled":false,"lines":[]})));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    sip::active(&mut tx, &user.id).await?;
    let is_admin = admin(&mut tx, &state, &user).await?;
    Ok(private(sip::list(&mut tx, &user.id, is_admin).await?))
}
async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<LineInput>,
) -> Result<(HeaderMap, Json<Value>), AppError> {
    save(state, user, None, body).await
}
async fn update(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<LineInput>,
) -> Result<(HeaderMap, Json<Value>), AppError> {
    save(state, user, Some(id), body).await
}
async fn save(
    state: AppState,
    user: AuthUser,
    existing: Option<String>,
    body: LineInput,
) -> Result<(HeaderMap, Json<Value>), AppError> {
    let encryption_key = sip::key(state.config.sip_encryption_key.as_deref())?;
    body.validate()?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    sip::active(&mut tx, &user.id).await?;
    let is_admin = admin(&mut tx, &state, &user).await?;
    let result = sip::save(&mut tx, &user.id, is_admin, existing, body, &encryption_key).await?;
    tx.commit().await?;
    Ok(private(result))
}
async fn remove(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<Value>), AppError> {
    sip::key(state.config.sip_encryption_key.as_deref())?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    sip::active(&mut tx, &user.id).await?;
    let is_admin = admin(&mut tx, &state, &user).await?;
    let result = sip::remove(&mut tx, &user.id, is_admin, id).await?;
    tx.commit().await?;
    Ok(private(result))
}
async fn connect(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<Value>), AppError> {
    let encryption_key = sip::key(state.config.sip_encryption_key.as_deref())?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    sip::active(&mut tx, &user.id).await?;
    let settings = sip::connection_settings(
        &mut tx,
        &user.id,
        &id,
        &encryption_key,
        &state.config.webrtc_ice_servers_json,
        state.config.phone_gateway.relay_only(),
    )
    .await?;
    tx.commit().await?;
    let connection = phone_sessions::connect(
        &db,
        &state.phone_http_client,
        &state.config.phone_gateway,
        &user.id,
        &id,
        settings,
    )
    .await?;
    Ok(private(json!({"data":connection,"txid":null})))
}
async fn authorize(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<(HeaderMap, Json<Value>), AppError> {
    sip::key(state.config.sip_encryption_key.as_deref())?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    sip::active(&mut tx, &user.id).await?;
    Ok(private(sip::authorize(&mut tx, &user.id, &id).await?))
}
