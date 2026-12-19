use super::*;

testable! {
async fn claim_delivery(state: &Context, stop: Stop<'_>) -> Result<Option<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    if stopping(stop) {
        return Ok(None);
    }
    let delivery = crate::repository::claim_delivery(&mut tx).await?;
    if !commit_claim(tx, stop).await? {
        return Ok(None);
    }
    Ok(delivery)
}
}
testable! {
async fn complete_delivery(
    state: &Context,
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
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    crate::repository::complete_delivery(&mut tx, id, attempts, status, permanent_error).await?;
    tx.commit().await?;
    Ok(())
}
}
