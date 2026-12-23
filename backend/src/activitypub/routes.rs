use super::*;
use crate::auth::AuthUser;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use citadel_federation::activitypub::documents::{self, FollowRequest, Page, Resource, Search};
fn response(value: Value) -> Response {
    ([(header::CONTENT_TYPE, CONTENT_TYPE)], Json(value)).into_response()
}

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(handlers::interactions::router())
        .merge(handlers::profile::router())
        .merge(handlers::emoji::router())
        .merge(handlers::channel_reactions::router())
        .merge(handlers::reposts::router())
        .route("/.well-known/webfinger", get(webfinger))
        .route("/api/activitypub/users/{id}", get(actor))
        .route(
            "/api/activitypub/users/{id}/profile",
            get(handlers::public_profile::read),
        )
        .route("/api/activitypub/users/{id}/outbox", get(outbox))
        .route("/api/activitypub/users/{id}/followers", get(followers))
        .route("/api/activitypub/users/{id}/following", get(following))
        .route(
            "/api/activitypub/users/{id}/inbox",
            post(handlers::receive).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route("/api/activitypub/notes/{id}", get(note))
        .route("/api/activitypub/notes/{id}/likes", get(likes))
        .route(
            "/api/activitypub/follows",
            get(follows).post(follow).delete(unfollow),
        )
        .route("/api/activitypub/status", get(status))
        .route(
            "/api/activitypub/instance-colors",
            get(handlers::instance_colors::read),
        )
        .route("/api/activitypub/search", get(search))
}

async fn actor(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(page): Query<Page>,
) -> Result<Response, AppError> {
    let base = base_url()?;
    let mut user = actors::local_user(&context(&state), &id).await?;
    if public_profile::prefers_html(&headers) {
        let mut url = public_profile::page_url(&base, &id);
        if let Some(before) = page.before.as_deref() {
            url.push_str(&format!(
                "?before={}",
                percent_encoding::utf8_percent_encode(before, percent_encoding::NON_ALPHANUMERIC)
            ));
        }
        return Ok((
            [
                (header::VARY, "Accept"),
                (header::CACHE_CONTROL, "no-cache"),
            ],
            Redirect::temporary(&url),
        )
            .into_response());
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    actors::add_name_emojis(&mut tx, &mut user, false).await?;
    drop(tx);
    let key = documents::actor_key(&context(&state), &id).await?;
    let actor = actor_id(&id)?;
    let mut result = response(actors::actor_value(&user, &key, &actor));
    result
        .headers_mut()
        .insert(header::VARY, axum::http::HeaderValue::from_static("Accept"));
    Ok(result)
}
async fn webfinger(
    State(state): State<AppState>,
    Query(q): Query<Resource>,
) -> Result<Response, AppError> {
    Ok((
        [(header::CONTENT_TYPE, "application/jrd+json")],
        Json(documents::webfinger(context(&state), q).await?),
    )
        .into_response())
}
async fn note(State(state): State<AppState>, Path(id): Path<String>) -> Result<Response, AppError> {
    Ok(match documents::note(context(&state), id).await? {
        documents::NoteDocument::Note(value) => response(value),
        documents::NoteDocument::Tombstone(value) => {
            (StatusCode::GONE, response(value)).into_response()
        }
    })
}
async fn outbox(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(page): Query<Page>,
) -> Result<Response, AppError> {
    Ok(response(
        documents::outbox(context(&state), id, page).await?,
    ))
}
async fn followers(
    State(s): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    Ok(response(
        documents::collection(&context(&s), &id, "incoming", "followers").await?,
    ))
}
async fn following(
    State(s): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    Ok(response(
        documents::collection(&context(&s), &id, "outgoing", "following").await?,
    ))
}

async fn follows(State(state): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    Ok(Json(documents::follows(context(&state), &user.id).await?))
}

async fn follow(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<FollowRequest>,
) -> Result<Json<Value>, AppError> {
    Ok(Json(
        documents::follow(context(&state), &user.id, body).await?,
    ))
}
async fn unfollow(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<FollowRequest>,
) -> Result<StatusCode, AppError> {
    documents::unfollow(context(&state), &user.id, body).await?;
    Ok(StatusCode::NO_CONTENT)
}
async fn status(State(state): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    Ok(Json(documents::status(context(&state), &user.id).await?))
}

async fn search(
    State(state): State<AppState>,
    user: AuthUser,
    Query(input): Query<Search>,
) -> Result<Json<Vec<Value>>, AppError> {
    Ok(Json(
        documents::search(context(&state), &user.id, input).await?,
    ))
}

async fn likes(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    Ok(response(documents::likes(context(&state), id).await?))
}
