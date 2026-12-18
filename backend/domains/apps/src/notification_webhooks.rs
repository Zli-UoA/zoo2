use toasty::{Result, Transaction};

/// Retire a notification-only bot after its final webhook has been detached.
pub async fn disable_notification_app_without_webhooks(
    tx: &mut Transaction<'_>,
    bot_user_id: &str,
) -> Result<()> {
    toasty::sql::statement(
        "UPDATE apps SET status='disabled'
         WHERE bot_user_id=$1 AND manifest::jsonb->>'notification_only'='true'
           AND NOT EXISTS(SELECT 1 FROM channel_webhooks WHERE user_id=$1)",
    )
    .bind(bot_user_id)
    .exec(tx)
    .await?;
    Ok(())
}
