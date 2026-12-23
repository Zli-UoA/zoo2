#[cfg(test)]
mod tests {
    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn api_creator_lock_does_not_invert_member_order_against_e2ee() -> anyhow::Result<()> {
        crate::slack::test_support::run(async { citadel_slack::test_support::api_import_tests::api_creator_lock_does_not_invert_member_order_against_e2ee().await }).await
    }
    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn api_api_and_zip_api_imports_resolve_users_in_a_shared_stable_order()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::api_import_tests::api_api_and_zip_api_imports_resolve_users_in_a_shared_stable_order()).await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn resolve_members_waits_for_the_link_lock_before_touching_user_rows()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::api_import_tests::resolve_members_waits_for_the_link_lock_before_touching_user_rows()).await
    }
}
