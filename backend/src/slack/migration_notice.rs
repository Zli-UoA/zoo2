#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn posts_only_ephemeral_and_checks_slack_result() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::migration_notice_tests::posts_only_ephemeral_and_checks_slack_result()
                .await
        })
        .await
    }

    #[tokio::test]
    async fn targets_only_author_and_correct_thread() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::migration_notice_tests::targets_only_author_and_correct_thread()
        })
        .await
    }

    #[tokio::test]
    async fn skips_bots_edits_deletes_and_system_events() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::migration_notice_tests::skips_bots_edits_deletes_and_system_events()
        })
        .await
    }
}
