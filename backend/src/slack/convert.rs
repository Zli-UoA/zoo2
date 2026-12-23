pub use citadel_slack::convert::*;

#[cfg(test)]
mod tests {
    use citadel_slack::test_support::reaction_emoji;

    #[tokio::test]
    async fn normalizes_reaction_names() {
        crate::slack::test_support::run(async {
            assert_eq!(reaction_emoji("+1::skin-tone-2").as_deref(), Some("👍"));
            assert_eq!(
                reaction_emoji("partyparrot").as_deref(),
                Some(":partyparrot:")
            );
            assert_eq!(reaction_emoji("bad name!"), None);
        })
        .await;
    }
}
