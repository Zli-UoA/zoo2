//! リマインダーの値（宛先・規則の保存形式・決定的な ID）と、表示の書式。DB にも Zoo にも触れない。

use jiff::civil::{Date, Time, Weekday};
use jiff::tz::TimeZone;
use jiff::{Timestamp, Zoned};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::schedule::{Recurrence, Rule, Schedule, WeekdaySet};

/// 本文の上限（文字数）。
pub const MAX_CONTENT_CHARS: usize = 1000;

/// 宛先。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// 作成者の Bot DM。
    Me,
    /// コマンドを実行したチャンネル。
    Here,
    /// 名前で指したチャンネル（`#name`。`#` は含まない）。実行したチャンネルと同じ名前なら `Here` と同じ。
    Channel(String),
    /// 同じチャンネルのメンバー（`@user_name`）。
    User(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetKind {
    SelfDm,
    User,
    Channel,
}

impl TargetKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TargetKind::SelfDm => "self",
            TargetKind::User => "user",
            TargetKind::Channel => "channel",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "self" => Some(TargetKind::SelfDm),
            "user" => Some(TargetKind::User),
            "channel" => Some(TargetKind::Channel),
            _ => None,
        }
    }
}

/// `reminders.rule` の形。壁時計の規則・時刻・最初の回（タイムゾーン付き）を残し、
/// [`Recurrence::new`] で作り直す（`docs/schedule.md`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredRule {
    /// `days`・`weeks`・`weekdays`・`month_day`・`month_last`・`interval`。
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every: Option<u32>,
    /// 曜日の集合（`WeekdaySet::bits`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minutes: Option<u32>,
    /// 壁時計の時刻（`HH:MM:SS`）。`interval` では無い。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<String>,
    /// 最初の回（`2026-12-14T09:00:00+09:00[Asia/Tokyo]`）。
    pub first: String,
    /// 周期の起点（最初の回の、規則の上の日付。`2026-12-14`）。普通は `first` の日付と同じで、存在しない日付の
    /// 補正で最初の回が翌日にずれたときだけ違う（Pacific/Apia の 2011-12-30）。この項目を足す前に保存した
    /// 値には無く、そのときは `first` の日付を起点とする。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
}

impl StoredRule {
    pub fn from_recurrence(r: &Recurrence) -> Self {
        let mut s = StoredRule {
            kind: String::new(),
            every: None,
            days: None,
            day: None,
            minutes: None,
            time: r.time.map(|t| t.to_string()),
            first: r.first.to_string(),
            anchor: Some(r.anchor().to_string()),
        };
        match r.rule {
            Rule::Days { every } => {
                s.kind = "days".into();
                s.every = Some(every);
            }
            Rule::Weeks { every, days } => {
                s.kind = "weeks".into();
                s.every = Some(every);
                s.days = Some(days.bits());
            }
            Rule::Weekdays => s.kind = "weekdays".into(),
            Rule::MonthDay { day } => {
                s.kind = "month_day".into();
                s.day = Some(day);
            }
            Rule::MonthLast => s.kind = "month_last".into(),
            Rule::Interval { minutes } => {
                s.kind = "interval".into();
                s.minutes = Some(minutes);
            }
        }
        s
    }

    /// 保存した値から作り直す。壊れていれば `None`（発火を止める）。
    pub fn to_recurrence(&self) -> Option<Recurrence> {
        let rule = match self.kind.as_str() {
            "days" => Rule::Days { every: self.every? },
            "weeks" => Rule::Weeks {
                every: self.every?,
                days: WeekdaySet::from_bits(self.days?)?,
            },
            "weekdays" => Rule::Weekdays,
            "month_day" => Rule::MonthDay { day: self.day? },
            "month_last" => Rule::MonthLast,
            "interval" => Rule::Interval {
                minutes: self.minutes?,
            },
            _ => return None,
        };
        let time = match &self.time {
            Some(t) => Some(t.parse::<Time>().ok()?),
            None => None,
        };
        let first: Zoned = self.first.parse().ok()?;
        match &self.anchor {
            Some(anchor) => {
                Recurrence::with_anchor(rule, time, first, anchor.parse::<Date>().ok()?).ok()
            }
            None => Recurrence::new(rule, time, first).ok(),
        }
    }
}

