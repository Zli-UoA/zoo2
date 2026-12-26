use crate::{error::AppError, state::AppState};
use serde_json::Value;

pub(super) async fn emoji_image(
    s: &AppState,
    id: String,
    request: axum::extract::Request,
) -> Result<axum::response::Response, AppError> {
    use crate::{activitypub::emoji_cache, outbound_http::client_ip};
    use citadel_media::workspace_emoji::images;
    if let Some(origin) = crate::emoji_service::service_url()?
        && crate::emoji_service::uses_shared_catalog(s, &origin).await?
    {
        let id = uuid::Uuid::parse_str(&id)
            .map_err(|_| AppError::NotFound("Emoji image not found".into()))?;
        let url = origin
            .join(&images::image_path(id))
            .map_err(|error| AppError::Internal(error.into()))?;
        return Ok(axum::response::Redirect::temporary(url.as_str()).into_response());
    }
    use axum::response::IntoResponse;
    let id = uuid::Uuid::parse_str(&id)
        .map_err(|_| AppError::NotFound("Emoji image not found".into()))?;
    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|v| v.0.ip());
    let peer = client_ip::resolve(
        peer,
        request.headers(),
        matches!(
            std::env::var("ACTIVITYPUB_CLOUDFLARE_TUNNEL").as_deref(),
            Ok("true" | "1")
        ),
    )?;
    let image = emoji_cache::get(&format!("local:{id}"), peer, || async {
        let image = images::download(&s.s3_client, &s.config.s3.bucket, id)
            .await
            .map_err(AppError::from)
            .map_err(crate::activitypub::domain_error)?;
        Ok(emoji_cache::Image {
            mime: image.mime,
            bytes: image.bytes,
            blurhash: None,
            resolved_url: None,
        })
    })
    .await?;
    Ok((
        [
            ("content-type", image.mime.as_str()),
            ("x-content-type-options", "nosniff"),
        ],
        image.bytes,
    )
        .into_response())
}

pub(crate) async fn resolve_workspace_emoji(
    tx: &mut toasty::Transaction<'_>,
    name: &str,
) -> Result<Option<Value>, AppError> {
    Ok(citadel_media::workspace_emoji::resolve_displayed(tx, name).await?)
}
