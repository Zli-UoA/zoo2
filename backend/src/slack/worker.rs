use super::WorkerState;
pub(crate) async fn worker_until(s: WorkerState, stop: tokio::sync::watch::Receiver<bool>) {
    super::runtime().run_imports(s.0, stop).await;
}

#[cfg(test)]
mod tests {
    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn concurrent_channel_imports_create_common_users_in_id_order() -> anyhow::Result<()> {
        crate::slack::test_support::run(async { citadel_slack::test_support::worker_tests::concurrent_channel_imports_create_common_users_in_id_order().await }).await
    }

    #[tokio::test]
    async fn read_limited_stops_at_the_limit() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::read_limited_stops_at_the_limit().await
        })
        .await
    }

    #[tokio::test]
    async fn allowed_file_url_compares_as_url() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::allowed_file_url_compares_as_url()
        })
        .await
    }

    #[tokio::test]
    async fn remove_orphan_zips_keeps_zips_in_use() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::remove_orphan_zips_keeps_zips_in_use()
        })
        .await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn zip_import_creator_lock_prevents_note_channel_deadlock() -> anyhow::Result<()> {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::zip_import_creator_lock_prevents_note_channel_deadlock()
                .await
        })
        .await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn zip_import_locks_members_before_plaintext_channel_check() -> anyhow::Result<()> {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::zip_import_locks_members_before_plaintext_channel_check()
                .await
        })
        .await
    }

    #[tokio::test]
    async fn sparse_later_profiles_keep_populated_placeholder_values() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::sparse_later_profiles_keep_populated_placeholder_values()
        })
        .await
    }

    #[tokio::test]
    async fn sparse_profiles_keep_fallback_and_generic_values_too() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::sparse_profiles_keep_fallback_and_generic_values_too()
        })
        .await
    }

    #[tokio::test]
    async fn sparse_profiles_do_not_enable_fallback_overwrites_of_profile_rows() {
        crate::slack::test_support::run(async { citadel_slack::test_support::worker_tests::sparse_profiles_do_not_enable_fallback_overwrites_of_profile_rows() }).await
    }

    #[tokio::test]
    async fn profile_rows_keep_the_handle_when_only_the_display_name_changes() {
        crate::slack::test_support::run(async { citadel_slack::test_support::worker_tests::profile_rows_keep_the_handle_when_only_the_display_name_changes() }).await
    }

    #[tokio::test]
    async fn initial_profile_source_records_what_supplied_the_name() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::initial_profile_source_records_what_supplied_the_name()
        })
        .await
    }

    #[tokio::test]
    async fn avatar_only_and_public_username_refreshes_preserve_both_name_and_avatar() {
        crate::slack::test_support::run(async { citadel_slack::test_support::worker_tests::avatar_only_and_public_username_refreshes_preserve_both_name_and_avatar() }).await
    }

    #[tokio::test]
    async fn bot_flag_is_sticky_but_b_prefix_always_wins() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::bot_flag_is_sticky_but_b_prefix_always_wins()
        })
        .await
    }

    #[tokio::test]
    async fn archive_fallback_names_come_only_from_public_channels() -> anyhow::Result<()> {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::archive_fallback_names_come_only_from_public_channels()
        })
        .await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn sparse_later_zip_profiles_do_not_blank_placeholders() -> anyhow::Result<()> {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::worker_tests::sparse_later_zip_profiles_do_not_blank_placeholders()
                .await
        })
        .await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn private_channel_fallback_names_never_reach_public_placeholders() -> anyhow::Result<()>
    {
        crate::slack::test_support::run(async { citadel_slack::test_support::worker_tests::private_channel_fallback_names_never_reach_public_placeholders().await }).await
    }
    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn later_profile_replaces_fallback_metadata_without_changing_mentions()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::worker_tests::later_profile_replaces_fallback_metadata_without_changing_mentions()).await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn channel_user_name_refresh_locks_real_and_placeholder_users_before_update()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::worker_tests::channel_user_name_refresh_locks_real_and_placeholder_users_before_update()).await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn zip_username_from_later_day_keeps_earlier_mentions_resolvable_after_link()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::worker_tests::zip_username_from_later_day_keeps_earlier_mentions_resolvable_after_link()).await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn separate_zip_import_keeps_existing_placeholder_mentions_resolvable_after_link()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::worker_tests::separate_zip_import_keeps_existing_placeholder_mentions_resolvable_after_link()).await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn zip_user_resolution_refreshes_linked_mapping_between_transactions()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::worker_tests::zip_user_resolution_refreshes_linked_mapping_between_transactions()).await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn whitespace_only_real_name_profile_accepts_a_later_username_fallback()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::worker_tests::whitespace_only_real_name_profile_accepts_a_later_username_fallback()).await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn sparse_profile_with_fallback_cannot_downgrade_a_profile_placeholder()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::worker_tests::sparse_profile_with_fallback_cannot_downgrade_a_profile_placeholder()).await
    }

    #[ignore = "requires an explicitly configured disposable SLACK_IMPORT_TEST_DATABASE_URL"]
    #[tokio::test]
    async fn initial_creation_with_an_empty_profile_records_unknown_or_fallback()
    -> anyhow::Result<()> {
        crate::slack::test_support::run(citadel_slack::test_support::worker_tests::initial_creation_with_an_empty_profile_records_unknown_or_fallback()).await
    }
}

#[cfg(test)]
#[tokio::test]
async fn duplicate_files_only_fill_downloadable_metadata() {
    crate::slack::test_support::run(async {
        citadel_slack::test_support::duplicate_files_only_fill_downloadable_metadata()
    })
    .await;
}
