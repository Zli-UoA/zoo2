pub async fn insert_channel_notifications(
    tx: &mut toasty::Transaction<'_>,
    rows: &[serde_json::Value],
) -> Result<u64, toasty::Error> {
    toasty::sql::statement(include_str!("insert_channel_notifications.sql"))
        .bind(serde_json::json!(rows).to_string())
        .exec(tx)
        .await
}
