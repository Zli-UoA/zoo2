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

/// Record notifications only for channels still live in the INSERT snapshot.
/// Only newly inserted IDs should generate push jobs in the caller's transaction.
pub async fn record_missed_calls(
    tx: &mut Transaction<'_>,
    calls: &[MissedCall<'_>],
) -> Result<HashSet<String>> {
    if calls.is_empty() {
        return Ok(HashSet::new());
    }
    // Each expiry candidate probes one channel by primary key. Keep this
    // correlated lookup even when the planner uses a generic batch plan.
    let rows = toasty::sql::query(
        "INSERT INTO notification_events (id, user_id, actor_id, channel_id, notification_type, source)
         SELECT item.id, item.user_id, item.actor_id, item.channel_id, 'missed_call', 'channel'
         FROM jsonb_to_recordset($1::jsonb) AS item(id text, user_id text, actor_id text, channel_id text)
         CROSS JOIN LATERAL (
             SELECT 1 FROM channels ch
             WHERE ch.id = item.channel_id AND ch.deleted_at IS NULL
             LIMIT 1
         ) AS active_channel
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
