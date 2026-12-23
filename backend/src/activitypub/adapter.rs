use super::bridge;
use crate::{auth::AuthUser, error::AppError, outbound_http, routes, state::AppState};
use axum::extract::{Path, State};
use citadel_federation::{Error, activitypub::*};
use serde_json::Value;

pub(super) struct Adapter;
struct ChannelReactions(AppState);
pub(super) static WORKER: Adapter = Adapter;

pub(super) fn worker_context(db: &toasty::Db) -> Context {
    Context {
        db: db.clone(),
        remote_counts: Default::default(),
        ports: &WORKER,
        reactions: None,
    }
}

pub(super) fn context(state: &AppState) -> Context {
    Context {
        db: state.db.clone(),
        remote_counts: state.remote_counts.clone(),
        ports: &WORKER,
        reactions: None,
    }
}

pub(super) fn reaction_context(state: AppState) -> Context {
    let mut context = context(&state);
    context.reactions = Some(std::sync::Arc::new(ChannelReactions(state)));
    context
}

impl From<AuthUser> for Viewer {
    fn from(user: AuthUser) -> Self {
        Self {
            id: user.id,
            user_name: user.user_name,
            display_name: user.display_name,
        }
    }
}
impl From<Viewer> for AuthUser {
    fn from(user: Viewer) -> Self {
        Self {
            id: user.id,
            user_name: user.user_name,
            display_name: user.display_name,
        }
    }
}

pub(crate) fn domain_error(error: AppError) -> Error {
    match error {
        AppError::BadRequest(message) => Error::BadRequest(message),
        AppError::NotFound(message) => Error::NotFound(message),
        AppError::BadGateway(message) => Error::BadGateway(message),
        AppError::Forbidden(message) => Error::Forbidden(message),
        AppError::RateLimited => Error::RateLimited,
        AppError::ServiceUnavailable(message) => Error::ServiceUnavailable(message),
        AppError::Database(error) => Error::Database(error),
        AppError::Internal(error) => Error::Internal(error),
        error => Error::Adapter(error.into()),
    }
}

impl From<Error> for AppError {
    fn from(error: Error) -> Self {
        match error {
            Error::BadRequest(message) => Self::BadRequest(message),
            Error::NotFound(message) => Self::NotFound(message),
            Error::BadGateway(message) => Self::BadGateway(message),
            Error::Forbidden(message) => Self::Forbidden(message),
            Error::Unauthorized(message) => Self::Unauthorized(message),
            Error::RateLimited => Self::RateLimited,
            Error::ServiceUnavailable(message) => Self::ServiceUnavailable(message),
            Error::Database(error) => Self::from(error),
            Error::Internal(error) => Self::Internal(error),
            Error::UnsupportedImage(message) => Self::Coded {
                status: axum::http::StatusCode::BAD_GATEWAY,
                code: "unsupported_federated_image",
                message,
                extra: Default::default(),
            },
            Error::Adapter(error) => error.downcast::<Self>().unwrap_or_else(Self::Internal),
        }
    }
}

#[async_trait::async_trait]
impl Network for Adapter {
    async fn safe_client(&self, url: &reqwest::Url) -> Result<reqwest::Client, Error> {
        outbound_http::safe_client(url).await.map_err(domain_error)
    }
    fn bridge_enabled(&self) -> bool {
        bridge::enabled()
    }
    async fn bridge_call(&self, command: BridgeCommand) -> Result<reqwest::Response, Error> {
        bridge::call(command).await.map_err(domain_error)
    }
}

#[async_trait::async_trait]
impl Media for Adapter {
    fn is_inline_allowed_mime(&self, mime: &str) -> bool {
        crate::storage::is_inline_allowed_mime(mime)
    }
    async fn workspace_emojis(
        &self,
        tx: &mut toasty::Transaction<'_>,
    ) -> Result<Vec<Value>, Error> {
        citadel_media::workspace_emoji::list_displayed(tx)
            .await
            .map_err(AppError::from)
            .map_err(domain_error)
    }
    async fn decorate_images(
        &self,
        tx: &mut toasty::Transaction<'_>,
        posts: &mut [Value],
    ) -> Result<(), Error> {
        routes::home_images::decorate(tx, posts)
            .await
            .map_err(domain_error)
    }
    async fn image_blurhash(
        &self,
        mime: String,
        data: Vec<u8>,
        worker: bool,
    ) -> Result<(Vec<u8>, Option<String>), Error> {
        let decoders = &citadel_media::home_images::DECODERS;
        let permit = if worker {
            decoders.try_acquire().map_err(|_| Error::RateLimited)?
        } else {
            decoders.acquire().await.map_err(|_| Error::RateLimited)?
        };
        tokio::task::spawn_blocking(move || {
            // Keep the permit if the request is cancelled while decoding.
            let _permit = permit;
            let hash = citadel_media::home_images::image_blurhash(&mime, &data);
            (data, hash)
        })
        .await
        .map_err(|error| Error::Internal(error.into()))
    }
}

