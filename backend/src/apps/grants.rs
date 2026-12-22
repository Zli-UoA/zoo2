use super::{Principal, ports::BackendPorts};
use crate::{error::AppError, state::AppState};
use axum::extract::FromRef;
pub use citadel_apps::grants::{
    EVENT_CONTEXT_MAX_USES, EVENT_CONTEXT_TTL, GRANT_TTL, MAX_LIVE_GRANTS, POST_AUDIT_RETENTION,
    PostContext, REVOKED_GRANT_RETENTION, Unjoined, Write, expire_grants,
};
pub async fn authorize(
    tx: &mut toasty::Transaction<'_>,
    u: &Unjoined,
    channel: &str,
    write: Write,
    dev: bool,
) -> Result<String, AppError> {
    Ok(citadel_apps::grants::authorize(tx, u, channel, write, (&BackendPorts, dev)).await?)
}
pub async fn verify(
    tx: &mut toasty::Transaction<'_>,
    u: &Unjoined,
    channel: &str,
    dev: bool,
) -> Result<(String, Option<String>), AppError> {
    Ok(citadel_apps::grants::verify(tx, u, channel, (&BackendPorts, dev)).await?)
}
pub async fn recheck(
    tx: &mut toasty::Transaction<'_>,
    u: &Unjoined,
    channel: &str,
    dev: bool,
) -> Result<(), AppError> {
    Ok(citadel_apps::grants::recheck(tx, u, channel, (&BackendPorts, dev)).await?)
}
pub async fn after_row_lock(
    tx: &mut toasty::Transaction<'_>,
    credential: &str,
    installation: &str,
    live: bool,
    gone: AppError,
    context: Option<(&Unjoined, &str, bool)>,
) -> Result<(), AppError> {
    Ok(citadel_apps::grants::after_row_lock(
        tx,
        credential,
        installation,
        live,
        gone.into(),
        context.map(|(u, channel, dev)| {
            (
                u,
                channel,
                (&BackendPorts as &dyn citadel_apps::ports::Rbac, dev),
            )
        }),
    )
    .await?)
}
pub fn unjoined(p: &Principal, context: PostContext) -> Result<Unjoined, AppError> {
    Ok(citadel_apps::grants::unjoined(p, context)?)
}
pub async fn require_silent_target(
    state: &AppState,
    p: &Principal,
    channel: &str,
) -> Result<(), AppError> {
    Ok(citadel_apps::grants::require_silent_target(
        &citadel_apps::ports::AppState::from_ref(state),
        p,
        channel,
    )
    .await?)
}
pub async fn token_first<T>(
    tx: &mut toasty::Transaction<'_>,
    credential: &str,
    installation: &str,
    result: Result<T, AppError>,
) -> Result<T, AppError> {
    Ok(
        citadel_apps::grants::token_first(tx, credential, installation, result.map_err(Into::into))
            .await?,
    )
}
pub async fn require_live_token(
    tx: &mut toasty::Transaction<'_>,
    credential: &str,
    installation: &str,
) -> Result<(), AppError> {
    Ok(citadel_apps::grants::require_live_token(tx, credential, installation).await?)
}
pub fn hidden_channel() -> AppError {
    citadel_apps::grants::hidden_channel().into()
}
pub fn unsupported_channel() -> AppError {
    citadel_apps::grants::unsupported_channel().into()
}
pub fn is_context_limit(err: &AppError) -> bool {
    matches!(err, AppError::Coded { code, .. } if *code == "APP_CONTEXT_LIMIT")
}
