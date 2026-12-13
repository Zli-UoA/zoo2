//! 日時解析の単体テスト。
//!
//! 基準時刻は、特に断りがなければ 2026-12-16（水）10:30:15 Asia/Tokyo。

use jiff::Zoned;
use jiff::civil::Weekday;
use jiff::tz::TimeZone;

use super::*;

const BASE: &str = "2026-12-16T10:30:15+09:00[Asia/Tokyo]";

fn zoned(s: &str) -> Zoned {
    s.parse().unwrap_or_else(|e| panic!("{s}: {e}"))
}

/// 本文が空でもよい解析（日時の書式を確かめる。本文が空のエラーは `empty_message_is_an_error` で確かめる）。
fn parse_at(input: &str, base: &str) -> Result<Parsed, ScheduleError> {
    let base = zoned(base);
    parse_parts(input, base.timestamp(), base.time_zone())
}

fn p(input: &str) -> Result<Parsed, ScheduleError> {
    parse_at(input, BASE)
}

fn fmt(z: &Zoned) -> String {
    z.strftime("%Y-%m-%d %H:%M").to_string()
}

fn fmt_offset(z: &Zoned) -> String {
    z.strftime("%Y-%m-%d %H:%M %:z").to_string()
}

/// 1 回の日時として読めて、日時と本文が期待どおりか。
#[track_caller]
fn assert_once_at(base: &str, cases: &[(&str, &str, &str)]) {
    for (input, at, message) in cases {
        let parsed = parse_at(input, base).unwrap_or_else(|e| panic!("{input:?}: {e:?}"));
        let Schedule::Once(z) = &parsed.schedule else {
            panic!("{input:?}: 繰り返しになった: {:?}", parsed.schedule);
        };
        assert_eq!(fmt(z), *at, "{input:?}");
        assert_eq!(parsed.message, *message, "{input:?} の本文");
    }
}

#[track_caller]
fn assert_once(cases: &[(&str, &str, &str)]) {
    assert_once_at(BASE, cases);
}

/// 繰り返しとして読めて、規則・先頭の回・本文が期待どおりか。
#[track_caller]
fn assert_repeat_at(base: &str, cases: &[(&str, Rule, &[&str], &str)]) {
    for (input, rule, upcoming, message) in cases {
        let parsed = parse_at(input, base).unwrap_or_else(|e| panic!("{input:?}: {e:?}"));
        let Schedule::Repeat(r) = &parsed.schedule else {
            panic!("{input:?}: 1 回の日時になった: {:?}", parsed.schedule);
        };
        assert_eq!(r.rule, *rule, "{input:?} の規則");
        let got: Vec<String> = r.upcoming(upcoming.len()).iter().map(fmt).collect();
        assert_eq!(got, *upcoming, "{input:?} の回");
        assert_eq!(parsed.message, *message, "{input:?} の本文");
    }
}

#[track_caller]
fn assert_repeat(cases: &[(&str, Rule, &[&str], &str)]) {
    assert_repeat_at(BASE, cases);
}

#[track_caller]
fn assert_err_at(base: &str, cases: &[(&str, ScheduleError)]) {
    for (input, err) in cases {
        match parse_at(input, base) {
            Err(e) => assert_eq!(&e, err, "{input:?}"),
            Ok(p) => panic!("{input:?}: エラーにならなかった: {p:?}"),
        }
    }
}

#[track_caller]
fn assert_err(cases: &[(&str, ScheduleError)]) {
    assert_err_at(BASE, cases);
}

/// `InPast` は日時を含むので、種類だけを比べる。
#[track_caller]
fn assert_in_past(inputs: &[&str]) {
    for input in inputs {
        match p(input) {
            Err(ScheduleError::InPast { at }) => {
                assert!(at.timestamp() <= zoned(BASE).timestamp(), "{input:?}")
            }
            other => panic!("{input:?}: InPast にならなかった: {other:?}"),
        }
    }
}

fn weekly(every: u32, days: &[Weekday]) -> Rule {
    Rule::Weeks {
        every,
        days: days.iter().fold(WeekdaySet::EMPTY, |s, d| s.with(*d)),
    }
}

// ---------------------------------------------------------------- 日本語: 相対

#[test]
fn ja_relative() {
    assert_once(&[
        ("休憩 3時間後", "2026-12-16 13:30", "休憩"),
        ("休憩 3時間後に", "2026-12-16 13:30", "休憩"),
        ("休憩 三時間後に", "2026-12-16 13:30", "休憩"),
        ("３時間後", "2026-12-16 13:30", ""),
        ("電話 1時間半後に", "2026-12-16 12:00", "電話"),
        ("2時間30分後", "2026-12-16 13:00", ""),
        ("確認 二時間十五分後", "2026-12-16 12:45", "確認"),
        ("お茶 20分後", "2026-12-16 10:50", "お茶"),
        ("十五分後", "2026-12-16 10:45", ""),
        ("90分後", "2026-12-16 12:00", ""),
        ("24時間後", "2026-12-17 10:30", ""),
        ("3日後", "2026-12-19 09:00", ""),
        ("返却 三日後", "2026-12-19 09:00", "返却"),
        ("2週間後", "2026-12-30 09:00", ""),
        ("更新 1か月後", "2027-01-16 09:00", "更新"),
        ("1ヶ月後", "2027-01-16 09:00", ""),
        ("3日後 15時", "2026-12-19 15:00", ""),
    ]);
}

// ---------------------------------------------------------------- 日本語: 日付

#[test]
fn ja_dates() {
    assert_once(&[
        ("資料を送る 明日 9時に", "2026-12-17 09:00", "資料を送る"),
        ("資料を送る 明日9時に", "2026-12-17 09:00", "資料を送る"),
        ("明日　９：３０に", "2026-12-17 09:30", ""),
        ("あした 18時", "2026-12-17 18:00", ""),
        ("明日", "2026-12-17 09:00", ""),
        ("明後日 正午", "2026-12-18 12:00", ""),
        ("あさって", "2026-12-18 09:00", ""),
        ("しあさって", "2026-12-19 09:00", ""),
        ("退勤 今日 18:00", "2026-12-16 18:00", "退勤"),
        ("本日15時", "2026-12-16 15:00", ""),
        ("忘年会 2026/12/25 18:00", "2026-12-25 18:00", "忘年会"),
        ("2026-12-25 18:00", "2026-12-25 18:00", ""),
        ("2026年12月25日 18時", "2026-12-25 18:00", ""),
        ("２０２６年１２月２５日", "2026-12-25 09:00", ""),
        ("二〇二七年一月五日", "2027-01-05 09:00", ""),
        ("忘年会 12月25日", "2026-12-25 09:00", "忘年会"),
        ("12月25日18時", "2026-12-25 18:00", ""),
        ("12月25日の18時", "2026-12-25 18:00", ""),
        ("十二月二十五日", "2026-12-25 09:00", ""),
        ("忘年会 12/25(金) 18:00", "2026-12-25 18:00", "忘年会"),
        ("12/25（金曜日）", "2026-12-25 09:00", ""),
        ("12/25", "2026-12-25 09:00", ""),
        ("1月5日", "2027-01-05 09:00", ""),
        ("12月15日", "2027-12-15 09:00", ""),
        ("12月16日 15時", "2026-12-16 15:00", ""),
        ("給料日 25日", "2026-12-25 09:00", "給料日"),
        ("10日", "2027-01-10 09:00", ""),
        ("31日", "2026-12-31 09:00", ""),
        ("月末", "2026-12-31 09:00", ""),
        ("今月末", "2026-12-31 09:00", ""),
        ("締め 来月末 17時", "2027-01-31 17:00", "締め"),
        ("来月1日", "2027-01-01 09:00", ""),
        ("来月の15日 10時", "2027-01-15 10:00", ""),
        ("今月20日", "2026-12-20 09:00", ""),
    ]);
}

#[test]
fn ja_weekdays() {
    // 基準日は水曜。
    assert_once(&[
        ("定例 月曜", "2026-12-21 09:00", "定例"),
        ("月曜日", "2026-12-21 09:00", ""),
        ("水曜 15時", "2026-12-16 15:00", ""),
        ("水曜 9時", "2026-12-23 09:00", ""),
        ("(金)", "2026-12-18 09:00", ""),
        ("今週金曜", "2026-12-18 09:00", ""),
        ("今週の日曜", "2026-12-20 09:00", ""),
        ("来週の月曜 10時", "2026-12-21 10:00", ""),
        ("来週水曜", "2026-12-23 09:00", ""),
        (
            "振り返り 来週の金曜日 17:30",
            "2026-12-25 17:30",
            "振り返り",
        ),
        ("再来週の金曜", "2027-01-01 09:00", ""),
    ]);
}

// ---------------------------------------------------------------- 日本語: 時刻

#[test]
fn ja_times() {
    assert_once(&[
        ("会議 午後3時", "2026-12-16 15:00", "会議"),
        ("会議 午後三時に", "2026-12-16 15:00", "会議"),
        ("午後 3時半", "2026-12-16 15:30", ""),
        ("午前11時", "2026-12-16 11:00", ""),
        ("午前0時", "2026-12-17 00:00", ""),
        ("午後0時", "2026-12-16 12:00", ""),
        ("会議 15時", "2026-12-16 15:00", "会議"),
        ("15時5分", "2026-12-16 15:05", ""),
        ("十五時", "2026-12-16 15:00", ""),
        ("朝会 9時", "2026-12-17 09:00", "朝会"),
        ("打ち合わせ 10:30", "2026-12-17 10:30", "打ち合わせ"),
        ("10:31", "2026-12-16 10:31", ""),
        ("正午", "2026-12-16 12:00", ""),
        ("24時", "2026-12-17 00:00", ""),
        ("0時", "2026-12-17 00:00", ""),
        ("夕方5時", "2026-12-16 17:00", ""),
        ("昼1時", "2026-12-16 13:00", ""),
        ("夜9時", "2026-12-16 21:00", ""),
        ("夜1時", "2026-12-17 01:00", ""),
        ("深夜2時", "2026-12-17 02:00", ""),
        ("朝7時", "2026-12-17 07:00", ""),
        ("夜", "2026-12-16 20:00", ""),
        ("夕方", "2026-12-16 17:00", ""),
        ("昼", "2026-12-16 12:00", ""),
        ("今夜", "2026-12-16 20:00", ""),
        ("ゴミ出し 今夜9時", "2026-12-16 21:00", "ゴミ出し"),
        ("今夜1時", "2026-12-17 01:00", ""),
        ("今晩 22時", "2026-12-16 22:00", ""),
        ("明日の朝", "2026-12-17 09:00", ""),
        ("明日の朝7時", "2026-12-17 07:00", ""),
        ("明日の朝 7時", "2026-12-17 07:00", ""),
        ("明日の夜", "2026-12-17 20:00", ""),
        ("明日の夜9時", "2026-12-17 21:00", ""),
        ("明日 午後2時", "2026-12-17 14:00", ""),
    ]);
}

// ---------------------------------------------------------------- 日本語: 本文との境目

#[test]
fn ja_message_boundaries() {
    assert_once(&[
        // 末尾の日時
        ("資料を送る 明日9時", "2026-12-17 09:00", "資料を送る"),
        ("資料を送る明日9時に", "2026-12-17 09:00", "資料を送る"),
        ("会議の準備、15時", "2026-12-16 15:00", "会議の準備"),
        // 本文の中の日時の語は読まず、末尾の日時だけを使う
        ("明日 資料を送る 9時", "2026-12-17 09:00", "明日 資料を送る"),
        (
            "月曜の会議の準備 明日",
            "2026-12-17 09:00",
            "月曜の会議の準備",
        ),
        ("明日の会議 9時", "2026-12-17 09:00", "明日の会議"),
        // 本文の途中の日時の語は読まない
        (
            "3時間後に話すと伝える 明日",
            "2026-12-17 09:00",
            "3時間後に話すと伝える",
        ),
        // 時間帯の語が別の語の一部なら読まない
        ("昼食の予約 明日", "2026-12-17 09:00", "昼食の予約"),
        ("夜ご飯の買い物 15時", "2026-12-16 15:00", "夜ご飯の買い物"),
    ]);
}

#[test]
fn ja_words_that_are_not_dates() {
    // 漢数字の「一時」「一日」は、語の一部なら日時として読まない。
    assert_err(&[
        ("一時的に止める", ScheduleError::NotFound),
        ("一日中作業", ScheduleError::NotFound),
        ("資料を送る", ScheduleError::NotFound),
        ("来週", ScheduleError::NotFound),
        ("9", ScheduleError::NotFound),
    ]);
}

// ---------------------------------------------------------------- 日本語: 繰り返し

#[test]
fn ja_recurrence() {
    use Weekday::*;
    assert_repeat(&[
        (
            "日報 毎日 9時",
            Rule::Days { every: 1 },
            &["2026-12-17 09:00", "2026-12-18 09:00", "2026-12-19 09:00"],
            "日報",
        ),
        (
            "毎日18時",
            Rule::Days { every: 1 },
            &["2026-12-16 18:00", "2026-12-17 18:00"],
            "",
        ),
        (
            "毎朝",
            Rule::Days { every: 1 },
            &["2026-12-17 09:00", "2026-12-18 09:00"],
            "",
        ),
        (
            "ストレッチ 毎朝7時半",
            Rule::Days { every: 1 },
            &["2026-12-17 07:30"],
            "ストレッチ",
        ),
        ("毎晩", Rule::Days { every: 1 }, &["2026-12-16 20:00"], ""),
        (
            "毎晩10時",
            Rule::Days { every: 1 },
            &["2026-12-16 22:00"],
            "",
        ),
        (
            "定例 毎週月曜 10:00",
            weekly(1, &[Monday]),
            &["2026-12-21 10:00", "2026-12-28 10:00", "2027-01-04 10:00"],
            "定例",
        ),
        (
            "毎週月曜日の10時",
            weekly(1, &[Monday]),
            &["2026-12-21 10:00"],
            "",
        ),
        (
            "毎週月・水・金 9時",
            weekly(1, &[Monday, Wednesday, Friday]),
            &["2026-12-18 09:00", "2026-12-21 09:00", "2026-12-23 09:00"],
            "",
        ),
        (
            "毎週月曜と木曜",
            weekly(1, &[Monday, Thursday]),
            &["2026-12-17 09:00", "2026-12-21 09:00", "2026-12-24 09:00"],
            "",
        ),
        (
            "毎週",
            weekly(1, &[Wednesday]),
            &["2026-12-23 09:00", "2026-12-30 09:00"],
            "",
        ),
        // 曜日を省いた「毎週」は、直後が区切り・時刻・終わりのときだけ基準日の曜日で補う。
        (
            "水やり 毎週",
            weekly(1, &[Wednesday]),
            &["2026-12-23 09:00"],
            "水やり",
        ),
        (
            "毎週10時",
            weekly(1, &[Wednesday]),
            &["2026-12-23 10:00"],
            "",
        ),
        (
            "隔週金曜 15時",
            weekly(2, &[Friday]),
            &["2026-12-18 15:00", "2027-01-01 15:00", "2027-01-15 15:00"],
            "",
        ),
        (
            "隔週月・木",
            weekly(2, &[Monday, Thursday]),
            &[
                "2026-12-17 09:00",
                "2026-12-28 09:00",
                "2026-12-31 09:00",
                "2027-01-11 09:00",
            ],
            "",
        ),
        (
            "2週間ごと",
            weekly(2, &[Wednesday]),
            &["2026-12-23 09:00", "2027-01-06 09:00"],
            "",
        ),
        (
            "朝会 平日 9時",
            Rule::Weekdays,
            &["2026-12-17 09:00", "2026-12-18 09:00", "2026-12-21 09:00"],
            "朝会",
        ),
        (
            "平日の18時",
            Rule::Weekdays,
            &[
                "2026-12-16 18:00",
                "2026-12-17 18:00",
                "2026-12-18 18:00",
                "2026-12-21 18:00",
            ],
            "",
        ),
        (
            "毎月1日",
            Rule::MonthDay { day: 1 },
            &["2027-01-01 09:00", "2027-02-01 09:00"],
            "",
        ),
        (
            "請求 毎月の25日 10時",
            Rule::MonthDay { day: 25 },
            &["2026-12-25 10:00", "2027-01-25 10:00"],
            "請求",
        ),
        (
            "毎月31日",
            Rule::MonthDay { day: 31 },
            &[
                "2026-12-31 09:00",
                "2027-01-31 09:00",
                "2027-02-28 09:00",
                "2027-03-31 09:00",
                "2027-04-30 09:00",
            ],
            "",
        ),
        (
            "毎月末 17時",
            Rule::MonthLast,
            &[
                "2026-12-31 17:00",
                "2027-01-31 17:00",
                "2027-02-28 17:00",
                "2027-03-31 17:00",
            ],
            "",
        ),
        ("毎月末日", Rule::MonthLast, &["2026-12-31 09:00"], ""),
        (
            "毎月",
            Rule::MonthDay { day: 16 },
            &["2027-01-16 09:00", "2027-02-16 09:00"],
            "",
        ),
        (
            "隔日",
            Rule::Days { every: 2 },
            &["2026-12-17 09:00", "2026-12-19 09:00", "2026-12-21 09:00"],
            "",
        ),
        (
            "1日おき",
            Rule::Days { every: 2 },
            &["2026-12-17 09:00", "2026-12-19 09:00"],
            "",
        ),
        (
            "水替え 3日ごと",
            Rule::Days { every: 3 },
            &["2026-12-17 09:00", "2026-12-20 09:00"],
            "水替え",
        ),
        (
            "2時間ごと",
            Rule::Interval { minutes: 120 },
            &["2026-12-16 12:30", "2026-12-16 14:30", "2026-12-16 16:30"],
            "",
        ),
        (
            "毎時",
            Rule::Interval { minutes: 60 },
            &["2026-12-16 11:30", "2026-12-16 12:30"],
            "",
        ),
        (
            "水分補給 30分おき",
            Rule::Interval { minutes: 30 },
            &["2026-12-16 11:00", "2026-12-16 11:30"],
            "水分補給",
        ),
        (
            "日報を書く 毎日18時",
            Rule::Days { every: 1 },
            &["2026-12-16 18:00"],
            "日報を書く",
        ),
    ]);
}

