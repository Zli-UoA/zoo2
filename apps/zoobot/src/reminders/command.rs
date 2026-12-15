//! `/remind` の文字の解釈（純粋な関数）。日時の解析は [`crate::schedule`] が行うので、ここでは
//! 操作（一覧・完了など）と宛先を切り出すだけにする。
//!
//! ```text
//! /remind [me|here|#channel|@user] <本文> <日時> 作成（日時は末尾。宛先を省くと自分）
//! /remind list [ページ]                 一覧
//! /remind done <番号>                    完了
//! /remind snooze <番号> <日時>           スヌーズ（次の 1 回だけ）
//! /remind delete <番号>                  削除
//! /remind tz [<IANA 名>|reset]           タイムゾーンの表示・設定・解除
//! /remind block @user / unblock @user    その人からのリマインダーを止める・戻す
//! /remind help                           使い方
//! ```
//!
//! 操作の語は、日本語（一覧・完了・スヌーズ・削除・ブロック・ヘルプなど）でも書ける。操作の語の後ろが
//! 形に合わないとき（「list the items tomorrow」）は、作成として読む。

use super::model::Target;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Help,
    /// ページ（1 から）。
    List(u32),
    Done(u32),
    Snooze {
        number: u32,
        when: String,
    },
    Delete(u32),
    /// `None` は表示だけ。`Some("")` は解除。
    TimeZone(Option<String>),
    Block(String),
    Unblock(String),
    Create {
        target: Target,
        rest: String,
    },
}

const HELP: &[&str] = &["help", "ヘルプ", "使い方", "?", "？"];
const LIST: &[&str] = &["list", "ls", "一覧", "リスト"];
const DONE: &[&str] = &["done", "complete", "完了", "済み"];
const SNOOZE: &[&str] = &["snooze", "スヌーズ", "延期"];
const DELETE: &[&str] = &["delete", "remove", "rm", "削除", "消す"];
const TZ: &[&str] = &["tz", "timezone", "タイムゾーン"];
const BLOCK: &[&str] = &["block", "ブロック"];
const UNBLOCK: &[&str] = &["unblock", "ブロック解除"];
const ME: &[&str] = &["me", "myself", "自分", "私", "わたし"];
const HERE: &[&str] = &["here", "channel", "ここ", "このチャンネル", "チャンネル"];
const TZ_RESET: &[&str] = &["reset", "auto", "解除", "自動"];

/// 先頭の語と残り（前後の空白を除く）。
fn split_word(s: &str) -> (&str, &str) {
    let s = s.trim();
    match s.find(char::is_whitespace) {
        Some(i) => (&s[..i], s[i..].trim()),
        None => (s, ""),
    }
}

fn is(word: &str, set: &[&str]) -> bool {
    set.iter().any(|w| w.eq_ignore_ascii_case(word))
}

/// `3` か `#3`（全角も可）。
pub fn parse_number(word: &str) -> Option<u32> {
    let normalized: String = word
        .trim_start_matches(['#', '＃'])
        .chars()
        .map(|c| match c {
            '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap_or(c),
            c => c,
        })
        .collect();
    normalized.parse().ok().filter(|n| *n > 0)
}

/// Zoo のユーザー名の最大の長さ（`backend/src/validation.rs` の `MAX_USER_NAME_LENGTH`）。
pub const MAX_USER_NAME_CHARS: usize = 80;

