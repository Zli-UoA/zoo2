//! 元旦のおみくじ。ユーザー ID と年から結果を決め、端末をまたいでも同じ人には同じ結果を返す。
//!
//! ハッシュは FNV-1a の 32 ビット（`${user_id}:${year}` の UTF-8 バイト列）。Web・Android・iOS も
//! 同じ計算式としきい値を使う。`docs/new-year-omikuji.md` を参照。

use jiff::civil::Date;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OmikujiRank {
    Daikichi,
    Chukichi,
    Shokichi,
    Kichi,
    Suekichi,
    Kyo,
    Daikyo,
}

impl OmikujiRank {
    pub const ALL: [Self; 7] = [
        Self::Daikichi,
        Self::Chukichi,
        Self::Shokichi,
        Self::Kichi,
        Self::Suekichi,
        Self::Kyo,
        Self::Daikyo,
    ];

    /// 翻訳辞書のキーに使う識別子。
    pub const fn key(self) -> &'static str {
        match self {
            Self::Daikichi => "daikichi",
            Self::Chukichi => "chukichi",
            Self::Shokichi => "shokichi",
            Self::Kichi => "kichi",
            Self::Suekichi => "suekichi",
            Self::Kyo => "kyo",
            Self::Daikyo => "daikyo",
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Daikichi => "大吉",
            Self::Chukichi => "中吉",
            Self::Shokichi => "小吉",
            Self::Kichi => "吉",
            Self::Suekichi => "末吉",
            Self::Kyo => "凶",
            Self::Daikyo => "大凶",
        }
    }

    pub const fn message(self) -> &'static str {
        match self {
            Self::Daikichi => {
                "今年は何をはじめてもいい流れ。思いついたことを気軽に投稿してみよう。"
            }
            Self::Chukichi => "積み重ねが形になりやすい年。いつもの会話がいい縁を連れてくるよ。",
            Self::Shokichi => "小さな一歩がうれしい結果に。気になるチャンネルをのぞいてみて。",
            Self::Kichi => "落ち着いて進める年。だれかの一言が新しいヒントになるかも。",
            Self::Suekichi => "これから運気が上がっていく年。あわてず自分のペースで。",
            Self::Kyo => "休むのも大事な力。無理せず、ゆっくりいこう。",
            Self::Daikyo => "ここからは上がるだけ。今年も笑っていこう。",
        }
    }
}

/// FNV-1a の 32 ビットハッシュ。
pub fn hash(input: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in input.bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

pub fn rank(user_id: &str, year: i16) -> OmikujiRank {
    let bucket = hash(&format!("{user_id}:{year}")) % 100;
    match bucket {
        0..=19 => OmikujiRank::Daikichi,
        20..=39 => OmikujiRank::Chukichi,
        40..=54 => OmikujiRank::Shokichi,
        55..=69 => OmikujiRank::Kichi,
        70..=79 => OmikujiRank::Suekichi,
        80..=94 => OmikujiRank::Kyo,
        _ => OmikujiRank::Daikyo,
    }
}

/// 端末の暦で元日ならその年。
pub fn new_year(date: Date) -> Option<i16> {
    (date.month() == 1 && date.day() == 1).then_some(date.year())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_shared_vectors() {
        assert_eq!(
            hash("00000000-0000-0000-0000-000000000001:2027"),
            4117432265
        );
        assert_eq!(
            rank("00000000-0000-0000-0000-000000000001", 2027),
            OmikujiRank::Kichi
        );
        assert_eq!(rank("alice", 2027), OmikujiRank::Daikichi);
        assert_eq!(rank("bob", 2027), OmikujiRank::Daikyo);
        assert_eq!(rank("bob", 2026), OmikujiRank::Suekichi);
    }

    #[test]
    fn is_only_available_on_new_years_day() {
        assert_eq!(new_year(Date::new(2026, 12, 31).unwrap()), None);
        assert_eq!(new_year(Date::new(2027, 1, 1).unwrap()), Some(2027));
        assert_eq!(new_year(Date::new(2027, 1, 2).unwrap()), None);
    }
}
