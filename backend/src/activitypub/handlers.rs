use super::{adapter::context, *};
use crate::auth::AuthUser;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, Path, Query, Request, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use std::collections::HashMap;

pub(super) mod channel_reactions {
    use super::*;
    use citadel_federation::activitypub::channel_reactions as domain;

    pub fn router() -> Router<AppState> {
        Router::new().route("/api/channels/{id}/federated-reactions", get(list))
    }
    pub(in crate::activitypub) async fn list(
        State(state): State<AppState>,
        user: AuthUser,
        Path(id): Path<String>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(domain::list(context(&state), user.into(), id).await?))
    }
}

pub(super) mod emoji {
    use super::*;
    use citadel_federation::activitypub::emoji as domain;

    pub fn router() -> Router<AppState> {
        Router::new()
            .route("/api/activitypub/reaction-options", get(options))
            .route("/api/activitypub/emoji-images/{id}", get(super::image))
            .route(
                "/api/activitypub/media-images/{id}",
                get(super::media_image),
            )
    }
    pub(in crate::activitypub) async fn options(
        State(state): State<AppState>,
        user: AuthUser,
        Query(input): Query<domain::Options>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::options(context(&state), user.into(), input).await?,
        ))
    }
}

pub(super) mod interactions {
    use super::*;
    use citadel_federation::activitypub::interactions as domain;

    pub fn router() -> Router<AppState> {
        Router::new()
            .route("/api/activitypub/follows/respond", post(respond))
            .route("/api/activitypub/reactions", post(like).delete(unlike))
            .route("/api/activitypub/notifications", get(notifications))
            .route(
                "/api/activitypub/notifications/entries",
                post(notification_entries),
            )
            .route("/api/activitypub/notifications/read", post(read))
    }
    pub(in crate::activitypub) async fn respond(
        State(state): State<AppState>,
        user: AuthUser,
        Json(body): Json<domain::Decision>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::respond(context(&state), user.into(), body).await?,
        ))
    }

    pub(in crate::activitypub) async fn like(
        State(state): State<AppState>,
        user: AuthUser,
        Json(body): Json<domain::Reaction>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::like(
                super::super::adapter::reaction_context(state),
                user.into(),
                body,
            )
            .await?,
        ))
    }

    pub(in crate::activitypub) async fn unlike(
        State(state): State<AppState>,
        user: AuthUser,
        Json(body): Json<domain::Reaction>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::unlike(
                super::super::adapter::reaction_context(state),
                user.into(),
                body,
            )
            .await?,
        ))
    }

    pub(in crate::activitypub) async fn notification_entries(
        State(state): State<AppState>,
        user: AuthUser,
        Json(body): Json<domain::NotificationEntries>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::notification_entries(context(&state), user.into(), body).await?,
        ))
    }

    pub(in crate::activitypub) async fn notifications(
        State(state): State<AppState>,
        user: AuthUser,
        Query(page): Query<domain::NotificationPage>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::notifications(context(&state), user.into(), page).await?,
        ))
    }

    pub(in crate::activitypub) async fn read(
        State(state): State<AppState>,
        user: AuthUser,
        Json(body): Json<domain::Read>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::read(context(&state), user.into(), body).await?,
        ))
    }
}

pub(super) mod profile {
    use super::*;
    use citadel_federation::activitypub::profile as domain;

    pub(in crate::activitypub) fn router() -> Router<AppState> {
        Router::new()
            .route("/api/activitypub/profile", get(read).put(update))
            .route("/api/activitypub/accounts", get(account))
    }
    pub(in crate::activitypub) async fn read(
        State(state): State<AppState>,
        user: AuthUser,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(domain::read(context(&state), user.into()).await?))
    }

    pub(in crate::activitypub) async fn update(
        State(state): State<AppState>,
        user: AuthUser,
        Json(input): Json<domain::ProfileInput>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::update(context(&state), user.into(), input).await?,
        ))
    }

    pub(in crate::activitypub) async fn account(
        State(state): State<AppState>,
        user: AuthUser,
        Query(input): Query<domain::AccountQuery>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::account(context(&state), user.into(), input).await?,
        ))
    }
}

pub(super) mod reposts {
    use super::*;
    use citadel_federation::activitypub::reposts as domain;

    pub fn router() -> Router<AppState> {
        Router::new().route("/api/activitypub/reposts", post(create).delete(remove))
    }
    pub(in crate::activitypub) async fn create(
        State(state): State<AppState>,
        user: AuthUser,
        Json(body): Json<domain::Repost>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::create(context(&state), user.into(), body).await?,
        ))
    }

    pub(in crate::activitypub) async fn remove(
        State(state): State<AppState>,
        user: AuthUser,
        Json(body): Json<domain::Repost>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(
            domain::remove(context(&state), user.into(), body).await?,
        ))
    }
}

pub(super) mod public_profile {
    use super::*;
    use citadel_federation::activitypub::public_profile as domain;

    pub(in crate::activitypub) async fn read(
        State(state): State<AppState>,
        Path(id): Path<String>,
        Query(page): Query<domain::ProfileQuery>,
    ) -> Result<Json<Value>, AppError> {
        Ok(Json(domain::read(context(&state), id, page).await?))
    }
}

pub(super) mod instance_colors {
    use super::*;
    use citadel_federation::activitypub::instance_colors as domain;

    pub(in crate::activitypub) async fn read(
        State(state): State<AppState>,
        _user: AuthUser,
        Query(query): Query<domain::Hosts>,
    ) -> Json<HashMap<String, Option<String>>> {
        Json(domain::read(context(&state), query).await)
    }
}

pub(in crate::activitypub) async fn image(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Response, AppError> {
    serve_image(state, id, request, false).await
}

pub(in crate::activitypub) async fn media_image(
    State(state): State<AppState>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Response, AppError> {
    serve_image(state, id, request, true).await
}

async fn serve_image(
    state: AppState,
    id: String,
    request: Request,
    media: bool,
) -> Result<Response, AppError> {
    let peer = request
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|v| v.0.ip());
    let peer = crate::outbound_http::client_ip::resolve(
        peer,
        request.headers(),
        matches!(
            std::env::var("ACTIVITYPUB_CLOUDFLARE_TUNNEL").as_deref(),
            Ok("true" | "1")
        ),
    )?;
    let cached =
        match citadel_federation::activitypub::emoji::serve_image(context(&state), id, peer, media)
            .await
        {
            Err(citadel_federation::Error::RateLimited) => {
                return Ok((
                    StatusCode::TOO_MANY_REQUESTS,
                    [
                        (header::RETRY_AFTER, "60"),
                        (header::CACHE_CONTROL, "no-store"),
                    ],
                    Json(json!({"error":"Rate limit exceeded"})),
                )
                    .into_response());
            }
            result => result?,
        };
    Ok(([(header::CONTENT_TYPE,cached.mime.as_str()),(header::CACHE_CONTROL,"public, max-age=300"),(header::X_CONTENT_TYPE_OPTIONS,"nosniff"),(header::CONTENT_SECURITY_POLICY,"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'")],cached.bytes).into_response())
}

pub(in crate::activitypub) async fn receive(
    State(state): State<AppState>,
    Path(user): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Result<StatusCode, AppError> {
    let target = uri
        .path_and_query()
        .map(|v| v.as_str())
        .unwrap_or(uri.path());
    citadel_federation::activitypub::inbox::receive(context(&state), user, target, headers, &body)
        .await?;
    Ok(StatusCode::ACCEPTED)
}
