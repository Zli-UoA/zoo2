use aws_sdk_s3::Client;
use axum::response::{IntoResponse, Response};
use citadel_slack::{
    Error,
    convert::Resolver,
    ports::{CoreCommand, Host},
};
use serde_json::Value;
use std::time::Duration;
use toasty::Transaction;
use zoo_components::Document;

use crate::{
    apps, auth, cards, components, core_import, error::AppError, metrics, notifications,
    routes::e2ee_channels, validation,
};

pub(super) struct Backend;
pub(super) static HOST: Backend = Backend;

fn sql(command: CoreCommand) -> &'static str {
    use CoreCommand::*;
    match command {
        ArchiveChannels => core_import::archive_channels(),
        JoinArchived => core_import::join_archived(),
        PinOwners => core_import::pin_owners(),
        SetOwner => core_import::set_owner(),
        AddName => core_import::add_name(),
        AdvanceVersion => core_import::advance_version(),
        ApplyMessage => core_import::apply_message(),
        Attach => core_import::attach(),
        CreateChannel => core_import::create_channel(),
        EditMessage => core_import::edit_message(),
        FillEdited => core_import::fill_edited(),
        FillForwards => core_import::fill_forwards(),
        FinishZip => core_import::finish_zip(),
        Forwards => core_import::forwards(),
        JoinCreator => core_import::join_creator(),
        JoinMember => core_import::join_member(),
        LookupMessage => core_import::lookup_message(),
        LookupPage => core_import::lookup_page(),
        MarkChannel => core_import::mark_channel(),
        MergeReactions => core_import::merge_reactions(),
        MoveBatch => core_import::move_batch(),
        MoveFiles => core_import::move_files(),
        MoveMessages => core_import::move_messages(),
        MoveOwner => core_import::move_owner(),
        MovePosts => core_import::move_posts(),
        MoveReactions => core_import::move_reactions(),
        MoveReads => core_import::move_reads(),
        MoveReplies => core_import::move_replies(),
        PinMentions => core_import::pin_mentions(),
        PinMessage => core_import::pin_message(),
        PinMoves => core_import::pin_moves(),
        PinSync => core_import::pin_sync(),
        PinUpload => core_import::pin_upload(),
        PinZip => core_import::pin_zip(),
        Placeholder => core_import::placeholder(),
        Profile => core_import::profile(),
        QueuedFiles => core_import::queued_files(),
        React => core_import::react(),
        ReadSync => core_import::read_sync(),
        ReadZip => core_import::read_zip(),
        RecheckCandidates => core_import::recheck_candidates(),
        RemoveHistory => core_import::remove_history(),
        RemoveMessage => core_import::remove_message(),
        RemoveName => core_import::remove_name(),
        RestoreReplies => core_import::restore_replies(),
        RewriteMentions => core_import::rewrite_mentions(),
        SavedMessage => core_import::saved_message(),
        TransferMembers => core_import::transfer_members(),
        Unreact => core_import::unreact(),
    }
}

#[async_trait::async_trait]
impl Host for Backend {
    async fn query_core(
        &self,
        tx: &mut Transaction<'_>,
        command: CoreCommand,
        params: &[&str],
    ) -> Result<Vec<Value>, Error> {
        Ok(apps::query(tx, sql(command), params).await?)
    }

    async fn execute_core(
        &self,
        tx: &mut Transaction<'_>,
        command: CoreCommand,
        params: &[&str],
    ) -> Result<(), Error> {
        let mut query = toasty::sql::statement(sql(command));
        for &param in params {
            query = query.bind(param);
        }
        query.exec(tx).await.map_err(AppError::from)?;
        Ok(())
    }