// ---------------------------------------------------------------- 英語

#[test]
fn en_relative() {
    assert_once(&[
        ("in 20 minutes", "2026-12-16 10:50", ""),
        ("call mom in 20 minutes", "2026-12-16 10:50", "call mom"),
        ("stretch In 20 Min", "2026-12-16 10:50", "stretch"),
        ("in 20m", "2026-12-16 10:50", ""),
        ("stretch in an hour", "2026-12-16 11:30", "stretch"),
        ("in half an hour", "2026-12-16 11:00", ""),
        ("in 2 hours 30 minutes", "2026-12-16 13:00", ""),
        ("in 2 hours and 15 minutes", "2026-12-16 12:45", ""),
        ("in 2h", "2026-12-16 12:30", ""),
        ("in 90 mins", "2026-12-16 12:00", ""),
        ("in 3 days", "2026-12-19 09:00", ""),
        ("in a week", "2026-12-23 09:00", ""),
        ("in 2 weeks", "2026-12-30 09:00", ""),
        ("in 1 month", "2027-01-16 09:00", ""),
    ]);
}

#[test]
fn en_dates_and_times() {
    assert_once(&[
        ("tomorrow", "2026-12-17 09:00", ""),
        ("standup tomorrow at 10am", "2026-12-17 10:00", "standup"),
        ("tomorrow at 10", "2026-12-17 10:00", ""),
        ("tomorrow 9:30pm", "2026-12-17 21:30", ""),
        ("tomorrow at 9:30 p.m.", "2026-12-17 21:30", ""),
        ("tomorrow morning", "2026-12-17 09:00", ""),
        ("tomorrow morning at 7", "2026-12-17 07:00", ""),
        ("tomorrow evening", "2026-12-17 17:00", ""),
        ("day after tomorrow", "2026-12-18 09:00", ""),
        ("today at 6pm", "2026-12-16 18:00", ""),
        ("review at 3pm", "2026-12-16 15:00", "review"),
        ("3pm", "2026-12-16 15:00", ""),
        (
            "submit report at 5:30 pm",
            "2026-12-16 17:30",
            "submit report",
        ),
        ("at 9", "2026-12-17 09:00", ""),
        ("at 21:00", "2026-12-16 21:00", ""),
        ("lunch at noon", "2026-12-16 12:00", "lunch"),
        ("midnight", "2026-12-17 00:00", ""),
        ("12am", "2026-12-17 00:00", ""),
        ("12pm", "2026-12-16 12:00", ""),
        ("tonight", "2026-12-16 20:00", ""),
        ("tonight at 9", "2026-12-16 21:00", ""),
        ("on friday", "2026-12-18 09:00", ""),
        ("friday 4pm", "2026-12-18 16:00", ""),
        ("on fri at 4pm", "2026-12-18 16:00", ""),
        ("this friday", "2026-12-18 09:00", ""),
        ("next monday", "2026-12-21 09:00", ""),
        ("friday next week", "2026-12-25 09:00", ""),
        (
            "the meeting is on mon",
            "2026-12-21 09:00",
            "the meeting is",
        ),
        ("wednesday at 3pm", "2026-12-16 15:00", ""),
        ("party on december 25 at 6pm", "2026-12-25 18:00", "party"),
        ("dec 25th", "2026-12-25 09:00", ""),
        ("25 dec", "2026-12-25 09:00", ""),
        ("25th of december 2027", "2027-12-25 09:00", ""),
        ("december 25, 2027", "2027-12-25 09:00", ""),
        ("jan 5", "2027-01-05 09:00", ""),
        ("on the 20th", "2026-12-20 09:00", ""),
        ("end of month", "2026-12-31 09:00", ""),
        ("at the end of next month", "2027-01-31 09:00", ""),
        ("2026-12-25 18:00", "2026-12-25 18:00", ""),
    ]);
}

#[test]
fn en_recurrence() {
    use Weekday::*;
    assert_repeat(&[
        (
            "standup every day at 9am",
            Rule::Days { every: 1 },
            &["2026-12-17 09:00", "2026-12-18 09:00"],
            "standup",
        ),
        (
            "daily at 18:00",
            Rule::Days { every: 1 },
            &["2026-12-16 18:00"],
            "",
        ),
        (
            "everyday",
            Rule::Days { every: 1 },
            &["2026-12-17 09:00"],
            "",
        ),
        (
            "every other day",
            Rule::Days { every: 2 },
            &["2026-12-17 09:00", "2026-12-19 09:00"],
            "",
        ),
        (
            "every 3 days",
            Rule::Days { every: 3 },
            &["2026-12-17 09:00", "2026-12-20 09:00"],
            "",
        ),
        (
            "every morning",
            Rule::Days { every: 1 },
            &["2026-12-17 09:00"],
            "",
        ),
        (
            "every weekday at 9am",
            Rule::Weekdays,
            &["2026-12-17 09:00", "2026-12-18 09:00", "2026-12-21 09:00"],
            "",
        ),
        (
            "standup every weekday at 9:45am",
            Rule::Weekdays,
            &["2026-12-17 09:45"],
            "standup",
        ),
        ("weekdays at 6pm", Rule::Weekdays, &["2026-12-16 18:00"], ""),
        (
            "every monday at 10:00",
            weekly(1, &[Monday]),
            &["2026-12-21 10:00", "2026-12-28 10:00"],
            "",
        ),
        (
            "every mon, wed and fri at 9am",
            weekly(1, &[Monday, Wednesday, Friday]),
            &["2026-12-18 09:00", "2026-12-21 09:00"],
            "",
        ),
        (
            "every tuesday and thursday",
            weekly(1, &[Tuesday, Thursday]),
            &["2026-12-17 09:00", "2026-12-22 09:00"],
            "",
        ),
        (
            "every other friday at 3pm",
            weekly(2, &[Friday]),
            &["2026-12-18 15:00", "2027-01-01 15:00"],
            "",
        ),
        (
            "every 2 weeks on monday",
            weekly(2, &[Monday]),
            &["2026-12-21 09:00", "2027-01-04 09:00"],
            "",
        ),
        ("weekly", weekly(1, &[Wednesday]), &["2026-12-23 09:00"], ""),
        (
            "weekly on friday",
            weekly(1, &[Friday]),
            &["2026-12-18 09:00"],
            "",
        ),
        (
            "every month on the 15th",
            Rule::MonthDay { day: 15 },
            &["2027-01-15 09:00"],
            "",
        ),
        (
            "on the 1st of every month",
            Rule::MonthDay { day: 1 },
            &["2027-01-01 09:00"],
            "",
        ),
        (
            "monthly",
            Rule::MonthDay { day: 16 },
            &["2027-01-16 09:00"],
            "",
        ),
        (
            "every month on the last day",
            Rule::MonthLast,
            &["2026-12-31 09:00", "2027-01-31 09:00"],
            "",
        ),
        (
            "pay rent at the end of every month",
            Rule::MonthLast,
            &["2026-12-31 09:00"],
            "pay rent",
        ),
        (
            "every 2 hours",
            Rule::Interval { minutes: 120 },
            &["2026-12-16 12:30"],
            "",
        ),
        (
            "every hour",
            Rule::Interval { minutes: 60 },
            &["2026-12-16 11:30"],
            "",
        ),
        (
            "hourly",
            Rule::Interval { minutes: 60 },
            &["2026-12-16 11:30"],
            "",
        ),
        (
            "every 30 minutes",
            Rule::Interval { minutes: 30 },
            &["2026-12-16 11:00"],
            "",
        ),
    ]);
}

#[test]
fn en_words_that_are_not_dates() {
    assert_err(&[
        ("sun is hot", ScheduleError::NotFound),
        ("call mom", ScheduleError::NotFound),
        ("room 302", ScheduleError::NotFound),
    ]);
}

// ---------------------------------------------------------------- エラー

#[test]
fn errors() {
    use Ambiguity::*;
    assert_err(&[
        ("", ScheduleError::Empty),
        ("   ", ScheduleError::Empty),
        ("2027/2/29", ScheduleError::InvalidDate),
        ("2/30", ScheduleError::InvalidDate),
        ("13月1日", ScheduleError::InvalidDate),
        ("4/31", ScheduleError::InvalidDate),
        ("32日", ScheduleError::InvalidDate),
        ("毎月32日", ScheduleError::InvalidDate),
        ("25時", ScheduleError::InvalidTime),
        ("9時65分", ScheduleError::InvalidTime),
        ("午後13時", ScheduleError::InvalidTime),
        ("13pm", ScheduleError::InvalidTime),
        ("0am", ScheduleError::InvalidTime),
        ("毎日24時", ScheduleError::InvalidTime),
        ("0分後", ScheduleError::InvalidAmount),
        ("in 0 minutes", ScheduleError::InvalidAmount),
        ("0日ごと", ScheduleError::InvalidAmount),
        ("99999日後", ScheduleError::OutOfRange),
        ("2040/1/1", ScheduleError::OutOfRange),
        (
            "12/25(木)",
            ScheduleError::WeekdayMismatch {
                expected: Weekday::Thursday,
                actual: Weekday::Friday,
            },
        ),
        (
            "10分ごと",
            ScheduleError::IntervalTooShort {
                min_minutes: MIN_INTERVAL_MINUTES,
            },
        ),
        (
            "every 5 minutes",
            ScheduleError::IntervalTooShort {
                min_minutes: MIN_INTERVAL_MINUTES,
            },
        ),
        ("毎時 9時", ScheduleError::Conflict),
        ("午前12時", ScheduleError::Ambiguous(TwelveOClock)),
        ("午後12時", ScheduleError::Ambiguous(TwelveOClock)),
        ("明日の夜1時", ScheduleError::Ambiguous(LateNightWithDate)),
        ("明日の深夜2時", ScheduleError::Ambiguous(LateNightWithDate)),
        ("2日おき", ScheduleError::Ambiguous(DaysOki { n: 2 })),
        ("水やり 3日おき", ScheduleError::Ambiguous(DaysOki { n: 3 })),
        (
            "next friday",
            ScheduleError::Ambiguous(NextWeekday {
                coming: jiff::civil::date(2026, 12, 18),
                next_week: jiff::civil::date(2026, 12, 25),
            }),
        ),
    ]);
    let long = "あ".repeat(MAX_INPUT_CHARS + 1);
    assert_eq!(
        p(&long),
        Err(ScheduleError::TooLong {
            max: MAX_INPUT_CHARS
        })
    );
}

#[test]
fn explicit_past_is_an_error() {
    assert_in_past(&[
        "今日 9時",
        "12月16日 9時",
        "2025/1/1 9:00",
        "今週月曜",
        "今週の水曜 10時",
        "today at 9am",
        "this monday",
        "今朝",
    ]);
}

// ---------------------------------------------------------------- 月末・うるう年

#[test]
fn month_end_and_leap_day() {
    // 1 月 31 日の 1 か月後は 2 月の末日。
    assert_once_at(
        "2027-01-31T10:00:00+09:00[Asia/Tokyo]",
        &[
            ("1か月後", "2027-02-28 09:00", ""),
            ("in 1 month", "2027-02-28 09:00", ""),
        ],
    );
    assert_once_at(
        "2028-01-31T10:00:00+09:00[Asia/Tokyo]",
        &[("1か月後", "2028-02-29 09:00", "")],
    );
    // 年の無い 2/29 は、次のうるう年。
    assert_once(&[
        ("2/29", "2028-02-29 09:00", ""),
        ("2月29日", "2028-02-29 09:00", ""),
    ]);
    assert_once_at(
        "2028-02-28T10:00:00+09:00[Asia/Tokyo]",
        &[
            ("2/29", "2028-02-29 09:00", ""),
            ("月末", "2028-02-29 09:00", ""),
        ],
    );
    assert_once(&[("2028/2/29", "2028-02-29 09:00", "")]);
    // 来月にその日が無ければエラー（10 月 → 11 月 31 日）。
    assert_err_at(
        "2026-10-05T10:00:00+09:00[Asia/Tokyo]",
        &[("来月31日", ScheduleError::InvalidDate)],
    );
    // 日だけで、今月が過ぎ・来月に無い日は、その日がある月まで進める（4 月 5 日の「31日」は 5 月 31 日）。
    assert_once_at(
        "2027-04-05T10:00:00+09:00[Asia/Tokyo]",
        &[("31日", "2027-05-31 09:00", "")],
    );
    // 毎月 29〜31 日・月末は、月ごとに末日へ丸める（前の結果に足し続けない）。
    assert_repeat_at(
        "2027-01-30T10:00:00+09:00[Asia/Tokyo]",
        &[
            (
                "毎月31日",
                Rule::MonthDay { day: 31 },
                &[
                    "2027-01-31 09:00",
                    "2027-02-28 09:00",
                    "2027-03-31 09:00",
                    "2027-04-30 09:00",
                    "2027-05-31 09:00",
                ],
                "",
            ),
            (
                "毎月29日",
                Rule::MonthDay { day: 29 },
                &["2027-02-28 09:00", "2027-03-29 09:00"],
                "",
            ),
            (
                "毎月末",
                Rule::MonthLast,
                &["2027-01-31 09:00", "2027-02-28 09:00", "2027-03-31 09:00"],
                "",
            ),
        ],
    );
    assert_repeat_at(
        "2028-01-30T10:00:00+09:00[Asia/Tokyo]",
        &[
            (
                "毎月30日",
                Rule::MonthDay { day: 30 },
                &["2028-02-29 09:00", "2028-03-30 09:00"],
                "",
            ),
            (
                "毎月末",
                Rule::MonthLast,
                &["2028-01-31 09:00", "2028-02-29 09:00", "2028-03-31 09:00"],
                "",
            ),
        ],
    );
    // 年をまたぐ
    assert_once_at(
        "2026-12-31T23:30:00+09:00[Asia/Tokyo]",
        &[
            ("明日", "2027-01-01 09:00", ""),
            ("1時間後", "2027-01-01 00:30", ""),
            ("来月末", "2027-01-31 09:00", ""),
        ],
    );
}

// ---------------------------------------------------------------- DST・タイムゾーン

/// America/New_York: 2027-03-14 02:00 に夏時間が始まり（02:00〜02:59 が無い）、2027-11-07 02:00 に終わる（01:00〜01:59 が 2 回ある）。
const NY_BEFORE_SPRING: &str = "2027-03-13T12:00:00-05:00[America/New_York]";
const NY_BEFORE_FALL: &str = "2027-11-06T12:00:00-04:00[America/New_York]";

#[test]
fn dst_gap_moves_forward() {
    let parsed = parse_at("tomorrow at 2:30am", NY_BEFORE_SPRING).unwrap();
    assert_eq!(
        fmt_offset(parsed.schedule.first()),
        "2027-03-14 03:30 -04:00"
    );
    let parsed = parse_at("明日 2:30", NY_BEFORE_SPRING).unwrap();
    assert_eq!(
        fmt_offset(parsed.schedule.first()),
        "2027-03-14 03:30 -04:00"
    );
    // 繰り返しは壁時計の時刻を保つ（ずれるのは存在しない日だけ）。
    let parsed = parse_at("every day at 2:30am", NY_BEFORE_SPRING).unwrap();
    let got: Vec<String> = parsed.schedule.upcoming(3).iter().map(fmt_offset).collect();
    assert_eq!(
        got,
        [
            "2027-03-14 03:30 -04:00",
            "2027-03-15 02:30 -04:00",
            "2027-03-16 02:30 -04:00"
        ]
    );
}

#[test]
fn dst_fold_picks_earlier() {
    let parsed = parse_at("tomorrow at 1:30am", NY_BEFORE_FALL).unwrap();
    assert_eq!(
        fmt_offset(parsed.schedule.first()),
        "2027-11-07 01:30 -04:00"
    );
    let parsed = parse_at("every day at 1:30am", NY_BEFORE_FALL).unwrap();
    let got: Vec<String> = parsed.schedule.upcoming(2).iter().map(fmt_offset).collect();
    // 2 回ある時刻でも、1 日に 1 回だけ。
    assert_eq!(got, ["2027-11-07 01:30 -04:00", "2027-11-08 01:30 -05:00"]);
}

