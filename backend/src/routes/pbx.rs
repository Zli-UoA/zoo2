//! Read-only Asterisk realtime projection. No client authentication or public SIP endpoint.
use crate::{error::AppError, state::AppState};
use axum::{
    Form, Router,
    extract::{Path, State},
    http::{HeaderMap, header},
    response::IntoResponse,
    routing::post,
};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use std::collections::HashMap;
pub fn router() -> Router<AppState> {
    Router::new().route("/api/internal/pbx/{table}/{operation}", post(lookup))
}
fn authorized(headers: &HeaderMap, secret: Option<&str>) -> bool {
    let Some(secret) = secret else { return false };
    let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return false;
    };
    // Fixed-length MAC verification avoids comparing the bearer with an early-exit string equality.
    let mut expected =
        <Hmac<Sha256> as KeyInit>::new_from_slice(secret.as_bytes()).expect("HMAC key");
    expected.update(b"zoo-pbx-config");
    let mut received =
        <Hmac<Sha256> as KeyInit>::new_from_slice(token.as_bytes()).expect("HMAC key");
    received.update(b"zoo-pbx-config");
    received
        .verify_slice(&expected.finalize().into_bytes())
        .is_ok()
}
async fn lookup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((table, operation)): Path<(String, String)>,
    Form(fields): Form<HashMap<String, String>>,
) -> Result<impl IntoResponse, AppError> {
    if !authorized(
        &headers,
        state.config.phone_gateway.pbx_config_secret.as_deref(),
    ) {
        return Err(AppError::Forbidden("PBX authentication required".into()));
    }
    let mut response_headers = HeaderMap::new();
    response_headers.insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
    let body = citadel_calls::pbx::lookup(
        &mut state.db.clone(),
        &table,
        &operation,
        fields,
        state.config.sip_encryption_key.as_deref(),
    )
    .await?;
    Ok((response_headers, body))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn secret_and_projection_bounds() {
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, "Bearer dummy".parse().unwrap());
        assert!(authorized(&headers, Some("dummy")));
        assert!(!authorized(&headers, Some("other")));
        assert!(!authorized(&headers, None));
    }
}