    fn classify_database_error(&self, error: toasty::Error) -> Error {
        AppError::from(error).into()
    }
    async fn no_store(&self, response: Response) -> Response {
        apps::no_store(response).await
    }
    fn error_response(&self, error: Error) -> Response {
        AppError::from(error).into_response()
    }
    fn restricted(&self) -> bool {
        core_import::restricted()
    }
    fn record_step(&self, step: &str, status: &'static str, duration_secs: f64) {
        metrics::record_slack_import_step(step, status, duration_secs);
    }
    fn normalize_emoji(&self, value: &str) -> Result<String, Error> {
        Ok(validation::normalize_and_validate_emoji(value)?)
    }
    fn validate_channel_name(&self, value: &str) -> Result<(), Error> {
        Ok(validation::validate_channel_name(value)?)
    }
    fn sanitize_user_name(&self, candidate: &str, fallback: &str) -> String {
        auth::sanitize_for_user_name(candidate, fallback)
    }
    fn sanitize_display_name(&self, candidate: &str, fallback: &str) -> String {
        auth::sanitize_for_display_name(candidate, fallback)
    }
    fn is_mention_boundary(&self, value: char) -> bool {
        notifications::is_mention_boundary(value)
    }

    async fn lock_members(&self, tx: &mut Transaction<'_>, people: &[&str]) -> Result<(), Error> {
        Ok(e2ee_channels::lock_members(tx, people).await?)
    }
    async fn lock_members_batch(
        &self,
        tx: &mut Transaction<'_>,
        people: &[&str],
    ) -> Result<(), Error> {
        Ok(e2ee_channels::lock_members_batch(tx, people).await?)
    }
    async fn lock_membership_users(
        &self,
        tx: &mut Transaction<'_>,
        people: &[&str],
    ) -> Result<(), Error> {
        Ok(e2ee_channels::lock_membership_users(tx, people).await?)
    }
    async fn lock_encryption(
        &self,
        tx: &mut Transaction<'_>,
        channel: &str,
    ) -> Result<bool, Error> {
        Ok(e2ee_channels::lock_encryption(tx, channel).await?)
    }
    async fn is_workspace_admin(
        &self,
        tx: &mut Transaction<'_>,
        user: &str,
        dev_auth_enabled: bool,
    ) -> Result<bool, Error> {
        Ok(auth::rbac::is_workspace_admin(tx, user, dev_auth_enabled).await?)
    }
    async fn guest(&self, tx: &mut Transaction<'_>, user: &str) -> Result<bool, Error> {
        Ok(apps::events::guest(tx, user).await?)
    }
    async fn human(&self, tx: &mut Transaction<'_>, user: &str) -> Result<(), Error> {
        Ok(apps::human_by_id(tx, user).await?)
    }

    fn render_slack_components(
        &self,
        payload: &Value,
        resolver: &(dyn Resolver + Sync),
    ) -> Option<Document> {
        struct Forward<'a>(&'a dyn Resolver);
        impl Resolver for Forward<'_> {
            fn user_name(&self, value: &str) -> Option<String> {
                self.0.user_name(value)
            }
            fn channel_name(&self, value: &str) -> Option<String> {
                self.0.channel_name(value)
            }
        }
        components::slack_message(payload, &Forward(resolver), "slack_import")
            .ok()?
            .doc
    }

    fn encode_legacy_card(&self, payload: Value) -> Option<String> {
        serde_json::from_value::<cards::MessageCard>(payload)
            .ok()?
            .encode()
            .ok()
    }
    fn normalize_color(&self, value: &str) -> Option<String> {
        cards::normalize_color(value)
    }
    fn validate_upload_mime(&self, mime: &str) -> Result<(), Error> {
        Ok(citadel_media::attachment_upload::validate_upload_mime(mime).map_err(AppError::from)?)
    }
    async fn verify_object(
        &self,
        client: &Client,
        bucket: &str,
        key: &str,
        size: i64,
        mime: &str,
    ) -> Result<(), Error> {
        Ok(
            citadel_media::storage::verify_uploaded_object(client, bucket, key, size, mime)
                .await
                .map_err(AppError::from)?,
        )
    }
    async fn delete_object(&self, client: &Client, bucket: &str, key: &str) -> Result<(), Error> {
        Ok(
            citadel_media::storage::delete_storage_object(client, bucket, key)
                .await
                .map_err(AppError::from)?,
        )
    }
    async fn presign_put(
        &self,
        client: &Client,
        bucket: &str,
        key: &str,
        size: i64,
        mime: &str,
        expires: Duration,
        public_endpoint: Option<&str>,
    ) -> Result<String, Error> {
        Ok(citadel_media::storage::generate_presigned_put_url(
            client,
            bucket,
            key,
            size,
            mime,
            expires,
            public_endpoint,
        )
        .await
        .map_err(AppError::from)?)
    }
}
