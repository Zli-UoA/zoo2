#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn matches_the_previous_import() {
        crate::slack::test_support::run(async {
            citadel_slack::test_support::legacy_card_tests::matches_the_previous_import()
        })
        .await
    }
}
