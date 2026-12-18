use super::*;

pub(super) async fn claim_delivery(
    state: &impl FederationStore,
    stop: Stop<'_>,
) -> Result<Option<Value>, AppError> {
    let mut db = state.store().clone();
    let mut tx = db.transaction().await?;
    if stopping(stop) {
        return Ok(None);
    }
    let delivery = citadel_federation::claim_delivery(&mut tx).await?;
    if !commit_claim(tx, stop).await? {
        return Ok(None);
    }
    Ok(delivery)
}
pub(super) async fn complete_delivery(
    state: &impl FederationStore,
    delivery: &Value,
    result: Result<reqwest::Response, AppError>,
) -> Result<(), AppError> {
    let id = string(delivery, "id")?;
    let status = result.as_ref().map(|r| r.status().as_u16()).unwrap_or(0);
    let permanent_error = matches!(
        result,
        Err(AppError::Forbidden(_) | AppError::BadRequest(_))
    );
    let attempts = delivery["attempts"].as_i64().unwrap_or(1);
    let mut db = state.store().clone();
    let mut tx = db.transaction().await?;
    citadel_federation::complete_delivery(&mut tx, id, attempts, status, permanent_error).await?;
    tx.commit().await?;
    Ok(())
}
