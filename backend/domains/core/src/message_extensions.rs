pub use repository::{set_attachments, set_components, set_metadata, set_unfurls};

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
