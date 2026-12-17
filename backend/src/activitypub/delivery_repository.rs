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
    let rows=query(&mut tx,"UPDATE apub_deliveries SET lease_until=now()+interval '60 seconds',attempts=attempts+1 WHERE id=(SELECT d.id FROM apub_deliveries d WHERE delivered_at IS NULL AND NOT failed AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now()) AND NOT EXISTS(SELECT 1 FROM apub_deliveries earlier WHERE earlier.user_id=d.user_id AND earlier.actor_id=d.actor_id AND earlier.delivered_at IS NULL AND NOT earlier.failed AND earlier.sequence<d.sequence) ORDER BY sequence LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING row_to_json(apub_deliveries)::text",&[]).await?;
    if !commit_claim(tx, stop).await? {
        return Ok(None);
    }
    Ok(rows.into_iter().next())
}
pub(super) async fn complete_delivery(
    state: &impl FederationStore,
    delivery: &Value,
    result: Result<reqwest::Response, AppError>,
) -> Result<(), AppError> {
    let id = string(delivery, "id")?;
    let status = result.as_ref().map(|r| r.status().as_u16()).unwrap_or(0);
    let success = (200..300).contains(&status);
    let terminal = delivery["attempts"].as_i64().unwrap_or(1) >= 10
        || matches!(status, 404 | 410)
        || matches!(
            result,
            Err(AppError::Forbidden(_) | AppError::BadRequest(_))
        );
    let mut db = state.store().clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement("UPDATE apub_deliveries SET delivered_at=CASE WHEN $2::boolean THEN now() ELSE NULL END, failed=$3::boolean,last_status=$4::integer,lease_until=NULL,next_attempt_at=now()+make_interval(secs=>LEAST(86400,power(2,attempts)::integer*30)) WHERE id=$1 AND attempts=$5::integer")
        .bind(id).bind(success.to_string()).bind((!success && terminal).to_string()).bind(status.to_string()).bind(delivery["attempts"].as_i64().unwrap_or(1).to_string()).exec(&mut tx).await?;
    tx.commit().await?;
    Ok(())
}
