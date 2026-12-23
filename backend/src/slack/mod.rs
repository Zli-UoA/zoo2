use std::future::Future;

pub mod backfill_forwards;
pub mod convert;
pub mod crypto;
pub mod events;
#[cfg(test)]
mod link;
pub mod local;

mod ports;
pub mod reformat;
pub mod sync;
pub mod worker;

use crate::{
    config::{S3Config, SlackWorkerConfig},
    error::AppError,
    state::AppState,
};
pub use citadel_slack::{
    RESOLVE_FORWARDS_SQL, attachment_id, channel_id, export, is_valid_ts, message_id, user_id,
};

async fn with_host<F: Future>(future: F) -> F::Output {
    citadel_slack::ports::with_host(&ports::HOST, future).await
}

fn storage(source: &S3Config) -> citadel_slack::S3Config {
    citadel_slack::S3Config {
        endpoint: source.endpoint.clone(),
        public_endpoint: source.public_endpoint.clone(),
        bucket: source.bucket.clone(),
        region: source.region.clone(),
        force_path_style: source.force_path_style,
        presigned_put_expiry_secs: source.presigned_put_expiry_secs,
        max_file_size: source.max_file_size,
    }
}

#[derive(Clone)]
pub struct WorkerState(citadel_slack::WorkerState);
impl WorkerState {
    pub fn domain_state(&self) -> &citadel_slack::WorkerState {
        &self.0
    }

    pub fn new(db: toasty::Db, config: SlackWorkerConfig) -> Self {
        Self(citadel_slack::WorkerState::new(
            db,
            crate::storage::create_s3_client(&config.s3),
            storage(&config.s3),
            config.slack,
            config.dev_auth_enabled,
        ))
    }
}

pub trait WorkerSource {
    fn worker_state(&self) -> WorkerState;
}
impl WorkerSource for WorkerState {
    fn worker_state(&self) -> WorkerState {
        self.clone()
    }
}
impl WorkerSource for AppState {
    fn worker_state(&self) -> WorkerState {
        let mut config = self.config.slack.clone();
        config.client_id = None;
        config.client_secret = None;
        config.signing_secret = None;
        config.oauth_redirect_url = None;
        WorkerState(citadel_slack::WorkerState::new(
            self.db.clone(),
            self.s3_client.clone(),
            storage(&self.config.s3),
            config,
            self.config.dev_auth_enabled,
        ))
    }
}

struct Authenticate(AppState);
#[async_trait::async_trait]
impl citadel_slack::Authenticate for Authenticate {
    async fn user_id(
        &self,
        headers: &axum::http::HeaderMap,
    ) -> Result<String, citadel_slack::Error> {
        Ok(crate::auth::AuthUser::from_headers(headers, &self.0)
            .await?
            .id)
    }
}

fn http_state(state: &AppState) -> citadel_slack::WorkerState {
    citadel_slack::WorkerState::new(
        state.db.clone(),
        state.s3_client.clone(),
        storage(&state.config.s3),
        state.config.slack.clone(),
        state.config.dev_auth_enabled,
    )
}

pub(crate) fn router(state: &AppState) -> axum::Router<AppState> {
    citadel_slack::router(
        http_state(state),
        std::sync::Arc::new(Authenticate(state.clone())),
        &ports::HOST,
    )
}

pub(crate) async fn lock_message_id_reservation(
    tx: &mut toasty::Transaction<'_>,
    ids: &[String],
) -> Result<(), AppError> {
    Ok(with_host(citadel_slack::lock_message_id_reservation(tx, ids)).await?)
}
pub(crate) async fn retain_file_names(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
) -> Result<(), AppError> {
    Ok(with_host(citadel_slack::retain_file_names(tx, id)).await?)
}
pub(crate) async fn reserved(tx: &mut toasty::Transaction<'_>, id: &str) -> Result<bool, AppError> {
    Ok(with_host(citadel_slack::reserved(tx, id)).await?)
}
/// 専用ワーカーと同じ権限で動かす保守コマンドも、Slack 通信前に接続先の権限を確認する。
pub async fn worker_database(database_url: &str) -> anyhow::Result<toasty::Db> {
    check_worker_database(crate::db::init_db(database_url)).await
}

pub async fn delivery_database(database_url: &str) -> anyhow::Result<toasty::Db> {
    check_worker_database(crate::db::init_worker_db(database_url, "zoo-slack-worker")).await
}

