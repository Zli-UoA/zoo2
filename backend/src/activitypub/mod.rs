//! HTTP and deployment adapters for the Federation domain.
mod adapter;
pub mod bridge;
mod handlers;
mod routes;

#[cfg(test)]
use crate::apps::{one, query};
use crate::{error::AppError, state::AppState};
pub(crate) use adapter::domain_error;
use adapter::{WORKER, context, worker_context};
pub use citadel_federation::activitypub::{
    CONTENT_TYPE, CONTEXT, PUBLIC, REMOTE_PUBLIC_AUDIENCE, actor_id, base_url,
    remember_display_emojis,
};
use citadel_federation::activitypub::{actors, instance_colors, public_profile, transport};
pub(crate) use citadel_federation::activitypub::{
    channel_reactions, emoji, emoji_cache, interactions, outbox, quotes, remote_counts,
};
pub use routes::router;
use serde_json::{Value, json};
use std::future::Future;
use std::time::Duration;

fn internal(error: impl Into<anyhow::Error>) -> AppError {
    AppError::Internal(error.into())
}

#[cfg(test)]
fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str, AppError> {
    value[key]
        .as_str()
        .ok_or_else(|| AppError::BadRequest(format!("Missing or invalid {key}")))
}

pub fn note_value(post: &Value) -> Result<Value, AppError> {
    Ok(citadel_federation::activitypub::note_value(&WORKER, post)?)
}

pub(crate) async fn keys(state: &AppState, user: &str) -> Result<Value, AppError> {
    Ok(citadel_federation::activitypub::keys(&context(state), user).await?)
}

pub async fn worker(db: toasty::Db) {
    citadel_federation::activitypub::worker(worker_context(&db)).await;
}

pub async fn worker_until(db: toasty::Db, stop: tokio::sync::watch::Receiver<bool>) {
    citadel_federation::activitypub::worker_until(worker_context(&db), stop).await;
}

pub async fn queue_next_actor_update(state: &AppState) -> Result<bool, AppError> {
    Ok(citadel_federation::activitypub::queue_next_actor_update(&context(state)).await?)
}

pub async fn deliver_next(state: &AppState) -> Result<bool, AppError> {
    Ok(citadel_federation::activitypub::deliver_next(&context(state)).await?)
}

#[cfg(test)]
mod tests;

pub(crate) async fn target(
    state: &AppState,
    user: &crate::auth::AuthUser,
    id: &str,
) -> Result<Value, AppError> {
    Ok(interactions::target(&context(state), &user.clone().into(), id).await?)
}
pub(crate) async fn decorate_quotes(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    rows: &mut [Value],
) -> Result<(), AppError> {
    Ok(quotes::decorate(&WORKER, tx, user, rows).await?)
}
pub(crate) async fn decorate_channel_reactions(
    tx: &mut toasty::Transaction<'_>,
    rows: &mut [Value],
) -> Result<(), AppError> {
    Ok(channel_reactions::decorate(&WORKER, tx, rows).await?)
}
pub(crate) fn schedule_visible_recheck(state: &AppState, user: String, rows: &[Value]) {
    outbox::schedule_visible_recheck(context(state), user, rows);
}
pub(crate) async fn decorate_remote_counts(state: &AppState, rows: &mut [Value]) {
    remote_counts::decorate(&context(state), rows).await;
}

#[cfg(test)]
use citadel_federation::activitypub::{
    delivery_activity,
    delivery_repository::{claim_delivery, complete_delivery},
    generate_key, inbox, local_keys, profile, queue, reposts, run_queue, with_workspace_emojis,
};
