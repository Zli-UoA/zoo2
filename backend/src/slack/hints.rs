#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn collect_apply_users_matches_write_branches() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::hints_tests::collect_apply_users_matches_write_branches()
        })
        .await
    }
    #[tokio::test]
    #[ignore = "requires SLACK_IMPORT_TEST_DATABASE_URL"]
    async fn hints_process_evicts_preresolved_users_from_context_when_apply_fails()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::hints_tests::hints_process_evicts_preresolved_users_from_context_when_apply_fails()).await
    }
}