#[test]
fn dst_wall_clock_rules_keep_local_time() {
    let parsed = parse_at("every day at 9am", NY_BEFORE_SPRING).unwrap();
    let got: Vec<String> = parsed.schedule.upcoming(3).iter().map(fmt_offset).collect();
    assert_eq!(
        got,
        [
            "2027-03-14 09:00 -04:00",
            "2027-03-15 09:00 -04:00",
            "2027-03-16 09:00 -04:00"
        ]
    );
    let parsed = parse_at(
        "every day at 9am",
        "2027-03-13T08:00:00-05:00[America/New_York]",
    )
    .unwrap();
    let got: Vec<String> = parsed.schedule.upcoming(2).iter().map(fmt_offset).collect();
    assert_eq!(got, ["2027-03-13 09:00 -05:00", "2027-03-14 09:00 -04:00"]);
    // 「明日」は 23 時間の日でも翌日の 9 時。
    let parsed = parse_at("tomorrow", "2027-03-13T23:00:00-05:00[America/New_York]").unwrap();
    assert_eq!(
        fmt_offset(parsed.schedule.first()),
        "2027-03-14 09:00 -04:00"
    );
}

#[test]
fn dst_elapsed_rules_keep_duration() {
    // 相対・間隔は経過時間。夏時間の開始をまたぐと壁時計は 4 時間進む。
    let parsed = parse_at("in 3 hours", "2027-03-14T00:30:00-05:00[America/New_York]").unwrap();
    assert_eq!(
        fmt_offset(parsed.schedule.first()),
        "2027-03-14 04:30 -04:00"
    );
    let parsed = parse_at("every hour", "2027-11-07T00:00:00-04:00[America/New_York]").unwrap();
    let got: Vec<String> = parsed.schedule.upcoming(3).iter().map(fmt_offset).collect();
    assert_eq!(
        got,
        [
            "2027-11-07 01:00 -04:00",
            "2027-11-07 01:00 -05:00",
            "2027-11-07 02:00 -05:00"
        ]
    );
}

#[test]
fn time_zone_decides_the_local_date() {
    // 同じ瞬間でも、タイムゾーンで「明日」が変わる。
    let now = zoned("2026-12-16T01:30:00Z[UTC]").timestamp();
    let tokyo = TimeZone::get("Asia/Tokyo").unwrap();
    let la = TimeZone::get("America/Los_Angeles").unwrap();
    let a = parse("通院 明日 9時", now, &tokyo).unwrap();
    let b = parse("通院 明日 9時", now, &la).unwrap();
    assert_eq!(fmt_offset(a.schedule.first()), "2026-12-17 09:00 +09:00");
    assert_eq!(fmt_offset(b.schedule.first()), "2026-12-16 09:00 -08:00");
    assert_eq!(
        a.schedule.first().time_zone().iana_name(),
        Some("Asia/Tokyo")
    );
    assert_eq!(
        b.schedule.first().time_zone().iana_name(),
        Some("America/Los_Angeles")
    );
    // 相対は同じ瞬間になる。
    let a = parse("休憩 3時間後", now, &tokyo).unwrap();
    let b = parse("休憩 3時間後", now, &la).unwrap();
    assert_eq!(
        a.schedule.first().timestamp(),
        b.schedule.first().timestamp()
    );
}

#[test]
fn resolves_time_zone() {
    let name = |tz: TimeZone| tz.iana_name().map(str::to_owned);
    assert_eq!(
        name(resolve_time_zone(Some("America/New_York"), DEFAULT_TIME_ZONE).unwrap()).as_deref(),
        Some("America/New_York")
    );
    assert_eq!(
        name(resolve_time_zone(Some("Invalid/Zone"), DEFAULT_TIME_ZONE).unwrap()).as_deref(),
        Some("Asia/Tokyo")
    );
    assert_eq!(
        name(resolve_time_zone(Some(""), DEFAULT_TIME_ZONE).unwrap()).as_deref(),
        Some("Asia/Tokyo")
    );
    assert_eq!(
        name(resolve_time_zone(None, DEFAULT_TIME_ZONE).unwrap()).as_deref(),
        Some("Asia/Tokyo")
    );
    assert_eq!(
        resolve_time_zone(None, "Nowhere/City"),
        Err(ScheduleError::UnknownTimeZone {
            name: "Nowhere/City".into()
        })
    );
}

// ---------------------------------------------------------------- 不変条件

/// 決まった種から作る疑似乱数（外部のクレートを足さない）。
struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn pick<'a>(&mut self, xs: &[&'a str]) -> &'a str {
        xs[(self.next() as usize) % xs.len()]
    }
}

/// 基準時刻の候補: 日の境目・月末・うるう日・DST の前後・タイムゾーン。
const BASES: &[&str] = &[
    BASE,
    "2026-12-16T00:00:00+09:00[Asia/Tokyo]",
    "2026-12-16T23:59:59+09:00[Asia/Tokyo]",
    "2026-12-31T23:59:00+09:00[Asia/Tokyo]",
    "2027-01-31T09:00:00+09:00[Asia/Tokyo]",
    "2028-02-29T12:00:00+09:00[Asia/Tokyo]",
    "2027-03-13T23:30:00-05:00[America/New_York]",
    "2027-03-14T01:59:59-05:00[America/New_York]",
    "2027-11-07T01:30:00-04:00[America/New_York]",
    "2027-11-07T01:30:00-05:00[America/New_York]",
    "2027-10-03T01:00:00+10:00[Australia/Sydney]",
    "2027-03-28T00:30:00+00:00[Europe/London]",
    "2026-12-16T10:30:15+00:00[UTC]",
    // 秒未満を含む基準時刻（間隔の繰り返しの初回が秒未満を持つ）。
    "2026-12-16T10:30:15.5+09:00[Asia/Tokyo]",
    "2026-12-16T23:59:59.999999999+09:00[Asia/Tokyo]",
];

/// 部品を組み合わせた入力。
const PIECES: &[&str] = &[
    "明日",
    "今日",
    "明後日",
    "来週の",
    "今週",
    "月曜",
    "金曜日",
    "(金)",
    "毎日",
    "毎週",
    "隔週",
    "平日",
    "毎月",
    "毎月末",
    "月末",
    "来月末",
    "1日",
    "15日",
    "29日",
    "31日",
    "2/29",
    "12/25",
    "2027/1/31",
    "午前",
    "午後",
    "朝",
    "夜",
    "今夜",
    "深夜",
    "0時",
    "1時",
    "2時",
    "2:30",
    "9時",
    "12時",
    "半",
    "23時",
    "24時",
    "30分",
    "3時間後",
    "20分後",
    "1日おき",
    "3日ごと",
    "2時間ごと",
    "三",
    "十二",
    "一時",
    "の",
    "に",
    " ",
    "、",
    "資料",
    "会議",
    "tomorrow",
    "today",
    "at",
    "9am",
    "12pm",
    "1:30am",
    "every",
    "day",
    "weekday",
    "monday",
    "mon",
    "next",
    "friday",
    "in",
    "20",
    "minutes",
    "hours",
    "2",
    "the",
    "15th",
    "of",
    "month",
    "end",
    "noon",
    "tonight",
    "on",
    "weekly",
    "hourly",
];

/// どんな入力でも panic せず、成功したら結果は基準時刻より後で、繰り返しの回は増え続ける。
#[test]
fn invariants_hold_for_generated_inputs() {
    let mut rng = Lcg(0x5eed);
    let mut ok = 0usize;
    for round in 0..6000 {
        let n = 1 + (rng.next() % 5) as usize;
        let input: String = (0..n).map(|_| rng.pick(PIECES)).collect();
        let base = zoned(BASES[round % BASES.len()]);
        let Ok(parsed) = parse_parts(&input, base.timestamp(), base.time_zone()) else {
            continue;
        };
        ok += 1;
        check_invariants(&input, &base, &parsed);
    }
    // 組み合わせの多くが読めていること（文法の取りこぼしで、常にエラーになっていないこと）。
    assert!(ok > 1500, "成功が少なすぎる: {ok}");
}

/// 代表的な入力を、すべての基準時刻で確かめる。
#[test]
fn invariants_hold_for_examples_at_every_base() {
    let inputs = [
        "明日 9時に",
        "3時間後",
        "毎週月曜 10:00",
        "2026/12/25 18:00",
        "in 20 minutes",
        "every weekday at 9am",
        "tomorrow",
        "毎日 2:30",
        "毎月31日",
        "毎月末",
        "隔週金曜",
        "毎時",
        "2時間ごと",
        "月曜",
        "来週の月曜",
        "午後3時",
        "今夜",
        "夜1時",
        "24時",
        "1か月後",
        "月末",
        "every other day",
        "every month on the 15th",
        "every day at 1:30am",
        "毎月29日",
        "2/29",
        "31日",
    ];
    for base in BASES {
        let base = zoned(base);
        for input in inputs {
            match parse_parts(input, base.timestamp(), base.time_zone()) {
                Ok(parsed) => check_invariants(input, &base, &parsed),
                // 過去・範囲外は、明示した日付が基準時刻によっては過ぎているときだけ。
                Err(
                    ScheduleError::InPast { .. }
                    | ScheduleError::NeedsTime { .. }
                    | ScheduleError::OutOfRange,
                ) => {}
                Err(e) => panic!("{input:?} @ {base}: {e:?}"),
            }
        }
    }
}

fn check_invariants(input: &str, base: &Zoned, parsed: &Parsed) {
    let first = parsed.schedule.first();
    assert!(
        first.timestamp() > base.timestamp(),
        "{input:?} @ {base}: {first} が基準時刻より後でない"
    );
    assert_eq!(
        first.time_zone(),
        base.time_zone(),
        "{input:?}: タイムゾーンが変わった"
    );
    // 同じ入力は同じ結果になる。
    assert_eq!(
        parse_parts(input, base.timestamp(), base.time_zone()).as_ref(),
        Ok(parsed),
        "{input:?}: 結果が決定的でない"
    );
    // 本文は元の入力の一部。
    assert!(
        input.contains(parsed.message.as_str()),
        "{input:?}: 本文 {:?} が入力に無い",
        parsed.message
    );
    if let Schedule::Repeat(r) = &parsed.schedule {
        let upcoming = r.upcoming(8);
        assert_eq!(upcoming.len(), 8, "{input:?}: 次の回が見つからない");
        for w in upcoming.windows(2) {
            assert!(
                w[1].timestamp() > w[0].timestamp(),
                "{input:?}: 回が増えていない: {} → {}",
                w[0],
                w[1]
            );
            assert_eq!(
                r.next_after(w[0].timestamp()).as_ref(),
                Some(&w[1]),
                "{input:?}: next_after が upcoming と違う"
            );
        }
        // 前の回と次の回の間の時刻からも、同じ次の回が求まる（途中から再計算しても同じ）。
        for w in upcoming.windows(2) {
            let mid = w[0].timestamp() + jiff::SignedDuration::from_secs(1);
            assert_eq!(
                r.next_after(mid).as_ref(),
                Some(&w[1]),
                "{input:?}: 途中からの next_after が違う"
            );
        }
        for z in &upcoming {
            assert!(matches_rule(r, z), "{input:?}: {z} が規則に合わない");
        }
    }
}

/// 壁時計の規則なら、各回の日付が規則に合い、時刻は指定どおり（DST で存在しない時刻だけは後ろへずれる）。
fn matches_rule(r: &Recurrence, z: &Zoned) -> bool {
    match r.rule {
        Rule::Interval { minutes } => {
            let diff = z.timestamp().as_second() - r.first.timestamp().as_second();
            diff % (i64::from(minutes) * 60) == 0
        }
        rule => {
            let time = r.time.expect("壁時計の規則には時刻がある");
            let shifted = z.time() != time;
            let gap = shifted
                && z.time_zone()
                    .to_ambiguous_zoned(z.date().to_datetime(time))
                    .is_ambiguous();
            super::rule::matches(rule, z.date(), Some(r.first.date())) && (!shifted || gap)
        }
    }
}

#[test]
fn upcoming_of_once_is_single() {
    let parsed = p("明日").unwrap();
    assert_eq!(parsed.schedule.upcoming(3).len(), 1);
    assert_eq!(parsed.schedule.upcoming(0).len(), 0);
}

#[test]
fn next_after_before_first_returns_first() {
    let parsed = p("毎週月曜 10:00").unwrap();
    let Schedule::Repeat(r) = parsed.schedule else {
        panic!()
    };
    assert_eq!(r.next_after(zoned(BASE).timestamp()), Some(r.first.clone()));
}

#[test]
fn weekday_set() {
    let s = WeekdaySet::EMPTY
        .with(Weekday::Friday)
        .with(Weekday::Monday)
        .with(Weekday::Friday);
    assert_eq!(
        s.iter().collect::<Vec<_>>(),
        [Weekday::Monday, Weekday::Friday]
    );
    assert_eq!(s.bits(), 0b1_0001);
    assert!(WeekdaySet::WEEKDAYS.contains(Weekday::Friday));
    assert!(!WeekdaySet::WEEKDAYS.contains(Weekday::Saturday));
}

#[test]
fn documented_edge_cases() {
    assert_once(&[
        ("friday this week", "2026-12-18 09:00", ""),
        ("tomorrow at midnight", "2026-12-17 00:00", ""),
    ]);
    // 「から」で終わる日時は読まない（末尾が日時で終わらない）。
    assert_err(&[
        ("会議 15時から", ScheduleError::NotFound),
        ("朝会 毎日9時から", ScheduleError::NotFound),
    ]);
    assert_repeat(&[
        ("毎夕", Rule::Days { every: 1 }, &["2026-12-16 17:00"], ""),
        (
            "every evening",
            Rule::Days { every: 1 },
            &["2026-12-16 17:00"],
            "",
        ),
        (
            "every night at 10",
            Rule::Days { every: 1 },
            &["2026-12-16 22:00"],
            "",
        ),
    ]);
    // 「next monday」は、次に来る月曜（今日を含む。時刻が過ぎていれば来週）が来週にあるとき、曖昧にならない。
    // 日曜 10:00 は明日の月曜、月曜 10:00 は（今日の 9:00 が過ぎているので）来週の月曜。
    assert_once_at(
        "2026-12-20T10:00:00+09:00[Asia/Tokyo]",
        &[("next monday", "2026-12-21 09:00", "")],
    );
    assert_once_at(
        "2026-12-21T10:00:00+09:00[Asia/Tokyo]",
        &[("next monday", "2026-12-28 09:00", "")],
    );
    assert_err(&[
        ("午前", ScheduleError::NotFound),
        ("next week", ScheduleError::NotFound),
        ("30秒後", ScheduleError::NotFound),
    ]);
}

// ---------------------------------------------------------------- レビューで見つかった境界

#[test]
fn weekday_list_stops_before_message() {
    use Weekday::*;
    // 区切りの後の 1 文字の曜日が語の続きなら（「日報」の「日」）、直前の曜日までを並びとする。
    assert_repeat(&[
        (
            "日報を出す 毎週金曜",
            weekly(1, &[Friday]),
            &["2026-12-18 09:00", "2026-12-25 09:00"],
            "日報を出す",
        ),
        (
            "月次レポート 毎週月曜",
            weekly(1, &[Monday]),
            &["2026-12-21 09:00"],
            "月次レポート",
        ),
        (
            "土産を買う 毎週金曜",
            weekly(1, &[Friday]),
            &["2026-12-18 09:00"],
            "土産を買う",
        ),
        (
            "と日程調整 毎週月曜",
            weekly(1, &[Monday]),
            &["2026-12-21 09:00"],
            "と日程調整",
        ),
        // 1 文字の曜日を続けて並べる書き方。
        (
            "毎週土日 10時",
            weekly(1, &[Saturday, Sunday]),
            &["2026-12-19 10:00", "2026-12-20 10:00", "2026-12-26 10:00"],
            "",
        ),
        (
            "ジム 毎週月水金 9時",
            weekly(1, &[Monday, Wednesday, Friday]),
            &["2026-12-18 09:00", "2026-12-21 09:00"],
            "ジム",
        ),
    ]);
}

