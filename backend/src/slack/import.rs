#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn prefixed_name_stays_within_the_channel_name_limit() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::import_tests::prefixed_name_stays_within_the_channel_name_limit()
        })
        .await
    }
}
