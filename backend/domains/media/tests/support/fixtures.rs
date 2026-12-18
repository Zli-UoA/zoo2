use toasty::{Executor, Result};

pub(crate) async fn federation_render_attachment(db: &mut dyn Executor) -> Result<()> {
    toasty::sql::statement(
        "INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key)
         VALUES('photo','image','fed-test','fed-test','photo.png',1,'image/png','unused')",
    )
    .exec(db)
    .await?;
    Ok(())
}
