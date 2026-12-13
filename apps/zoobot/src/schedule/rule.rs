//! 繰り返しの規則と、次回の計算。
//!
//! 壁時計の規則（毎日・毎週・平日・毎月）は、日付ごとに「その日の指定時刻」をタイムゾーンで解決する。
//! 前回の結果に足し続けないので、月末の丸めや DST のずれが次回以降に残らない。
//! 間隔（N 分・N 時間ごと）だけは経過時間で、最初の回からの倍数で求める。

use jiff::civil::{Date, Time, Weekday};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp, ToSpan, Zoned};

use super::{MAX_INTERVAL_DAYS, MIN_INTERVAL_MINUTES, ScheduleError};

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
    /// 値が、解析で受け付ける範囲と同じか。`parse` が返す規則は常に範囲内。
    ///
    /// 間隔は 0 でなく `MAX_INTERVAL_DAYS` 日まで（`Interval` は `MIN_INTERVAL_MINUTES` 分以上）、
    /// 曜日は空でなく、日は 1〜31。保存した値から作り直すときは、`Recurrence::new` でこれを確かめる。
    pub fn validate(self) -> Result<(), ScheduleError> {
        let max_days = MAX_INTERVAL_DAYS;
        let in_range = |n: u32, max: u32| -> Result<(), ScheduleError> {
            match n {
                0 => Err(ScheduleError::InvalidAmount),
                n if n > max => Err(ScheduleError::OutOfRange),
                _ => Ok(()),
            }
        };
        match self {
            Rule::Days { every } => in_range(every, max_days),
            Rule::Weeks { every, days } => {
                if days.is_empty() {
                    return Err(ScheduleError::InvalidAmount);
                }
                in_range(every, max_days / 7)
            }
            Rule::Weekdays | Rule::MonthLast => Ok(()),
            Rule::MonthDay { day } => {
                if (1..=31).contains(&day) {
                    Ok(())
                } else {
                    Err(ScheduleError::InvalidDate)
                }
            }
            Rule::Interval { minutes } => {
                in_range(minutes, max_days * 24 * 60)?;
                if minutes < MIN_INTERVAL_MINUTES {
                    return Err(ScheduleError::IntervalTooShort {
                        min_minutes: MIN_INTERVAL_MINUTES,
                    });
                }
                Ok(())
            }
        }
    }

    pub fn is_valid(self) -> bool {
        self.validate().is_ok()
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
    /// 保存した値から作り直す。規則の値が解析で受け付ける範囲の外（`Rule::validate`）か、
    /// 時刻の有無が規則と合わない（`Interval` は `None`、それ以外は `Some`）ときはエラー。
    pub fn new(rule: Rule, time: Option<Time>, first: Zoned) -> Result<Self, ScheduleError> {
        rule.validate()?;
        if matches!(rule, Rule::Interval { .. }) != time.is_none() {
            return Err(ScheduleError::InvalidTime);
        }
        Ok(Self { rule, time, first })
    }

    pub fn time_zone(&self) -> &TimeZone {
        self.first.time_zone()
    }

    /// `after` より後（等しいものは含まない）の最初の回。
    ///
    /// 規則の値が範囲外（フィールドを直接組み立てた `Days { every: 0 }`・`Interval { minutes: 1 }` など）なら `None`。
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
                // 経過は秒未満まで含めて数える（整数秒に切り捨てると、まだ来ていない回を過ぎたとみなす）。
                let since = after.as_nanosecond() - self.first.timestamp().as_nanosecond();
                let k = i64::try_from(since.div_euclid(i128::from(step) * 1_000_000_000)).ok()? + 1;
                let ts = self
                    .first
                    .timestamp()
                    .checked_add(SignedDuration::from_secs(k.checked_mul(step)?))
                    .ok()?;
                Some(ts.to_zoned(tz))
            }
            _ => {
                let time = self.time?;
                let anchor = self.anchor(time);
                // 前の日の回が、存在しない時刻の補正で日付をまたいで後ろへずれることがある（Pacific/Apia の
                // 2011-12-30 は丸ごと無く、その日の 9:00 は 12-31 9:00 になる）。1 日前から探す。
                let from = after.to_zoned(tz.clone()).date();
                let mut d = from.yesterday().unwrap_or(from).max(anchor);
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

    /// 周期（N 日・N 週ごと）の起点の日付（規則の上の日付）。
    ///
    /// 最初の回が、存在しない日付の補正で翌日にずれていれば（Pacific/Apia の 2011-12-30 9:00 は 12-31 9:00）、
    /// 補正前の日付を起点にする。解析は規則に合う最も早い日を最初の回にするので、同じ時刻になる前の日が規則に
    /// 合えば、それを起点とする。
    fn anchor(&self, time: Time) -> Date {
        let d = self.first.date();
        d.yesterday()
            .ok()
            .filter(|&p| {
                matches(self.rule, p, None)
                    && at(self.time_zone(), p, time)
                        .is_some_and(|z| z.timestamp() == self.first.timestamp())
            })
            .unwrap_or(d)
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