#[test]
fn unsupported_forms_are_errors() {
    use Unsupported::*;
    let u = ScheduleError::Unsupported;
    assert_err(&[
        ("毎年1月1日", u(Yearly)),
        ("誕生日 毎年", u(Yearly)),
        ("every year", u(Yearly)),
        ("毎月第2火曜 10時", u(NthWeekday)),
        ("掃除 第1日曜", u(NthWeekday)),
        ("会議 毎月第3水曜", u(NthWeekday)),
        ("every 2nd tuesday", u(NthWeekday)),
        ("the 1st monday of every month", u(NthWeekday)),
        ("来週から毎日", u(RepeatRange)),
        ("水やり 明日から毎日 9時", u(RepeatRange)),
        ("来月まで毎日", u(RepeatRange)),
        ("毎日 明日から", u(RepeatRange)),
        ("毎週月曜から", u(RepeatRange)),
        ("毎日 9時と17時", u(MultipleTimes)),
        ("明日 9時と17時に", u(MultipleTimes)),
        ("every day at 9am and 5pm", u(MultipleTimes)),
        // 末尾が日時として成り立たなければ、本文の中の日時の語を拾わない。
        ("毎年1月1日 誕生日", ScheduleError::NotFound),
        // 曜日・日を省いた「毎週」「毎月」は、直後が語の続きなら基準日で補わない。
        ("毎週水やり", ScheduleError::NotFound),
        ("毎月払う", ScheduleError::NotFound),
    ]);
}

#[test]
fn ambiguous_words_in_message_are_message() {
    // 本文の中の「N日おき」は、末尾の日時と離れていれば本文。
    assert_once(&[(
        "薬を3日おきに飲む 明日 9時",
        "2026-12-17 09:00",
        "薬を3日おきに飲む",
    )]);
    // 末尾の日時の並びに含まれるなら、その理由を返す。
    let oki = |n| ScheduleError::Ambiguous(Ambiguity::DaysOki { n });
    assert_err(&[
        ("水やり 3日おき", oki(3)),
        ("水やり 3日おき 9時", oki(3)),
        ("水やり 2日おき 明日", oki(2)),
    ]);
    // 末尾が日時でなければ、日時が無い。
    assert_err(&[("薬を3日おきに飲む", ScheduleError::NotFound)]);
}

#[test]
fn tonight_with_am_is_late_night() {
    assert_once(&[
        ("tonight at 1am", "2026-12-17 01:00", ""),
        ("tonight at 12am", "2026-12-17 00:00", ""),
        ("tonight at 4:30am", "2026-12-17 04:30", ""),
    ]);
    assert_err(&[("tonight at 9am", ScheduleError::InvalidTime)]);
}

#[test]
fn zero_month_day_is_invalid() {
    assert_err(&[
        ("every month on the 0th", ScheduleError::InvalidDate),
        ("毎月0日", ScheduleError::InvalidDate),
    ]);
}

#[test]
fn day_count_words_are_not_dates() {
    assert_err(&[
        ("3日間 休む", ScheduleError::NotFound),
        ("1日1回 薬を飲む", ScheduleError::NotFound),
        ("2日目の準備", ScheduleError::NotFound),
        ("3日前に連絡", ScheduleError::NotFound),
    ]);
    assert_once(&[("振込 25日10時", "2026-12-25 10:00", "振込")]);
    assert_repeat(&[(
        "1日置き",
        Rule::Days { every: 2 },
        &["2026-12-17 09:00"],
        "",
    )]);
}

#[test]
fn particle_after_trailing_datetime() {
    // 末尾の日時の後の「に」「には」「は」は、日時の一部として読む。
    assert_once(&[
        ("休み 明日は", "2026-12-17 09:00", "休み"),
        ("定例なし 金曜は", "2026-12-18 09:00", "定例なし"),
        ("出発 明日9時には", "2026-12-17 09:00", "出発"),
    ]);
}

#[test]
fn invalid_rules_do_not_panic() {
    let first = zoned(BASE);
    for rule in [
        Rule::Days { every: 0 },
        Rule::Weeks {
            every: 0,
            days: WeekdaySet::single(Weekday::Monday),
        },
        Rule::Weeks {
            every: 1,
            days: WeekdaySet::EMPTY,
        },
        Rule::MonthDay { day: 0 },
        Rule::MonthDay { day: 32 },
        Rule::Interval { minutes: 0 },
    ] {
        assert!(!rule.is_valid(), "{rule:?}");
        let time = (!matches!(rule, Rule::Interval { .. })).then(|| jiff::civil::time(9, 0, 0, 0));
        assert!(
            Recurrence::new(rule, time, first.clone()).is_err(),
            "{rule:?}"
        );
        // フィールドを直接組み立てても、panic せず None を返す。
        let r = Recurrence {
            rule,
            time,
            first: first.clone(),
            anchor: first.date(),
        };
        assert_eq!(r.next_after(first.timestamp()), None, "{rule:?}");
    }
    let ok = Recurrence::new(
        Rule::Days { every: 1 },
        Some(jiff::civil::time(9, 0, 0, 0)),
        first.clone(),
    );
    assert!(ok.is_ok());
    assert!(
        Recurrence::new(
            Rule::Interval { minutes: 60 },
            Some(jiff::civil::time(9, 0, 0, 0)),
            first
        )
        .is_err()
    );
    assert_eq!(WeekdaySet::from_bits(0b0110_0000), Some(weekly_set()));
    assert_eq!(WeekdaySet::from_bits(0b1000_0000), None);
}

fn weekly_set() -> WeekdaySet {
    WeekdaySet::single(Weekday::Saturday).with(Weekday::Sunday)
}

#[test]
fn next_weekday_is_ambiguous_unless_coming_one_is_next_week() {
    // 水曜: 次に来る月曜（12/21）は来週なので曖昧でない。日曜（12/20）は今週なので曖昧。
    assert_once(&[("next monday", "2026-12-21 09:00", "")]);
    assert_err(&[(
        "next sunday",
        ScheduleError::Ambiguous(Ambiguity::NextWeekday {
            coming: jiff::civil::date(2026, 12, 20),
            next_week: jiff::civil::date(2026, 12, 27),
        }),
    )]);
    // 月曜 8:00: 次に来る月曜は今日（9:00 がまだ）なので曖昧。
    assert_err_at(
        "2026-12-21T08:00:00+09:00[Asia/Tokyo]",
        &[(
            "next monday",
            ScheduleError::Ambiguous(Ambiguity::NextWeekday {
                coming: jiff::civil::date(2026, 12, 21),
                next_week: jiff::civil::date(2026, 12, 28),
            }),
        )],
    );
}

#[test]
fn date_only_today_needs_time() {
    let today = jiff::civil::date(2026, 12, 16);
    assert_err(&[
        ("今日", ScheduleError::NeedsTime { date: today }),
        ("資料 today", ScheduleError::NeedsTime { date: today }),
        ("12月16日", ScheduleError::NeedsTime { date: today }),
    ]);
    // 時間帯を書いたとき・別の日のときは、これまでどおり InPast。
    assert_in_past(&["今朝", "今日 9時", "今週月曜"]);
}

// ---------------------------------------------------------------- 2 回目のレビューで見つかった境界

#[test]
fn multiple_times_at_the_end_are_errors() {
    let u = ScheduleError::Unsupported(Unsupported::MultipleTimes);
    assert_err(&[
        ("水やり 毎日9時と17時", u.clone()),
        ("水やり 明日 9時と17時", u.clone()),
        ("水やり 9時と17時", u.clone()),
        ("water plants every day at 9am and 5pm", u),
    ]);
    // 本文の中の「9時と17時」は本文（その中の「17時」から読み直さない）。
    assert_once(&[(
        "9時と17時の会議の準備 明日",
        "2026-12-17 09:00",
        "9時と17時の会議の準備",
    )]);
}

#[test]
fn repeat_with_end_condition_is_unsupported() {
    let u = ScheduleError::Unsupported(Unsupported::RepeatRange);
    assert_err(&[
        ("水やり 毎日9時 全3回", u.clone()),
        ("毎日 3回", u.clone()),
        ("水やり 毎日9時 計5回", u.clone()),
        ("毎日 来月まで", u.clone()),
        ("every day until Friday", u.clone()),
        ("every day till friday", u.clone()),
        ("daily for 2 weeks", u.clone()),
        ("every day at 9am 3 times", u),
    ]);
    // 1 回の日時の後の「3回」は本文。
    assert_once(&[("3回 電話する 明日", "2026-12-17 09:00", "3回 電話する")]);
}

#[test]
fn long_suffix_is_read_whole() {
    let dt =
        "every 2 weeks on monday, tuesday, wednesday, thursday, friday, saturday and sunday at 9am";
    let alone = p(dt).unwrap();
    let back = p(&format!("standup {dt}")).unwrap();
    let Schedule::Repeat(r) = &back.schedule else {
        panic!("繰り返しにならなかった: {back:?}");
    };
    assert_eq!(
        r.rule,
        Rule::Weeks {
            every: 2,
            days: WeekdaySet::from_bits(0b111_1111).unwrap()
        }
    );
    assert_eq!(back.message, "standup");
    assert_eq!(alone.schedule, back.schedule);
}

#[test]
fn decimals_are_not_split() {
    assert_err(&[
        ("休憩 1.5時間後", ScheduleError::NotFound),
        ("休憩 1.5時間後に", ScheduleError::NotFound),
        ("break in 1.5 hours", ScheduleError::NotFound),
        ("休憩 0.5日後", ScheduleError::NotFound),
    ]);
}

#[test]
fn message_keeps_leading_particles() {
    // 本文の先頭の「に」「は」は本文の語の一部として残す。
    assert_once(&[
        ("にんじんを買う 明日", "2026-12-17 09:00", "にんじんを買う"),
        ("はさみを買う 明日", "2026-12-17 09:00", "はさみを買う"),
        ("には寄らない 明日", "2026-12-17 09:00", "には寄らない"),
        ("にんじん 明日に", "2026-12-17 09:00", "にんじん"),
    ]);
}

#[test]
fn ambiguous_trailing_datetime_is_an_error() {
    // 末尾の日時が曖昧なら、本文の中に日時の語があっても、末尾の理由を返す。
    let twelve = ScheduleError::Ambiguous(Ambiguity::TwelveOClock);
    assert_err(&[
        ("明日 会議の開始 午前12時", twelve.clone()),
        ("会議の開始は午前12時", twelve),
    ]);
}

#[test]
fn recurrence_new_applies_parse_limits() {
    let first = zoned(BASE);
    let nine = Some(jiff::civil::time(9, 0, 0, 0));
    for (rule, time) in [
        (Rule::Interval { minutes: 1 }, None),
        (Rule::Interval { minutes: 14 }, None),
        (
            Rule::Interval {
                minutes: 366 * 24 * 60,
            },
            None,
        ),
        (Rule::Days { every: 366 }, nine),
        (Rule::Days { every: 900 }, nine),
        (
            Rule::Weeks {
                every: 53,
                days: WeekdaySet::single(Weekday::Monday),
            },
            nine,
        ),
    ] {
        assert!(
            Recurrence::new(rule, time, first.clone()).is_err(),
            "{rule:?}"
        );
        let r = Recurrence {
            rule,
            time,
            first: first.clone(),
            anchor: first.date(),
        };
        assert_eq!(r.next_after(first.timestamp()), None, "{rule:?}");
    }
    for (rule, time) in [
        (Rule::Interval { minutes: 15 }, None),
        (Rule::Days { every: 365 }, nine),
        (
            Rule::Weeks {
                every: 52,
                days: WeekdaySet::single(Weekday::Monday),
            },
            nine,
        ),
    ] {
        let r = Recurrence::new(rule, time, first.clone())
            .unwrap_or_else(|e| panic!("{rule:?}: {e:?}"));
        assert_eq!(r.upcoming(3).len(), 3, "{rule:?}");
    }
}

/// 日時の部分を本文の前に書いても後ろに書いても、同じ結果（成功なら同じ予定と本文、失敗なら同じエラー）になる。
/// 末尾の探索の下限・位置の進め方・途中から読み直す取りこぼしを、まとめて確かめる。
/// 本文の後ろに日時を書くと、日時だけのときと同じ予定になり、本文はそのまま残る（本文の中の日時の語は読まない）。
/// 失敗するときは、日時だけのときと同じエラー。末尾の探索の下限・位置の進め方・途中から読み直す取りこぼしを、まとめて確かめる。
#[test]
fn body_then_datetime_matches_datetime_alone() {
    let datetimes = [
        "明日 9時",
        "明日21:00",
        "21:00",
        "２１：００",
        "21時",
        "午後9時",
        "毎日9時",
        "毎日9時と17時",
        "毎週月・水・金 10時",
        "毎週土日 10時",
        "隔週金曜 15時",
        "毎月25日 10時",
        "毎月末 17時",
        "来週月曜 10:00",
        "3時間後",
        "30分後",
        "2時間ごと",
        "2日おき",
        "毎年1月1日",
        "毎月第2火曜 10時",
        "来月末 17時",
        "12/25(金) 18:00",
        "午前12時",
        "1.5時間後",
        "in 20 minutes",
        "every weekday at 9am",
        "every day at 9am and 5pm",
        "every day until friday",
        "every 2nd tuesday",
        "every 2 weeks on monday at 9am",
        "every 2 weeks on monday, tuesday, wednesday, thursday, friday, saturday and sunday at 9am",
        "every month on the 15th at 10am",
        "tomorrow at 3pm",
        // 範囲・隣接・繰り返しの組み合わせ、語・数の途中
        "10時〜11時",
        "10〜11時",
        "10時〜午後3時",
        "10時から11時",
        "10am to 11am",
        "月曜〜金曜",
        "9時、13時、17時",
        "毎日9時、13時と17時",
        "毎日 月曜 9時",
        "明日 毎日9時",
        "明日から毎日 9時",
        "every other week on monday at 9am",
        "2週間ごとの月曜 10時",
        "十二月二十五日午後三時",
        "深夜",
        "深夜2時",
        "先月末",
        "先週月曜",
        "14:05:00",
        "every day until friday at 5pm",
        "10〜夕方",
        "10時〜夜",
        "10〜明日",
        "毎日9時と夕方",
        "毎日9時、夕方",
        "夕方と9時",
        "9時 and evening",
        "every day from tomorrow",
        "every day starting monday at 9am",
        "every day beginning tomorrow",
        "明日以降 毎日",
        "明日より毎日9時",
        "毎日 夕方、9時",
        "every morning at 8am and every evening at 6pm",
        "every day at 9am, noon, and 5pm",
        "every day at 9am&5pm",
        "on mondays at 9am",
        "next mondays at 9am",
        "明日(金) 9時",
        "next week at 9am",
        "来週 9時",
        "来月 まで 毎日9時",
        "明日  から 毎日9時",
        "明日（木）9時",
        "来月(金) 9時",
        "every monday next week at 9am",
        "monday and wednesday at 9am",
        "mondays and thursdays at 9am",
        "毎週月曜 と 水曜 9時",
        "every monday & wednesday at 9am",
        "毎朝7時と毎晩10時",
        "毎日 朝7時と夕方6時",
        "今夜 9時",
        "毎日9時 全3回",
        "tonight at 1am",
        "next friday",
        "今日",
    ];
    // 本文の中に日時の語（明日・来週・毎日・今日・9時・月曜）を含むものも。
    let bodies = [
        "水やり",
        "MTG",
        "standup",
        "明日にんじんを買う",
        "来週MTG",
        "毎日新聞を読む",
        "今日の振り返り",
        "9時の会議の準備",
        "月曜の資料",
        "1.5倍で見る",
        "会議室B2から",
        "問い合わせは総務まで",
        "10時〜11時の会議",
        "毎日9時、17時の服薬",
        "先週月曜の振り返り",
        "深夜作業",
        "14:05:00の記録",
        "部屋2-3",
        "v1.2",
        // 日時の語を含む語で終わる本文（その語の途中は読まず、後ろの日時は読む）。
        // 「毎晩」「深夜」「10〜」のように、それ自体が後ろの日時と組み合わさる語で終わる本文は、
        // 組み合わせとして読む（「毎晩 21:00」は毎日 21:00）ので、ここには入れない。
        "徹夜",
        "昨夜の片付け 前夜",
        "先月末",
        "報告 14:05:00",
    ];
    for dt in datetimes {
        let alone = p(dt);
        for body in bodies {
            let input = format!("{body} {dt}");
            match (&alone, p(&input)) {
                (Ok(a), Ok(b)) => {
                    assert_eq!(a.schedule, b.schedule, "{input:?}");
                    assert_eq!(b.message, body, "{input:?} の本文");
                }
                (Err(a), Err(b)) => assert_eq!(*a, b, "{input:?}"),
                (a, b) => panic!("{input:?}: 日時だけ {a:?}、本文付き {b:?}"),
            }
        }
    }
}

