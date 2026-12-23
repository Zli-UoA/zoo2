use super::{WorkerState, storage, with_host};
use crate::config::S3Config;
pub use citadel_slack::local::{configured, init_client};

pub fn storage_scope(config: &S3Config) -> String {
    citadel_slack::local::storage_scope(&storage(config))
}

#[cfg(unix)]
pub async fn serve(state: WorkerState) -> anyhow::Result<()> {
    with_host(citadel_slack::local::serve(state.0)).await
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn private_socket_timeout_covers_the_shared_operation_deadline() -> anyhow::Result<()> {
        crate::slack::test_support::run(async { citadel_slack::test_support::local_tests::private_socket_timeout_covers_the_shared_operation_deadline() }).await
    }

    #[tokio::test]
    #[ignore = "run explicitly with the isolated Slack worker database in CI"]
    async fn rejects_mismatched_team_before_calling_slack() -> anyhow::Result<()> {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::local_tests::rejects_mismatched_team_before_calling_slack()
                .await
        })
        .await
    }
}
