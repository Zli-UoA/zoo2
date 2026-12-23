#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn replace_mentions_matches_the_whole_name_first() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::link_tests::replace_mentions_matches_the_whole_name_first()
        })
        .await
    }

    #[tokio::test]
    async fn replace_mentions_skips_when_the_dotted_name_is_another_user() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::link_tests::replace_mentions_skips_when_the_dotted_name_is_another_user(
            )
        })
        .await
    }

    #[tokio::test]
    async fn replace_mentions_leaves_ambiguous_trailing_dots() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::link_tests::replace_mentions_leaves_ambiguous_trailing_dots()
        })
        .await
    }

    #[tokio::test]
    async fn replace_mentions_follows_mention_boundaries() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::link_tests::replace_mentions_follows_mention_boundaries()
        })
        .await
    }

    #[tokio::test]
    async fn manifest_scopes_cover_the_sync_and_bridge_features() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::link_tests::manifest_scopes_cover_the_sync_and_bridge_features()
        })
        .await
    }

    #[tokio::test]
    async fn manifest_subscribes_to_user_events_only_when_the_receiver_is_enabled() {
        crate::slack::test_support::run(async { citadel_slack::test_support::link_tests::manifest_subscribes_to_user_events_only_when_the_receiver_is_enabled() }).await
    }
}
