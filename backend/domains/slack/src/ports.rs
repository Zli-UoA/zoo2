use aws_sdk_s3::Client;
use serde_json::Value;
use toasty::Transaction;
use zoo_components::Document;

use crate::{Error, convert::Resolver};

/// Host services needed while processing Slack imports.
#[async_trait::async_trait]
pub trait Host: Send + Sync {
    async fn query_core(
        &self,
        tx: &mut Transaction<'_>,
        command: CoreCommand,
        params: &[&str],
    ) -> Result<Vec<Value>, Error>;

    async fn execute_core(
        &self,
        tx: &mut Transaction<'_>,
        command: CoreCommand,
        params: &[&str],
    ) -> Result<(), Error>;

    fn classify_database_error(&self, error: toasty::Error) -> Error;
    async fn no_store(&self, response: axum::response::Response) -> axum::response::Response;
    fn error_response(&self, error: Error) -> axum::response::Response;
    fn restricted(&self) -> bool;
    fn record_step(&self, step: &str, status: &'static str, duration_secs: f64);
    fn normalize_emoji(&self, value: &str) -> Result<String, Error>;
    fn validate_channel_name(&self, value: &str) -> Result<(), Error>;
    fn sanitize_user_name(&self, candidate: &str, fallback: &str) -> String;
    fn sanitize_display_name(&self, candidate: &str, fallback: &str) -> String;
    fn is_mention_boundary(&self, value: char) -> bool;

    async fn lock_members(&self, tx: &mut Transaction<'_>, people: &[&str]) -> Result<(), Error>;
    async fn lock_members_batch(
        &self,
        tx: &mut Transaction<'_>,
        people: &[&str],
    ) -> Result<(), Error>;
    async fn lock_membership_users(
        &self,
        tx: &mut Transaction<'_>,
        people: &[&str],
    ) -> Result<(), Error>;
    async fn lock_encryption(&self, tx: &mut Transaction<'_>, channel: &str)
    -> Result<bool, Error>;
    async fn is_workspace_admin(
        &self,
        tx: &mut Transaction<'_>,
        user: &str,
        dev_auth_enabled: bool,
    ) -> Result<bool, Error>;
    async fn guest(&self, tx: &mut Transaction<'_>, user: &str) -> Result<bool, Error>;
    async fn human(&self, tx: &mut Transaction<'_>, user: &str) -> Result<(), Error>;

    fn render_slack_components(
        &self,
        payload: &Value,
        resolver: &(dyn Resolver + Sync),
    ) -> Option<Document>;
    fn encode_legacy_card(&self, payload: Value) -> Option<String>;
    fn normalize_color(&self, color: &str) -> Option<String>;
    fn validate_upload_mime(&self, content_type: &str) -> Result<(), Error>;
    async fn verify_object(
        &self,
        client: &Client,
        bucket: &str,
        key: &str,
        file_size: i64,
        mime: &str,
    ) -> Result<(), Error>;
    async fn delete_object(&self, client: &Client, bucket: &str, key: &str) -> Result<(), Error>;
    async fn presign_put(
        &self,
        client: &Client,
        bucket: &str,
        key: &str,
        size: i64,
        mime: &str,
        expires: std::time::Duration,
        public_endpoint: Option<&str>,
    ) -> Result<String, Error>;
}

#[derive(Clone, Copy)]
pub enum CoreCommand {
    ArchiveChannels,
    JoinArchived,
    PinOwners,
    SetOwner,
    AddName,
    AdvanceVersion,
    ApplyMessage,
    Attach,
    CreateChannel,
    EditMessage,
    FillEdited,
    FillForwards,
    FinishZip,
    Forwards,
    JoinCreator,
    JoinMember,
    LookupMessage,
    LookupPage,
    MarkChannel,
    MergeReactions,
    MoveBatch,
    MoveFiles,
    MoveMessages,
    MoveOwner,
    MovePosts,
    MoveReactions,
    MoveReads,
    MoveReplies,
    PinMentions,
    PinMessage,
    PinMoves,
    PinSync,
    PinUpload,
    PinZip,
    Placeholder,
    Profile,
    QueuedFiles,
    React,
    ReadSync,
    ReadZip,
    RecheckCandidates,
    RemoveHistory,
    RemoveMessage,
    RemoveName,
    RestoreReplies,
    RewriteMentions,
    SavedMessage,
    TransferMembers,
    Unreact,
}

tokio::task_local! { static HOST: &'static dyn Host; }

pub async fn with_host<F: std::future::Future>(host: &'static dyn Host, future: F) -> F::Output {
    HOST.scope(host, future).await
}

pub(crate) fn host() -> Result<&'static dyn Host, Error> {
    HOST.try_with(|host| *host)
        .map_err(|_| Error::Internal(anyhow::anyhow!("Slack host is missing")))
}

pub(crate) fn restricted() -> bool {
    HOST.try_with(|host| host.restricted()).unwrap_or_default()
}

pub(crate) fn spawn<F>(future: F) -> tokio::task::JoinHandle<F::Output>
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    let current = host().ok();
    tokio::spawn(async move {
        match current {
            Some(host) => with_host(host, future).await,
            None => future.await,
        }
    })
}

#[derive(Clone, Copy)]
pub struct Runtime(pub(crate) &'static dyn Host);

impl Runtime {
    pub fn new(host: &'static dyn Host) -> Self {
        Self(host)
    }
}

impl Runtime {
    pub async fn run_imports(
        self,
        state: crate::WorkerState,
        stop: tokio::sync::watch::Receiver<bool>,
    ) {
        with_host(self.0, crate::worker::worker_until(state, stop)).await;
    }

    pub async fn run_sync(self, state: crate::WorkerState) {
        with_host(self.0, crate::sync::worker(state)).await;
    }
}
