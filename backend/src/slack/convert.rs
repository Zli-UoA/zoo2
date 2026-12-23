pub use citadel_slack::convert::*;

/// Slack のリアクション名 (`+1::skin-tone-2` など) を zoo の絵文字表記に正規化する
pub fn reaction_emoji(name: &str) -> Option<String> {
    let base = name.split("::").next().unwrap_or(name).to_ascii_lowercase();
    crate::validation::normalize_and_validate_emoji(&format!(":{base}:")).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_reaction_names() {
        assert_eq!(reaction_emoji("+1::skin-tone-2").as_deref(), Some("👍"));
        assert_eq!(
            reaction_emoji("partyparrot").as_deref(),
            Some(":partyparrot:")
        );
        assert_eq!(reaction_emoji("bad name!"), None);
    }
}
