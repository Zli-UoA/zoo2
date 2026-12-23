pub async fn insert_channel_notifications(
    tx: &mut toasty::Transaction<'_>,
    rows: &[serde_json::Value],
) -> Result<u64, toasty::Error> {
    toasty::sql::statement(
            "INSERT INTO channel_notifications(id,user_id,actor_id,channel_id,message_id,notification_type,is_read,created_at) \
             SELECT e->>'id', e->>'user_id', e->>'actor_id', e->>'channel_id', e->>'message_id', \
                    e->>'notification_type', (e->>'is_read')::boolean, (e->>'created_at')::timestamp \
             FROM jsonb_array_elements($1::jsonb) AS e",
        )
        .bind(serde_json::json!(rows).to_string())
        .exec(tx)
        .await
}
