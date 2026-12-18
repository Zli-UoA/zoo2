use toasty::{Result, Transaction};

/// Retire a notification-only bot after its final webhook has been detached.
/// Probe the first index entry at or after the bot ID so a generic plan can
/// stop after one row even when most webhooks belong to a different bot.
pub async fn disable_notification_app_without_webhooks(
    tx: &mut Transaction<'_>,
    bot_user_id: &str,
) -> Result<()> {
    toasty::sql::statement(
        "UPDATE apps SET status='disabled'
         WHERE bot_user_id=$1 AND manifest::jsonb->>'notification_only'='true'
           AND $1 IS DISTINCT FROM (
               SELECT user_id FROM channel_webhooks WHERE user_id >= $1 ORDER BY user_id LIMIT 1
           )",
    )
    .bind(bot_user_id)
    .exec(tx)
    .await?;
    Ok(())
}
