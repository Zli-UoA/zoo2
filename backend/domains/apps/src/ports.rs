//! Host operations that cross the Apps domain boundary.
use crate::AppError;
use axum::{extract::FromRequestParts, http::request::Parts};
use serde_json::Value;
use std::sync::Arc;
use toasty::Transaction;
use zoo_components::{Context, Document};

/// Database access for the credential extractors shared with the host's HTTP routes.
#[derive(Clone)]
pub struct CredentialDb(pub(crate) toasty::Db);

impl CredentialDb {
    pub fn new(db: toasty::Db) -> Self {
        Self(db)
    }
}

#[derive(Clone)]
pub struct AppState {
    pub(crate) db: toasty::Db,
    pub(crate) dev_auth_enabled: bool,
    pub(crate) host: Arc<dyn Host>,
}

impl AppState {
    pub fn new(db: toasty::Db, dev_auth_enabled: bool, host: Arc<dyn Host>) -> Self {
        Self {
            db,
            dev_auth_enabled,
            host,
        }
    }
}

impl axum::extract::FromRef<AppState> for CredentialDb {
    fn from_ref(state: &AppState) -> Self {
        Self(state.db.clone())
    }
}

/// Identity data returned by the host authenticator. It carries no management authority.
#[derive(Clone)]
pub struct Identity {
    pub id: String,
    pub user_name: String,
    pub display_name: String,
}

impl Identity {
    pub fn id(&self) -> &str {
        &self.id
    }
}

/// A request identity obtained through the configured host authenticator.
///
/// ```compile_fail
/// use citadel_apps::ports::{AuthUser, Identity};
/// let identity = Identity {
///     id: "owner-id".into(),
///     user_name: String::new(),
///     display_name: String::new(),
/// };
/// let actor = AuthUser(identity);
/// ```
#[derive(Clone)]
pub struct AuthUser(Identity);

impl AuthUser {
    pub(crate) fn into_identity(self) -> Identity {
        self.0
    }
}