#[test]
fn trailing_datetime_is_the_only_datetime() {
    assert_once(&[
        (
            "明日にんじんを買う 明日21:00",
            "2026-12-17 21:00",
            "明日にんじんを買う",
        ),
        ("MTG 21:00", "2026-12-16 21:00", "MTG"),
        ("来週MTG 明日09:00", "2026-12-17 09:00", "来週MTG"),
        ("会議 来週月曜 10:00", "2026-12-21 10:00", "会議"),
        ("水やり 30分後", "2026-12-16 11:00", "水やり"),
        ("MTG ２１：００", "2026-12-16 21:00", "MTG"),
        ("MTG 21時", "2026-12-16 21:00", "MTG"),
        ("MTG 午後9時", "2026-12-16 21:00", "MTG"),
        (
            "毎日9時に飲む薬 明日 10時",
            "2026-12-17 10:00",
            "毎日9時に飲む薬",
        ),
        (
            "今日の振り返り 月曜 9時",
            "2026-12-21 09:00",
            "今日の振り返り",
        ),
    ]);
    // 今日 21:00 を過ぎていれば明日の 21:00。
    assert_once_at(
        "2026-12-16T21:30:00+09:00[Asia/Tokyo]",
        &[("MTG 21:00", "2026-12-17 21:00", "MTG")],
    );
    assert_repeat(&[
        (
            "牛乳を買う 毎日9時",
            Rule::Days { every: 1 },
            &["2026-12-17 09:00"],
            "牛乳を買う",
        ),
        (
            "standup every 2 weeks on monday at 9am",
            weekly(2, &[Weekday::Monday]),
            &["2026-12-21 09:00", "2027-01-04 09:00"],
            "standup",
        ),
    ]);
    // 末尾が日時として成り立たなければ、本文の中の日時の語を拾わない。
    assert_err(&[
        ("来週MTG", ScheduleError::NotFound),
        ("明日 9時 通院", ScheduleError::NotFound),
        ("毎日新聞を読む", ScheduleError::NotFound),
        ("明日にんじんを買う", ScheduleError::NotFound),
    ]);
}

#[test]
fn empty_message_is_an_error() {
    let base = zoned(BASE);
    for input in [
        "明日 9時",
        "21:00",
        "毎日9時",
        "in 20 minutes",
        "、明日21:00",
    ] {
        assert_eq!(
            parse(input, base.timestamp(), base.time_zone()),
            Err(ScheduleError::EmptyMessage),
            "{input:?}"
        );
    }
    // 日時の誤りは、本文が空かどうかより先に返す。
    assert_eq!(
        parse("25時", base.timestamp(), base.time_zone()),
        Err(ScheduleError::InvalidTime)
    );
    assert!(parse("MTG 21:00", base.timestamp(), base.time_zone()).is_ok());
}

/// 末尾の探索に下限を設けないので、上限いっぱいの入力でも panic せず、末尾の日時を読める。
#[test]
fn long_inputs_are_read_to_the_end() {
    let pad = |s: &str, tail: &str| {
        let mut x = s.repeat((MAX_INPUT_CHARS - tail.chars().count()) / s.chars().count());
        x.push_str(tail);
        x
    };
    let tail = " 明日9時";
    let body = "あ".repeat(MAX_INPUT_CHARS - tail.chars().count());
    assert_once(&[(&format!("{body}{tail}"), "2026-12-17 09:00", &body)]);
    for input in [
        pad("月曜 ", ""),
        pad("9時と", "9時"),
        pad("1.", "5時間後"),
        pad("毎日 ", "9時"),
        pad("monday, ", "monday"),
        pad("一時", ""),
        pad("十二月二十五日", "午後三時"),
        pad("深夜", ""),
    ] {
        assert!(input.chars().count() <= MAX_INPUT_CHARS);
        let _ = p(&input);
    }
}

// ---------------------------------------------------------------- 3 回目のレビューで見つかった境界

#[test]
fn comma_separated_times_are_multiple() {
    let u = ScheduleError::Unsupported(Unsupported::MultipleTimes);
    assert_err(&[
        ("服薬 毎日9時、17時", u.clone()),
        ("会議 9時、17時", u.clone()),
        ("服薬 毎日9時,17時", u.clone()),
        ("standup every day at 9am, 5pm", u),
    ]);
}

#[test]
fn kanji_date_followed_by_time() {
    assert_once(&[
        ("集金 十二月二十五日午後三時", "2026-12-25 15:00", "集金"),
        ("集金 十二月二十五日十五時", "2026-12-25 15:00", "集金"),
        ("集金 十二月二十五日夜7時", "2026-12-25 19:00", "集金"),
    ]);
}

/// 日時ではない語の途中（「深夜」の「夜」、「先月末」の「月末」、時刻の秒の「05:00」）から、末尾の日時を読み直さない。
#[test]
fn no_restart_inside_words() {
    assert_err(&[
        ("バックアップ 深夜", ScheduleError::NotFound),
        ("振り返り 昨夜", ScheduleError::NotFound),
        ("報告 先月末", ScheduleError::NotFound),
        ("報告 先週月曜", ScheduleError::NotFound),
        ("会議 14:05:00", ScheduleError::NotFound),
        ("会議 2026/12/25/10", ScheduleError::NotFound),
        ("会議 10-11時", ScheduleError::NotFound),
    ]);
    // 日時の語の前に本文を詰めて書いても読める。
    assert_once(&[
        ("牛乳を買う明日9時", "2026-12-17 09:00", "牛乳を買う"),
        ("ランチ お昼", "2026-12-16 12:00", "ランチ お"),
    ]);
    assert_repeat(&[(
        "掃除 毎晩",
        Rule::Days { every: 1 },
        &["2026-12-16 20:00"],
        "掃除",
    )]);
}

#[test]
fn until_with_time_is_unsupported() {
    let u = ScheduleError::Unsupported(Unsupported::RepeatRange);
    assert_err(&[
        ("standup every day until friday at 5pm", u.clone()),
        ("standup every day until 12/31 9:00", u.clone()),
        ("standup daily till tomorrow 5pm", u),
    ]);
}

#[test]
fn made_ending_message_is_not_a_range() {
    assert_repeat(&[(
        "問い合わせは総務まで 毎日9時",
        Rule::Days { every: 1 },
        &["2026-12-17 09:00"],
        "問い合わせは総務まで",
    )]);
    let u = ScheduleError::Unsupported(Unsupported::RepeatRange);
    assert_err(&[
        ("来月まで毎日", u.clone()),
        ("連絡 明日まで 毎日9時", u.clone()),
        ("連絡 12/31まで 毎日9時", u.clone()),
        ("連絡 来週から 毎日9時", u),
    ]);
}

// ---------------------------------------------------------------- 4 回目のレビューで見つかった境界

#[test]
fn many_separated_times_are_multiple() {
    let u = ScheduleError::Unsupported(Unsupported::MultipleTimes);
    assert_err(&[
        ("服薬 毎日9時、13時、17時", u.clone()),
        ("服薬 毎日9時、13時と17時", u.clone()),
        ("服薬 9時と13時、17時", u.clone()),
        ("standup every day at 9am, 1pm, 5pm", u),
    ]);
}

/// 時刻・日付の範囲（「10〜11時」「10時から11時」「10am-11am」）は、終わりの時刻だけの予定にしない。
#[test]
fn ranges_are_not_end_only() {
    for input in [
        "会議 10〜11時",
        "会議 10~11時",
        "会議 10～11時",
        "会議 10時〜11時",
        "会議 10時-11時",
        "会議 10時から11時",
        "会議 10:00〜11:00",
        "会議 明日10時〜11時",
        "meeting 10am-11am",
        "meeting 10am to 11am",
        "出張 月曜〜金曜",
    ] {
        assert_err(&[(input, ScheduleError::NotFound)]);
    }
}

#[test]
fn every_other_week_on_weekdays() {
    use Weekday::*;
    assert_repeat(&[
        (
            "standup every other week on monday at 9am",
            weekly(2, &[Monday]),
            &["2026-12-21 09:00", "2027-01-04 09:00"],
            "standup",
        ),
        (
            "standup every other week on mon and thu",
            weekly(2, &[Monday, Thursday]),
            &["2026-12-17 09:00", "2026-12-28 09:00"],
            "standup",
        ),
        (
            "定例 2週間ごとの月曜 10時",
            weekly(2, &[Monday]),
            &["2026-12-21 10:00", "2027-01-04 10:00"],
            "定例",
        ),
        (
            "定例 2週間おきに月・木",
            weekly(2, &[Monday, Thursday]),
            &["2026-12-17 09:00", "2026-12-28 09:00"],
            "定例",
        ),
    ]);
}

/// 繰り返しと日付が隣り合う（「毎日 月曜」「明日 毎日」）なら、後ろの日付だけの予定にしない。
#[test]
fn recurrence_next_to_date_is_a_conflict() {
    assert_err(&[
        ("水やり 毎日 月曜 9時", ScheduleError::Conflict),
        ("水やり 明日 毎日9時", ScheduleError::Conflict),
        ("standup every day tomorrow at 9am", ScheduleError::Conflict),
    ]);
    // 間に本文があれば、末尾だけを日時とする。
    assert_once(&[("毎日 月曜の会議 9時", "2026-12-17 09:00", "毎日 月曜の会議")]);
    // 日付と日付は、後ろを日時として前を本文に残す。
    assert_once(&[("MTG 月曜 明日9時", "2026-12-17 09:00", "MTG 月曜")]);
}

// ---------------------------------------------------------------- 5 回目のレビューで見つかった境界

/// 範囲の終わりに時間帯・日付が付いても（「10時〜午後3時」）、その途中から読み直さない。
#[test]
fn range_end_is_skipped_whole() {
    for input in [
        "会議 10時〜午後3時",
        "会議 10時から午後3時",
        "会議 10時〜明日の午後3時",
        "会議 10am to 3pm",
        "会議 10〜午後3時",
        "報告 先週月曜9時",
        "会議 14:05:00",
    ] {
        assert_err(&[(input, ScheduleError::NotFound)]);
    }
    // 範囲と末尾の日時の間に本文があれば、末尾を読む。
    assert_once(&[(
        "会議 10〜11時の部屋 明日9時",
        "2026-12-17 09:00",
        "会議 10〜11時の部屋",
    )]);
}

/// 識別子の末尾の数（「B2」）の後の「から」は、範囲の始まりではない。
#[test]
fn identifier_before_kara_is_not_range() {
    assert_once_at(
        "2026-12-16T08:00:00+09:00[Asia/Tokyo]",
        &[
            ("会議室B2から 明日9時", "2026-12-17 09:00", "会議室B2から"),
            ("会議室 2から 明日9時", "2026-12-17 09:00", "会議室 2から"),
            ("v1.2から 明日9時", "2026-12-17 09:00", "v1.2から"),
        ],
    );
}

// ---------------------------------------------------------------- 6 回目のレビューで見つかった境界

/// 語の途中（「徹夜」の「夜」）を開始位置から除いても、空白の後の独立した日時は読む。
#[test]
fn word_internal_skip_stops_at_word_end() {
    assert_once(&[
        ("徹夜 明日9時", "2026-12-17 09:00", "徹夜"),
        ("昨夜 明日9時", "2026-12-17 09:00", "昨夜"),
        ("先月末 明日9時", "2026-12-17 09:00", "先月末"),
        ("報告 14:05:00 明日9時", "2026-12-17 09:00", "報告 14:05:00"),
        ("v1.5 明日9時", "2026-12-17 09:00", "v1.5"),
        ("徹夜、明日9時", "2026-12-17 09:00", "徹夜"),
    ]);
    // 語の後ろに詰めて書いた独立した日時は、本文を詰めて書いたとき（「牛乳を買う明日9時」）と同じく読む。
    assert_once(&[("徹夜明日9時", "2026-12-17 09:00", "徹夜")]);
    // 数の途中から続く並びは、語の終わりまでで切って飛ばす（詰めて書いた後ろの日時も読まない）。
    assert_err(&[("報告 14:05:00明日9時", ScheduleError::NotFound)]);
}

/// 時間帯の語（夕方・夜）で終わる範囲も、終わりだけの予定にしない。
#[test]
fn range_ending_with_day_part() {
    for input in [
        "勤務 10〜夕方",
        "勤務 10時〜夕方",
        "勤務 10〜夜",
        "勤務 朝〜夕方",
        "work 9am to evening",
    ] {
        assert_err(&[(input, ScheduleError::NotFound)]);
    }
    // 範囲の後ろに空白を挟んで日時を書けば、その日時を読む。
    assert_once(&[("勤務 10〜11時 明日9時", "2026-12-17 09:00", "勤務 10〜11時")]);
}

/// 後ろの日時と組み合わさる日時の語で終わる本文は、組み合わせとして読む（docs の「本文境界の規則」）。
#[test]
fn trailing_datetime_words_combine() {
    assert_repeat(&[(
        "毎晩 21:00",
        Rule::Days { every: 1 },
        &["2026-12-16 21:00"],
        "",
    )]);
    assert_err(&[
        ("深夜 21:00", ScheduleError::InvalidTime),
        ("水やり 毎日 月曜 9時", ScheduleError::Conflict),
    ]);
}

// ---------------------------------------------------------------- 7 回目のレビューで見つかった境界

/// 時刻を決める語（時刻、単独の時間帯）を「と」「、」「and」で並べたら、複数の時刻。
#[test]
fn listed_day_parts_are_multiple_times() {
    let u = ScheduleError::Unsupported(Unsupported::MultipleTimes);
    for input in [
        "水やり 毎日9時と夕方",
        "水やり 毎日9時、夕方",
        "水やり 夕方と9時",
        "水やり 毎日 朝と夜",
        "水やり 毎朝と毎晩",
        "water every day at 9am and evening",
    ] {
        assert_err_at(
            "2026-12-16T08:00:00+09:00[Asia/Tokyo]",
            &[(input, u.clone())],
        );
    }
}

/// 範囲の終わりが、空白の後の独立した日時とぶつかるなら、空白の後を改めて読む。
#[test]
fn range_end_does_not_swallow_next_datetime() {
    assert_once(&[
        (
            "勤務 10時〜11時 明日9時",
            "2026-12-17 09:00",
            "勤務 10時〜11時",
        ),
        (
            "勤務 10時から11時 明日9時",
            "2026-12-17 09:00",
            "勤務 10時から11時",
        ),
        (
            "勤務 10am to 11am tomorrow at 9am",
            "2026-12-17 09:00",
            "勤務 10am to 11am",
        ),
        (
            "勤務 月曜〜金曜 明日9時",
            "2026-12-17 09:00",
            "勤務 月曜〜金曜",
        ),
    ]);
    // 範囲の終わりとして続けて読める日時は、まとめて範囲の終わり（推測しない）。
    assert_err(&[
        ("勤務 10時〜明日の午後3時", ScheduleError::NotFound),
        ("勤務 10時〜明日 午後3時", ScheduleError::NotFound),
        // 「夕方 明日 9時」も範囲の終わりとして矛盾なく読める（夕方の 9 時）ので、まとめて飛ばす。
        ("勤務 10時〜夕方 明日 9時", ScheduleError::NotFound),
        // 日付の範囲の終わりに時刻だけを続けると、範囲の終わりの時刻（金曜 21:00）として読めるので飛ばす。
        ("勤務 月曜〜金曜 21:00", ScheduleError::NotFound),
    ]);
}

/// 繰り返しの開始日（from・starting・より・以降）は、開始日だけの予定にしない。
#[test]
fn repeat_start_words_are_unsupported() {
    let u = ScheduleError::Unsupported(Unsupported::RepeatRange);
    assert_err(&[
        ("standup every day from tomorrow", u.clone()),
        ("standup every day starting monday at 9am", u.clone()),
        ("standup daily beginning tomorrow", u.clone()),
        ("standup every weekday since monday", u.clone()),
        ("水やり 明日より毎日9時", u.clone()),
        ("水やり 明日以降 毎日9時", u),
    ]);
}

/// 範囲を含む本文の後ろに、時刻を含む日時を書くと、日時だけのときと同じ予定になる。
#[test]
fn range_bodies_then_datetime_match_alone() {
    let datetimes = [
        "明日 9時",
        "明日21:00",
        "21:00",
        "毎日9時",
        "来週月曜 10:00",
        "3時間後",
        "in 20 minutes",
        "every weekday at 9am",
        "tomorrow at 3pm",
        "毎日9時と夕方",
        "午前12時",
    ];
    let bodies = [
        "勤務 10時〜11時",
        "勤務 10〜11時",
        "勤務 10時から11時",
        "勤務 10am to 11am",
    ];
    for dt in datetimes {
        let alone = parse_at(dt, "2026-12-16T08:00:00+09:00[Asia/Tokyo]");
        for body in bodies {
            let input = format!("{body} {dt}");
            match (
                &alone,
                parse_at(&input, "2026-12-16T08:00:00+09:00[Asia/Tokyo]"),
            ) {
                (Ok(a), Ok(b)) => {
                    assert_eq!(a.schedule, b.schedule, "{input:?}");
                    assert_eq!(b.message, body, "{input:?} の本文");
                }
                (Err(a), Err(b)) => assert_eq!(*a, b, "{input:?}"),
                (a, b) => panic!("{input:?}: 日時だけ {a:?}、本文付き {b:?}"),
            }
        }
    }
}

#[test]
fn range_then_message_then_datetime() {
    assert_once(&[(
        "勤務 月曜〜金曜の件 21:00",
        "2026-12-16 21:00",
        "勤務 月曜〜金曜の件",
    )]);
}

// ---------------------------------------------------------------- 8 回目のレビューで見つかった境界

