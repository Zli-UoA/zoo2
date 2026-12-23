pub use repository::{clear_history, set_open, update_posting_details};

mod repository {
    pub async fn update_posting_details(
        tx: &mut toasty::Transaction<'_>,
        channel_id: &str,
        patch: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE channels SET topic=COALESCE($2::jsonb->>'topic',topic),description=COALESCE($2::jsonb->>'purpose',description),posting_policy=COALESCE($2::jsonb->>'posting_policy',posting_policy),updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING json_build_object('id',id,'topic',topic,'purpose',description,'posting_policy',posting_policy)::text", &[channel_id, patch]).await
    }

    pub async fn set_open(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        channel_id: &str,
        is_open: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "INSERT INTO conversation_views VALUES($1,$2,$3::boolean) ON CONFLICT(user_id,channel_id) DO UPDATE SET is_open=EXCLUDED.is_open RETURNING json_build_object('channel_id',channel_id,'open',is_open)::text", &[user_id, channel_id, is_open]).await
    }

    pub async fn clear_history(
        tx: &mut toasty::Transaction<'_>,
        channel_id: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "WITH changed AS(UPDATE messages SET deleted_at=CURRENT_TIMESTAMP WHERE channel_id=$1 AND deleted_at IS NULL RETURNING id) SELECT json_build_object('deleted',count(*))::text FROM changed", &[channel_id]).await
    }
}
