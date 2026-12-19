//! Raster images shared by Home drafts, timelines and ActivityPub attachments.
use crate::{
    apps::{one, query},
    auth::AuthUser,
    error::AppError,
    state::AppState,
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/home/images",
            post(upload).layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
        )
        .route("/api/home/images/{id}", get(image).delete(discard))
}
pub use citadel_media::home_images::MAX_IMAGE_BYTES;
use citadel_media::home_images::{self, HomeImageStorage, HomeImageUpload, UploadedHomeImage};

fn storage(state: &AppState) -> HomeImageStorage<'_> {
    HomeImageStorage {
        db: &state.db,
        client: &state.s3_client,
        bucket: &state.config.s3.bucket,
        max_file_size: state.config.s3.max_file_size,
        public_endpoint: state.config.s3.public_endpoint.as_deref(),
        legacy_writes_drained: state.config.s3.home_image_legacy_writes_drained,
    }
}

async fn upload(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<HomeImageUpload>,
) -> Result<Json<UploadedHomeImage>, AppError> {
    Ok(Json(
        home_images::upload(&storage(&state), &user.id, body).await?,
    ))
}

/// Older channel posts already have images in the shared attachment table.
pub(crate) async fn decorate(
    tx: &mut toasty::Transaction<'_>,
    posts: &mut [Value],
) -> Result<(), AppError> {
    fn collect_channels(post: &Value, ids: &mut std::collections::HashSet<String>) {
        if let Some(id) = post["channel_id"].as_str() {
            ids.insert(id.to_owned());
        }
        if post["parent"].is_object() {
            collect_channels(&post["parent"], ids);
        }
    }
    let mut channels = std::collections::HashSet::new();
    for post in posts.iter() {
        collect_channels(post, &mut channels);
    }
    let nsfw = if channels.is_empty() {
        vec![]
    } else {
        query(
            tx,
            "SELECT json_build_object('id',c.id)::text
             FROM jsonb_array_elements_text($1::jsonb) ids(id)
             CROSS JOIN LATERAL (
               SELECT id FROM channels WHERE id=ids.id AND is_nsfw OFFSET 0
             ) c",
            &[&json!(channels).to_string()],
        )
        .await?
    };
    let nsfw = nsfw
        .iter()
        .filter_map(|row| row["id"].as_str())
        .collect::<std::collections::HashSet<_>>();
    fn protect(post: &mut Value, nsfw: &std::collections::HashSet<&str>) {
        if post["channel_id"]
            .as_str()
            .is_some_and(|id| nsfw.contains(id))
        {
            post["sensitive"] = json!(true);
            for key in ["media", "attachments"] {
                if let Some(images) = post[key].as_array_mut() {
                    for image in images {
                        image["is_sensitive"] = json!(true);
                    }
                }
            }
        }
        if !post["parent"].is_null() {
            protect(&mut post["parent"], nsfw);
        }
    }
    for post in posts.iter_mut() {
        protect(post, &nsfw);
    }
    let ids = posts
        .iter()
        .filter(|post| {
            post["remote"] != true
                && !post["media"]
                    .as_array()
                    .is_some_and(|items| !items.is_empty())
        })
        .filter_map(|post| post["id"].as_str())
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return Ok(());
    }
    let rows = query(tx, "SELECT json_build_object('id',p.id,'media',(SELECT COALESCE(jsonb_agg(jsonb_build_object('url','/api/home/images/' || a.id,'name',a.file_name,'media_type',a.content_type,'width',a.width,'height',a.height,'blurhash',a.blurhash,'is_sensitive',a.is_sensitive OR c.is_nsfw) ORDER BY a.created_at,a.id),'[]'::jsonb) FROM (SELECT a.id,a.file_name,a.content_type,a.created_at,a.width,a.height,a.blurhash,a.is_sensitive FROM attachments a WHERE a.message_id=p.id AND a.content_type IN ('image/png','image/jpeg','image/gif','image/webp') ORDER BY a.created_at,a.id LIMIT 10) a))::text FROM home_posts p JOIN channels c ON c.id=p.channel_id WHERE p.id IN (SELECT jsonb_array_elements_text($1::jsonb)) AND p.deleted_at IS NULL AND NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL", &[&json!(ids).to_string()]).await?;
    let media = rows
        .into_iter()
        .filter_map(|row| Some((row["id"].as_str()?.to_owned(), row["media"].clone())))
        .collect::<std::collections::HashMap<_, _>>();
    for post in posts {
        if let Some(images) = post["id"].as_str().and_then(|id| media.get(id)) {
            post["media"] = images.clone();
        }
    }
    Ok(())
}
#[derive(Deserialize)]
struct ImageVariant {
    #[serde(default)]
    thumbnail: bool,
}

