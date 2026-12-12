//! 繰り返しの規則と、次回の計算。
//!
//! 壁時計の規則（毎日・毎週・平日・毎月）は、日付ごとに「その日の指定時刻」をタイムゾーンで解決する。
//! 前回の結果に足し続けないので、月末の丸めや DST のずれが次回以降に残らない。
//! 間隔（N 分・N 時間ごと）だけは経過時間で、最初の回からの倍数で求める。

use jiff::civil::{Date, Time, Weekday};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp, ToSpan, Zoned};

/// 曜日の集合（ビット 0 が月曜）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct WeekdaySet(u8);

impl WeekdaySet {
    pub const EMPTY: Self = Self(0);
    /// 平日（月〜金）。
    pub const WEEKDAYS: Self = Self(0b001_1111);

    pub fn single(wd: Weekday) -> Self {
        Self::EMPTY.with(wd)
    }

    #[must_use]
    pub fn with(self, wd: Weekday) -> Self {
        Self(self.0 | 1 << wd.to_monday_zero_offset())
    }

    pub fn contains(self, wd: Weekday) -> bool {
        self.0 & (1 << wd.to_monday_zero_offset()) != 0
    }

    pub fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub fn bits(self) -> u8 {
        self.0
    }

    /// `bits()` の値から作り直す。曜日に当たらないビット（7 ビット目）が立っていれば `None`。
    pub fn from_bits(bits: u8) -> Option<Self> {
        (bits & 0b1000_0000 == 0).then_some(Self(bits))
    }

    /// 月曜から順に。
    pub fn iter(self) -> impl Iterator<Item = Weekday> {
        (0..7i8)
            .filter(move |i| self.0 & (1 << i) != 0)
            .filter_map(|i| Weekday::from_monday_zero_offset(i).ok())
    }
}

/// 繰り返しの規則。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rule {
    /// `every` 日ごと（毎日は 1、隔日は 2）。最初の回の日付から数える。
    Days { every: u32 },
    /// `every` 週ごとの、`days` の曜日（毎週は 1、隔週は 2）。最初の回を含む週（月曜始まり）から数える。
    Weeks { every: u32, days: WeekdaySet },
    /// 平日（月〜金）。祝日は考えない。
    Weekdays,
    /// 毎月 `day` 日。その日が無い月（2 月の 30 日など）は、その月の末日。
    MonthDay { day: u8 },
    /// 毎月の末日。
    MonthLast,
    /// `minutes` 分ごと（経過時間。DST でも間隔は変わらない）。
    Interval { minutes: u32 },
}

impl Rule {
    /// 値が範囲内か（間隔が 0 でない、曜日が空でない、日が 1〜31）。`parse` が返す規則は常に範囲内。
    /// 保存した値から作り直すときは、`Recurrence::new` でこれを確かめる。
    pub fn is_valid(self) -> bool {
        match self {
            Rule::Days { every } => every > 0,
            Rule::Weeks { every, days } => every > 0 && !days.is_empty(),
            Rule::Weekdays | Rule::MonthLast => true,
            Rule::MonthDay { day } => (1..=31).contains(&day),
            Rule::Interval { minutes } => minutes > 0,
        }
    }
}

/// 繰り返し。`first` は最初の回で、タイムゾーンは `first` が持つ。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recurrence {
    pub rule: Rule,
    /// 壁時計の時刻。`Interval` では `None`。
    pub time: Option<Time>,
    pub first: Zoned,
}

/// 次回を探す日数の上限。最も間が空く規則（52 週ごと・365 日ごと）でも、この範囲に次回がある。
const SEARCH_DAYS: i32 = 800;

impl Recurrence {
    /// 保存した値から作り直す。規則の値が範囲外（0 日ごと・0 分ごと・曜日なし・0 日など）か、
    /// 時刻の有無が規則と合わない（`Interval` は `None`、それ以外は `Some`）ときはエラー。
    pub fn new(rule: Rule, time: Option<Time>, first: Zoned) -> Result<Self, super::ScheduleError> {
        if !rule.is_valid() {
            return Err(super::ScheduleError::InvalidAmount);
        }
        if matches!(rule, Rule::Interval { .. }) != time.is_none() {
            return Err(super::ScheduleError::InvalidTime);
        }
        Ok(Self { rule, time, first })
    }

