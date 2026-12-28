//! 暗号化チャンネルの送信に付ける平文の `mentions`（docs/e2ee.md の「メッセージ」）。
//!
//! サーバーは暗号化した本文を読めないので、平文チャンネルでサーバーが本文から作るのと同じ規則
//! （`backend/domains/notify/src/notifications.rs` の `extract_mentions`）で、送信側が作る。React の
//! `components/chat/messages/mentions.ts` の `encryptedMentions` と同じ。

use std::collections::{BTreeSet, HashMap};

/// 暗号化チャンネルに投稿するときの通知先。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Mentions {
    /// メンションしたユーザー ID（昇順、重複なし）。
    pub user_ids: Vec<String>,
    /// Zoo 内だけに通知する user_ids の部分集合。暗号文内のメンション一覧には加えない。
    pub warm_user_ids: Vec<String>,
    /// `@channel`。
    pub channel: bool,
    /// `@here`。
    pub here: bool,
}

/// ユーザー名の末尾から外す句読点（`backend/domains/notify/src/notifications.rs` の `PUNCTUATION` と同じ）。
const PUNCTUATION: &[char] = &['.', ',', '!', '?', ':', ';', '。', '、', '！', '？'];

/// `@` の直前に来てよい文字（行頭のほか）。`backend/domains/notify/src/notifications.rs` の `is_mention_boundary` と同じ。
fn is_boundary(prev: char) -> bool {
    prev.is_whitespace()
        || matches!(
            prev,
            '(' | '[' | '{' | '<' | '（' | '「' | '『' | '"' | '\'' | '。' | '、'
        )
}

// URL の文字は ASCII に限られるため、検出した URL のバイト数は文字数と同じ。
// 表示と同じ位置で URL を終え、閉じ括弧の外にある @@ は宛先に残す。
fn mention_urls(content: &str) -> impl Iterator<Item = std::ops::Range<usize>> + '_ {
    let mut end = 0;
    content
        .char_indices()
        .enumerate()
        .filter_map(move |(i, (byte, ch))| {
            if i < end || !matches!(ch, 'h' | 'H') {
                return None;
            }
            end = i + crate::mfm::leading_url(&content[byte..])?.len();
            Some(i..end)
        })
}

/// 本文の描画で独立したテキストになる MFM の装飾の内側でも、@@ の宛先を保つ。
fn follows_mfm_decoration(before: &[char]) -> bool {
    matches!(
        before,
        [.., '*', '*']
            | [.., '~', '~']
            | [.., '<', 'b' | 'i' | 's', '>']
            | [.., '<', 's', 'm', 'a', 'l', 'l', '>']
            | [.., '<', 'c', 'e', 'n', 't', 'e', 'r', '>']
    )
}

fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')
}

pub(crate) fn invalid_warm_suffix(c: char) -> bool {
    matches!(c, '@' | '＠' | '０'..='９' | 'Ａ'..='Ｚ' | 'ａ'..='ｚ' | '＿' | '－' | '．')
}

