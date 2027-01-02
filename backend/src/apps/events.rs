use super::*;
pub use citadel_apps::events::{
    EXPIRY_BATCH, EXPIRY_TICK_BUDGET, POSTING_RESTRICTED_CODE, actor_context, coverage, emit,
    known, native_names, object, required_scopes, text,
};

pub fn deactivated() -> AppError {
    citadel_apps::events::deactivated().into()
}
pub async fn active_user(state: &AppState, user: &str) -> Result<(), AppError> {
    Ok(citadel_apps::events::active_user(&state.db, user).await?)
}
pub async fn maintain(db: &toasty::Db) -> Result<(), AppError> {
    Ok(citadel_apps::events::maintain(db, &super::ports::BackendPorts).await?)
}
pub async fn posting(
    tx: &mut toasty::Transaction<'_>,
    actor: &str,
    channel: &str,
    dev: bool,
) -> Result<(), AppError> {
    Ok(
        citadel_apps::events::posting(tx, actor, channel, (&super::ports::BackendPorts, dev))
            .await?,
    )
}
pub use citadel_apps::events::Actor;
pub async fn guest(tx: &mut toasty::Transaction<'_>, user: &str) -> Result<bool, AppError> {
    Ok(citadel_apps::events::guest(tx, user).await?)
}
pub async fn guest_in_db(db: &mut toasty::Db, user: &str) -> Result<bool, AppError> {
    Ok(citadel_apps::events::guest_in_db(db, user).await?)
}
pub async fn active_user_tx(tx: &mut toasty::Transaction<'_>, user: &str) -> Result<(), AppError> {
    Ok(citadel_apps::events::active_user_tx(tx, user).await?)
}
