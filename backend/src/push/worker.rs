#[cfg(test)]
#[path = "../../domains/calls/tests/fixtures/notify_worker.rs"]
mod calls_fixture;

#[cfg(test)]
#[path = "../../domains/core/tests/fixtures/notify_worker.rs"]
mod core_fixture;

pub use citadel_notify::push::worker::*;

use tokio::sync::watch;

pub async fn metrics(db: toasty::Db) -> String {
    citadel_notify::push::worker::metrics(db, crate::metrics::render_prometheus).await
}

pub async fn worker_until(db: toasty::Db, url: String, stop: watch::Receiver<bool>) {
    citadel_notify::push::worker::worker_until(db, || listen(&url), stop).await;
}

async fn listen(url: &str) -> anyhow::Result<WakeStream> {
    let listener = crate::db::connect_raw_listener(url).await?;
    listener.client.batch_execute("LISTEN zoo_notify").await?;
    Ok(Box::pin(futures_util::stream::unfold(
        listener,
        |mut listener| async move {
            listener.notifications.recv().await?;
            Some(((), listener))
        },
    )))
}

#[cfg(test)]
#[path = "../../tests/notify/api.rs"]
pub(crate) mod budget;

#[cfg(test)]
mod tests {
    use super::{calls_fixture, core_fixture, dedicated};
    use crate::apps;

    #[tokio::test]
    #[ignore = "Dedicated empty PostgreSQL"]
    async fn sweep_repairs_join_before_blocked_outbox() -> anyhow::Result<()> {
        if !dedicated() {
            let status = std::process::Command::new(std::env::current_exe()?)
                .args(["sweep_repairs_join_before_blocked_outbox", "--ignored"])
                .env("ZOO_NOTIFY_MODE", "dedicated")
                .status()?;
            anyhow::ensure!(status.success());
            return Ok(());
        }
        let mut db = crate::db::init_db(&std::env::var("DATABASE_URL")?).await?;
        let mut peer = db.clone();
        let key = uuid::Uuid::new_v4().to_string();
        for sql in [
            core_fixture::INSERT_SWEEP_TEST_USER,
            core_fixture::INSERT_PRIVATE_TEST_CHANNEL,
            calls_fixture::INSERT_SWEEP_TEST_PRESENCE,
            calls_fixture::INSERT_SWEEP_TEST_INVITES,
        ] {
            toasty::sql::statement(sql).bind(&key).exec(&mut db).await?;
        }
        let mut guard = peer.transaction().await?;
        toasty::sql::statement("LOCK TABLE notify_jobs IN ACCESS EXCLUSIVE MODE")
            .exec(&mut guard)
            .await?;
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_secs(1),
                crate::routes::call_invites::sweep(&mut db)
            )
            .await
            .is_err()
        );
        let repaired=apps::one(&mut guard,"SELECT to_json(joined_at IS NOT NULL)::text FROM call_invites WHERE channel_id=$1 AND status='accepted'",&[&key]).await?;
        guard.commit().await?;
        for sql in [
            core_fixture::DELETE_TEST_CHANNEL,
            core_fixture::DELETE_TEST_USER,
        ] {
            toasty::sql::statement(sql).bind(&key).exec(&mut db).await?;
        }
        assert_eq!(repaired, true);
        Ok(())
    }
}