#[async_trait::async_trait]
impl Notifications for Adapter {
    async fn notify(
        &self,
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        actor: &str,
        activity: &str,
        kind: &str,
        post: &str,
    ) -> Result<(), Error> {
        crate::notifications::create_federated_notification(tx, user, actor, activity, kind, post)
            .await
            .map(|_| ())
            .map_err(AppError::from)
            .map_err(domain_error)
    }
    async fn mark_follow_request_read(
        &self,
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        activity: &str,
    ) -> Result<(), Error> {
        citadel_notify::mark_follow_request_read(tx, user, activity)
            .await
            .map(|_| ())
            .map_err(AppError::from)
            .map_err(domain_error)
    }
    async fn mark_outgoing_reaction_read(
        &self,
        tx: &mut toasty::Transaction<'_>,
        activity: &str,
    ) -> Result<(), Error> {
        citadel_notify::mark_outgoing_reaction_read(tx, activity)
            .await
            .map(|_| ())
            .map_err(AppError::from)
            .map_err(domain_error)
    }
    async fn set_outgoing_reaction(
        &self,
        tx: &mut toasty::Transaction<'_>,
        activity: &str,
        reaction: &str,
        emoji: &Value,
    ) -> Result<(), Error> {
        citadel_notify::set_outgoing_reaction(tx, activity, reaction, emoji)
            .await
            .map(|_| ())
            .map_err(AppError::from)
            .map_err(domain_error)
    }
    async fn mark_undone_activity_read(
        &self,
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        actor: &str,
        activity: &str,
    ) -> Result<(), Error> {
        citadel_notify::mark_undone_activity_read(tx, user, actor, activity)
            .await
            .map(|_| ())
            .map_err(AppError::from)
            .map_err(domain_error)
    }
    async fn set_received_reaction(
        &self,
        tx: &mut toasty::Transaction<'_>,
        activity: &str,
        reaction: &str,
        emoji: &Value,
        user: &str,
    ) -> Result<(), Error> {
        citadel_notify::set_received_reaction(tx, activity, reaction, emoji, user)
            .await
            .map(|_| ())
            .map_err(AppError::from)
            .map_err(domain_error)
    }
    async fn delete_federated_post_notifications(
        &self,
        tx: &mut toasty::Transaction<'_>,
        post: &str,
    ) -> Result<(), Error> {
        citadel_notify::delete_federated_post_notifications(tx, post)
            .await
            .map(|_| ())
            .map_err(AppError::from)
            .map_err(domain_error)
    }
    async fn mark_read(
        &self,
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        ids: Option<&[String]>,
    ) -> Result<(), Error> {
        crate::notifications::mark_read(tx, user, ids, Some("activitypub"), None)
            .await
            .map(|_| ())
            .map_err(AppError::from)
            .map_err(domain_error)
    }
}

#[async_trait::async_trait]
impl Core for Adapter {
    fn normalize_emoji(&self, value: &str) -> Option<String> {
        crate::validation::normalize_and_validate_emoji(value).ok()
    }
    async fn is_guest(&self, tx: &mut toasty::Transaction<'_>, user: &str) -> Result<bool, Error> {
        crate::apps::events::guest(tx, user)
            .await
            .map_err(domain_error)
    }
}

#[async_trait::async_trait]
impl Reactions for ChannelReactions {
    async fn add_channel_reaction(
        &self,
        viewer: Viewer,
        post: String,
        reaction: String,
        remote: bool,
    ) -> Result<(), Error> {
        let state = self.0.clone();
        routes::messages::add_reaction_with_validated_remote_emoji(
            State(state),
            viewer.into(),
            Path(post),
            routes::messages::AddReactionRequest {
                id: None,
                emoji: reaction,
            },
            remote,
        )
        .await
        .map(|_| ())
        .map_err(domain_error)
    }
    async fn delete_channel_reaction(
        &self,
        viewer: Viewer,
        post: String,
        reaction: String,
        stored: bool,
    ) -> Result<(), Error> {
        let state = self.0.clone();
        routes::messages::delete_channel_reaction(state, viewer.into(), post, reaction, stored)
            .await
            .map(|_| ())
            .map_err(domain_error)
    }
}
