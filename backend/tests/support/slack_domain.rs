#![allow(dead_code, unused_imports)]

use backend::{
    error::AppError,
    slack::{WorkerSource, runtime},
};

async fn with_host<F: std::future::Future>(work: F) -> F::Output {
    citadel_slack::test_support::with_runtime(runtime(), work).await
}

pub mod worker {
    use super::*;
    pub use citadel_slack::test_support::worker::Step;
    use tokio::sync::watch::Receiver as WatchReceiver;
    type Stop = WatchReceiver<bool>;
    pub async fn release_job(
        s: &impl WorkerSource,
        id: &str,
        token: &str,
    ) -> Result<bool, AppError> {
        Ok(with_host(citadel_slack::test_support::worker::release_job(
            s.worker_state().domain_state(),
            id,
            token,
        ))
        .await?)
    }
    pub async fn run_once(s: &impl WorkerSource) -> Result<bool, AppError> {
        Ok(with_host(citadel_slack::test_support::worker::run_once(
            s.worker_state().domain_state(),
        ))
        .await?)
    }
    pub async fn run_once_until(s: &impl WorkerSource, stop: &mut Stop) -> Result<Step, AppError> {
        Ok(
            with_host(citadel_slack::test_support::worker::run_once_until(
                s.worker_state().domain_state(),
                stop,
            ))
            .await?,
        )
    }
    pub async fn run_job_once(s: &impl WorkerSource, id: &str) -> Result<bool, AppError> {
        Ok(with_host(citadel_slack::test_support::worker::run_job_once(
            s.worker_state().domain_state(),
            id,
        ))
        .await?)
    }
    pub async fn cleanup(s: &impl WorkerSource) -> Result<(), AppError> {
        Ok(with_host(citadel_slack::test_support::worker::cleanup(
            s.worker_state().domain_state(),
        ))
        .await?)
    }
    pub async fn orphan_files_once(s: &impl WorkerSource, team: &str) -> Result<bool, AppError> {
        Ok(
            with_host(citadel_slack::test_support::worker::orphan_files_once(
                s.worker_state().domain_state(),
                team,
            ))
            .await?,
        )
    }
}

pub mod sync {
    use super::*;
    pub use citadel_slack::test_support::sync::claim_sql;
    pub async fn run_once(s: &impl WorkerSource) -> Result<bool, AppError> {
        Ok(with_host(citadel_slack::test_support::sync::run_once(
            s.worker_state().domain_state(),
        ))
        .await?)
    }
    pub async fn run_once_for_team(s: &impl WorkerSource, team: &str) -> Result<bool, AppError> {
        Ok(
            with_host(citadel_slack::test_support::sync::run_once_for_team(
                s.worker_state().domain_state(),
                team,
            ))
            .await?,
        )
    }
    pub async fn enqueue_team(
        tx: &mut toasty::Transaction<'_>,
        team: &str,
    ) -> Result<(), AppError> {
        Ok(with_host(citadel_slack::test_support::sync::enqueue_team(tx, team)).await?)
    }
    pub async fn request_channel(
        tx: &mut toasty::Transaction<'_>,
        team: &str,
        channel: &str,
    ) -> Result<(), AppError> {
        Ok(
            with_host(citadel_slack::test_support::sync::request_channel(
                tx, team, channel,
            ))
            .await?,
        )
    }
}

pub mod link {
    use super::*;
    pub async fn drain_team(db: &mut toasty::Db, team: &str) -> Result<(), AppError> {
        Ok(with_host(citadel_slack::test_support::link::drain_team(db, team)).await?)
    }
    pub async fn run_moves(db: &mut toasty::Db) -> Result<(), AppError> {
        Ok(with_host(citadel_slack::test_support::link::run_moves(db)).await?)
    }
    pub async fn move_content(
        tx: &mut toasty::Transaction<'_>,
        from: &str,
        to: &str,
    ) -> Result<(), AppError> {
        Ok(with_host(citadel_slack::test_support::link::move_content(
            tx, from, to,
        ))
        .await?)
    }
    pub async fn reassign(
        tx: &mut toasty::Transaction<'_>,
        team: &str,
        slack_user: &str,
        slack_user_name: &str,
        user: &str,
    ) -> Result<(), AppError> {
        Ok(with_host(citadel_slack::test_support::link::reassign(
            tx,
            team,
            slack_user,
            slack_user_name,
            user,
        ))
        .await?)
    }
    pub async fn reconcile_team(
        tx: &mut toasty::Transaction<'_>,
        team: &str,
    ) -> Result<(), AppError> {
        Ok(with_host(citadel_slack::test_support::link::reconcile_team(tx, team)).await?)
    }
}

pub mod owner {
    use super::*;
    pub async fn apply(
        tx: &mut toasty::Transaction<'_>,
        team: &str,
        slack_channel: &str,
    ) -> Result<i64, AppError> {
        Ok(with_host(citadel_slack::test_support::owner::apply(
            tx,
            team,
            slack_channel,
        ))
        .await?)
    }
}
