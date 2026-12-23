pub use repository::{complete, fire_due, remove, schedule};

mod repository {
    pub async fn schedule(
        tx: &mut toasty::Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
        channel_id: &str,
        content: &str,
        due_at: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "INSERT INTO user_reminders(id,user_id,channel_id,content,due_at) VALUES($1,$2,NULLIF($3,''),$4,$5::timestamptz) RETURNING row_to_json(user_reminders)::text", &[reminder_id, user_id, channel_id, content, due_at]).await
    }

    pub async fn complete(
        tx: &mut toasty::Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE user_reminders SET completed_at=now() WHERE id=$1 AND user_id=$2 RETURNING row_to_json(user_reminders)::text", &[reminder_id, user_id]).await
    }

    pub async fn remove(
        tx: &mut toasty::Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("DELETE FROM user_reminders WHERE id=$1 AND user_id=$2")
            .bind(reminder_id)
            .bind(user_id)
            .exec(tx)
            .await?;
        Ok(())
    }
    pub async fn fire_due(tx: &mut toasty::Transaction<'_>) -> Result<(), toasty::Error> {
        toasty::sql::statement("UPDATE user_reminders SET fired_at=now() WHERE id IN(SELECT id FROM user_reminders WHERE due_at<=now() AND fired_at IS NULL AND completed_at IS NULL LIMIT 1000 FOR UPDATE SKIP LOCKED)").exec(tx).await?;
        Ok(())
    }
}
