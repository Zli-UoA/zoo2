pub use repository::{open, update};

mod repository {
    #[allow(clippy::too_many_arguments)]
    pub async fn open(
        tx: &mut toasty::Transaction<'_>,
        session_id: &str,
        installation_id: &str,
        user_id: &str,
        actor_id: &str,
        channel_id: &str,
        parent_id: &str,
        title: &str,
        context: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "INSERT INTO assistant_sessions(id,installation_id,user_id,actor_id,channel_id,parent_id,title,context) VALUES($1,$2,$3,$4,$5,NULLIF($6,''),$7,$8) RETURNING row_to_json(assistant_sessions)::text", &[session_id, installation_id, user_id, actor_id, channel_id, parent_id, title, context]).await
    }

    pub async fn update(
        tx: &mut toasty::Transaction<'_>,
        session_id: &str,
        patch: &str,
        actor_id: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE assistant_sessions SET title=COALESCE($2::jsonb->>'title',title),context=CASE WHEN $2::jsonb->'context'<>'null'::jsonb THEN ($2::jsonb->'context')::text ELSE context END,state=COALESCE($2::jsonb->>'state',state),actor_id=$3 WHERE id=$1 RETURNING row_to_json(assistant_sessions)::text", &[session_id, patch, actor_id]).await
    }
}
