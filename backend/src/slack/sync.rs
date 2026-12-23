use super::WorkerState;
pub async fn worker(state: WorkerState) {
    super::runtime().run_sync(state.0).await;
}
#[cfg(test)]
mod tests {
    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn api_sync_serializes_with_channel_encryption() -> anyhow::Result<()> {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::sync_tests::api_sync_serializes_with_channel_encryption()
                .await
        })
        .await
    }

    #[tokio::test]
    async fn compares_timestamps_numerically() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::sync_tests::compares_timestamps_numerically()
        })
        .await
    }
}