/// `@user_name`（全角の `＠` も可）から名前を取り出す。Zoo のユーザー名の文字（英数字・`.`・`-`・`_`）だけ。
///
/// 末尾の `.` はユーザー名に使えるので残す（`alice.` と `alice` は別の人）。文の区切りの `.` かもしれないので、
/// 引くときは完全一致を先に試し、見つからなければ末尾の `.` を除いて引く（[`super::directory::user_by_name`]）。
pub fn parse_mention(word: &str) -> Option<String> {
    let name = word.strip_prefix('@').or_else(|| word.strip_prefix('＠'))?;
    let name = name.trim_end_matches([',', '、', '。', ':']);
    (!name.is_empty()
        && name.len() <= MAX_USER_NAME_CHARS
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')))
    .then(|| name.to_owned())
}

/// Zoo のチャンネル名の最大の長さ（`backend/src/validation.rs` の `MAX_CHANNEL_NAME_LENGTH`）。
pub const MAX_CHANNEL_NAME_CHARS: usize = 80;

/// `#channel_name`（全角の `＃` も可）からチャンネル名を取り出す。名前は空白を含められないものだけ（空白で
/// 区切った先頭の 1 語として読む）。`#3` のような数字だけの語も、作成では名前として読む（操作の番号は、完了・
/// 削除・スヌーズだけで、先に読まれる）。
pub fn parse_channel(word: &str) -> Option<String> {
    let name = word.strip_prefix('#').or_else(|| word.strip_prefix('＃'))?;
    (!name.is_empty() && name.chars().count() <= MAX_CHANNEL_NAME_CHARS).then(|| name.to_owned())
}

pub fn parse(text: &str) -> Command {
    let text = text.trim();
    if text.is_empty() {
        return Command::Help;
    }
    let (word, rest) = split_word(text);
    if is(word, HELP) && rest.is_empty() {
        return Command::Help;
    }
    if is(word, LIST) {
        if rest.is_empty() {
            return Command::List(1);
        }
        if let Some(page) = only_number(rest) {
            return Command::List(page);
        }
    }
    if is(word, DONE)
        && let Some(n) = only_number(rest)
    {
        return Command::Done(n);
    }
    if is(word, DELETE)
        && let Some(n) = only_number(rest)
    {
        return Command::Delete(n);
    }
    if is(word, SNOOZE) {
        let (n, when) = split_word(rest);
        if let Some(number) = parse_number(n)
            && !when.is_empty()
        {
            return Command::Snooze {
                number,
                when: when.to_owned(),
            };
        }
    }
    if is(word, TZ) {
        if rest.is_empty() {
            return Command::TimeZone(None);
        }
        if !rest.contains(char::is_whitespace) {
            let value = if is(rest, TZ_RESET) { "" } else { rest };
            return Command::TimeZone(Some(value.to_owned()));
        }
    }
    if is(word, BLOCK)
        && let Some(name) = only_mention(rest)
    {
        return Command::Block(name);
    }
    if is(word, UNBLOCK)
        && let Some(name) = only_mention(rest)
    {
        return Command::Unblock(name);
    }
    // 宛先
    if is(word, ME) && !rest.is_empty() {
        return create(Target::Me, rest);
    }
    if is(word, HERE) && !rest.is_empty() {
        return create(Target::Here, rest);
    }
    // 宛先は先頭の 1 語だけ。その後ろの `@name` や `#name` は本文（`/remind #general @alice 資料 18:00` は、
    // #general 宛てで、本文は `@alice 資料`）。
    if let Some(name) = parse_channel(word)
        && !rest.is_empty()
    {
        return create(Target::Channel(name), rest);
    }
    if let Some(name) = parse_mention(word)
        && !rest.is_empty()
    {
        return create(Target::User(name), rest);
    }
    create(Target::Me, text)
}

fn create(target: Target, rest: &str) -> Command {
    Command::Create {
        target,
        rest: rest.to_owned(),
    }
}

fn only_number(rest: &str) -> Option<u32> {
    (!rest.contains(char::is_whitespace))
        .then(|| parse_number(rest))
        .flatten()
}

fn only_mention(rest: &str) -> Option<String> {
    (!rest.contains(char::is_whitespace))
        .then(|| parse_mention(rest))
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_operations_in_english_and_japanese() {
        assert_eq!(parse(""), Command::Help);
        assert_eq!(parse("help"), Command::Help);
        assert_eq!(parse("ヘルプ"), Command::Help);
        assert_eq!(parse("list"), Command::List(1));
        assert_eq!(parse(" 一覧 "), Command::List(1));
        assert_eq!(parse("list 2"), Command::List(2));
        assert_eq!(parse("done 3"), Command::Done(3));
        assert_eq!(parse("完了 #12"), Command::Done(12));
        assert_eq!(parse("完了 ３"), Command::Done(3));
        assert_eq!(parse("delete 2"), Command::Delete(2));
        assert_eq!(parse("削除 2"), Command::Delete(2));
        assert_eq!(
            parse("snooze 4 30分後"),
            Command::Snooze {
                number: 4,
                when: "30分後".into()
            }
        );
        assert_eq!(parse("tz"), Command::TimeZone(None));
        assert_eq!(
            parse("tz America/New_York"),
            Command::TimeZone(Some("America/New_York".into()))
        );
        assert_eq!(
            parse("タイムゾーン 解除"),
            Command::TimeZone(Some(String::new()))
        );
        assert_eq!(parse("block @alice"), Command::Block("alice".into()));
        assert_eq!(parse("ブロック解除 ＠bob,"), Command::Unblock("bob".into()));
    }

    #[test]
    fn falls_back_to_creating_when_an_operation_does_not_fit() {
        assert_eq!(
            parse("list the items tomorrow"),
            Command::Create {
                target: Target::Me,
                rest: "list the items tomorrow".into()
            }
        );
        assert_eq!(
            parse("done 3 things by 5pm"),
            Command::Create {
                target: Target::Me,
                rest: "done 3 things by 5pm".into()
            }
        );
        assert_eq!(
            parse("削除 0"),
            Command::Create {
                target: Target::Me,
                rest: "削除 0".into()
            }
        );
    }

    #[test]
    fn reads_the_target() {
        assert_eq!(
            parse("資料を送る 明日9時"),
            Command::Create {
                target: Target::Me,
                rest: "資料を送る 明日9時".into()
            }
        );
        assert_eq!(
            parse("me call mom in 20 minutes"),
            Command::Create {
                target: Target::Me,
                rest: "call mom in 20 minutes".into()
            }
        );
        assert_eq!(
            parse("here 定例 毎週月曜 10時"),
            Command::Create {
                target: Target::Here,
                rest: "定例 毎週月曜 10時".into()
            }
        );
        assert_eq!(
            parse("@alice.b 資料 明日"),
            Command::Create {
                target: Target::User("alice.b".into()),
                rest: "資料 明日".into()
            }
        );
        // 宛先の語だけでは作成にならない（本文として読む）。
        assert_eq!(
            parse("here"),
            Command::Create {
                target: Target::Me,
                rest: "here".into()
            }
        );
    }

    #[test]
    fn reads_a_channel_target_and_keeps_later_mentions_in_the_body() {
        // 宛先は先頭の 1 語だけ。後ろの `@name` は本文（Slack と同じ）。
        assert_eq!(
            parse("#z_kashu @kashu test 18:39"),
            Command::Create {
                target: Target::Channel("z_kashu".into()),
                rest: "@kashu test 18:39".into()
            }
        );
        // 全角の `＃` も同じ。
        assert_eq!(
            parse("＃general 朝会 毎日9時"),
            Command::Create {
                target: Target::Channel("general".into()),
                rest: "朝会 毎日9時".into()
            }
        );
        // 宛先がユーザーでも、その後ろのメンションは本文。
        assert_eq!(
            parse("@alice @bob 資料 明日"),
            Command::Create {
                target: Target::User("alice".into()),
                rest: "@bob 資料 明日".into()
            }
        );
        // `me` や宛先なしでも、本文の先頭のメンションは本文のまま。
        assert_eq!(
            parse("me @kashu test 18:39"),
            Command::Create {
                target: Target::Me,
                rest: "@kashu test 18:39".into()
            }
        );
        // 本文の途中の `#name` は宛先にしない。
        assert_eq!(
            parse("資料 #general を確認 明日"),
            Command::Create {
                target: Target::Me,
                rest: "資料 #general を確認 明日".into()
            }
        );
        // 宛先の語だけでは作成にならない（本文として読む）。`#` だけ・長すぎる名前も宛先にしない。
        assert_eq!(
            parse("#general"),
            Command::Create {
                target: Target::Me,
                rest: "#general".into()
            }
        );
        assert_eq!(parse_channel("#"), None);
        assert_eq!(parse_channel(&format!("#{}", "a".repeat(81))), None);
        assert_eq!(
            parse_channel(&format!("#{}", "あ".repeat(80))),
            Some("あ".repeat(80))
        );
        // 操作の番号（`#12`）は、完了・削除・スヌーズで先に読まれる。
        assert_eq!(parse("done #12"), Command::Done(12));
    }

    #[test]
    fn mentions_use_only_user_name_characters() {
        assert_eq!(parse_mention("@a_b-c.d"), Some("a_b-c.d".into()));
        // 末尾の `.` もユーザー名の一部（`alice.` と `alice` は別の人）。引くときに完全一致を先に試す。
        assert_eq!(parse_mention("@alice."), Some("alice.".into()));
        assert_eq!(parse_mention("@alice、"), Some("alice".into()));
        // Zoo のユーザー名は 80 文字まで。
        let long = "a".repeat(MAX_USER_NAME_CHARS);
        assert_eq!(parse_mention(&format!("@{long}")), Some(long.clone()));
        assert_eq!(parse_mention(&format!("@{long}a")), None);
        assert_eq!(
            parse(&format!("@{} 資料 明日 9時", "b".repeat(70))),
            Command::Create {
                target: Target::User("b".repeat(70)),
                rest: "資料 明日 9時".into()
            }
        );
        assert_eq!(parse_mention("@"), None);
        assert_eq!(parse_mention("@あ"), None);
        assert_eq!(parse_mention("alice"), None);
    }
}
