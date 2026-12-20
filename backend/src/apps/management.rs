pub(crate) fn standard_app_is_read_only(
    app: &serde_json::Value,
) -> Result<(), crate::error::AppError> {
    Ok(citadel_apps::management::standard_app_is_read_only(app)?)
}
pub(crate) async fn attach_webhook(
    state: &crate::state::AppState,
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    owner: &citadel_apps::ports::AuthUser,
    name: &str,
) -> Result<(), crate::error::AppError> {
    Ok(citadel_apps::management::attach_webhook(state, tx, user, owner, name).await?)
}
