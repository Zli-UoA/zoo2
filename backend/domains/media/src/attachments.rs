use toasty::{Result, Transaction};

pub struct MessageAttachment<'a> {
    pub id: &'a str,
    pub message_id: &'a str,
    pub uploader_id: &'a str,
    pub channel_id: &'a str,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub blurhash: Option<&'a str>,
    pub sensitive: bool,
}

/// Claim an unexpired upload by this uploader in this channel. The caller holds
/// the channel lock and rolls back the message if any requested claim fails.
pub async fn attach_verified_upload(
    tx: &mut Transaction<'_>,
    attachment: MessageAttachment<'_>,
) -> Result<bool> {
    let rows = toasty::sql::query(
        "UPDATE attachments
         SET message_id = $1, width = NULLIF($5,'')::integer, height = NULLIF($6,'')::integer,
             blurhash = NULLIF($7,''),
             is_sensitive = is_sensitive OR $8::boolean OR (SELECT is_nsfw FROM channels WHERE id=$4)
         WHERE id = $2 AND uploader_id = $3 AND channel_id = $4
           AND message_id IS NULL
           AND created_at > (now() AT TIME ZONE 'UTC') - INTERVAL '23 hours'
         RETURNING id",
    )
    .bind(attachment.message_id)
    .bind(attachment.id)
    .bind(attachment.uploader_id)
    .bind(attachment.channel_id)
    .bind(attachment.width.map(|v| v.to_string()).unwrap_or_default())
    .bind(attachment.height.map(|v| v.to_string()).unwrap_or_default())
    .bind(attachment.blurhash.unwrap_or_default())
    .bind(attachment.sensitive.to_string())
    .exec(tx)
    .await?;
    Ok(rows.len() == 1)
}

/// Copy the selected uploads in their original order after the Home projection
/// creates the channel message. Foreign uploads are ignored by the owner check.
pub async fn attach_home_images(
    tx: &mut Transaction<'_>,
    message_id: &str,
    uploader_id: &str,
    channel_id: &str,
    image_ids: &[String],
    sensitive: bool,
    sensitive_ids: &[String],
) -> Result<()> {
    toasty::sql::statement(
        "INSERT INTO attachments(
             id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key,
             created_at,width,height,blurhash,is_sensitive
         )
         SELECT gen_random_uuid()::text,$1,$2,$3,h.name,h.file_size,h.content_type,'home-images/' || h.id,
                date_trunc('milliseconds',statement_timestamp()) + (selected.ordinality-1)*interval '1 millisecond',
                h.width,h.height,h.blurhash,
                ($5::boolean OR selected.id IN (SELECT jsonb_array_elements_text($6::jsonb)))
         FROM jsonb_array_elements_text($4::jsonb) WITH ORDINALITY AS selected(id,ordinality)
         JOIN home_images h ON h.id=selected.id
         WHERE h.uploader_id=$2 ORDER BY selected.ordinality",
    )
    .bind(message_id)
    .bind(uploader_id)
    .bind(channel_id)
    .bind(serde_json::json!(image_ids).to_string())
    .bind(sensitive.to_string())
    .bind(serde_json::json!(sensitive_ids).to_string())
    .exec(tx)
    .await?;
    Ok(())
}

/// Called during E2EE conversion with the channel row exclusively locked.
/// Returned object keys are safe to enqueue for removal only after commit.
///
/// An inclusive single-key range keeps the channel index preferable to a
/// scan of all unattached rows under a generic plan with skewed channel sizes.
pub async fn delete_unattached_channel_uploads(
    tx: &mut Transaction<'_>,
    channel_id: &str,
) -> Result<Vec<String>> {
    let rows = toasty::sql::query(include_str!("delete_unattached_channel_uploads.sql"))
        .bind(channel_id)
        .exec(tx)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            if let toasty::stmt::Value::Record(record) = row
                && let Some(toasty::stmt::Value::String(key)) = record.fields.into_iter().next()
            {
                Some(key)
            } else {
                None
            }
        })
        .collect())
}

/// Mark all attachments in the channel using the same bounded channel range.
pub async fn mark_channel_attachments_sensitive(
    tx: &mut Transaction<'_>,
    channel_id: &str,
) -> Result<()> {
    toasty::sql::statement(include_str!("mark_channel_attachments_sensitive.sql"))
        .bind(channel_id)
        .exec(tx)
        .await?;
    Ok(())
}

#[derive(Debug, Clone, toasty::Model, serde::Serialize, serde::Deserialize)]
#[table = "attachments"]
pub struct Attachment {
    #[key]
    pub id: String,
    pub message_id: Option<String>,
    pub uploader_id: String,
    pub channel_id: String,
    pub file_name: String,
    pub file_size: i64,
    pub content_type: String,
    pub storage_key: String,
    pub is_sensitive: bool,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub blurhash: Option<String>,
    pub created_at: jiff::civil::DateTime,
}
