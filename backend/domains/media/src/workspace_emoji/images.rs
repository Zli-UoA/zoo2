//! Storage for workspace emoji images managed by this server.
use aws_sdk_s3::{Client, operation::get_object::GetObjectOutput};
use uuid::Uuid;

use crate::{
    Error,
    storage::image_dimensions::{dimensions, emoji_image_id},
};

const IMAGE_PATH: &str = "/api/emoji-images/";

pub fn image_path(id: Uuid) -> String {
    format!("{IMAGE_PATH}{id}")
}

pub fn managed_id(url: &str) -> Option<&str> {
    let id = url.strip_prefix(IMAGE_PATH)?;
    Uuid::parse_str(id).ok()?;
    Some(id)
}

fn object_key(id: &str) -> String {
    format!("custom-emojis/{id}")
}

pub struct UploadedImage {
    id: Uuid,
    pub(super) url: String,
    pub(super) dimensions: Option<(i32, i32)>,
    pub(super) image_id: Option<String>,
}

pub async fn upload(
    client: &Client,
    bucket: &str,
    content_type: &str,
    bytes: Vec<u8>,
    origin: Option<&str>,
) -> Result<UploadedImage, Error> {
    let id = Uuid::new_v4();
    let dimensions = dimensions(&bytes);
    client
        .put_object()
        .bucket(bucket)
        .key(object_key(&id.to_string()))
        .content_type(content_type)
        .body(bytes.into())
        .send()
        .await
        .map_err(|error| {
            tracing::warn!(?error, "Emoji upload failed");
            Error::Internal(anyhow::anyhow!("Emoji upload failed"))
        })?;
    let url = image_path(id);
    let image_id = emoji_image_id(&url, origin);
    Ok(UploadedImage {
        id,
        url,
        dimensions,
        image_id,
    })
}

/// Discard a newly uploaded object when saving registry metadata fails.
pub async fn discard_upload(client: &Client, bucket: &str, image: UploadedImage) {
    let _ = client
        .delete_object()
        .bucket(bucket)
        .key(object_key(&image.id.to_string()))
        .send()
        .await;
}

pub(crate) async fn read_object(
    client: &Client,
    bucket: &str,
    id: &str,
) -> Result<GetObjectOutput, Error> {
    client
        .get_object()
        .bucket(bucket)
        .key(object_key(id))
        .send()
        .await
        .map_err(|_| Error::NotFound("Emoji image not found".into()))
}

pub struct DownloadedImage {
    pub mime: String,
    pub bytes: Vec<u8>,
}

pub async fn download(client: &Client, bucket: &str, id: Uuid) -> Result<DownloadedImage, Error> {
    let object = read_object(client, bucket, &id.to_string()).await?;
    let mime = object
        .content_type()
        .unwrap_or("application/octet-stream")
        .to_owned();
    let bytes = object
        .body
        .collect()
        .await
        .map_err(|_| Error::Internal(anyhow::anyhow!("Emoji image read failed")))?
        .into_bytes()
        .to_vec();
    Ok(DownloadedImage { mime, bytes })
}