/// 本文の `@name`、`@@name`、`@channel`、`@here` から `mentions` を作る。
///
/// `users` は `(ユーザー ID, ユーザー名)`。ユーザー名は、語のまま、なければ末尾の句読点を外して引く。
/// 引けない名前は入れない。`@channel` と `@here` は大文字と小文字を区別しない。
pub fn encrypted_mentions<'a>(
    content: &str,
    users: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Mentions {
    let by_name: HashMap<&str, &str> = users.into_iter().map(|(id, name)| (name, id)).collect();
    let chars: Vec<char> = content.chars().collect();
    let mut user_ids = BTreeSet::new();
    let mut ordinary = BTreeSet::new();
    let mut mentions = Mentions::default();
    let mut i = 0;
    let mut urls = mention_urls(content).peekable();
    while i < chars.len() {
        let warm = chars.get(i + 1) == Some(&'@');
        if chars[i] == '@'
            && (i == 0
                || is_boundary(chars[i - 1])
                || (warm && follows_mfm_decoration(&chars[..i])))
        {
            if warm {
                while urls.next_if(|url| url.end <= i).is_some() {}
                if urls.peek().is_some_and(|url| url.contains(&i)) {
                    i += 2;
                    continue;
                }
            }
            let start = i + 1 + usize::from(warm);
            let mut end = start;
            while end < chars.len() && is_name_char(chars[end]) {
                end += 1;
            }
            if warm && chars.get(end).copied().is_some_and(invalid_warm_suffix) {
                i = end;
                continue;
            }
            if end > start {
                let raw: String = chars[start..end].iter().collect();
                let trimmed = raw.trim_end_matches(PUNCTUATION);
                if trimmed.eq_ignore_ascii_case("channel") {
                    mentions.channel |= !warm;
                } else if trimmed.eq_ignore_ascii_case("here") {
                    mentions.here |= !warm;
                } else if let Some(id) = by_name.get(raw.as_str()).or_else(|| by_name.get(trimmed))
                {
                    user_ids.insert((*id).to_owned());
                    if !warm {
                        ordinary.insert(*id);
                    }
                }
                i = end;
                continue;
            }
        }
        i += 1;
    }
    mentions.user_ids = user_ids.into_iter().collect();
    if !mentions.channel && !mentions.here {
        mentions.warm_user_ids = mentions
            .user_ids
            .iter()
            .filter(|id| !ordinary.contains(id.as_str()))
            .cloned()
            .collect();
    }
    mentions
}

#[cfg(test)]
mod tests {
    use super::*;

    const USERS: [(&str, &str); 3] = [("u1", "alice"), ("u2", "bob.k"), ("u3", "carol")];

    #[test]
    fn finds_users_channel_and_here_like_the_server() {
        let mentions = encrypted_mentions("@alice と @bob.k. @Channel (@here) @nobody", USERS);
        assert_eq!(mentions.user_ids, vec!["u1", "u2"]);
        assert!(mentions.channel);
        assert!(mentions.here);
    }

    #[test]
    fn mfm_decoration_preserves_warm_recipients() {
        assert_eq!(
            encrypted_mentions("**@@alice** ~~@@bob.k~~ <b>@@carol</b> **@@here**", USERS),
            encrypted_mentions("@@alice @@bob.k @@carol", USERS)
        );
        assert_eq!(
            encrypted_mentions(
                "https://example.org/~~@@alice HTTP://a.co/(@@bob.k) ~~@@carol~~",
                USERS
            ),
            encrypted_mentions("@@carol", USERS)
        );
        assert_eq!(
            encrypted_mentions(
                "[資料](https://example.org/a(b))~~@@alice~~ https://example.org/(b[c])~~@@carol~~",
                USERS
            ),
            encrypted_mentions("@@alice", USERS)
        );
        assert_eq!(
            encrypted_mentions("@@.", [("dot", ".")]).warm_user_ids,
            ["dot"]
        );
    }

    #[test]
    fn warm_mentions_exclude_broadcasts_and_any_ordinary_occurrence() {
        let mentions = encrypted_mentions("@@alice @@bob.k @carol @bob.k @@carol", USERS);
        assert_eq!(mentions.user_ids, ["u1", "u2", "u3"]);
        assert_eq!(mentions.warm_user_ids, ["u1"]);
        assert!(
            encrypted_mentions("@channel @@alice", USERS)
                .warm_user_ids
                .is_empty()
        );
    }

    #[test]
    fn ignores_mail_addresses_and_unknown_names() {
        let mentions = encrypted_mentions(
            "mail carol@example.com, @dave @@here @@CHANNEL @@alice@remote @@alice１ @@@alice",
            USERS,
        );
        assert_eq!(mentions, Mentions::default());
    }

    #[test]
    fn deduplicates_and_sorts() {
        let mentions = encrypted_mentions("@carol @alice、@carol！", USERS);
        assert_eq!(mentions.user_ids, vec!["u1", "u3"]);
    }
}