// Unguessable URLs are bearer capabilities, as required for remote image consumers.
async fn image(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(variant): Query<ImageVariant>,
) -> Response {
    match image_redirect(state, id, variant).await {
        Ok(redirect) => redirect.into_response(),
        Err(error) => ([(header::CACHE_CONTROL, "no-store")], error).into_response(),
    }
}

async fn image_redirect(
    state: AppState,
    id: String,
    variant: ImageVariant,
) -> Result<impl IntoResponse, AppError> {
    uuid::Uuid::parse_str(&id).map_err(|_| AppError::NotFound("Image".into()))?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let item = one(&mut tx, "SELECT item::text FROM (SELECT json_build_object('name',name,'media_type',content_type,'storage_key','home-images/' || id,'thumbnail_ready',CASE WHEN NOT home_image_can_have_thumbnail(h.content_type,h.width,h.height) THEN false ELSE h.thumbnail_ready END,'thumbnail_check_at',h.thumbnail_check_at,'thumbnail_probe_allowed',h.thumbnail_bytes=0 OR h.thumbnail_check_at<=now()) AS item FROM home_images h WHERE id=$1 AND EXISTS(SELECT 1 FROM home_posts p LEFT JOIN channels c ON c.id=p.channel_id WHERE p.deleted_at IS NULL AND (p.channel_id IS NULL OR NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL) AND p.media @> jsonb_build_array(jsonb_build_object('url','/api/home/images/' || h.id))) UNION ALL SELECT json_build_object('name',a.file_name,'media_type',a.content_type,'storage_key',a.storage_key,'thumbnail_ready',CASE WHEN NOT home_image_can_have_thumbnail(h.content_type,h.width,h.height) THEN false ELSE h.thumbnail_ready END,'thumbnail_check_at',h.thumbnail_check_at,'thumbnail_probe_allowed',h.thumbnail_bytes=0 OR h.thumbnail_check_at<=now()) FROM attachments a LEFT JOIN home_images h ON h.id=substring(a.storage_key from 13) AND a.storage_key LIKE 'home-images/%' JOIN home_posts p ON p.id=a.message_id JOIN channels c ON c.id=p.channel_id WHERE a.id=$1 AND p.deleted_at IS NULL AND NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL AND a.content_type IN ('image/png','image/jpeg','image/gif','image/webp')) images LIMIT 1", &[&id]).await?;
    drop(tx);
    let item = serde_json::from_value(item).map_err(|error| AppError::Internal(error.into()))?;
    let url = home_images::presign_image(&storage(&state), item, variant.thumbnail).await?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-cache")],
        axum::response::Redirect::temporary(&url),
    ))
}
async fn discard(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<axum::http::StatusCode, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    one(
        &mut tx,
        "SELECT '{}'::text FROM home_images WHERE id=$1 AND uploader_id=$2 FOR UPDATE",
        &[&id, &user.id],
    )
    .await?;
    home_images::discard(&mut tx, &id).await?;
    tx.commit().await?;
    Ok(axum::http::StatusCode::NO_CONTENT)
}

pub async fn collect_garbage(state: &AppState) -> Result<(), AppError> {
    Ok(home_images::collect_garbage(&storage(state)).await?)
}
pub async fn worker(state: AppState) {
    let mut timer = tokio::time::interval(std::time::Duration::from_secs(60));
    loop {
        timer.tick().await;
        if let Err(error) = collect_garbage(&state).await {
            tracing::warn!(%error,"Home image cleanup failed; queued objects will be retried");
        }
        if let Err(error) = home_images::reconcile_home_thumbnails(&storage(&state)).await {
            tracing::warn!(%error, "Home image thumbnail reconciliation failed");
        }
    }
}
