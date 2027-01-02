use axum::{
    extract::{FromRef, FromRequestParts},
    http::request::Parts,
    response::Response,
};
use citadel_apps::{
    AppError,
    ports::{
        AppState as AppsState, Channel, DeliveryListener, DeliveryNotifications, Format, Host,
        Identity, Maintenance, Message, Rbac, UploadedEmoji,
    },
};
use serde_json::Value;
use std::sync::Arc;
use toasty::Transaction;
use zoo_components::{Context, Document};

use crate::{routes::response::CachePolicy, state::AppState};

impl FromRef<AppState> for AppsState {
    fn from_ref(state: &AppState) -> Self {
        Self::new(
            state.db.clone(),
            state.config.dev_auth_enabled,
            Arc::new(state.clone()),
        )
    }
}

impl FromRef<AppState> for citadel_apps::ports::CredentialDb {
    fn from_ref(state: &AppState) -> Self {
        Self::new(state.db.clone())
    }
}

impl From<crate::auth::AuthUser> for Identity {
    fn from(actor: crate::auth::AuthUser) -> Self {
        Self {
            id: actor.id,
            user_name: actor.user_name,
            display_name: actor.display_name,
        }
    }
}

impl From<Identity> for crate::auth::AuthUser {
    fn from(actor: Identity) -> Self {
        Self {
            id: actor.id,
            user_name: actor.user_name,
            display_name: actor.display_name,
        }
    }
}

pub(super) struct BackendPorts;

#[async_trait::async_trait]
impl Rbac for BackendPorts {
    async fn is_workspace_admin(
        &self,
        tx: &mut Transaction<'_>,
        user: &str,
        dev: bool,
    ) -> Result<bool, AppError> {
        Ok(crate::auth::rbac::is_workspace_admin(tx, user, dev).await?)
    }
}

#[async_trait::async_trait]
impl Rbac for AppState {
    async fn is_workspace_admin(
        &self,
        tx: &mut Transaction<'_>,
        user: &str,
        dev: bool,
    ) -> Result<bool, AppError> {
        BackendPorts.is_workspace_admin(tx, user, dev).await
    }
}

