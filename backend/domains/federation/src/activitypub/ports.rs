use super::{AppError, remote_counts};
use crate::Error;
use serde_json::Value;

#[derive(Clone)]
pub struct Context {
    pub db: toasty::Db,
    pub remote_counts: remote_counts::Cache,
    pub ports: &'static dyn Ports,
    pub reactions: Option<std::sync::Arc<dyn Reactions>>,
}

#[derive(Clone)]
pub struct Viewer {
    pub id: String,
    pub user_name: String,
    pub display_name: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub enum BridgeCommand {
    PublicKey(String),
    ActorKey(String),
    Get {
        user: Option<String>,
        url: String,
    },
    Image {
        url: String,
        media: bool,
        #[serde(default)]
        misskey_local: bool,
    },
    Counts {
        id: String,
        author: String,
    },
    Color(String),
}

pub trait Ports: Network + Media + Notifications + Core {}
impl<T: Network + Media + Notifications + Core> Ports for T {}

#[async_trait::async_trait]
pub trait Network: Send + Sync {
    async fn safe_client(&self, url: &reqwest::Url) -> Result<reqwest::Client, Error>;
    fn bridge_enabled(&self) -> bool;
    async fn bridge_call(&self, command: BridgeCommand) -> Result<reqwest::Response, Error>;
}

#[async_trait::async_trait]
pub trait Media: Send + Sync {
    fn is_inline_allowed_mime(&self, mime: &str) -> bool;
    async fn workspace_emojis(&self, tx: &mut toasty::Transaction<'_>)
    -> Result<Vec<Value>, Error>;
    async fn decorate_images(
        &self,
        tx: &mut toasty::Transaction<'_>,
        posts: &mut [Value],
    ) -> Result<(), Error>;
    async fn image_blurhash(
        &self,
        mime: String,
        data: Vec<u8>,
        worker: bool,
    ) -> Result<(Vec<u8>, Option<String>), Error>;
}

#[async_trait::async_trait]
pub trait Notifications: Send + Sync {
    async fn notify(
        &self,
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        actor: &str,
        activity: &str,
        kind: &str,
        post: &str,
    ) -> Result<(), Error>;
    async fn mark_follow_request_read(
        &self,
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        activity: &str,
    ) -> Result<(), Error>;
    async fn mark_outgoing_reaction_read(
        &self,
        tx: &mut toasty::Transaction<'_>,
        activity: &str,
    ) -> Result<(), Error>;
    async fn set_outgoing_reaction(
        &self,
        tx: &mut toasty::Transaction<'_>,
        activity: &str,
        reaction: &str,
        emoji: &Value,
    ) -> Result<(), Error>;
    async fn mark_undone_activity_read(
        &self,
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        actor: &str,
        activity: &str,
    ) -> Result<(), Error>;
    async fn set_received_reaction(
        &self,
        tx: &mut toasty::Transaction<'_>,
        activity: &str,
        reaction: &str,
        emoji: &Value,
        user: &str,
    ) -> Result<(), Error>;
    async fn delete_federated_post_notifications(
        &self,
        tx: &mut toasty::Transaction<'_>,
        post: &str,
    ) -> Result<(), Error>;
    async fn mark_read(
        &self,
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        ids: Option<&[String]>,
    ) -> Result<(), Error>;
}

#[async_trait::async_trait]
pub trait Core: Send + Sync {
    fn normalize_emoji(&self, value: &str) -> Option<String>;
    async fn is_guest(&self, tx: &mut toasty::Transaction<'_>, user: &str) -> Result<bool, Error>;
}

#[async_trait::async_trait]
pub trait Reactions: Send + Sync {
    async fn add_channel_reaction(
        &self,
        viewer: Viewer,
        post: String,
        reaction: String,
        remote: bool,
    ) -> Result<(), Error>;
    async fn delete_channel_reaction(
        &self,
        viewer: Viewer,
        post: String,
        reaction: String,
        stored: bool,
    ) -> Result<(), Error>;
}

pub(super) async fn bridge_json<T: serde::de::DeserializeOwned>(
    ports: &dyn Network,
    command: BridgeCommand,
) -> Result<T, Error> {
    let unavailable = |_| AppError::BadGateway("Federation worker unavailable".into());
    ports
        .bridge_call(command)
        .await?
        .error_for_status()
        .map_err(unavailable)?
        .json()
        .await
        .map_err(unavailable)
}
