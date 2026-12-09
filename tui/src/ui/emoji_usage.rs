//! 絵文字の使用回数（「よく使う絵文字」）と、リアクション候補の並び順。
//! Web・Android・iOS と同じく、2回以上使ったものを回数の多い順に出し、検索は名前の
//! 完全一致 → 前方一致 → 部分一致の順に並べる。保存は接続先とユーザーごとで、壊れた保存は無視する。
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};

/// 回数を保存する絵文字の上限。超えたら回数の少ないものから捨てる（Web と同じ）。
pub const MAX_TRACKED: usize = 200;
/// 直近の使用順として残す件数（同数のときの並びに使う）。
const MAX_RECENT: usize = 16;
/// 「よく使う」として出す件数。
pub const FREQUENT_LIMIT: usize = 8;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Usage {
    pub server: String,
    pub user: String,
    pub counts: HashMap<String, u32>,
    /// 新しい順。
    pub recent: Vec<String>,
}

pub fn path(dir: &Path) -> PathBuf {
    dir.join("emoji-usage.json")
}

pub fn load(path: &Path, server: &str, user: &str) -> Usage {
    let saved: Option<Usage> = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    match saved {
        Some(usage) if usage.server == server && usage.user == user => usage,
        _ => Usage {
            server: server.to_owned(),
            user: user.to_owned(),
            ..Usage::default()
        },
    }
}

pub fn save(path: &Path, usage: &Usage) {
    let Ok(bytes) = serde_json::to_vec(usage) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let temporary = path.with_extension("json.tmp");
    if std::fs::write(&temporary, bytes).is_ok() && std::fs::rename(&temporary, path).is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
}

impl Usage {
    /// `emoji` を1回使ったことを数える。上限を超えたら回数の少ないものから捨て、今回のものは残す。
    pub fn record(&mut self, emoji: &str) {
        if emoji.is_empty() || emoji.len() > 256 || emoji.starts_with("apub:") {
            return;
        }
        *self.counts.entry(emoji.to_owned()).or_insert(0) += 1;
        self.recent.retain(|value| value != emoji);
        self.recent.insert(0, emoji.to_owned());
        self.recent.truncate(MAX_RECENT);
        if self.counts.len() > MAX_TRACKED {
            let mut others: Vec<(String, u32)> = self
                .counts
                .iter()
                .filter(|(value, _)| value.as_str() != emoji)
                .map(|(value, count)| (value.clone(), *count))
                .collect();
            others.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)));
            let excess = self.counts.len() - MAX_TRACKED;
            for (value, _) in others.into_iter().take(excess) {
                self.counts.remove(&value);
            }
        }
    }

    /// 2回以上使ったものを、回数の多い順（同数なら最近使った方を先に）で返す。
    pub fn frequent(&self) -> Vec<String> {
        let mut values: Vec<&String> = self
            .counts
            .iter()
            .filter(|(_, count)| **count >= 2)
            .map(|(value, _)| value)
            .collect();
        let recency = |value: &String| {
            self.recent
                .iter()
                .position(|recent| recent == value)
                .unwrap_or(usize::MAX)
        };
        values.sort_by(|a, b| {
            self.counts[*b]
                .cmp(&self.counts[*a])
                .then_with(|| recency(a).cmp(&recency(b)))
                .then_with(|| a.cmp(b))
        });
        values.into_iter().cloned().collect()
    }
}

/// 検索の候補 1 件。`name` はコロンなしのショートコード、`emoji` は送る値（絵文字、または `:name:`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub name: String,
    pub emoji: String,
}

/// 検索語を揃える（前後の空白とコロンを除き、小文字にする）。
fn normalize(value: &str) -> String {
    value.trim().trim_matches(':').to_lowercase()
}

/// 小さいほど上位。0 完全一致、1 前方一致、2 部分一致。一致しなければ `None`。
fn rank(name: &str, needle: &str) -> Option<u8> {
    let name = name.to_lowercase();
    if name == needle {
        Some(0)
    } else if name.starts_with(needle) {
        Some(1)
    } else if name.contains(needle) {
        Some(2)
    } else {
        None
    }
}

/// 候補を検索語で絞り、完全一致 → 前方一致 → 部分一致の順に並べる。
/// 同じ段階では名前の短い方、さらに同じなら元の並び。検索語が空なら空を返す。
pub fn rank_candidates(candidates: &[Candidate], query: &str) -> Vec<Candidate> {
    let needle = normalize(query);
    if needle.is_empty() {
        return Vec::new();
    }
    let mut matched: Vec<(u8, usize, usize, &Candidate)> = candidates
        .iter()
        .enumerate()
        .filter_map(|(index, candidate)| {
            rank(&candidate.name, &needle)
                .map(|rank| (rank, candidate.name.chars().count(), index, candidate))
        })
        .collect();
    matched.sort_by_key(|(rank, length, index, _)| (*rank, *length, *index));
    matched
        .into_iter()
        .map(|(_, _, _, candidate)| candidate.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(name: &str) -> Candidate {
        Candidate {
            name: name.to_owned(),
            emoji: format!(":{name}:"),
        }
    }

    #[test]
    fn frequent_orders_by_count_then_recency_and_skips_one_off_use() {
        let mut usage = Usage::default();
        for emoji in ["🎉", "👍", "👍", "🔥", "🔥", "😂", "👍"] {
            usage.record(emoji);
        }
        assert_eq!(usage.frequent(), ["👍", "🔥"]);
        usage.record("🎉");
        assert_eq!(usage.frequent(), ["👍", "🎉", "🔥"]);
    }

    #[test]
    fn keeps_the_emoji_just_used_when_more_than_the_limit_are_tracked() {
        let mut usage = Usage::default();
        for n in 0..MAX_TRACKED {
            for _ in 0..5 {
                usage.record(&format!(":e{n}:"));
            }
        }
        usage.record(":new:");
        usage.record(":new:");
        assert_eq!(usage.counts.len(), MAX_TRACKED);
        assert_eq!(usage.counts[":new:"], 2);
    }

    #[test]
    fn ignores_values_the_chat_cannot_send() {
        let mut usage = Usage::default();
        usage.record("");
        usage.record("apub:abc::name:");
        usage.record(&"x".repeat(257));
        assert!(usage.counts.is_empty());
    }

    #[test]
    fn saves_and_restores_only_for_the_same_server_and_user() {
        let dir = std::env::temp_dir().join(format!("zoo2-emoji-usage-{}", std::process::id()));
        let file = path(&dir);
        let mut usage = load(&file, "https://a", "u1");
        usage.record("👍");
        usage.record("👍");
        save(&file, &usage);
        assert_eq!(load(&file, "https://a", "u1").frequent(), ["👍"]);
        assert!(load(&file, "https://a", "u2").frequent().is_empty());
        assert!(load(&file, "https://b", "u1").frequent().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ranks_exact_then_prefix_then_substring() {
        let candidates: Vec<Candidate> = ["big_smile", "smiley", "smile", "smiles", "other"]
            .into_iter()
            .map(candidate)
            .collect();
        let names: Vec<String> = rank_candidates(&candidates, ":SMILE:")
            .into_iter()
            .map(|c| c.name)
            .collect();
        assert_eq!(names, ["smile", "smiley", "smiles", "big_smile"]);
        assert!(rank_candidates(&candidates, "  ").is_empty());
    }
}
