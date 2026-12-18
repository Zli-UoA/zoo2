use serde_json::Value;
use toasty::{
    Error, Transaction,
    sql::{self, Query},
    stmt,
};

pub(super) async fn claim_delivery(tx: &mut Transaction<'_>) -> Result<Option<Value>, Error> {
    json_row(tx, sql::query("UPDATE apub_deliveries SET lease_until=now()+interval '60 seconds',attempts=attempts+1 WHERE id=(SELECT d.id FROM apub_deliveries d WHERE delivered_at IS NULL AND NOT failed AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now()) AND NOT EXISTS(SELECT 1 FROM apub_deliveries earlier WHERE earlier.user_id=d.user_id AND earlier.actor_id=d.actor_id AND earlier.delivered_at IS NULL AND NOT earlier.failed AND earlier.sequence<d.sequence) ORDER BY sequence LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING row_to_json(apub_deliveries)::text")).await
}

pub(super) async fn complete_delivery(
    tx: &mut Transaction<'_>,
    id: &str,
    attempts: i64,
    status: u16,
    permanent_error: bool,
) -> Result<(), Error> {
    let success = (200..300).contains(&status);
    let terminal = attempts >= 10 || matches!(status, 404 | 410) || permanent_error;
    sql::statement("UPDATE apub_deliveries SET delivered_at=CASE WHEN $2::boolean THEN now() ELSE NULL END, failed=$3::boolean,last_status=$4::integer,lease_until=NULL,next_attempt_at=now()+make_interval(secs=>LEAST(86400,power(2,attempts)::integer*30)) WHERE id=$1 AND attempts=$5::integer")
        .bind(id)
        .bind(success.to_string())
        .bind((!success && terminal).to_string())
        .bind(status.to_string())
        .bind(attempts.to_string())
        .exec(tx)
        .await?;
    Ok(())
}

pub(super) async fn update_channel_pattern(
    tx: &mut Transaction<'_>,
    pattern: &str,
) -> Result<Option<Value>, Error> {
    json_row(tx, sql::query("UPDATE activitypub_settings SET ltl_channel_pattern=$1 RETURNING row_to_json(activitypub_settings)::text").bind(pattern)).await
}

async fn json_row(tx: &mut Transaction<'_>, query: Query) -> Result<Option<Value>, Error> {
    let Some(row) = query.exec(tx).await?.into_iter().next() else {
        return Ok(None);
    };
    if let stmt::Value::Record(record) = row
        && let Some(stmt::Value::String(text)) = record.fields.into_iter().next()
    {
        return serde_json::from_str(&text)
            .map(Some)
            .map_err(|err| Error::invalid_result(err.to_string()));
    }
    Err(Error::invalid_result("Invalid platform query result"))
}