    pub fn time_zone(&self) -> &TimeZone {
        self.first.time_zone()
    }

    /// `after` より後（等しいものは含まない）の最初の回。
    ///
    /// 規則の値が範囲外（フィールドを直接組み立てた `Days { every: 0 }` など）なら `None`。
    pub fn next_after(&self, after: Timestamp) -> Option<Zoned> {
        if !self.rule.is_valid() {
            return None;
        }
        if after < self.first.timestamp() {
            return Some(self.first.clone());
        }
        let tz = self.time_zone().clone();
        match self.rule {
            Rule::Interval { minutes } => {
                let step = i64::from(minutes) * 60;
                let since = after.as_second() - self.first.timestamp().as_second();
                let k = since.div_euclid(step) + 1;
                let ts = self
                    .first
                    .timestamp()
                    .checked_add(SignedDuration::from_secs(k.checked_mul(step)?))
                    .ok()?;
                Some(ts.to_zoned(tz))
            }
            _ => {
                let time = self.time?;
                let anchor = self.first.date();
                let mut d = after.to_zoned(tz.clone()).date().max(anchor);
                for _ in 0..SEARCH_DAYS {
                    if matches(self.rule, d, Some(anchor)) {
                        let z = at(&tz, d, time)?;
                        if z.timestamp() > after {
                            return Some(z);
                        }
                    }
                    d = d.tomorrow().ok()?;
                }
                None
            }
        }
    }

    /// 最初の回を含め、先頭から `n` 回分（確認の表示に使う）。
    pub fn upcoming(&self, n: usize) -> Vec<Zoned> {
        let mut out = Vec::with_capacity(n);
        if n == 0 {
            return out;
        }
        out.push(self.first.clone());
        while out.len() < n {
            let Some(next) = out.last().and_then(|z| self.next_after(z.timestamp())) else {
                break;
            };
            out.push(next);
        }
        out
    }
}

/// 日付 `d` が規則に合うか。`anchor`（最初の回の日付）が `None` なら、周期（N 日・N 週ごと）を見ない。
pub(super) fn matches(rule: Rule, d: Date, anchor: Option<Date>) -> bool {
    match rule {
        Rule::Days { every } => {
            anchor.is_none_or(|a| days_between(a, d).checked_rem(i64::from(every)) == Some(0))
        }
        Rule::Weeks { every, days } => {
            days.contains(d.weekday())
                && anchor.is_none_or(|a| {
                    let weeks = days_between(monday_of(a), monday_of(d)) / 7;
                    weeks.checked_rem(i64::from(every)) == Some(0)
                })
        }
        Rule::Weekdays => WeekdaySet::WEEKDAYS.contains(d.weekday()),
        Rule::MonthDay { day } => d.day() == (day as i8).min(d.days_in_month()),
        Rule::MonthLast => d.day() == d.days_in_month(),
        Rule::Interval { .. } => false,
    }
}

/// 壁時計の `d` `time` を、タイムゾーンで解決する。存在しない時刻（DST の開始）は後ろへずらし、
/// 2 回ある時刻（DST の終了）は前の方を選ぶ（jiff の `compatible`、RFC 5545 と同じ）。
pub(super) fn at(tz: &TimeZone, d: Date, time: Time) -> Option<Zoned> {
    tz.to_ambiguous_zoned(d.to_datetime(time)).compatible().ok()
}

pub(super) fn monday_of(d: Date) -> Date {
    d.checked_sub(i64::from(d.weekday().to_monday_zero_offset()).days())
        .unwrap_or(d)
}

pub(super) fn days_between(a: Date, b: Date) -> i64 {
    a.until(b).map(|s| i64::from(s.get_days())).unwrap_or(0)
}