/// 区切り（と・、・,・and）を挟んで時刻を決める語を並べたら列挙。各項目は時間帯と時刻の並び全体
/// （「every evening at 6pm」「夕方6時」）。区切りを挟まない時刻は、時間帯を修飾する（「今夜 9時」）。
#[test]
fn listed_items_are_whole_runs() {
    let u = ScheduleError::Unsupported(Unsupported::MultipleTimes);
    for input in [
        "水やり 毎日 夕方、9時",
        "水やり 今夜、9時",
        "water every morning at 8am and every evening at 6pm",
        "water every morning at 8am, every evening at 6pm",
        "水やり 毎朝7時と毎晩10時",
        "水やり 毎日 朝7時と夕方6時",
        "水やり 毎日 朝7時、昼、夕方6時",
        "水やり 毎日 夜、10時",
        "call tonight, 9pm",
        "water every day in the morning at 8am and in the evening at 6pm",
        "water every morning at 8am & evening at 6pm",
        "water every day at 9am, noon, and 5pm",
        "water every day at 9am, and 5pm",
        "water every day at 9am, & 5pm",
        "water every day at 9am&5pm",
        "water every morning at 8am, and every evening at 6pm",
    ] {
        assert_err_at(
            "2026-12-16T08:00:00+09:00[Asia/Tokyo]",
            &[(input, u.clone())],
        );
    }
    assert_once(&[
        ("水やり 今夜 9時", "2026-12-16 21:00", "水やり"),
        ("水やり 夕方5時", "2026-12-16 17:00", "水やり"),
    ]);
}

// ---------------------------------------------------------------- 区切り・接続の文法の総当たり

/// 列挙の区切り（記号・接続語・記号に続く接続語。前後の空白の有無も）。
const LIST_CONNECTORS: &[&str] = &[
    "、", "、 ", " 、 ", ",", ", ", " , ", "と", " と ", "&", " & ", "& ", " &", " and ", ", and ",
    ",and ", ", & ", ",&", ",& ", "、と",
];

/// 範囲の区切り（前後の空白の有無も）。
const RANGE_CONNECTOR_SPELLINGS: &[&str] = &[
    "~",
    "〜",
    "～",
    " 〜 ",
    "-",
    " - ",
    "から",
    " から ",
    " to ",
    " until ",
    " till ",
    " through ",
];

/// 時刻を決める語（日本語・英語）。
const JA_TIMES: &[&str] = &["9時", "夕方", "朝7時", "17時半", "正午"];
const EN_TIMES: &[&str] = &["9am", "noon", "5pm", "at 6pm", "in the evening"];