impl std::ops::Deref for AuthUser {
    type Target = Identity;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl<S: Send + Sync> FromRequestParts<S> for AuthUser
where
    AppState: axum::extract::FromRef<S>,
{
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, AppError> {
        let state: AppState = axum::extract::FromRef::from_ref(state);
        state.host.authenticate(parts).await.map(Self)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Discord,
    Slack,
    Legacy,
}

pub struct Message {
    pub channel_id: String,
    pub user_id: String,
    pub deleted: bool,
}

pub struct Channel {
    pub is_dm: bool,
    pub deleted: bool,
    pub archived: bool,
    pub is_private: bool,
    pub encrypted: bool,
    pub created_user_id: String,
}

#[async_trait::async_trait]
pub trait Rbac: Send + Sync {
    async fn is_workspace_admin(
        &self,
        tx: &mut Transaction<'_>,
        user: &str,
        dev: bool,
    ) -> Result<bool, AppError>;
}

#[async_trait::async_trait]
pub trait Maintenance: Send + Sync {
    /// One batch of at most `limit` expired presences, pauses and statuses each. True while a
    /// kind filled its batch (more may be due).
    async fn expire_due(&self, tx: &mut Transaction<'_>, limit: u32) -> Result<bool, AppError>;
    async fn maintain_accounts(&self, tx: &mut Transaction<'_>) -> Result<(), AppError>;
}

#[async_trait::async_trait]
pub trait DeliveryListener: Send {
    async fn next_notification(&mut self) -> Option<bool>;
}

#[async_trait::async_trait]
pub trait DeliveryNotifications: Send + Sync + 'static {
    async fn listen(&self, database_url: &str) -> anyhow::Result<Box<dyn DeliveryListener>>;
}

/// Implemented by the host that supplies trusted identities, persistence operations and validation.
#[async_trait::async_trait]
pub trait Host: Rbac {
    /// Validate the human request credentials before returning identity data.
    async fn authenticate(&self, parts: &mut Parts) -> Result<Identity, AppError>;
    fn socket_connection(&self) -> Box<dyn Send>;
    fn no_store(&self, response: axum::response::Response) -> axum::response::Response;
    fn revalidate_read(&self, response: axum::response::Response) -> axum::response::Response;
    fn component_document(
        &self,
        value: &Value,
        context: Context,
        source: &'static str,
    ) -> Result<(Document, Format), AppError>;
    async fn head_app_file(&self, url: String) -> Result<reqwest::Response, reqwest::Error>;
    fn component_option(&self, value: &Value) -> Result<zoo_components::SelectOption, AppError>;
    fn stored_components(&self, json: &str) -> Option<Document>;
    fn legacy_surface_document(&self, blocks: &Value, modal: bool) -> Document;
    fn legacy_unfurl_document(&self, card: &Value) -> Result<Document, AppError>;
    fn max_message_content(&self) -> usize;
    async fn submitted_file_url(
        &self,
        key: &str,
        content_type: &str,
        name: &str,
    ) -> Result<String, AppError>;
    async fn verify_endpoint(
        &self,
        request: crate::delivery::VerificationRequest,
    ) -> Result<(), AppError>;
    async fn message(&self, tx: &mut Transaction<'_>, id: &str) -> Result<Message, toasty::Error>;
    async fn channel(&self, tx: &mut Transaction<'_>, id: &str) -> Result<Channel, toasty::Error>;
    async fn channel_member(
        &self,
        tx: &mut Transaction<'_>,
        channel: &str,
        user: &str,
    ) -> Result<bool, toasty::Error>;
    async fn link_webhook_account(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
    ) -> Result<(), toasty::Error>;
    async fn create_bot_account(
        &self,
        tx: &mut Transaction<'_>,
        bot_id: &str,
        username: &str,
        display_name: &str,
    ) -> Result<(), toasty::Error>;
    async fn link_app_account(
        &self,
        tx: &mut Transaction<'_>,
        app_id: &str,
        bot_id: &str,
        avatar_url: &str,
    ) -> Result<(), toasty::Error>;
    async fn update_bot_profile(
        &self,
        tx: &mut Transaction<'_>,
        bot_id: &str,
        display_name: &str,
        avatar_url: &str,
        username: &str,
    ) -> Result<(), toasty::Error>;
    async fn remove_bot_memberships(
        &self,
        tx: &mut Transaction<'_>,
        bot_id: &str,
    ) -> Result<(), toasty::Error>;
    async fn grant_encrypted_bot_access(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
        granted_by: &str,
    ) -> Result<(), toasty::Error>;
    async fn join_bot(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
    ) -> Result<(), toasty::Error>;
    async fn remove_bot_membership(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
    ) -> Result<bool, toasty::Error>;
    async fn bump_user_epochs(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
    ) -> Result<(), AppError>;
    async fn lock_members(
        &self,
        tx: &mut Transaction<'_>,
        user_ids: &[&str],
    ) -> Result<(), AppError>;
    async fn ensure_still_plaintext(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
    ) -> Result<(), AppError>;
    async fn require_bot_device(
        &self,
        tx: &mut Transaction<'_>,
        bot_user_id: &str,
    ) -> Result<(), AppError>;
    async fn check_member_limit(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        adding: i64,
    ) -> Result<(), AppError>;
    async fn bump_channel_epoch(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
    ) -> Result<(), AppError>;
    fn apps_forbidden(&self) -> AppError;
    fn bot_consent_required(&self) -> AppError;
    fn can_add_member(
        &self,
        is_private: bool,
        channel_creator_id: &str,
        actor_id: &str,
        is_actor_member: bool,
        is_admin: bool,
        is_dm: bool,
    ) -> bool;
    fn can_manage_channel(
        &self,
        channel_creator_id: &str,
        actor_id: &str,
        is_admin: bool,
        is_dm: bool,
    ) -> bool;
    fn validate_user_name(&self, name: &str) -> Result<(), AppError>;
    fn sanitize_for_user_name(&self, candidate: &str, fallback_uuid: &str) -> String;
    async fn set_components(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
        components: &str,
        app_id: &str,
        fallback: &str,
        regenerate: &str,
        legacy_blocks: &str,
    ) -> Result<(), toasty::Error>;
    async fn lock_live_link_source(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
    ) -> Result<Option<String>, AppError>;
    async fn set_unfurls(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
        unfurls: &str,
    ) -> Result<(), toasty::Error>;
    async fn set_attachments(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
        attachments: &str,
    ) -> Result<(), toasty::Error>;
    async fn set_unjoined_posting(
        &self,
        tx: &mut Transaction<'_>,
        actor_id: &str,
        enabled: bool,
    ) -> Result<bool, AppError>;

    fn validate_display_name(&self, name: &str) -> Result<(), AppError>;
    fn validate_channel_description(&self, description: Option<&str>) -> Result<(), AppError>;
    fn conditional_json(
        &self,
        headers: &axum::http::HeaderMap,
        body: String,
    ) -> axum::response::Response;
    fn json_etag(&self, bytes: &[u8]) -> String;
    fn emoji_image_cache_policy(
        &self,
        response: axum::response::Response,
    ) -> axum::response::Response;
    async fn emoji_image(
        &self,
        id: String,
        request: axum::extract::Request,
    ) -> Result<axum::response::Response, AppError>;
    fn emoji_service_origin(&self) -> Result<Option<String>, AppError>;
    async fn emoji_shortcodes(&self) -> Result<Value, AppError>;
    async fn emoji_accounts(&self) -> Result<Value, AppError>;
    async fn sync_emojis(&self) -> Result<(), AppError>;
    fn emoji_writable(&self) -> Result<(), AppError>;
    fn max_file_size(&self) -> u64;
    async fn resolve_displayed(
        &self,
        tx: &mut Transaction<'_>,
        name: &str,
    ) -> Result<Option<Value>, AppError>;
    fn is_managed_emoji(&self, url: &str) -> bool;
    async fn upload_emoji(
        &self,
        content_type: &str,
        bytes: Vec<u8>,
    ) -> Result<Box<dyn UploadedEmoji>, AppError>;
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
    ) -> Result<Option<Value>, AppError>;
    async fn update_assistant_session(
        &self,
        tx: &mut Transaction<'_>,
        session_id: &str,
        patch: &str,
        actor_id: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn pin_item(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        kind: &str,
        item_id: &str,
        actor_id: &str,
    ) -> Result<(), AppError>;
    async fn save_item(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        kind: &str,
        item_id: &str,
        channel_id: &str,
    ) -> Result<(), AppError>;
    async fn unpin_item(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        kind: &str,
        item_id: &str,
    ) -> Result<(), AppError>;
    async fn unsave_item(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        kind: &str,
        item_id: &str,
    ) -> Result<(), AppError>;
    async fn clear_history(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn set_open(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        channel_id: &str,
        is_open: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn update_posting_details(
        &self,
        tx: &mut Transaction<'_>,
        channel_id: &str,
        patch: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn set_metadata(
        &self,
        tx: &mut Transaction<'_>,
        message_id: &str,
        metadata: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn complete_reminder(
        &self,
        tx: &mut Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn remove_reminder(
        &self,
        tx: &mut Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
    ) -> Result<(), AppError>;
    async fn schedule_reminder(
        &self,
        tx: &mut Transaction<'_>,
        reminder_id: &str,
        user_id: &str,
        channel_id: &str,
        content: &str,
        due_at: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn record_activity(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        seconds: u32,
    ) -> Result<Option<Value>, AppError>;
    async fn set_guest_kind(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        kind: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn update_event_preferences(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        patch: &str,
    ) -> Result<(), AppError>;
    async fn update_profile(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        patch: &str,
    ) -> Result<Option<Value>, AppError>;
    /// Save the own time zone; `automatic` None is an automatic detection (see core).
    async fn update_time_zone(
        &self,
        tx: &mut Transaction<'_>,
        user_id: &str,
        time_zone: &str,
        automatic: Option<bool>,
    ) -> Result<bool, AppError>;
    async fn create_group(
        &self,
        tx: &mut Transaction<'_>,
        group_id: &str,
        name: &str,
        handle: &str,
        description: &str,
        active: &str,
        actor_id: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn replace_group_members(
        &self,
        tx: &mut Transaction<'_>,
        group_id: &str,
        users: &[String],
    ) -> Result<(), AppError>;
    async fn request_invite(
        &self,
        tx: &mut Transaction<'_>,
        invite_id: &str,
        email: &str,
        requested_by: &str,
        channel_id: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn resolve_invite(
        &self,
        tx: &mut Transaction<'_>,
        invite_id: &str,
        status: &str,
        resolved_by: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn update_group(
        &self,
        tx: &mut Transaction<'_>,
        group_id: &str,
        name: &str,
        handle: &str,
        description: &str,
        active: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn update_workspace(
        &self,
        tx: &mut Transaction<'_>,
        patch: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn list_displayed(&self, tx: &mut Transaction<'_>) -> Result<Vec<Value>, AppError>;
    async fn remove_emoji(&self, tx: &mut Transaction<'_>, name: &str) -> Result<(), AppError>;
    async fn rename_emoji(
        &self,
        tx: &mut Transaction<'_>,
        previous_name: &str,
        name: &str,
    ) -> Result<(), AppError>;
    async fn save_existing_image(
        &self,
        tx: &mut Transaction<'_>,
        name: &str,
        url: &str,
        actor_id: &str,
        category: &str,
        aliases: &str,
    ) -> Result<Option<Value>, AppError>;
}

#[async_trait::async_trait]
pub trait UploadedEmoji: Send + Sync {
    async fn save(
        &self,
        tx: &mut Transaction<'_>,
        name: &str,
        actor: &str,
        category: &str,
        aliases: &str,
    ) -> Result<Option<Value>, AppError>;
    async fn discard(self: Box<Self>);
}
