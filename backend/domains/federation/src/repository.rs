use serde_json::Value;
use toasty::{
    Error, Transaction,
    sql::{self, Query},
    stmt,
};

pub(super) async fn claim_delivery(tx: &mut Transaction<'_>) -> Result<Option<Value>, Error> {
    // Keep the recipient head independent of d.sequence so PostgreSQL can
    // reuse the same indexed lookup across a recipient's waiting deliveries.
    json_row(
        tx,
        sql::query(
            "UPDATE apub_deliveries SET lease_until=now()+interval '60 seconds', attempts=attempts+1
             WHERE id=(
                 SELECT d.id FROM apub_deliveries d
                 LEFT JOIN LATERAL (
                     SELECT h.sequence FROM apub_deliveries h
                     WHERE h.delivered_at IS NULL AND NOT h.failed
                       AND (h.user_id, h.actor_id, h.sequence)
                           >= (d.user_id, d.actor_id, '-9223372036854775808'::bigint)
                       AND (h.user_id, h.actor_id, h.sequence)
                           <= (d.user_id, d.actor_id, '9223372036854775807'::bigint)
                     ORDER BY h.user_id, h.actor_id, h.sequence LIMIT 1
                 ) head ON true
                 WHERE d.delivered_at IS NULL AND NOT d.failed AND d.next_attempt_at<=now()
                   AND (d.lease_until IS NULL OR d.lease_until<now())
                   AND COALESCE(head.sequence=d.sequence, false)
                 ORDER BY d.sequence LIMIT 1 FOR UPDATE OF d SKIP LOCKED
             ) RETURNING row_to_json(apub_deliveries)::text",
        ),
    )
    .await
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