/// 時刻を決める語を、どの列挙の区切りで 2 つ・3 つ並べても `MultipleTimes`（最後の項目だけの予定にしない）。
#[test]
fn listed_times_with_every_connector_are_multiple() {
    let mut failures = Vec::new();
    for (prefixes, items) in [
        (&["水やり 毎日 ", "水やり 明日 ", "水やり "][..], JA_TIMES),
        (
            &["water every day ", "water tomorrow ", "water "][..],
            EN_TIMES,
        ),
    ] {
        for prefix in prefixes {
            for c in LIST_CONNECTORS {
                for (x, a) in items.iter().enumerate() {
                    for (y, b) in items.iter().enumerate() {
                        if x == y {
                            continue;
                        }
                        let c3 = LIST_CONNECTORS[(x + y) % LIST_CONNECTORS.len()];
                        let last = items[(x + y + 1) % items.len()];
                        for input in [
                            format!("{prefix}{a}{c}{b}"),
                            format!("{prefix}{a}{c3}{b}{c}{last}"),
                        ] {
                            match p(&input) {
                                Err(ScheduleError::Unsupported(Unsupported::MultipleTimes)) => {}
                                other => failures.push(format!("{input:?}: {other:?}")),
                            }
                        }
                    }
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// 曜日の列挙は、どの区切りでも 1 つの繰り返しにまとまる。
#[test]
fn listed_weekdays_with_every_connector() {
    use Weekday::*;
    let mut failures = Vec::new();
    for c in LIST_CONNECTORS {
        for (input, rule) in [
            (
                format!("会議 毎週月曜{c}水曜 9時"),
                weekly(1, &[Monday, Wednesday]),
            ),
            (
                format!("会議 毎週月曜{c}水曜{c}金曜 9時"),
                weekly(1, &[Monday, Wednesday, Friday]),
            ),
            (
                format!("standup every monday{c}wednesday at 9am"),
                weekly(1, &[Monday, Wednesday]),
            ),
            (
                format!("standup on mondays{c}wednesdays at 9am"),
                weekly(1, &[Monday, Wednesday]),
            ),
            (
                format!("standup mondays{c}wednesday{c}fridays at 9am"),
                weekly(1, &[Monday, Wednesday, Friday]),
            ),
            (
                format!("standup every 2 weeks on monday{c}wednesday{c}friday at 9am"),
                weekly(2, &[Monday, Wednesday, Friday]),
            ),
        ] {
            match p(&input) {
                Ok(Parsed {
                    schedule: Schedule::Repeat(r),
                    ..
                }) if r.rule == rule => {}
                other => failures.push(format!("{input:?}: {other:?}")),
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// 時刻の範囲は、どの範囲の区切りでも終わりの時刻だけの予定にしない（`NotFound`）。
#[test]
fn time_ranges_with_every_connector_are_not_end_only() {
    let mut failures = Vec::new();
    for c in RANGE_CONNECTOR_SPELLINGS {
        let ascii = c.trim().chars().all(|x| x.is_ascii_alphabetic());
        for (a, b) in [
            ("10時", "11時"),
            ("10", "11時"),
            ("10時", "夕方"),
            ("朝", "夕方"),
            ("10am", "11am"),
            ("9am", "5pm"),
        ] {
            // 英字の区切り（to など）は英語の時刻の間だけ。
            if ascii && !a.ends_with('m') {
                continue;
            }
            let input = format!("会議 {a}{c}{b}");
            if !matches!(p(&input), Err(ScheduleError::NotFound)) {
                failures.push(format!("{input:?}: {:?}", p(&input)));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

// ---------------------------------------------------------------- 10 回目のレビューで見つかった境界

/// 複数形の曜日（「on Mondays」）は毎週の繰り返し。単数形（「on Monday」）は今までどおり次のその曜日 1 回。
#[test]
fn plural_weekdays_are_weekly() {
    use Weekday::*;
    assert_repeat(&[
        (
            "standup on Mondays at 9am",
            weekly(1, &[Monday]),
            &["2026-12-21 09:00", "2026-12-28 09:00"],
            "standup",
        ),
        (
            "standup Mondays at 9am",
            weekly(1, &[Monday]),
            &["2026-12-21 09:00", "2026-12-28 09:00"],
            "standup",
        ),
        (
            "standup on mondays and thursdays at 9am",
            weekly(1, &[Monday, Thursday]),
            &["2026-12-17 09:00", "2026-12-21 09:00"],
            "standup",
        ),
        (
            "gym on Saturdays",
            weekly(1, &[Saturday]),
            &["2026-12-19 09:00", "2026-12-26 09:00"],
            "gym",
        ),
    ]);
    assert_once(&[
        ("standup on Monday at 9am", "2026-12-21 09:00", "standup"),
        ("standup monday at 9am", "2026-12-21 09:00", "standup"),
    ]);
}

/// 間隔の繰り返しの次回は、秒未満まで含めて数える（初回 09:00:00.500 なら、09:15:00.100 の次は 09:15:00.500）。
#[test]
fn interval_next_after_counts_subseconds() {
    let tz = TimeZone::get("Asia/Tokyo").unwrap();
    let base = zoned("2026-12-16T09:00:00+09:00[Asia/Tokyo]").timestamp();
    let ns = |n: i64| {
        base.checked_add(jiff::SignedDuration::from_nanos(n))
            .unwrap()
    };
    const S: i64 = 1_000_000_000;
    for first_ns in [0, 1, S / 2, S - 1, 59 * S + S / 2] {
        for minutes in [15u32, 60, 1440] {
            let step = i64::from(minutes) * 60 * S;
            let first = ns(first_ns).to_zoned(tz.clone());
            let r = Recurrence::new(Rule::Interval { minutes }, None, first).unwrap();
            for k in 0..3i64 {
                let occ = first_ns + k * step;
                for after in [
                    occ - S / 2,
                    occ - 1,
                    occ,
                    occ + 1,
                    occ + S / 2,
                    occ + step - 1,
                ] {
                    if after < first_ns {
                        continue;
                    }
                    // 期待: after より後の最初の回。
                    let n = (after - first_ns).div_euclid(step) + 1;
                    let want = ns(first_ns + n * step);
                    let got = r.next_after(ns(after)).map(|z| z.timestamp());
                    assert_eq!(
                        got,
                        Some(want),
                        "first+{first_ns}ns every {minutes}min after +{after}ns"
                    );
                }
            }
        }
    }
}
// ---------------------------------------------------------------- 曜日の修飾・複数形・列挙の組み合わせ

/// 修飾された曜日・複数形・曜日の列挙は、全体を読めるときだけ予定にする。読めない部分を本文に残して、
/// 後ろの曜日・時刻だけの予定（別の日・別の回数）にしない。
#[test]
fn modified_weekdays_are_read_whole_or_rejected() {
    use ScheduleError::{Conflict, NotFound};
    use Weekday::*;
    assert_err(&[
        ("standup next mondays at 9am", Conflict),
        ("standup this mondays at 9am", Conflict),
        ("standup on next mondays at 9am", Conflict),
        ("standup next mondays", Conflict),
        ("standup mondays next week at 9am", Conflict),
        ("standup mondays this week at 9am", Conflict),
        ("standup mondays and wednesdays next week at 9am", Conflict),
        ("standup every monday next week at 9am", Conflict),
        ("standup every other monday this week at 9am", Conflict),
        ("standup every 月曜 9時", NotFound),
        ("standup on 月曜 9時", NotFound),
        ("standup last monday at 9am", NotFound),
        ("standup last mondays at 9am", NotFound),
        ("standup the mondays at 9am", NotFound),
        ("standup previous monday at 9am", NotFound),
        ("standup monday and wednesday at 9am", NotFound),
        ("standup monday and wednesdays at 9am", NotFound),
        ("standup next monday and wednesdays at 9am", NotFound),
        ("MTG 先週 月曜 9時", NotFound),
        ("MTG 先週の月曜 9時", NotFound),
        ("MTG 月曜と水曜 9時", NotFound),
        ("MTG 月曜と 水曜 9時", NotFound),
    ]);
    assert_once(&[
        ("standup next monday at 9am", "2026-12-21 09:00", "standup"),
        ("MTG 来週の月曜 9時", "2026-12-21 09:00", "MTG"),
        ("MTG 月曜 明日9時", "2026-12-17 09:00", "MTG 月曜"),
    ]);
    assert_repeat(&[(
        "standup every mondays at 9am",
        weekly(1, &[Monday]),
        &["2026-12-21 09:00", "2026-12-28 09:00"],
        "standup",
    )]);
}

/// 総当たり: 修飾語 × 曜日（単数・複数・略称・日本語）× 列挙の区切り × 時刻の有無。予定になるとき、本文が
/// 修飾語・列挙の区切り・複数形の曜日で終わらない（句の途中で切って、後ろの曜日・時刻だけの予定にしない）。
/// 本文が単独の曜日で終わるもの（「MTG 月曜 明日9時」）と、読まない語「next week」で終わるものは、本文の語として許す。
#[test]
fn modified_weekday_combinations_never_leave_date_words_in_body() {
    let modifiers = [
        "",
        "on ",
        "this ",
        "next ",
        "last ",
        "the ",
        "previous ",
        "coming ",
        "on next ",
        "on this ",
        "every ",
        "先週 ",
        "先週の",
        "来週の",
        "今週 ",
    ];
    let days = ["monday", "mondays", "mon", "月曜", "月曜日"];
    let seconds = ["", "wednesday", "wednesdays", "水曜"];
    let tails = ["", " at 9am", " 9時", " next week at 9am"];
    let mut failures = Vec::new();
    for m in modifiers {
        for d in days {
            for w in seconds {
                let conns: &[&str] = if w.is_empty() { &[""] } else { LIST_CONNECTORS };
                for c in conns {
                    for tail in tails {
                        let input = format!("standup {m}{d}{c}{w}{tail}");
                        if let Ok(parsed) = p(&input)
                            && cut_inside_phrase(&parsed.message)
                        {
                            failures.push(format!("{input:?}: {parsed:?}"));
                        }
                    }
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// 本文の終わりが、修飾語・列挙の区切り・複数形の曜日か（日時の句の途中で切った）。
fn cut_inside_phrase(message: &str) -> bool {
    let m = message.trim_end().to_lowercase();
    let words = [
        "this",
        "next",
        "last",
        "the",
        "previous",
        "coming",
        "on",
        "every",
        "and",
        "&",
        ",",
        "、",
        "と",
        "の",
        "先週",
        "今週",
        "来週",
        "mondays",
        "wednesdays",
    ];
    words.iter().any(|w| {
        m.ends_with(w)
            && (!w.chars().all(|c| c.is_ascii_alphabetic())
                || !m[..m.len() - w.len()]
                    .chars()
                    .last()
                    .is_some_and(|c| c.is_ascii_alphanumeric()))
    })
}

// ---------------------------------------------------------------- 括弧の曜日

/// 日付の後の括弧の曜日は、どの日付の書き方でも解決した日付と照合する（相対の「明日（金）」も）。
/// 食い違えば `WeekdayMismatch`。括弧の曜日だけを読み直して、別の日の予定にしない。
#[test]
fn weekday_check_after_any_date() {
    use Weekday::*;
    assert_err(&[
        (
            "会議 明日（金）9時",
            ScheduleError::WeekdayMismatch {
                expected: Friday,
                actual: Thursday,
            },
        ),
        (
            "会議 月曜(金) 9時",
            ScheduleError::WeekdayMismatch {
                expected: Friday,
                actual: Monday,
            },
        ),
        ("会議 毎週月曜(金) 9時", ScheduleError::Conflict),
        ("会議 毎日(金) 9時", ScheduleError::Conflict),
        ("会議 12/18(金)(木) 9時", ScheduleError::Conflict),
        ("会議 来月(金) 9時", ScheduleError::NotFound),
    ]);
    assert_once(&[
        ("会議 明日（木）9時", "2026-12-17 09:00", "会議"),
        ("会議 明後日(金) 9時", "2026-12-18 09:00", "会議"),
        ("会議 来週月曜(月) 9時", "2026-12-21 09:00", "会議"),
        ("会議 (金) 9時", "2026-12-18 09:00", "会議"),
    ]);
}

/// 総当たり: 日付の書き方 × 括弧の 7 曜日 × 時刻の有無。予定になるなら、その日の曜日は括弧の曜日と同じで、
/// 本文は「会議」だけ。繰り返しに括弧の曜日を付けたものは予定にしない。
#[test]
fn weekday_check_combinations() {
    let dates = [
        "今日",
        "明日",
        "明後日",
        "3日後",
        "1週間後",
        "来月",
        "月末",
        "来月末",
        "12/18",
        "12月18日",
        "18日",
        "来月18日",
        "来週月曜",
        "今週金曜",
        "金曜",
        "今夜",
        "2027/1/1",
    ];
    let recurs = ["毎日", "毎週月曜", "毎月18日", "平日"];
    let checks = [
        "(月)",
        "(火)",
        "(水)",
        "(木)",
        "(金)",
        "(土)",
        "(日)",
        "（金曜日）",
        "(金曜)",
    ];
    let tails = ["", " 9時", "9時", " 21時"];
    let mut failures = Vec::new();
    for c in checks {
        let expected = c
            .chars()
            .find_map(|x| {
                JA_WEEKDAY_CHARS
                    .iter()
                    .find(|(k, _)| *k == x)
                    .map(|(_, w)| *w)
            })
            .unwrap();
        for tail in tails {
            for d in dates {
                let input = format!("会議 {d}{c}{tail}");
                match p(&input) {
                    Ok(parsed)
                        if parsed.schedule.first().date().weekday() != expected
                            || parsed.message != "会議" =>
                    {
                        failures.push(format!("{input:?}: {parsed:?}"))
                    }
                    _ => {}
                }
            }
            for r in recurs {
                let input = format!("会議 {r}{c}{tail}");
                if let Ok(parsed) = p(&input) {
                    failures.push(format!("{input:?}: {parsed:?}"));
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

const JA_WEEKDAY_CHARS: &[(char, Weekday)] = &[
    ('月', Weekday::Monday),
    ('火', Weekday::Tuesday),
    ('水', Weekday::Wednesday),
    ('木', Weekday::Thursday),
    ('金', Weekday::Friday),
    ('土', Weekday::Saturday),
    ('日', Weekday::Sunday),
];

// ---------------------------------------------------------------- 週・月・年だけの修飾語

/// 週・月・年だけを指す語（日付としては読まない）の直後の日時は、読み始める位置にしない。
/// 後ろの日時だけを読むと、別の週・月・年の予定になる。
#[test]
fn period_words_before_datetime_are_not_dropped() {
    use ScheduleError::NotFound;
    assert_err(&[
        ("standup next week at 9am", NotFound),
        ("standup 来週 9時", NotFound),
        ("standup 来月の 9時", NotFound),
        ("standup next month at 9am", NotFound),
        ("standup 来年 明日9時", NotFound),
        ("standup this weekend at 10am", NotFound),
        ("standup 週末 10時", NotFound),
        ("standup 先週月曜 9時", NotFound),
        ("standup 再来月の18日 9時", NotFound),
    ]);
    assert_once(&[
        ("MTG 来週月曜 10:00", "2026-12-21 10:00", "MTG"),
        ("MTG 来週の月曜 9時", "2026-12-21 09:00", "MTG"),
        (
            "standup monday next week at 9am",
            "2026-12-21 09:00",
            "standup",
        ),
        ("来週MTG 明日09:00", "2026-12-17 09:00", "来週MTG"),
    ]);
}

/// 総当たり: 週・月・年だけの修飾語 × つなぎ（空白・の・に・なし）× 日時。予定になるなら、修飾語ごと
/// 日時として読んだもの（本文は「standup」だけ）。
#[test]
fn period_word_combinations() {
    let periods = [
        "来週",
        "今週",
        "先週",
        "再来週",
        "来月",
        "今月",
        "先月",
        "再来月",
        "来年",
        "今年",
        "去年",
        "再来年",
        "週末",
        "next week",
        "this week",
        "last week",
        "next month",
        "this month",
        "last month",
        "next year",
        "this year",
        "last year",
        "this weekend",
        "next weekend",
    ];
    let joins = [" ", "の", "に", "", " の "];
    let datetimes = [
        "9時",
        "21:00",
        "at 9am",
        "9am",
        "明日9時",
        "tomorrow at 9am",
        "月曜 9時",
        "monday at 9am",
        "金曜",
        "18日 9時",
        "12/18 9時",
        "毎日9時",
        "every day at 9am",
        "夕方",
        "in the evening",
        "30分後",
        "in 2 hours",
    ];
    let mut failures = Vec::new();
    for pw in periods {
        for j in joins {
            for d in datetimes {
                // 英語の語に空白なしで続けたもの（「next weekat」）は、別の語になる。
                if pw.is_ascii() && j.is_empty() {
                    continue;
                }
                let input = format!("standup {pw}{j}{d}");
                if let Ok(parsed) = p(&input)
                    && parsed.message != "standup"
                {
                    failures.push(format!("{input:?}: {parsed:?}"));
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

// ---------------------------------------------------------------- 12 回目のレビューで見つかった境界

/// 毎週・隔週の指定（every・weekly on・every N weeks on・複数形）に特定の週を続けたものは、どの書き方でも
/// `Conflict`。単数形の曜日（「on monday next week」）は 1 回の予定。
#[test]
fn weekly_forms_with_specific_week_conflict() {
    let recurring = [
        "every ",
        "every other ",
        "weekly on ",
        "every week on ",
        "every other week on ",
        "every 2 weeks on ",
        "on ",
        "",
    ];
    let days = ["monday", "mondays", "mon and thu", "mondays and thursdays"];
    let weeks = ["next week", "this week", "next  week"];
    let tails = ["", " at 9am"];
    let mut failures = Vec::new();
    for r in recurring {
        for d in days {
            for w in weeks {
                for tail in tails {
                    let input = format!("standup {r}{d} {w}{tail}");
                    let plural = d.ends_with('s');
                    let once = (r == "on " || r.is_empty()) && !plural;
                    match p(&input) {
                        // 単数形の曜日だけなら、その週の 1 回。
                        Ok(parsed) if once && parsed.message == "standup" => {
                            assert!(matches!(parsed.schedule, Schedule::Once(_)), "{input:?}");
                        }
                        // 水曜の「monday this week」は過ぎた日。
                        Err(ScheduleError::InPast { .. }) if once => {}
                        // 毎週の書き方（every・weekly on・every N weeks on・複数形）は、厳密に Conflict。
                        Err(ScheduleError::Conflict) if !once => {}
                        // 単数形の曜日の列挙を every などなしで書いたもの（「on mon and thu next week」）は、
                        // 毎週でも 1 回でもない（文法上読まない）ので NotFound。
                        Err(ScheduleError::NotFound) if once && d.contains(" and ") => {}
                        other => failures.push(format!("{input:?}: {other:?}")),
                    }
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
    assert_err(&[
        (
            "standup weekly on monday next week at 9am",
            ScheduleError::Conflict,
        ),
        (
            "standup every 2 weeks on monday next week at 9am",
            ScheduleError::Conflict,
        ),
        (
            "standup every other week on monday this week at 9am",
            ScheduleError::Conflict,
        ),
    ]);
}

/// 語と語の間の空白は、いくつあっても（全角の空白でも）1 つと同じに読む。
#[test]
fn repeated_spaces_read_as_one() {
    let datetimes = [
        "next week at 9am",
        "this month at 9am",
        "standup",
        "every day at 9am",
        "every other day",
        "every 2 weeks on monday at 9am",
        "every other week on monday at 9am",
        "weekly on friday",
        "every month on the 15th at 10am",
        "on the last day of every month",
        "monday next week at 9am",
        "next friday at 3pm",
        "tomorrow at 3pm",
        "in 2 hours and 30 minutes",
        "in half an hour",
        "at 9am and 5pm",
        "every day at 9am, noon, and 5pm",
        "every morning at 8am and every evening at 6pm",
        "every day until friday",
        "every day starting monday at 9am",
        "10am to 11am",
        "9am until 5pm",
        "on mondays at 9am",
        "next mondays at 9am",
        "every monday next week at 9am",
        "last monday at 9am",
        "the mondays at 9am",
        "monday and wednesday at 9am",
        "来週 9時",
        "来週 月曜 9時",
        "毎週 月曜 9時",
        "明日 9時",
        "毎日 9時 と 17時",
        "10時 〜 11時",
        "every 2nd tuesday",
        "tonight at 1am",
        "daily for 2 weeks",
        "来月 まで 毎日 9時",
        "毎日 9時 来月 まで",
        "every day 3 times",
        "in the evening",
        "every weekday at 9am",
    ];
    let mut failures = Vec::new();
    for d in datetimes {
        let one = p(&format!("水やり {d}"));
        for sp in ["  ", "   ", "\u{3000}", " \u{3000} "] {
            let input = format!("水やり {}", d.replace(' ', sp));
            let many = p(&input);
            let same = match (&one, &many) {
                (Ok(a), Ok(b)) => a.schedule == b.schedule && a.message == b.message,
                (a, b) => a == b,
            };
            if !same {
                failures.push(format!("{input:?}: {many:?} / 空白 1 つ: {one:?}"));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

// ---------------------------------------------------------------- 13 回目のレビューで見つかった境界

/// 繰り返しの開始・終了の指定は、日付・「から」「まで」・繰り返しの間の空白（なし・1 つ・複数・全角）によらず
/// `Unsupported(RepeatRange)`。期限のない繰り返しにしない。
#[test]
fn repeat_range_with_any_spacing() {
    let dates = [
        "来月",
        "明日",
        "来週",
        "今月",
        "12/31",
        "12月31日",
        "月曜",
        "来週月曜",
        "年末",
        "年内",
    ];
    let words = ["から", "まで", "より", "以降"];
    let recurs = ["毎日9時", "毎週月曜", "毎朝", "every day at 9am"];
    let spaces = ["", " ", "  ", "\u{3000}"];
    let u = ScheduleError::Unsupported(Unsupported::RepeatRange);
    let mut failures = Vec::new();
    for d in dates {
        for w in words {
            for s1 in spaces {
                for s2 in spaces {
                    for r in recurs {
                        // 前に開始・終了: 「来月 まで 毎日9時」
                        let before = format!("水やり {d}{s1}{w}{s2}{r}");
                        if r.is_ascii() && s2.is_empty() {
                            continue;
                        }
                        if p(&before) != Err(u.clone()) {
                            failures.push(format!("{before:?}: {:?}", p(&before)));
                        }
                    }
                }
            }
        }
    }
    // 後ろに期限: 「毎日9時 来月 まで」
    for r in ["毎日9時", "毎週月曜", "毎朝"] {
        for d in ["来月", "来週", "12/31", "月末"] {
            for s1 in spaces {
                for s2 in &spaces[1..] {
                    let after = format!("水やり {r}{s2}{d}{s1}まで");
                    if p(&after) != Err(u.clone()) {
                        failures.push(format!("{after:?}: {:?}", p(&after)));
                    }
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

// ---------------------------------------------------------------- 月の指定（毎月か、今月・来月の 1 回か）

/// 月の指定は、`every` `each` `monthly`・「毎月」を明示したときだけ毎月の繰り返し。`the month` `this month`
/// `next month`・「今月」「来月」「月末」は 1 回の日付（同じ月末・同じ日を、書き方で繰り返しと 1 回に分けない）。
#[test]
fn month_phrases_once_or_monthly() {
    enum Want {
        Once(&'static str),
        Repeat(Rule, &'static str),
        Fails(ScheduleError),
    }
    use Want::*;
    let last = Rule::MonthLast;
    let day25 = Rule::MonthDay { day: 25 };
    let cases: Vec<(&str, Want)> = vec![
        // 月末・1 回
        ("at the end of the month", Once("2026-12-31")),
        ("end of the month", Once("2026-12-31")),
        ("end of month", Once("2026-12-31")),
        ("on the last day of the month", Once("2026-12-31")),
        ("the last day of the month", Once("2026-12-31")),
        ("last day of this month", Once("2026-12-31")),
        ("at the end of this month", Once("2026-12-31")),
        ("on the last day of next month", Once("2027-01-31")),
        ("at the end of next month", Once("2027-01-31")),
        ("end of next month", Once("2027-01-31")),
        ("月末", Once("2026-12-31")),
        ("今月末", Once("2026-12-31")),
        ("来月末", Once("2027-01-31")),
        // 月末・毎月
        ("on the last day of every month", Repeat(last, "2026-12-31")),
        ("the last day of each month", Repeat(last, "2026-12-31")),
        ("at the end of every month", Repeat(last, "2026-12-31")),
        ("end of each month", Repeat(last, "2026-12-31")),
        ("every month on the last day", Repeat(last, "2026-12-31")),
        ("each month on the last day", Repeat(last, "2026-12-31")),
        ("monthly on the last day", Repeat(last, "2026-12-31")),
        ("毎月末", Repeat(last, "2026-12-31")),
        // 日・1 回
        ("on the 25th of the month", Once("2026-12-25")),
        ("the 25th of this month", Once("2026-12-25")),
        ("on the 25th of next month", Once("2027-01-25")),
        ("the 25th", Once("2026-12-25")),
        ("今月25日", Once("2026-12-25")),
        ("来月25日", Once("2027-01-25")),
        // 日・毎月
        ("on the 25th of every month", Repeat(day25, "2026-12-25")),
        ("the 25th of each month", Repeat(day25, "2026-12-25")),
        ("the 25th every month", Repeat(day25, "2026-12-25")),
        ("every month on the 25th", Repeat(day25, "2026-12-25")),
        ("each month on the 25th", Repeat(day25, "2026-12-25")),
        ("monthly on the 25th", Repeat(day25, "2026-12-25")),
        ("every 25th", Repeat(day25, "2026-12-25")),
        ("毎月25日", Repeat(day25, "2026-12-25")),
        // 過ぎた日（今月 15 日）は 1 回の日付として過ぎている
        (
            "the 15th of the month",
            Fails(ScheduleError::InPast {
                at: zoned("2026-12-15T09:00:00+09:00[Asia/Tokyo]"),
            }),
        ),
        // 第 N 曜日は、どの月の指定でも対応しない
        (
            "the 2nd tuesday of the month",
            Fails(ScheduleError::Unsupported(Unsupported::NthWeekday)),
        ),
        (
            "the 2nd tuesday of next month",
            Fails(ScheduleError::Unsupported(Unsupported::NthWeekday)),
        ),
        (
            "the 2nd tuesday of every month",
            Fails(ScheduleError::Unsupported(Unsupported::NthWeekday)),
        ),
        (
            "the 2nd tuesday of each month",
            Fails(ScheduleError::Unsupported(Unsupported::NthWeekday)),
        ),
    ];
    let mut failures = Vec::new();
    for (phrase, want) in &cases {
        for (prefix, tail, time) in [
            ("submit report ", "", "09:00"),
            ("submit report ", " at 5pm", "17:00"),
            ("submit  report  ", "  at  5pm", "17:00"),
        ] {
            // 日本語の語に英語の時刻は付けない。
            let tail = if !phrase.is_ascii() && !tail.is_empty() {
                " 17時"
            } else {
                tail
            };
            let input = format!("{prefix}{phrase}{tail}");
            let got = p(&input);
            let ok = match (want, &got) {
                (Once(d), Ok(x)) => {
                    matches!(x.schedule, Schedule::Once(_))
                        && fmt(x.schedule.first()) == format!("{d} {time}")
                }
                (Repeat(rule, d), Ok(x)) => matches!(&x.schedule, Schedule::Repeat(r)
                    if r.rule == *rule && fmt(&r.first) == format!("{d} {time}")),
                (Fails(ScheduleError::InPast { .. }), Err(ScheduleError::InPast { .. })) => true,
                (Fails(e), Err(g)) => e == g,
                _ => false,
            };
            let body_ok = got.as_ref().map_or(true, |x| {
                x.message.split_whitespace().collect::<Vec<_>>() == ["submit", "report"]
            });
            if !ok || !body_ok {
                failures.push(format!("{input:?}: {got:?}"));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
// ---------------------------------------------------------------- 文書の表と実装の突き合わせ

/// `docs/schedule.md` の「対応する書式」の表に載っている書き方（表の 1・2 列目のコード）は、すべて日時として
/// 読める（`NotFound` にならず、予定になるなら本文は日時を除いた部分だけ）。文書にあって実装に無い書き方を残さない。
#[test]
fn documented_formats_are_implemented() {
    let doc = include_str!("../../docs/schedule.md");
    let start = doc.find("## 対応する書式").unwrap();
    let end = doc[start..].find("## DST").unwrap() + start;
    // 表のコードのうち、入力の例ではないもの（語の一部・エラー名）。
    let not_inputs = ["ヶ月", "カ月", "Conflict"];
    let mut examples = Vec::new();
    for row in doc[start..end]
        .lines()
        .filter(|l| l.starts_with('|') && !l.starts_with("| ---"))
    {
        for cell in row.trim_matches('|').split('|').take(2) {
            for (k, code) in cell.split('`').enumerate() {
                if k % 2 == 1 && !not_inputs.contains(&code) {
                    examples.push(code.to_string());
                }
            }
        }
    }
    assert!(
        examples.len() > 150,
        "表の例が少なすぎる: {}",
        examples.len()
    );
    let mut failures = Vec::new();
    for x in &examples {
        let input = format!("本文 {x}");
        match p(&input) {
            Err(ScheduleError::NotFound) => failures.push(format!("{input:?}: NotFound")),
            Ok(parsed) if parsed.message != "本文" => {
                failures.push(format!("{input:?}: {parsed:?}"))
            }
            _ => {}
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// 英語の `each` は `every` と同じ（同じ規則・同じ最初の回）。`each other` は 1 つおきにしない。
#[test]
fn each_reads_as_every() {
    let forms = [
        "every day",
        "every morning",
        "every evening",
        "every night",
        "every weekday",
        "every week",
        "every hour",
        "every month",
        "every year",
        "every monday",
        "every mon, wed and fri",
        "every 3 days",
        "every 2 hours",
        "every 30 minutes",
        "every 2 weeks on monday",
        "every week on friday",
        "every month on the 15th",
        "every month on the last day",
        "every 15th",
        "on the 1st of every month",
        "the last day of every month",
        "at the end of every month",
        "every day at 9am",
        "every monday at 9am",
        "every 2nd tuesday",
        "every day until friday",
        "every monday next week",
    ];
    let mut failures = Vec::new();
    for f in forms {
        let each = f.replace("every", "each");
        let a = p(&format!("本文 {f}"));
        let b = p(&format!("本文 {each}"));
        if a != b || a == Err(ScheduleError::NotFound) {
            failures.push(format!("{each:?}: {b:?} / {f:?}: {a:?}"));
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
    assert_err(&[
        ("本文 each other day", ScheduleError::NotFound),
        ("本文 each other week on monday", ScheduleError::NotFound),
    ]);
}

/// 「毎」+ 曜日（「毎月曜」「毎日曜日」）は毎週その曜日（「毎月」「毎日」と読まない）。
#[test]
fn mai_weekday_is_weekly() {
    use Weekday::*;
    assert_repeat(&[
        (
            "ゴミ出し 毎月曜",
            weekly(1, &[Monday]),
            &["2026-12-21 09:00", "2026-12-28 09:00"],
            "ゴミ出し",
        ),
        (
            "ゴミ出し 毎日曜日 8時",
            weekly(1, &[Sunday]),
            &["2026-12-20 08:00", "2026-12-27 08:00"],
            "ゴミ出し",
        ),
        (
            "ゴミ出し 毎月曜と木曜",
            weekly(1, &[Monday, Thursday]),
            &["2026-12-17 09:00", "2026-12-21 09:00"],
            "ゴミ出し",
        ),
    ]);
}

// ---------------------------------------------------------------- coderabbit の指摘（時間帯・正午・上限・日付変更線）

/// 午前・午後を付けた時刻も、時間帯の範囲と照合する。正午（noon・正午）は明示的な 12:00 で、夜と組み合わせない。
#[test]
fn meridiem_and_noon_agree_with_day_part() {
    assert_err(&[
        ("call tonight at 1pm", ScheduleError::InvalidTime),
        ("call tonight at noon", ScheduleError::InvalidTime),
        ("call this evening at 9am", ScheduleError::InvalidTime),
        ("電話 今夜 正午", ScheduleError::InvalidTime),
        ("電話 夕方 正午", ScheduleError::InvalidTime),
        ("call tonight at 3pm", ScheduleError::InvalidTime),
    ]);
    assert_once(&[
        ("call tonight at 9pm", "2026-12-16 21:00", "call"),
        ("call tonight at 1am", "2026-12-17 01:00", "call"),
        ("call tonight at 12", "2026-12-17 00:00", "call"),
        ("call tonight at midnight", "2026-12-17 00:00", "call"),
        ("call at noon", "2026-12-16 12:00", "call"),
        ("call tomorrow at noon", "2026-12-17 12:00", "call"),
        ("電話 明日 正午", "2026-12-17 12:00", "電話"),
        ("call this evening at 6pm", "2026-12-16 18:00", "call"),
    ]);
    // 時間帯 × 午前・午後の時刻の総当たり: 受理するなら、その時刻は時間帯の範囲（夜の午前は 0〜4 時）。
    let mut failures = Vec::new();
    for (part, range) in [
        ("this morning", 0..=11),
        ("this evening", 13..=23),
        ("tonight", 17..=23),
    ] {
        for h in 1..=12 {
            for mer in ["am", "pm"] {
                let input = format!("call {part} at {h}{mer}");
                if let Ok(x) = p(&input) {
                    let hour = x.schedule.first().hour() as u32;
                    let late = part == "tonight" && mer == "am" && (hour <= 4);
                    if !range.contains(&hour) && !late {
                        failures.push(format!("{input:?}: {x:?}"));
                    }
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

/// 上限（3660 日先）は基準日からの日数で比べる。暦の終わりの近くでも、近い日付は受け付ける。
#[test]
fn day_limit_near_the_end_of_the_calendar() {
    assert_once_at(
        "9998-01-01T10:00:00+00:00[UTC]",
        &[("call tomorrow", "9998-01-02 09:00", "call")],
    );
    assert_err(&[("call 3661日後", ScheduleError::OutOfRange)]);
    assert_once(&[("call 3660日後", "2036-12-23 09:00", "call")]);
}

/// Pacific/Apia では 2011-12-30 が丸ごと無い（日付変更線の移動）。その日の回は 12-31 9:00 にずれる。
/// 隔日の周期は補正前の日付で数え、ずれた回も次回の候補にする。
#[test]
fn apia_missing_day() {
    let tz = TimeZone::get("Pacific/Apia").unwrap();
    let nine = jiff::civil::time(9, 0, 0, 0);
    let at = |y: i16, m: i8, d: i8| rule::at(&tz, jiff::civil::date(y, m, d), nine).unwrap();
    let fmt_all = |v: Vec<Zoned>| v.iter().map(fmt).collect::<Vec<_>>();
    // 12-28 起点の隔日: 12-30 の回は 12-31 9:00。
    let r = Recurrence::new(Rule::Days { every: 2 }, Some(nine), at(2011, 12, 28)).unwrap();
    assert_eq!(
        fmt_all(r.upcoming(4)),
        [
            "2011-12-28 09:00",
            "2011-12-31 09:00",
            "2012-01-01 09:00",
            "2012-01-03 09:00"
        ]
    );
    // 12-31 8:00 の次は、ずれた 12-30 の回（12-31 9:00）。
    let before = jiff::civil::date(2011, 12, 31)
        .at(8, 0, 0, 0)
        .to_zoned(tz.clone())
        .unwrap();
    assert_eq!(
        r.next_after(before.timestamp()).map(|z| fmt(&z)).as_deref(),
        Some("2011-12-31 09:00")
    );
    // 12-29 10:00 に「隔日 9時」: 最初の回は 12-30 の回（12-31 9:00）で、周期は 12-30 から数える。
    let now = jiff::civil::date(2011, 12, 29)
        .at(10, 0, 0, 0)
        .to_zoned(tz.clone())
        .unwrap();
    let parsed = parse_parts("水やり 隔日 9時", now.timestamp(), &tz).unwrap();
    assert_eq!(
        fmt_all(parsed.schedule.upcoming(3)),
        ["2011-12-31 09:00", "2012-01-01 09:00", "2012-01-03 09:00"]
    );
    // 保存した値と起点から作り直しても同じ。起点を渡さない `new` は、12-31 を起点とみなす。
    let Schedule::Repeat(r) = parsed.schedule else {
        panic!()
    };
    assert_eq!(r.anchor(), jiff::civil::date(2011, 12, 30));
    let again = Recurrence::with_anchor(r.rule, r.time, r.first.clone(), r.anchor()).unwrap();
    assert_eq!(fmt_all(again.upcoming(3)), fmt_all(r.upcoming(3)));
    let without = Recurrence::new(r.rule, r.time, r.first.clone()).unwrap();
    assert_eq!(
        fmt_all(without.upcoming(3)),
        ["2011-12-31 09:00", "2012-01-02 09:00", "2012-01-04 09:00"]
    );
    // 12-31 8:00 に「隔日 9時」: 最初の回は当日 12-31 9:00 で、周期は 12-31 から数える（achapi の指摘）。
    let now = jiff::civil::date(2011, 12, 31)
        .at(8, 0, 0, 0)
        .to_zoned(tz.clone())
        .unwrap();
    let parsed = parse_parts("水やり 隔日 9時", now.timestamp(), &tz).unwrap();
    assert_eq!(
        fmt_all(parsed.schedule.upcoming(3)),
        ["2011-12-31 09:00", "2012-01-02 09:00", "2012-01-04 09:00"]
    );
    // 合わない起点は受け付けない。
    let first = r.first.clone();
    for bad in [
        jiff::civil::date(2011, 12, 29),
        jiff::civil::date(2012, 1, 1),
    ] {
        assert_eq!(
            Recurrence::with_anchor(r.rule, r.time, first.clone(), bad),
            Err(ScheduleError::InvalidDate),
            "{bad}"
        );
    }
}

/// 総当たり: 日付が丸ごと無い日（Pacific/Apia の 2011-12-30）と、補正の起きない日付（Asia/Tokyo）で、
/// 全ての壁時計の規則を、無い日の前々日・前日・翌日の朝・翌日の 9 時より後・翌々日に登録する。
/// `upcoming` と `next_after` が、規則だけから求めた回（独立に実装した参照）と一致し、保存した値と起点から
/// 作り直しても同じになることを確かめる。
#[test]
fn missing_day_all_rules_match_reference() {
    use jiff::civil::{Date, date, time};
    let nine = time(9, 0, 0, 0);
    let inputs = [
        "毎日 9時",
        "隔日 9時",
        "3日ごと 9時",
        "毎週金曜 9時",
        "毎週土曜 9時",
        "毎週金・土 9時",
        "隔週金曜 9時",
        "隔週土曜 9時",
        "平日 9時",
        "毎月30日 9時",
        "毎月31日 9時",
        "毎月末 9時",
    ];
    // 規則だけから、その日が回の日か（参照の実装。`rule::matches` を使わない）。
    let is_day = |rule: Rule, d: Date, d0: Option<Date>| -> bool {
        let monday =
            |x: Date| x - jiff::Span::new().days(i64::from(x.weekday().to_monday_zero_offset()));
        let days_between = |a: Date, b: Date| i64::from((b - a).get_days());
        match rule {
            Rule::Days { every } => {
                d0.is_none_or(|a| days_between(a, d).rem_euclid(i64::from(every)) == 0)
            }
            Rule::Weeks { every, days } => {
                days.contains(d.weekday())
                    && d0.is_none_or(|a| {
                        (days_between(monday(a), monday(d)) / 7).rem_euclid(i64::from(every)) == 0
                    })
            }
            Rule::Weekdays => !matches!(d.weekday(), Weekday::Saturday | Weekday::Sunday),
            Rule::MonthDay { day } => {
                i64::from(d.day()) == i64::from(day).min(i64::from(d.days_in_month()))
            }
            Rule::MonthLast => d.day() == d.days_in_month(),
            Rule::Interval { .. } => unreachable!(),
        }
    };
    let mut failures = Vec::new();
    for tz_name in ["Pacific/Apia", "Asia/Tokyo"] {
        let tz = TimeZone::get(tz_name).unwrap();
        let resolve = |d: Date| {
            tz.to_ambiguous_zoned(d.to_datetime(nine))
                .compatible()
                .unwrap()
        };
        for (y, m, d, h) in [
            (2011, 12, 28, 10),
            (2011, 12, 29, 8),
            (2011, 12, 29, 10),
            (2011, 12, 31, 8),
            (2011, 12, 31, 10),
            (2012, 1, 1, 8),
        ] {
            let now = date(y, m, d).at(h, 0, 0, 0).to_zoned(tz.clone()).unwrap();
            for input in inputs {
                let label = format!("{tz_name} {now} {input:?}");
                let Ok(Parsed {
                    schedule: Schedule::Repeat(r),
                    ..
                }) = parse_parts(&format!("水やり {input}"), now.timestamp(), &tz)
                else {
                    failures.push(format!("{label}: 繰り返しにならない"));
                    continue;
                };
                // 参照: 最初の回は、今日から規則に合う最初の日で、今より後のもの。周期はその日から数える。
                let mut d0 = now.date();
                while !(is_day(r.rule, d0, None) && resolve(d0).timestamp() > now.timestamp()) {
                    d0 = d0.tomorrow().unwrap();
                }
                let mut want: Vec<jiff::Timestamp> = Vec::new();
                let mut day = d0;
                while want.len() < 8 {
                    if is_day(r.rule, day, Some(d0)) {
                        let ts = resolve(day).timestamp();
                        if want.last().is_none_or(|&l| ts > l) {
                            want.push(ts);
                        }
                    }
                    day = day.tomorrow().unwrap();
                }
                let got: Vec<_> = r.upcoming(8).iter().map(|z| z.timestamp()).collect();
                if got != want {
                    failures.push(format!("{label}: upcoming {got:?} / 参照 {want:?}"));
                    continue;
                }
                // next_after: 各回の直前・その回・1 時間後から求めても、参照の次の回。
                let restored =
                    Recurrence::with_anchor(r.rule, r.time, r.first.clone(), r.anchor()).unwrap();
                for &w in &want[..7] {
                    for t in [
                        w - jiff::SignedDuration::from_secs(1),
                        w,
                        w + jiff::SignedDuration::from_hours(1),
                    ] {
                        let expect = want.iter().copied().find(|&x| x > t);
                        for (name, rec) in [("解析", &r), ("復元", &restored)] {
                            let got = rec.next_after(t).map(|z| z.timestamp());
                            if got != expect {
                                failures.push(format!(
                                    "{label} {name} next_after({t}): {got:?} / 参照 {expect:?}"
                                ));
                            }
                        }
                    }
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
/// `docs/schedule.md` の「時刻」の表の例は、すべて下の結果になる（基準は 2026-12-16（水）10:30:15 Asia/Tokyo）。
/// 表から例を取り出して突き合わせるので、表に例を足すか結果の説明を変えたら、ここも更新する。
#[test]
fn documented_time_examples_resolve_as_documented() {
    use ScheduleError::*;
    let want: &[(&str, Result<&str, ScheduleError>)] = &[
        ("15時", Ok("2026-12-16 15:00")),
        ("15時5分", Ok("2026-12-16 15:05")),
        ("9時半", Ok("2026-12-17 09:30")),
        ("9:30", Ok("2026-12-17 09:30")),
        ("十五時", Ok("2026-12-16 15:00")),
        ("at 15:00", Ok("2026-12-16 15:00")),
        ("at 9", Ok("2026-12-17 09:00")),
        ("午前11時", Ok("2026-12-16 11:00")),
        ("午後3時", Ok("2026-12-16 15:00")),
        ("午後 3時半", Ok("2026-12-16 15:30")),
        ("午前0時", Ok("2026-12-17 00:00")),
        ("午後0時", Ok("2026-12-16 12:00")),
        ("3pm", Ok("2026-12-16 15:00")),
        ("9:30 p.m.", Ok("2026-12-16 21:30")),
        ("12am", Ok("2026-12-17 00:00")),
        ("12pm", Ok("2026-12-16 12:00")),
        ("朝7時", Ok("2026-12-17 07:00")),
        ("tomorrow morning at 7", Ok("2026-12-17 07:00")),
        ("昼1時", Ok("2026-12-16 13:00")),
        ("夕方5時", Ok("2026-12-16 17:00")),
        ("夜9時", Ok("2026-12-16 21:00")),
        ("晩9時", Ok("2026-12-16 21:00")),
        ("tonight at 9", Ok("2026-12-16 21:00")),
        ("深夜2時", Ok("2026-12-17 02:00")),
        ("正午", Ok("2026-12-16 12:00")),
        ("12時", Ok("2026-12-16 12:00")),
        ("明日12時", Ok("2026-12-17 12:00")),
        ("noon", Ok("2026-12-16 12:00")),
        ("tomorrow at noon", Ok("2026-12-17 12:00")),
        ("tomorrow at 12", Ok("2026-12-17 12:00")),
        // 0 時はその日の始まり、24 時はその日の終わり、midnight は 0 時。
        ("0時", Ok("2026-12-17 00:00")),
        ("明日0時", Ok("2026-12-17 00:00")),
        ("24時", Ok("2026-12-17 00:00")),
        ("明日24時", Ok("2026-12-18 00:00")),
        ("midnight", Ok("2026-12-17 00:00")),
        ("at midnight", Ok("2026-12-17 00:00")),
        ("tomorrow at midnight", Ok("2026-12-17 00:00")),
        ("朝", Ok("2026-12-17 09:00")),
        ("昼", Ok("2026-12-16 12:00")),
        ("夕方", Ok("2026-12-16 17:00")),
        ("夜", Ok("2026-12-16 20:00")),
        ("morning", Ok("2026-12-17 09:00")),
        ("evening", Ok("2026-12-16 17:00")),
        ("at night", Ok("2026-12-16 20:00")),
        ("今夜", Ok("2026-12-16 20:00")),
        ("今晩", Ok("2026-12-16 20:00")),
        ("tonight", Ok("2026-12-16 20:00")),
        ("tonight at 12", Ok("2026-12-17 00:00")),
        ("tonight at 12am", Ok("2026-12-17 00:00")),
        (
            "今朝",
            Err(InPast {
                at: zoned("2026-12-16T09:00:00+09:00[Asia/Tokyo]"),
            }),
        ),
        (
            "this morning",
            Err(InPast {
                at: zoned("2026-12-16T09:00:00+09:00[Asia/Tokyo]"),
            }),
        ),
        ("this evening", Ok("2026-12-16 17:00")),
    ];
    // 表の例の集合と、上の一覧の集合が同じ（表だけに足した例・一覧だけに残った例を見つける）。
    let doc = include_str!("../../docs/schedule.md");
    let start = doc.find("### 時刻").unwrap();
    let end = doc[start..].find("### 繰り返し").unwrap() + start;
    let mut examples: Vec<&str> = Vec::new();
    for row in doc[start..end]
        .lines()
        .filter(|l| l.starts_with('|') && !l.starts_with("| ---") && !l.starts_with("| 日本語"))
    {
        for cell in row.trim_matches('|').split('|').take(2) {
            for (k, code) in cell.split('`').enumerate() {
                if k % 2 == 1 && !examples.contains(&code) {
                    examples.push(code);
                }
            }
        }
    }
    let listed: Vec<&str> = want.iter().map(|(x, _)| *x).collect();
    let missing: Vec<_> = examples.iter().filter(|x| !listed.contains(x)).collect();
    let extra: Vec<_> = listed.iter().filter(|x| !examples.contains(x)).collect();
    assert!(
        missing.is_empty() && extra.is_empty(),
        "表にだけある例: {missing:?} / 一覧にだけある例: {extra:?}"
    );
    let mut failures = Vec::new();
    for (x, w) in want {
        let got = p(&format!("本文 {x}")).map(|r| {
            assert_eq!(r.message, "本文", "{x:?}");
            fmt(r.schedule.first())
        });
        if got.as_deref().map_err(Clone::clone) != *w {
            failures.push(format!("{x:?}: {got:?} / 文書 {w:?}"));
        }
    }
    assert!(
        failures.is_empty(),
        "{} 件:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