#[async_trait::async_trait]
impl Maintenance for BackendPorts {
    async fn expire_due(&self, tx: &mut Transaction<'_>, limit: u32) -> Result<bool, AppError> {
        Ok(
            citadel_core::user_profiles::expire_presence_and_status(tx, limit)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn maintain_accounts(&self, tx: &mut Transaction<'_>) -> Result<(), AppError> {
        citadel_core::reminders::fire_due(tx).await?;
        Ok(())
    }
}

#[async_trait::async_trait]
impl DeliveryListener for crate::db::PgNotificationListener {
    async fn next_notification(&mut self) -> Option<bool> {
        self.notifications
            .recv()
            .await
            .map(|notification| notification.channel() == "app_delivery")
    }
}

#[async_trait::async_trait]
impl DeliveryNotifications for BackendPorts {
    async fn listen(&self, database_url: &str) -> anyhow::Result<Box<dyn DeliveryListener>> {
        let listener = crate::db::connect_raw_listener(database_url).await?;
        listener.client.batch_execute("LISTEN app_delivery").await?;
        Ok(Box::new(listener))
    }
}

#[async_trait::async_trait]
impl Host for AppState {
    async fn authenticate(&self, parts: &mut Parts) -> Result<Identity, AppError> {
        Ok(crate::auth::AuthUser::from_request_parts(parts, self)
            .await?
            .into())
    }

    fn socket_connection(&self) -> Box<dyn Send> {
        Box::new(crate::metrics::WsConnectionGuard::enter("app_delivery"))
    }

    fn no_store(&self, response: Response) -> Response {
        if matches!(
            response.extensions().get::<CachePolicy>(),
            Some(CachePolicy::PrivateRevalidate)
        ) {
            return response;
        }
        CachePolicy::Sensitive.apply(response)
    }

    fn revalidate_read(&self, response: Response) -> Response {
        crate::routes::response::revalidate_read(response)
    }

    fn component_document(
        &self,
        value: &Value,
        context: Context,
        source: &'static str,
    ) -> Result<(Document, Format), AppError> {
        let (document, format) = crate::components::app(value, context, source)?;
        let format = match format {
            crate::components::Format::Discord => Format::Discord,
            crate::components::Format::Slack => Format::Slack,
            crate::components::Format::Legacy => Format::Legacy,
        };
        Ok((document, format))
    }

    async fn head_app_file(&self, url: String) -> Result<reqwest::Response, reqwest::Error> {
        self.http_client.head(url).send().await
    }

    fn component_option(&self, value: &Value) -> Result<zoo_components::SelectOption, AppError> {
        use crate::components::blockkit::{Converter, Mode, NoResolver};
        Ok(Converter::new(Mode::Strict, &NoResolver).option_value(value)?)
    }

    fn stored_components(&self, json: &str) -> Option<Document> {
        crate::components::stored(json)
    }

    fn legacy_surface_document(&self, blocks: &Value, modal: bool) -> Document {
        zoo_components::legacy::blocks(blocks, modal)
    }

    fn legacy_unfurl_document(&self, card: &Value) -> Result<Document, AppError> {
        let invalid = || AppError::BadRequest("Invalid card".into());
        let parsed: crate::cards::MessageCard =
            serde_json::from_value(card.clone()).map_err(|_| invalid())?;
        parsed.encode()?;
        let mut document = zoo_components::legacy::cards(card);
        document.flags = 0;
        // 旧形式のカードには encode() の上限を適用する。部品の文字数上限などは適用しない。
        if let Err(errors) = document.validate(Context::Unfurl)
            && errors
                .iter()
                .any(|error| !crate::components::is_limit_error(error))
        {
            return Err(invalid());
        }
        Ok(document)
    }

    fn max_message_content(&self) -> usize {
        crate::validation::MAX_MESSAGE_CONTENT_LENGTH
    }

    async fn submitted_file_url(
        &self,
        key: &str,
        content_type: &str,
        name: &str,
    ) -> Result<String, AppError> {
        Ok(citadel_media::storage::generate_presigned_get_url(
            &self.s3_client,
            &self.config.s3.bucket,
            key,
            content_type,
            name,
            std::time::Duration::from_secs(60),
            self.config.s3.public_endpoint.as_deref(),
        )
        .await
        .map_err(crate::error::AppError::from)?)
    }

    async fn verify_endpoint(
        &self,
        request: citadel_apps::delivery::VerificationRequest,
    ) -> Result<(), AppError> {
        Ok(super::dispatcher_api::verify_endpoint(request).await?)
    }

    async fn message(&self, tx: &mut Transaction<'_>, id: &str) -> Result<Message, toasty::Error> {
        let message = crate::models::Message::get_by_id(tx, id).await?;
        Ok(Message {
            channel_id: message.channel_id,
            user_id: message.user_id,
            deleted: message.deleted_at.is_some(),
        })
    }

    async fn channel(&self, tx: &mut Transaction<'_>, id: &str) -> Result<Channel, toasty::Error> {
        let channel = crate::models::Channel::get_by_id(tx, id).await?;
        Ok(Channel {
            is_dm: channel.is_dm,
            deleted: channel.deleted_at.is_some(),
            archived: channel.archive_at.is_some(),
            is_private: channel.is_private,
            encrypted: channel.encrypted,
            created_user_id: channel.created_user_id,
        })
    }

    async fn channel_member(
        &self,
        tx: &mut Transaction<'_>,
        channel: &str,
        user: &str,
    ) -> Result<bool, toasty::Error> {
        use crate::models::ChannelUser;
        Ok(ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(channel)
                .and(ChannelUser::fields().user_id().eq(user)),
        )
        .first()
        .exec(tx)
        .await?
        .is_some())
    }
    async fn link_webhook_account(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::app_bots::link_webhook_account(tx, user_id).await
    }
    async fn create_bot_account(
        &self,
        tx: &mut Transaction<'_>,
        bot_id: &str,
        username: &str,
        display_name: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::app_bots::create_bot_account(tx, bot_id, username, display_name).await
    }
    async fn link_app_account(
        &self,
        tx: &mut Transaction<'_>,
        app_id: &str,
        bot_id: &str,
        avatar_url: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::app_bots::link_app_account(tx, app_id, bot_id, avatar_url).await
    }
    async fn update_bot_profile(
        &self,
        tx: &mut Transaction<'_>,
        bot_id: &str,
        display_name: &str,
        avatar_url: &str,
        username: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::app_bots::update_bot_profile(tx, bot_id, display_name, avatar_url, username)
            .await
    }
    async fn remove_bot_memberships(
        &self,
        tx: &mut Transaction<'_>,
        bot_id: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::app_bots::remove_bot_memberships(tx, bot_id).await
    }
    async fn grant_encrypted_bot_access(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
        granted_by: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::app_bots::grant_encrypted_bot_access(tx, channel_id, bot_id, granted_by).await
    }
    async fn join_bot(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::app_bots::join_bot(tx, channel_id, bot_id).await
    }
    async fn remove_bot_membership(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
    ) -> Result<bool, toasty::Error> {
        citadel_core::app_bots::remove_bot_membership(tx, channel_id, bot_id).await
    }
    async fn bump_user_epochs(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
    ) -> Result<(), AppError> {
        crate::routes::e2ee_channels::bump_user_epochs(tx, user_id)
            .await
            .map_err(Into::into)
    }
    async fn lock_members(
        &self,
        tx: &mut Transaction<'_>,
        user_ids: &[&str],
    ) -> Result<(), AppError> {
        crate::routes::e2ee_channels::lock_members(tx, user_ids)
            .await
            .map_err(Into::into)
    }
    async fn ensure_still_plaintext(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
    ) -> Result<(), AppError> {
        crate::routes::e2ee_channels::ensure_still_plaintext(tx, channel_id)
            .await
            .map_err(Into::into)
    }
    async fn require_bot_device(
        &self,
        tx: &mut Transaction<'_>,
        bot_user_id: &str,
    ) -> Result<(), AppError> {
        crate::routes::e2ee_channels::require_bot_device(tx, bot_user_id)
            .await
            .map_err(Into::into)
    }
    async fn check_member_limit(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        adding: i64,
    ) -> Result<(), AppError> {
        crate::routes::e2ee_channels::check_member_limit(tx, channel_id, adding)
            .await
            .map_err(Into::into)
    }
    async fn bump_channel_epoch(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
    ) -> Result<(), AppError> {
        crate::routes::e2ee_channels::bump_channel_epoch(tx, channel_id)
            .await
            .map_err(Into::into)
    }
    fn apps_forbidden(&self) -> AppError {
        crate::routes::e2ee_channels::apps_forbidden().into()
    }
    fn bot_consent_required(&self) -> AppError {
        crate::routes::e2ee_channels::bot_consent_required().into()
    }
    fn can_add_member(
        &self,
        is_private: bool,
        channel_creator_id: &str,
        actor_id: &str,
        is_actor_member: bool,
        is_admin: bool,
        is_dm: bool,
    ) -> bool {
        crate::auth::rbac::can_add_member(
            is_private,
            channel_creator_id,
            actor_id,
            is_actor_member,
            is_admin,
            is_dm,
        )
    }
    fn can_manage_channel(
        &self,
        channel_creator_id: &str,
        actor_id: &str,
        is_admin: bool,
        is_dm: bool,
    ) -> bool {
        crate::auth::rbac::can_manage_channel(channel_creator_id, actor_id, is_admin, is_dm)
    }
    fn validate_user_name(&self, name: &str) -> Result<(), AppError> {
        crate::validation::validate_user_name(name).map_err(Into::into)
    }
    fn sanitize_for_user_name(&self, candidate: &str, fallback_uuid: &str) -> String {
        crate::auth::sanitize_for_user_name(candidate, fallback_uuid)
    }
    async fn set_components(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
        components: &str,
        app_id: &str,
        fallback: &str,
        regenerate: &str,
        legacy_blocks: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::message_extensions::set_components(
            tx,
            message_id,
            components,
            app_id,
            fallback,
            regenerate,
            legacy_blocks,
        )
        .await
    }
    async fn lock_live_link_source(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
    ) -> Result<Option<String>, AppError> {
        citadel_core::message_extensions::lock_live_link_source(tx, message_id)
            .await
            .map_err(crate::error::AppError::from)
            .map_err(Into::into)
    }
    async fn set_unfurls(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
        unfurls: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::message_extensions::set_unfurls(tx, message_id, unfurls).await
    }
    async fn set_attachments(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
        attachments: &str,
    ) -> Result<(), toasty::Error> {
        citadel_core::message_extensions::set_attachments(tx, message_id, attachments).await
    }
    async fn set_unjoined_posting(
        &self,
        tx: &mut Transaction<'_>,
        actor_id: &str,
        enabled: bool,
    ) -> Result<bool, AppError> {
        Ok(citadel_core::workspace_app_policy::set_unjoined_posting(tx, actor_id, enabled).await?)
    }

    fn validate_display_name(&self, name: &str) -> Result<(), AppError> {
        Ok(crate::validation::validate_display_name(name)?)
    }
    fn validate_channel_description(&self, description: Option<&str>) -> Result<(), AppError> {
        Ok(crate::validation::validate_channel_description(
            description,
        )?)
    }
    fn conditional_json(&self, headers: &axum::http::HeaderMap, body: String) -> Response {
        crate::routes::response::conditional_json(headers, body)
    }
    fn json_etag(&self, bytes: &[u8]) -> String {
        crate::routes::response::json_etag(bytes)
    }
    fn emoji_image_cache_policy(&self, response: Response) -> Response {
        if response.status() == axum::http::StatusCode::OK {
            CachePolicy::PublicVersioned.apply(response)
        } else {
            CachePolicy::Sensitive.apply(response)
        }
    }
    async fn emoji_image(
        &self,
        id: String,
        request: axum::extract::Request,
    ) -> Result<Response, AppError> {
        Ok(super::resources::emoji_image(self, id, request).await?)
    }
    fn emoji_service_origin(&self) -> Result<Option<String>, AppError> {
        Ok(crate::emoji_service::service_url()?.map(|u| u.origin().ascii_serialization()))
    }
    async fn emoji_shortcodes(&self) -> Result<Value, AppError> {
        Ok(
            citadel_media::emoji_shortcodes::catalog(crate::emoji_service::service_url()?)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn emoji_accounts(&self) -> Result<Value, AppError> {
        let source = std::env::var("EMOJI_ACCOUNT_PROFILE_URL").ok();
        Ok(citadel_media::emoji_accounts::catalog(source.as_deref())
            .await
            .map_err(crate::error::AppError::from)?)
    }
    async fn sync_emojis(&self) -> Result<(), AppError> {
        Ok(crate::emoji_service::sync(self).await?)
    }
    fn emoji_writable(&self) -> Result<(), AppError> {
        Ok(crate::emoji_service::writable()?)
    }
    fn max_file_size(&self) -> u64 {
        self.config.s3.max_file_size
    }
    async fn resolve_displayed(
        &self,
        tx: &mut Transaction<'_>,
        name: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(super::resources::resolve_workspace_emoji(tx, name).await?)
    }
    fn is_managed_emoji(&self, url: &str) -> bool {
        citadel_media::workspace_emoji::images::managed_id(url).is_some()
    }
    async fn upload_emoji(
        &self,
        content_type: &str,
        bytes: Vec<u8>,
    ) -> Result<Box<dyn UploadedEmoji>, AppError> {
        let origin = crate::activitypub::base_url().ok();
        let image = citadel_media::workspace_emoji::images::upload(
            &self.s3_client,
            &self.config.s3.bucket,
            content_type,
            bytes,
            origin.as_deref(),
        )
        .await
        .map_err(crate::error::AppError::from)?;
        Ok(Box::new(EmojiUpload {
            state: self.clone(),
            image,
        }))
    }
    async fn open_assistant_session(
        &self,
        tx: &mut Transaction<'_>,
        session_id: &str,
        installation_id: &str,
        user_id: &str,
        actor_id: &str,
        channel_id: &str,
        parent_id: &str,
        title: &str,
        context: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(citadel_core::assistant_sessions::open(
            tx,
            session_id,
            installation_id,
            user_id,
            actor_id,
            channel_id,
            parent_id,
            title,
            context,
        )
        .await
        .map_err(crate::error::AppError::from)?)
    }
    async fn update_assistant_session(
        &self,
        tx: &mut Transaction<'_>,
        session_id: &str,
        patch: &str,
        actor_id: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::assistant_sessions::update(tx, session_id, patch, actor_id)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn pin_item(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        kind: &str,
        item_id: &str,
        actor_id: &str,
    ) -> Result<(), AppError> {
        Ok(
            citadel_core::conversation_items::pin_item(tx, channel_id, kind, item_id, actor_id)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn save_item(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        kind: &str,
        item_id: &str,
        channel_id: &str,
    ) -> Result<(), AppError> {
        Ok(
            citadel_core::conversation_items::save_item(tx, user_id, kind, item_id, channel_id)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn unpin_item(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        kind: &str,
        item_id: &str,
    ) -> Result<(), AppError> {
        Ok(
            citadel_core::conversation_items::unpin_item(tx, channel_id, kind, item_id)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn unsave_item(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        kind: &str,
        item_id: &str,
    ) -> Result<(), AppError> {
        Ok(
            citadel_core::conversation_items::unsave_item(tx, user_id, kind, item_id)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn clear_history(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::conversation_settings::clear_history(tx, channel_id)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn set_open(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        channel_id: &str,
        is_open: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::conversation_settings::set_open(tx, user_id, channel_id, is_open)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn update_posting_details(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        patch: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::conversation_settings::update_posting_details(tx, channel_id, patch)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn set_metadata(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
        metadata: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::message_extensions::set_metadata(tx, message_id, metadata)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn complete_reminder(
        &self,
        tx: &mut Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(citadel_core::reminders::complete(tx, reminder_id, user_id)
            .await
            .map_err(crate::error::AppError::from)?)
    }
    async fn remove_reminder(
        &self,
        tx: &mut Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
    ) -> Result<(), AppError> {
        Ok(citadel_core::reminders::remove(tx, reminder_id, user_id)
            .await
            .map_err(crate::error::AppError::from)?)
    }
    async fn schedule_reminder(
        &self,
        tx: &mut Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
        channel_id: &str,
        content: &str,
        due_at: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::reminders::schedule(
                tx,
                reminder_id,
                user_id,
                channel_id,
                content,
                due_at,
            )
            .await
            .map_err(crate::error::AppError::from)?,
        )
    }
    async fn record_activity(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        seconds: u32,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::user_profiles::record_activity(tx, user_id, seconds)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn set_guest_kind(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        kind: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::user_profiles::set_guest_kind(tx, user_id, kind)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn update_event_preferences(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        patch: &str,
    ) -> Result<(), AppError> {
        Ok(
            citadel_core::user_profiles::update_event_preferences(tx, user_id, patch)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn update_profile(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        patch: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::user_profiles::update_profile(tx, user_id, patch)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn update_time_zone(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        time_zone: &str,
        automatic: Option<bool>,
    ) -> Result<bool, AppError> {
        Ok(
            citadel_core::user_profiles::update_time_zone(tx, user_id, time_zone, automatic)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn create_group(
        &self,
        tx: &mut Transaction<'_>,
        group_id: &str,
        name: &str,
        handle: &str,
        description: &str,
        active: &str,
        actor_id: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(citadel_core::workspace_directory::create_group(
            tx,
            group_id,
            name,
            handle,
            description,
            active,
            actor_id,
        )
        .await
        .map_err(crate::error::AppError::from)?)
    }
    async fn replace_group_members(
        &self,
        tx: &mut Transaction<'_>,
        group_id: &str,
        users: &[String],
    ) -> Result<(), AppError> {
        Ok(
            citadel_core::workspace_directory::replace_group_members(tx, group_id, users)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn request_invite(
        &self,
        tx: &mut Transaction<'_>,
        invite_id: &str,
        email: &str,
        requested_by: &str,
        channel_id: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(citadel_core::workspace_directory::request_invite(
            tx,
            invite_id,
            email,
            requested_by,
            channel_id,
        )
        .await
        .map_err(crate::error::AppError::from)?)
    }
    async fn resolve_invite(
        &self,
        tx: &mut Transaction<'_>,
        invite_id: &str,
        status: &str,
        resolved_by: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::workspace_directory::resolve_invite(tx, invite_id, status, resolved_by)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn update_group(
        &self,
        tx: &mut Transaction<'_>,
        group_id: &str,
        name: &str,
        handle: &str,
        description: &str,
        active: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(citadel_core::workspace_directory::update_group(
            tx,
            group_id,
            name,
            handle,
            description,
            active,
        )
        .await
        .map_err(crate::error::AppError::from)?)
    }
    async fn update_workspace(
        &self,
        tx: &mut Transaction<'_>,
        patch: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(
            citadel_core::workspace_directory::update_workspace(tx, patch)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn list_displayed(&self, tx: &mut Transaction<'_>) -> Result<Vec<Value>, AppError> {
        Ok(citadel_media::workspace_emoji::list_displayed(tx)
            .await
            .map_err(crate::error::AppError::from)?)
    }
    async fn remove_emoji(&self, tx: &mut Transaction<'_>, name: &str) -> Result<(), AppError> {
        Ok(citadel_media::workspace_emoji::remove(tx, name)
            .await
            .map_err(crate::error::AppError::from)?)
    }
    async fn rename_emoji(
        &self,
        tx: &mut Transaction<'_>,
        previous_name: &str,
        name: &str,
    ) -> Result<(), AppError> {
        Ok(
            citadel_media::workspace_emoji::rename(tx, previous_name, name)
                .await
                .map_err(crate::error::AppError::from)?,
        )
    }
    async fn save_existing_image(
        &self,
        tx: &mut Transaction<'_>,
        name: &str,
        url: &str,
        actor_id: &str,
        category: &str,
        aliases: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(citadel_media::workspace_emoji::save_existing_image(
            tx, name, url, actor_id, category, aliases,
        )
        .await
        .map_err(crate::error::AppError::from)?)
    }
}

struct EmojiUpload {
    state: AppState,
    image: citadel_media::workspace_emoji::images::UploadedImage,
}

#[async_trait::async_trait]
impl UploadedEmoji for EmojiUpload {
    async fn save(
        &self,
        tx: &mut Transaction<'_>,
        name: &str,
        actor: &str,
        category: &str,
        aliases: &str,
    ) -> Result<Option<Value>, AppError> {
        Ok(citadel_media::workspace_emoji::save_uploaded_image(
            tx,
            name,
            &self.image,
            actor,
            category,
            aliases,
        )
        .await
        .map_err(crate::error::AppError::from)?)
    }

    async fn discard(self: Box<Self>) {
        citadel_media::workspace_emoji::images::discard_upload(
            &self.state.s3_client,
            &self.state.config.s3.bucket,
            self.image,
        )
        .await;
    }
}
