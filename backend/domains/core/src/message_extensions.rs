pub use repository::{
    lock_live_link_source, set_attachments, set_components, set_metadata, set_unfurls,
};

mod repository {
    pub async fn set_metadata(
        tx: &mut toasty::Transaction<'_>,
        message_id: &str,
        metadata: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "UPDATE messages SET metadata=NULLIF($2,''),updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING json_build_object('id',id,'metadata',metadata::jsonb)::text", &[message_id, metadata]).await
    }
    pub async fn set_attachments(
        tx: &mut toasty::Transaction<'_>,
        message_id: &str,
        attachments: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement(
            "UPDATE messages SET app_attachments=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$1",
        )
        .bind(message_id)
        .bind(attachments)
        .exec(tx)
        .await?;
        Ok(())
    }
    pub async fn set_components(
        tx: &mut toasty::Transaction<'_>,
        message_id: &str,
        components: &str,
        app_id: &str,
        fallback: &str,
        regenerate: &str,
        legacy_blocks: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("UPDATE messages SET components=$2,app_blocks=NULLIF($6,''),app_origin_id=$3,content=CASE WHEN $5='1' THEN $4 ELSE content END,updated_at=CURRENT_TIMESTAMP WHERE id=$1").bind(message_id).bind(components).bind(app_id).bind(fallback).bind(regenerate).bind(legacy_blocks).exec(tx).await?;
        Ok(())
    }
    /// Serialize app previews with each other and with message edits.
    pub async fn lock_live_link_source(
        tx: &mut toasty::Transaction<'_>,
        message_id: &str,
    ) -> Result<Option<String>, crate::resource_rows::Error> {
        let source = crate::resource_rows::fetch(
            tx,
            "SELECT to_json(content)::text FROM messages
             WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE",
            &[message_id],
        )
        .await?;
        match source {
            Some(serde_json::Value::String(content)) => Ok(Some(content)),
            None => Ok(None),
            Some(_) => Err(crate::resource_rows::Error::InvalidRow),
        }
    }

    pub async fn set_unfurls(
        tx: &mut toasty::Transaction<'_>,
        message_id: &str,
        unfurls: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement(
            "UPDATE messages SET app_unfurls=$2,updated_at=CURRENT_TIMESTAMP WHERE id=$1",
        )
        .bind(message_id)
        .bind(unfurls)
        .exec(tx)
        .await?;
        Ok(())
    }
}
