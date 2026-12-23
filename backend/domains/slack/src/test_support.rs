use crate::WorkerState;
use std::future::Future;

#[async_trait::async_trait]
pub trait Fixtures: Send + Sync {
    fn max_pool_size(&self) -> usize;
    async fn connect(&self, url: &str, pool_size: usize) -> toasty::Result<toasty::Db>;
    fn worker_state(&self, db: toasty::Db) -> WorkerState;
}

tokio::task_local! { static FIXTURES: &'static dyn Fixtures; }

pub async fn with_fixtures<F: Future>(fixtures: &'static dyn Fixtures, work: F) -> F::Output {
    FIXTURES.scope(fixtures, work).await
}
pub(crate) fn configured_max_pool_size() -> usize {
    FIXTURES.with(|fixtures| fixtures.max_pool_size())
}
pub(crate) async fn init_db(url: &str) -> anyhow::Result<toasty::Db> {
    init_db_with_pool(url, configured_max_pool_size()).await
}
pub(crate) async fn init_db_with_pool(url: &str, pool_size: usize) -> anyhow::Result<toasty::Db> {
    let fixtures = FIXTURES.try_with(|fixtures| *fixtures)?;
    Ok(fixtures.connect(url, pool_size).await?)
}
pub(crate) fn worker_state(db: toasty::Db) -> anyhow::Result<WorkerState> {
    Ok(FIXTURES.try_with(|fixtures| fixtures.worker_state(db))?)
}

pub async fn with_runtime<F: Future>(runtime: crate::ports::Runtime, work: F) -> F::Output {
    crate::ports::with_host(runtime.0, work).await
}

pub fn reaction_emoji(name: &str) -> Option<String> {
    crate::convert::reaction_emoji(name)
}

pub mod worker {
    pub async fn release_job(
        s: &crate::WorkerState,
        id: &str,
        token: &str,
    ) -> Result<bool, crate::Error> {
        Box::pin(crate::worker::release_job(s, id, token)).await
    }
    pub async fn run_once(s: &crate::WorkerState) -> Result<bool, crate::Error> {
        Box::pin(crate::worker::run_once(s)).await
    }
    pub async fn run_once_until(
        s: &crate::WorkerState,
        stop: &mut crate::worker::Stop,
    ) -> Result<Step, crate::Error> {
        Box::pin(crate::worker::run_once_until(s, stop)).await
    }
    pub async fn run_job_once(s: &crate::WorkerState, id: &str) -> Result<bool, crate::Error> {
        Box::pin(crate::worker::run_job_once(s, id)).await
    }
    pub async fn cleanup(s: &crate::WorkerState) -> Result<(), crate::Error> {
        Box::pin(crate::worker::cleanup(s)).await
    }
    pub async fn orphan_files_once(
        s: &crate::WorkerState,
        team: &str,
    ) -> Result<bool, crate::Error> {
        Box::pin(crate::worker::orphan_files_once(s, team)).await
    }
    pub use crate::worker::Step;
}

pub mod sync {
    pub async fn run_once(s: &crate::WorkerState) -> Result<bool, crate::Error> {
        Box::pin(crate::sync::run_once(s)).await
    }
    pub async fn run_once_for_team(
        s: &crate::WorkerState,
        team: &str,
    ) -> Result<bool, crate::Error> {
        Box::pin(crate::sync::run_once_for_team(s, team)).await
    }
    pub fn claim_sql(wake: bool, team: bool) -> String {
        crate::sync::claim_sql(wake, team)
    }
    pub use crate::sync::{enqueue_team, request_channel};
}

pub mod link {
    pub async fn drain_team(db: &mut toasty::Db, team: &str) -> Result<(), crate::Error> {
        Box::pin(crate::link::drain_team(db, team)).await
    }
    pub async fn run_moves(db: &mut toasty::Db) -> Result<(), crate::Error> {
        Box::pin(crate::link::run_moves(db)).await
    }
    pub async fn move_content(
        tx: &mut toasty::Transaction<'_>,
        from: &str,
        to: &str,
    ) -> Result<(), crate::Error> {
        Box::pin(crate::link::move_content(tx, from, to)).await
    }
    pub async fn reassign(
        tx: &mut toasty::Transaction<'_>,
        team: &str,
        slack_user: &str,
        slack_user_name: &str,
        user: &str,
    ) -> Result<(), crate::Error> {
        Box::pin(crate::link::reassign(
            tx,
            team,
            slack_user,
            slack_user_name,
            user,
        ))
        .await
    }
    pub async fn reconcile_team(
        tx: &mut toasty::Transaction<'_>,
        team: &str,
    ) -> Result<(), crate::Error> {
        Box::pin(crate::link::reconcile_team(tx, team)).await
    }
}

pub mod owner {
    pub async fn apply(
        tx: &mut toasty::Transaction<'_>,
        team: &str,
        slack_channel: &str,
    ) -> Result<i64, crate::Error> {
        Box::pin(crate::owner::apply(tx, team, slack_channel)).await
    }
}

pub use crate::api_import::tests as api_import_tests;
pub use crate::backfill_forwards::tests as backfill_forwards_tests;
pub use crate::hints::tests as hints_tests;
pub use crate::import::tests as import_tests;
pub use crate::legacy_card::tests as legacy_card_tests;
pub use crate::link::tests as link_tests;
pub use crate::local::tests as local_tests;
pub use crate::migration_notice::tests as migration_notice_tests;
pub use crate::sync::tests as sync_tests;
pub use crate::worker::duplicate_files_only_fill_downloadable_metadata;
pub use crate::worker::tests as worker_tests;