/// 発火の投稿の ID（冪等キー）。同じリマインダーの同じ回なら、何度確定し直しても同じ値になる。
pub fn fire_message_id(reminder_id: Uuid, fire_at: Timestamp) -> Uuid {
    let name = format!("fire:{reminder_id}:{}", fire_at.as_microsecond());
    Uuid::new_v5(&NAMESPACE, name.as_bytes())
}

/// イベントへの返事（確認など）の投稿の ID。イベント・返事の種類（`part`）・実際に送るチャンネルだけから決めるので、
/// 配信の再送でも、DM を開き直した後でも、同じ宛先なら同じ値になる（Zoo が二重の投稿を 409 で見分ける）。
/// 別のチャンネルには同じ ID で投稿できない（Zoo が 404 にする）ので、チャンネルを含める。
pub fn reply_message_id(event_id: &str, part: &str, channel: &str) -> Uuid {
    let name = format!("reply:{event_id}:{part}:{channel}");
    Uuid::new_v5(&NAMESPACE, name.as_bytes())
}

/// 再承認待ちで続けられなかった操作の知らせの ID の元。
pub fn deferred_notice_id(event_id: &str) -> Uuid {
    Uuid::new_v5(&NAMESPACE, format!("deferred:{event_id}").as_bytes())
}

/// zoobot の決定的な ID の名前空間（固定の値）。
const NAMESPACE: Uuid = Uuid::from_u128(0x7a6f_6f62_6f74_5eed_8000_0000_0000_0001);

const WEEKDAY_JA: [&str; 7] = ["月", "火", "水", "木", "金", "土", "日"];

pub fn weekday_ja(w: Weekday) -> &'static str {
    WEEKDAY_JA[w.to_monday_zero_offset() as usize]
}

/// 確認の表示の日時。年・月・日・曜日・時刻を必ず出す（「2026年12月14日(月) 09:00」）。
pub fn format_full(z: &Zoned) -> String {
    format!(
        "{}年{}月{}日({}) {:02}:{:02}",
        z.year(),
        z.month(),
        z.day(),
        weekday_ja(z.weekday()),
        z.hour(),
        z.minute()
    )
}

/// 一覧などの短い日時（「12/14(月) 09:00」）。今年でなければ年も出す。
pub fn format_short(z: &Zoned, now: &Zoned) -> String {
    if z.year() == now.year() {
        format!(
            "{}/{}({}) {:02}:{:02}",
            z.month(),
            z.day(),
            weekday_ja(z.weekday()),
            z.hour(),
            z.minute()
        )
    } else {
        format!(
            "{}/{}/{}({}) {:02}:{:02}",
            z.year(),
            z.month(),
            z.day(),
            weekday_ja(z.weekday()),
            z.hour(),
            z.minute()
        )
    }
}

/// 時刻を利用者のタイムゾーンで表す。
pub fn in_zone(ts: Timestamp, tz: &TimeZone) -> Zoned {
    ts.to_zoned(tz.clone())
}

/// 繰り返しの説明（「毎週月・水 09:00」）。
pub fn describe_rule(r: &Recurrence) -> String {
    let time = r
        .time
        .map(|t| format!(" {:02}:{:02}", t.hour(), t.minute()))
        .unwrap_or_default();
    match r.rule {
        Rule::Days { every: 1 } => format!("毎日{time}"),
        Rule::Days { every } => format!("{every}日ごと{time}"),
        Rule::Weeks { every, days } => {
            let names: Vec<_> = days.iter().map(weekday_ja).collect();
            let prefix = if every == 1 {
                "毎週".to_owned()
            } else {
                format!("{every}週ごとの")
            };
            format!("{prefix}{}曜{time}", names.join("・"))
        }
        Rule::Weekdays => format!("平日{time}"),
        Rule::MonthDay { day } => format!("毎月{day}日{time}"),
        Rule::MonthLast => format!("毎月末{time}"),
        Rule::Interval { minutes } if minutes % 60 == 0 => format!("{}時間ごと", minutes / 60),
        Rule::Interval { minutes } => format!("{minutes}分ごと"),
    }
}

