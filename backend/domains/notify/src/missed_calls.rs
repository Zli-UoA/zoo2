use std::collections::HashSet;

use serde::Serialize;
use toasty::{Result, Transaction, stmt::Value};

#[derive(Serialize)]
pub struct MissedCall<'a> {
    pub id: &'a str,
    pub user_id: &'a str,
    pub actor_id: &'a str,
    pub channel_id: &'a str,
}

/// Record the active-channel portion of a locked expiry batch. Only newly
/// inserted IDs should generate push jobs in the caller's transaction.
pub async fn record_missed_calls(
    tx: &mut Transaction<'_>,
    calls: &[MissedCall<'_>],
) -> Result<HashSet<String>> {
    if calls.is_empty() {
        return Ok(HashSet::new());
    }
    let rows = toasty::sql::query(
        "INSERT INTO notification_events (id, user_id, actor_id, channel_id, notification_type, source)
         SELECT id, user_id, actor_id, channel_id, 'missed_call', 'channel'
         FROM jsonb_to_recordset($1::jsonb) AS item(id text, user_id text, actor_id text, channel_id text)
         ON CONFLICT (id) DO NOTHING RETURNING id",
    )
    .bind(serde_json::json!(calls).to_string())
    .exec(tx)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            if let Value::Record(record) = row
                && let Some(Value::String(id)) = record.fields.into_iter().next()
            {
                Some(id)
            } else {
                None
            }
        })
        .collect())
}
