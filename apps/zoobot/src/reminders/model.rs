//! リマインダーの値（宛先・規則の保存形式・決定的な ID）と、表示の書式。DB にも Zoo にも触れない。

use jiff::civil::{Time, Weekday};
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
        Recurrence::new(rule, time, first).ok()
    }
}

/// 発火の投稿の ID（冪等キー）。同じリマインダーの同じ回なら、何度確定し直しても同じ値になる。
pub fn fire_message_id(reminder_id: Uuid, fire_at: Timestamp) -> Uuid {
    let name = format!("fire:{reminder_id}:{}", fire_at.as_microsecond());
    Uuid::new_v5(&NAMESPACE, name.as_bytes())
}

/// イベントへの返事（確認など）の投稿の ID。配信の再送でも同じ値になる。`part` で 1 つのイベントの複数の返事を分ける。
pub fn reply_message_id(event_id: &str, part: &str) -> Uuid {
    let name = format!("reply:{event_id}:{part}");
    Uuid::new_v5(&NAMESPACE, name.as_bytes())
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

    fn tokyo() -> TimeZone {
        TimeZone::get("Asia/Tokyo").unwrap()
    }

    fn now() -> Timestamp {
        "2026-12-13T01:00:00Z".parse().unwrap()
    }

    #[test]
    fn stored_rules_round_trip() {
        for input in [
            "毎日 9時 薬",
            "毎週月曜と水曜 10:00 定例",
            "平日 18時 日報",
            "毎月31日 9時 請求",
            "毎月末 17時 締め",
            "2時間ごとに 水",
            "隔週金曜 15時 1on1",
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
        };
        assert_eq!(s.to_recurrence(), None);
        s.every = Some(1);
        assert!(s.to_recurrence().is_some());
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
        assert_ne!(reply_message_id("e", "a"), reply_message_id("e", "b"));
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
        let parsed = schedule::parse("毎週月曜 10:00 定例", now(), &tokyo()).unwrap();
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