/// 解析した予定の確認の表示（日時と、繰り返しなら次の 3 回）。
pub fn describe_schedule(schedule: &Schedule) -> Vec<String> {
    let mut lines = vec![format!("日時: {}", format_full(schedule.first()))];
    if let Schedule::Repeat(r) = schedule {
        lines.push(format!("繰り返し: {}", describe_rule(r)));
        let next: Vec<_> = r.upcoming(3).iter().map(format_full).collect();
        lines.push(format!("次の 3 回: {}", next.join("、")));
    }
    lines
}

/// 本文を 1 行に縮める（一覧用）。
pub fn summary(content: &str, max: usize) -> String {
    let line: String = content
        .chars()
        .map(|c| if c == '\n' { ' ' } else { c })
        .collect();
    if line.chars().count() <= max {
        line
    } else {
        let mut s: String = line.chars().take(max).collect();
        s.push('…');
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule;
    use serde_json::json;

    fn tokyo() -> TimeZone {
        TimeZone::get("Asia/Tokyo").unwrap()
    }

    fn now() -> Timestamp {
        "2026-12-13T01:00:00Z".parse().unwrap()
    }

    #[test]
    fn stored_rules_round_trip() {
        for input in [
            "薬 毎日 9時",
            "定例 毎週月曜と水曜 10:00",
            "日報 平日 18時",
            "請求 毎月31日 9時",
            "締め 毎月末 17時",
            "水 2時間ごとに",
            "1on1 隔週金曜 15時",
        ] {
            let parsed =
                schedule::parse(input, now(), &tokyo()).unwrap_or_else(|e| panic!("{input}: {e}"));
            let Schedule::Repeat(r) = parsed.schedule else {
                panic!("{input} is not a repeat");
            };
            let stored = StoredRule::from_recurrence(&r);
            let json = serde_json::to_value(&stored).unwrap();
            let back: StoredRule = serde_json::from_value(json).unwrap();
            assert_eq!(back.to_recurrence().as_ref(), Some(&r), "{input}");
        }
    }

    /// 補正で最初の回が翌日にずれた隔日も、保存した値から作り直して周期がずれない（起点を保存する）。
    /// Pacific/Apia では 2011-12-30 が丸ごと無く、その日の 9:00 の回は 12-31 9:00 になる。
    #[test]
    fn stored_rules_keep_the_anchor_of_a_shifted_first_fire() {
        let tz = TimeZone::get("Pacific/Apia").unwrap();
        let upcoming = |at: (i8, i8, i8)| {
            let now = jiff::civil::date(2011, 12, at.0)
                .at(at.1, at.2, 0, 0)
                .to_zoned(tz.clone())
                .unwrap()
                .timestamp();
            let Schedule::Repeat(r) = schedule::parse("水やり 隔日 9時", now, &tz)
                .unwrap()
                .schedule
            else {
                panic!("not a repeat");
            };
            let json = serde_json::to_value(StoredRule::from_recurrence(&r)).unwrap();
            let back = serde_json::from_value::<StoredRule>(json)
                .unwrap()
                .to_recurrence()
                .unwrap();
            assert_eq!(back, r);
            back.upcoming(2)
                .iter()
                .map(|z| z.strftime("%m-%d %H:%M").to_string())
                .collect::<Vec<_>>()
        };
        // 12-31 8:00 の登録: 最初の回は当日 12-31 9:00、周期も 12-31 から数える。
        assert_eq!(upcoming((31, 8, 0)), ["12-31 09:00", "01-02 09:00"]);
        // 12-29 10:00 の登録: 最初の回は 12-30 の回（12-31 9:00 にずれる）で、周期は 12-30 から数える。
        // 起点を保存しないと、作り直したときに 12-31 から数えて 2 回目が 01-02 になる。
        assert_eq!(upcoming((29, 10, 0)), ["12-31 09:00", "01-01 09:00"]);
    }

    /// 起点を足す前に保存した値（`anchor` が無い）も読める。起点は `first` の日付。
    #[test]
    fn stored_rules_without_an_anchor_still_load() {
        let old = json!({
            "kind": "days", "every": 2, "time": "09:00:00",
            "first": "2026-12-14T09:00:00+09:00[Asia/Tokyo]"
        });
        let r = serde_json::from_value::<StoredRule>(old)
            .unwrap()
            .to_recurrence()
            .unwrap();
        assert_eq!(r.anchor(), jiff::civil::date(2026, 12, 14));
        assert_eq!(
            StoredRule::from_recurrence(&r).anchor.as_deref(),
            Some("2026-12-14")
        );
    }

    #[test]
    fn broken_stored_rules_are_rejected() {
        let mut s = StoredRule {
            kind: "days".into(),
            every: Some(0),
            days: None,
            day: None,
            minutes: None,
            time: Some("09:00:00".into()),
            first: "2026-12-14T09:00:00+09:00[Asia/Tokyo]".into(),
            anchor: None,
        };
        assert_eq!(s.to_recurrence(), None);
        s.every = Some(1);
        assert!(s.to_recurrence().is_some());
        // 起点が壊れている・補正でずれた回の日付でないものは受け付けない。
        for bad in ["not a date", "2026-12-13", "2026-12-15"] {
            s.anchor = Some(bad.into());
            assert_eq!(s.to_recurrence(), None, "{bad}");
        }
        s.anchor = Some("2026-12-14".into());
        assert!(s.to_recurrence().is_some());
        s.anchor = None;
        s.kind = "yearly".into();
        assert_eq!(s.to_recurrence(), None);
        s.kind = "days".into();
        s.first = "not a time".into();
        assert_eq!(s.to_recurrence(), None);
    }

    #[test]
    fn fire_ids_are_deterministic_per_reminder_and_time() {
        let id = Uuid::from_u128(1);
        let at: Timestamp = "2026-12-14T00:00:00Z".parse().unwrap();
        assert_eq!(fire_message_id(id, at), fire_message_id(id, at));
        assert_ne!(
            fire_message_id(id, at),
            fire_message_id(
                id,
                at.checked_add(jiff::SignedDuration::from_secs(60)).unwrap()
            )
        );
        assert_ne!(
            fire_message_id(id, at),
            fire_message_id(Uuid::from_u128(2), at)
        );
        assert_ne!(
            reply_message_id("e", "a", "c"),
            reply_message_id("e", "b", "c")
        );
        assert_ne!(
            reply_message_id("e", "a", "c"),
            reply_message_id("e", "a", "d")
        );
        assert_eq!(
            reply_message_id("e", "a", "c"),
            reply_message_id("e", "a", "c")
        );
    }

    #[test]
    fn formats_always_show_the_weekday_and_date() {
        let z: Zoned = "2026-12-14T09:05:00+09:00[Asia/Tokyo]".parse().unwrap();
        assert_eq!(format_full(&z), "2026年12月14日(月) 09:05");
        let now: Zoned = "2026-12-13T10:00:00+09:00[Asia/Tokyo]".parse().unwrap();
        assert_eq!(format_short(&z, &now), "12/14(月) 09:05");
        let later: Zoned = "2027-01-04T09:00:00+09:00[Asia/Tokyo]".parse().unwrap();
        assert_eq!(format_short(&later, &now), "2027/1/4(月) 09:00");
    }

    #[test]
    fn describes_repeats_with_the_next_three_times() {
        let parsed = schedule::parse("定例 毎週月曜 10:00", now(), &tokyo()).unwrap();
        let lines = describe_schedule(&parsed.schedule);
        assert_eq!(lines[0], "日時: 2026年12月14日(月) 10:00");
        assert_eq!(lines[1], "繰り返し: 毎週月曜 10:00");
        assert_eq!(
            lines[2],
            "次の 3 回: 2026年12月14日(月) 10:00、2026年12月21日(月) 10:00、2026年12月28日(月) 10:00"
        );
    }

    #[test]
    fn summaries_are_one_line_and_bounded() {
        assert_eq!(summary("a\nb", 10), "a b");
        assert_eq!(summary("あいうえお", 3), "あいう…");
    }
}
