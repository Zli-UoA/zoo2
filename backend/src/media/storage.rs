//! Backend configuration and error adapters for Media storage.
use crate::config::S3Config;

pub use citadel_media::storage::{
    ensure_bucket_exists, format_content_disposition, is_inline_allowed_mime,
};

pub fn create_s3_client(config: &S3Config) -> aws_sdk_s3::Client {
    citadel_media::storage::create_s3_client(citadel_media::storage::client::ClientConfig {
        endpoint: &config.endpoint,
        region: &config.region,
        access_key_id: &config.access_key_id,
        secret_access_key: &config.secret_access_key,
        force_path_style: config.force_path_style,
    })
}

pub mod image_dimensions {
    use crate::{error::AppError, state::AppState};

    pub use citadel_media::storage::image_dimensions::dimensions;

    pub fn emoji_image_id(url: &str) -> Option<String> {
        let origin = crate::activitypub::base_url().ok();
        citadel_media::storage::image_dimensions::emoji_image_id(url, origin.as_deref())
    }

    pub async fn backfill_emojis(state: &AppState) -> Result<(), AppError> {
        let origin = crate::activitypub::base_url().ok();
        Ok(citadel_media::storage::image_dimensions::backfill_emojis(
            &state.db,
            &state.s3_client,
            &state.config.s3.bucket,
            origin.as_deref(),
        )
        .await?)
    }
}