async fn check_worker_database(
    connect: impl Future<Output = toasty::Result<toasty::Db>>,
) -> anyhow::Result<toasty::Db> {
    match std::env::var("SLACK_CORE_MODE").as_deref() {
        Ok("restricted") => citadel_core::import::use_restricted_role(),
        Err(std::env::VarError::NotPresent) | Ok("embedded") => (),
        _ => anyhow::bail!("SLACK_CORE_MODE must be embedded or restricted"),
    }
    let mut db = connect.await?;
    if citadel_core::import::restricted() {
        let mut tx = db.transaction().await?;
        let row=crate::apps::one(
            &mut tx,
            "SELECT json_build_object('ready',current_user='zoo_slack_worker'
               AND NOT has_any_column_privilege('messages','UPDATE,INSERT')
               AND NOT has_column_privilege('messages','forwarded_message_ids','SELECT')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.fill_forwards(text,text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_any_column_privilege('slack_import_approvals','UPDATE,INSERT')
               AND NOT has_table_privilege('slack_import_approvals','DELETE,TRUNCATE')
               AND NOT has_column_privilege('slack_link_moves','cursors','UPDATE')
               AND NOT has_column_privilege('slack_link_moves','linked_at','UPDATE')
               AND to_regprocedure('slack_private.join_member(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.join_member(text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_column_privilege('slack_import_jobs','storage_key','UPDATE')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.forwards(text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('public.guard_slack_upload_key()') IS NOT NULL
               AND has_schema_privilege('slack_private','USAGE')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.create_channel(text,text,text,text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.queued_files(text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.pin_upload(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_column_privilege('slack_import_jobs','total_messages','UPDATE')
               AND to_regprocedure('slack_private.finish_zip(text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.finish_zip(text,text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_column_privilege('slack_import_jobs','status','UPDATE')
               AND NOT has_column_privilege('slack_import_jobs','lease_token','UPDATE')
               AND NOT has_column_privilege('slack_import_jobs','lease_until','UPDATE')
               AND NOT has_column_privilege('slack_private.exports','status','UPDATE')
               AND NOT has_any_column_privilege('slack_files','INSERT')
               AND NOT has_column_privilege('slack_files','slack_channel_id','UPDATE')
               AND NOT has_column_privilege('slack_files','uploader_id','UPDATE')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.refresh_names(text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.move_queued_files(text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text)') IS NULL
               AND to_regprocedure('slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text,text)') IS NULL
               AND NOT has_column_privilege('slack_files','upload_scope','UPDATE')
               AND to_regprocedure('slack_private.zip_removed(text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.zip_removed(text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.reserve_upload(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.upload_verified(text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.upload_verified(text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.remove_history(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.remove_history(text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.rewrite_mentions(text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.rewrite_mentions(text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.saved_message(text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.finish_import(text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.lookup_message(text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.lookup_message(text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.lookup_page(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.lookup_page(text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.edit_message(text,text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.edit_message(text,text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.remove_message(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.remove_message(text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.archive_channels(text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.archive_channels(text,text,text,text)'),'EXECUTE'),false)
               AND NOT has_any_column_privilege('slack_private.import_map','INSERT')
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.record_map(text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.recheck_candidates(text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.pin_zip(text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.unreact(text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.unreact(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.unreact(text,text,text,text)') IS NULL
               AND to_regprocedure('slack_private.react(text,text,text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.react(text,text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.placeholder(text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.placeholder(text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.profile(text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.profile(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.advance_version(text,text,text,text,text,text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.advance_version(text,text,text,text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.restore_replies(text,text,text,text,text,text)'),'EXECUTE'),false)
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.transfer_members(text,text)'),'EXECUTE'),false)
               AND to_regprocedure('slack_private.move_members(text,text)') IS NULL
               AND to_regprocedure('slack_private.remove_members(text,text)') IS NULL
               AND to_regprocedure('slack_private.epoch(text,text)') IS NULL
               AND COALESCE(has_function_privilege(to_regprocedure('slack_private.apply_message(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text)'),'EXECUTE'),false))::text",
            &[],
        ).await?;
        anyhow::ensure!(
            row["ready"] == true,
            "Slack worker database role or commands are not configured"
        );
        tx.commit().await?;
    }
    Ok(db)
}

#[cfg(test)]
mod test_support;

#[cfg(test)]
mod api_import;

#[cfg(test)]
mod hints;

#[cfg(test)]
mod import;

#[cfg(test)]
mod legacy_card;

#[cfg(test)]
mod migration_notice;

/// Backend composition handle for Slack. The domain controls the exposed operations.
pub fn runtime() -> citadel_slack::ports::Runtime {
    citadel_slack::ports::Runtime::new(&ports::HOST)
}
