//! 読み取った語を、基準時刻とタイムゾーンで具体的な日時・繰り返しにする。

use jiff::civil::{Date, Time, Weekday};
use jiff::tz::TimeZone;
use jiff::{SignedDuration, Timestamp, ToSpan, Zoned};

use super::grammar::{DateTok, DayPart, EnMeridiem, RecurTok, TimeTok, Tok, WeekRef};
use super::rule::{Recurrence, Rule, at, matches, monday_of};
use super::{
    Ambiguity, MAX_DAYS_AHEAD, MAX_INTERVAL_DAYS, MIN_INTERVAL_MINUTES, Schedule, ScheduleError,
};

/// 読み取った語の組み合わせ。各項目は 1 回だけ指定できる。
#[derive(Debug, Default, Clone, Copy)]
pub(super) struct Spec {
    date: Option<DateTok>,
    weekday_check: Option<Weekday>,
    time: Option<TimeTok>,
    part: Option<DayPart>,
    relative: Option<u32>,
    recur: Option<RecurTok>,
}

/// 同じ項目が 2 回現れた（「明日 月曜」など）。前から読むときは、そこで日時の終わりとみなす。
#[derive(Debug)]
pub(super) struct Conflict;

impl Spec {
    pub fn is_empty(&self) -> bool {
        self.date.is_none()
            && self.time.is_none()
            && self.part.is_none()
            && self.relative.is_none()
            && self.recur.is_none()
            && self.weekday_check.is_none()
    }

    pub fn has_recur(&self) -> bool {
        self.recur.is_some()
    }

    pub fn has_date(&self) -> bool {
        self.date.is_some()
    }

    pub fn has_time(&self) -> bool {
        self.time.is_some()
    }

    /// 時刻を決めているか（時刻、または単独で時刻を決める時間帯「夕方」「毎晩」）。
    pub fn fixes_time(&self) -> bool {
        self.time.is_some() || self.part.is_some()
    }

    /// 日付・繰り返しを含むか（時刻・時間帯だけではない）。
    pub fn has_date_like(&self) -> bool {
        self.date.is_some() || self.recur.is_some() || self.weekday_check.is_some()
    }

    /// 語を足す。曖昧な語・対応しない語はエラー、組み合わせられない語は `Conflict`。
    pub fn add(&mut self, tok: Tok) -> Result<Result<(), Conflict>, ScheduleError> {
        let ok = match tok {
            Tok::Ambiguous(a) => return Err(ScheduleError::Ambiguous(a)),
            Tok::Unsupported(u) => return Err(ScheduleError::Unsupported(u)),
            Tok::Relative { minutes } => {
                if !self.is_empty() {
                    return Ok(Err(Conflict));
                }
                self.relative = Some(minutes);
                true
            }
            _ if self.relative.is_some() => false,
            Tok::Date(d) => {
                if self.date.is_some() || self.recur.is_some() {
                    false
                } else {
                    self.date = Some(d);
                    true
                }
            }
            Tok::WeekdayCheck(wd) => match (self.date, self.weekday_check) {
                // 日付の後の「(金)」は、解決した日付の曜日と照合する（「12/25(金)」「明日(金)」「来週月曜(月)」）。
                (Some(_), None) => {
                    self.weekday_check = Some(wd);
                    true
                }
                // 単独の「(金)」は、次に来る金曜として読む。
                (None, None) if self.recur.is_none() => {
                    self.date = Some(DateTok::Weekday {
                        weekday: wd,
                        week: WeekRef::Nearest,
                    });
                    true
                }
                _ => false,
            },
            Tok::Time(tm) => {
                if self.time.is_some() || (tm.part.is_some() && self.part.is_some()) {
                    false
                } else {
                    self.time = Some(tm);
                    true
                }
            }
            Tok::Part(p) => {
                if self.part.is_some()
                    || self
                        .time
                        .is_some_and(|t| t.part.is_some() || t.en.is_some())
                {
                    false
                } else {
                    self.part = Some(p);
                    true
                }
            }
            Tok::Recur(r) => {
                if self.recur.is_some() || self.date.is_some() {
                    false
                } else {
                    self.recur = Some(r);
                    true
                }
            }
        };
        Ok(if ok { Ok(()) } else { Err(Conflict) })
    }
}

/// 時刻を 24 時間制にしたもの。
struct Clock {
    time: Time,
    /// 24 時（翌日の 0 時）。
    next_day: bool,
    /// 夜・深夜の 0〜4 時（日付を付けると、どの日の夜かが曖昧になる）。
    late_night: bool,
}

fn clock(tm: TimeTok, outer: Option<DayPart>) -> Result<Clock, ScheduleError> {
    use ScheduleError::{Ambiguous, InvalidTime};
    let TimeTok {
        hour: h,
        minute: m,
        part,
        en,
    } = tm;
    if m > 59 {
        return Err(InvalidTime);
    }
    let part = part.or(outer);
    let mut late_night = false;
    let hour = match (en, part) {
        // 「tonight at 1am」「tonight at 12am」: 夜の 0〜4 時（12am は 0 時）は深夜として読む。
        (Some(EnMeridiem::Am), Some(DayPart::Night | DayPart::LateNight)) => {
            late_night = true;
            match h {
                12 => 0,
                1..=4 => h,
                _ => return Err(InvalidTime),
            }
        }
        (Some(mer), part) => {
            let hour = match (mer, h) {
                (EnMeridiem::Am, 12) => 0,
                (EnMeridiem::Am, 1..=11) => h,
                (EnMeridiem::Pm, 12) => 12,
                (EnMeridiem::Pm, 1..=11) => h + 12,
                _ => return Err(InvalidTime),
            };
            // 24 時間表記にした時刻が、時間帯の範囲に入るか（「tonight at 1pm」「tonight at noon」は夜でない）。
            // 範囲は、午前・午後なしで時間帯に時刻を付けたとき（下の表）と同じ。
            // 午前は朝・午前だけと組み合わせる（「昼 11am」は今までどおり矛盾とする）。
            let am_ok = |p: DayPart| matches!(p, DayPart::Morning | DayPart::Am);
            if part.is_some_and(|p| {
                !part_hours(p).contains(&hour) || (mer == EnMeridiem::Am && !am_ok(p))
            }) {
                return Err(InvalidTime);
            }
            hour
        }
        (None, None) => match h {
            0..=23 => h,
            24 if m == 0 => {
                return Ok(Clock {
                    time: Time::midnight(),
                    next_day: true,
                    late_night: false,
                });
            }
            _ => return Err(InvalidTime),
        },
        (None, Some(p)) => match (p, h) {
            (DayPart::Am | DayPart::Pm, 12) => return Err(Ambiguous(Ambiguity::TwelveOClock)),
            (DayPart::Am, 0..=11) => h,
            (DayPart::Pm, 0..=11) => h + 12,
            (DayPart::Morning, 0..=11) => h,
            (DayPart::Noon, 11..=18) => h,
            (DayPart::Noon, 1..=6) => h + 12,
            (DayPart::Evening, 1..=11) => h + 12,
            (DayPart::Evening, 13..=23) => h,
            (DayPart::Night, 5..=11) => h + 12,
            (DayPart::Night, 17..=23) => h,
            (DayPart::Night, 12) => {
                late_night = true;
                0
            }
            (DayPart::Night | DayPart::LateNight, 0..=4) => {
                late_night = true;
                h
            }
            (DayPart::LateNight, 22..=23) => h,
            _ => return Err(InvalidTime),
        },
    };
    let time = Time::new(hour as i8, m as i8, 0, 0).map_err(|_| InvalidTime)?;
    Ok(Clock {
        time,
        next_day: false,
        late_night,
    })
}

/// 時間帯の時刻（24 時間表記）の範囲。午前・午後を付けた時刻は、この範囲に入らなければ矛盾する指定。
/// 夜・深夜の 0〜4 時（「tonight at 1am」）は、午前の時刻として別に扱う。
fn part_hours(p: DayPart) -> std::ops::RangeInclusive<u32> {
    match p {
        DayPart::Am | DayPart::Morning => 0..=11,
        DayPart::Pm => 12..=23,
        DayPart::Noon => 11..=18,
        DayPart::Evening => 13..=23,
        DayPart::Night => 17..=23,
        DayPart::LateNight => 22..=23,
    }
}

fn default_time(part: Option<DayPart>) -> Time {
    let h = match part {
        Some(DayPart::Noon) => 12,
        Some(DayPart::Evening) => 17,
        Some(DayPart::Night) => 20,
        _ => 9,
    };
    Time::constant(h, 0, 0, 0)
}

fn zoned(tz: &TimeZone, d: Date, time: Time) -> Result<Zoned, ScheduleError> {
    at(tz, d, time).ok_or(ScheduleError::OutOfRange)
}

fn add_days(d: Date, n: i64) -> Result<Date, ScheduleError> {
    d.checked_add(n.days())
        .map_err(|_| ScheduleError::OutOfRange)
}

fn add_months(d: Date, n: i64) -> Result<Date, ScheduleError> {
    d.checked_add(n.months())
        .map_err(|_| ScheduleError::OutOfRange)
}

fn date(y: i64, m: u32, d: u32) -> Option<Date> {
    Date::new(
        i16::try_from(y).ok()?,
        i8::try_from(m).ok()?,
        i8::try_from(d).ok()?,
    )
    .ok()
}

/// 秒以下を切り捨てた基準時刻に、`minutes` 分を足す。`minutes >= 1` なら結果は基準時刻より後。
fn after_minutes(now: &Zoned, minutes: u32) -> Result<Zoned, ScheduleError> {
    if minutes == 0 {
        return Err(ScheduleError::InvalidAmount);
    }
    if u64::from(minutes) > u64::from(MAX_DAYS_AHEAD) * 24 * 60 {
        return Err(ScheduleError::OutOfRange);
    }
    let base = Timestamp::from_second(now.timestamp().as_second().div_euclid(60) * 60)
        .map_err(|_| ScheduleError::OutOfRange)?;
    let ts = base
        .checked_add(SignedDuration::from_mins(i64::from(minutes)))
        .map_err(|_| ScheduleError::OutOfRange)?;
    Ok(ts.to_zoned(now.time_zone().clone()))
}

pub(super) fn resolve(spec: Spec, now: &Zoned) -> Result<Schedule, ScheduleError> {
    if let Some(minutes) = spec.relative {
        return Ok(Schedule::Once(after_minutes(now, minutes)?));
    }
    if let Some(r) = spec.recur {
        return recurrence(spec, r, now).map(Schedule::Repeat);
    }
    let at = once(spec, now)?;
    // 基準日からの日数で比べる（基準日 + 上限の日付を作ると、暦の終わりの近くで作れずに失敗する）。
    let days = now
        .date()
        .until(at.date())
        .map_err(|_| ScheduleError::OutOfRange)?
        .get_days();
    if i64::from(days) > i64::from(MAX_DAYS_AHEAD) {
        return Err(ScheduleError::OutOfRange);
    }
    Ok(Schedule::Once(at))
}

fn once(spec: Spec, now: &Zoned) -> Result<Zoned, ScheduleError> {
    let tz = now.time_zone();
    let today = now.date();
    let clock = spec.time.map(|tm| clock(tm, spec.part)).transpose()?;
    let time = clock
        .as_ref()
        .map_or_else(|| default_time(spec.part), |c| c.time);
    let next_day = clock.as_ref().is_some_and(|c| c.next_day);
    let late_night = clock.as_ref().is_some_and(|c| c.late_night);
    // 時刻も時間帯も書いていない（既定の 9:00 を使う）。
    let default_clock = spec.time.is_none() && spec.part.is_none();
    let in_past = |z: Zoned| -> Result<Zoned, ScheduleError> {
        if z.timestamp() <= now.timestamp() {
            // 「今日」だけを 9 時以降に書いたときは、過ぎた日時ではなく、時刻が要ることを返す。
            if default_clock && z.date() == today {
                return Err(ScheduleError::NeedsTime { date: today });
            }
            Err(ScheduleError::InPast { at: z })
        } else {
            Ok(z)
        }
    };

    let Some(date_tok) = spec.date else {
        if spec.time.is_none() && spec.part.is_none() {
            return Err(ScheduleError::NotFound);
        }
        // 時刻だけ: 今日のその時刻が過ぎていれば翌日。
        let mut d = if next_day { add_days(today, 1)? } else { today };
        let z = zoned(tz, d, time)?;
        if z.timestamp() > now.timestamp() {
            return Ok(z);
        }
        d = add_days(d, 1)?;
        return zoned(tz, d, time);
    };

    if late_night && !matches!(date_tok, DateTok::Tonight) {
        return Err(ScheduleError::Ambiguous(Ambiguity::LateNightWithDate));
    }
    let shift =
        |d: Date| -> Result<Date, ScheduleError> { if next_day { add_days(d, 1) } else { Ok(d) } };
    let check = |d: Date| -> Result<(), ScheduleError> {
        match spec.weekday_check {
            Some(expected) if d.weekday() != expected => Err(ScheduleError::WeekdayMismatch {
                expected,
                actual: d.weekday(),
            }),
            _ => Ok(()),
        }
    };

    match date_tok {
        DateTok::Days(n) => {
            if n > MAX_DAYS_AHEAD {
                return Err(ScheduleError::OutOfRange);
            }
            let d = add_days(today, i64::from(n))?;
            check(d)?;
            in_past(zoned(tz, shift(d)?, time)?)
        }
        DateTok::Tonight => {
            check(today)?;
            // 今夜の 0〜4 時は、日付が変わった後の時刻。
            let d = if late_night || time.hour() < 5 {
                add_days(today, 1)?
            } else {
                today
            };
            in_past(zoned(tz, shift(d)?, time)?)
        }
        DateTok::Months(n) => {
            if n == 0 {
                return Err(ScheduleError::InvalidAmount);
            }
            if n > MAX_DAYS_AHEAD / 28 {
                return Err(ScheduleError::OutOfRange);
            }
            let d = add_months(today, i64::from(n))?;
            check(d)?;
            in_past(zoned(tz, shift(d)?, time)?)
        }
        DateTok::Absolute {
            year: Some(y),
            month,
            day,
        } => {
            let d = date(i64::from(y), month, day).ok_or(ScheduleError::InvalidDate)?;
            check(d)?;
            in_past(zoned(tz, shift(d)?, time)?)
        }
        DateTok::Absolute {
            year: None,
            month,
            day,
        } => {
            // 年が無い日付: 今年のその日がまだ来ていなければ今年、過ぎていれば来年（2 月 29 日は次のうるう年）。
            // 今日の日付で時刻だけが過ぎているときは、1 年後にせずエラーにする。
            if date(2028, month, day).is_none() {
                return Err(ScheduleError::InvalidDate);
            }
            let y0 = i64::from(today.year());
            for y in y0..=y0 + 8 {
                let Some(d) = date(y, month, day) else {
                    continue;
                };
                if d < today {
                    continue;
                }
                check(d)?;
                return in_past(zoned(tz, shift(d)?, time)?);
            }
            Err(ScheduleError::InvalidDate)
        }
        DateTok::DayOfMonth {
            day,
            months_ahead: Some(k),
        } => {
            if !(1..=31).contains(&day) {
                return Err(ScheduleError::InvalidDate);
            }
            let m = add_months(today.first_of_month(), i64::from(k))?;
            let d = date(i64::from(m.year()), m.month() as u32, day)
                .ok_or(ScheduleError::InvalidDate)?;
            check(d)?;
            in_past(zoned(tz, shift(d)?, time)?)
        }
        DateTok::DayOfMonth {
            day,
            months_ahead: None,
        } => {
            // 日だけ: 今月のその日がまだ来ていなければ今月、過ぎていれば、その日がある次の月。
            if !(1..=31).contains(&day) {
                return Err(ScheduleError::InvalidDate);
            }
            for k in 0..=12 {
                let m = add_months(today.first_of_month(), k)?;
                let Some(d) = date(i64::from(m.year()), m.month() as u32, day) else {
                    continue;
                };
                if d < today {
                    continue;
                }
                check(d)?;
                return in_past(zoned(tz, shift(d)?, time)?);
            }
            Err(ScheduleError::InvalidDate)
        }
        DateTok::EndOfMonth { months_ahead } => {
            let d = add_months(today.first_of_month(), i64::from(months_ahead))?.last_of_month();
            check(d)?;
            in_past(zoned(tz, shift(d)?, time)?)
        }
        DateTok::Weekday { weekday, week } => {
            // 「月曜(金)」: 曜日の指定どうしが食い違う。
            if let Some(expected) = spec.weekday_check
                && expected != weekday
            {
                return Err(ScheduleError::WeekdayMismatch {
                    expected,
                    actual: weekday,
                });
            }
            let monday = monday_of(today);
            let in_week =
                |k: i64| add_days(monday, k * 7 + i64::from(weekday.to_monday_zero_offset()));
            let nearest = || -> Result<Zoned, ScheduleError> {
                for k in 0..=7 {
                    let d = add_days(today, k)?;
                    if d.weekday() == weekday {
                        let z = zoned(tz, shift(d)?, time)?;
                        if z.timestamp() > now.timestamp() {
                            return Ok(z);
                        }
                    }
                }
                Err(ScheduleError::OutOfRange)
            };
            match week {
                WeekRef::Nearest => nearest(),
                WeekRef::This => in_past(zoned(tz, shift(in_week(0)?)?, time)?),
                WeekRef::Next => in_past(zoned(tz, shift(in_week(1)?)?, time)?),
                WeekRef::AfterNext => in_past(zoned(tz, shift(in_week(2)?)?, time)?),
                WeekRef::NextEn => {
                    let next_week = zoned(tz, shift(in_week(1)?)?, time)?;
                    let coming = nearest()?;
                    if coming.date() == next_week.date() {
                        Ok(next_week)
                    } else {
                        Err(ScheduleError::Ambiguous(Ambiguity::NextWeekday {
                            coming: coming.date(),
                            next_week: next_week.date(),
                        }))
                    }
                }
            }
        }
    }
}

fn recurrence(spec: Spec, r: RecurTok, now: &Zoned) -> Result<Recurrence, ScheduleError> {
    let today = now.date();
    let rule = match r {
        RecurTok::Interval { minutes } => {
            if spec.time.is_some() || spec.part.is_some() {
                return Err(ScheduleError::Conflict);
            }
            if minutes == 0 {
                return Err(ScheduleError::InvalidAmount);
            }
            if minutes < MIN_INTERVAL_MINUTES {
                return Err(ScheduleError::IntervalTooShort {
                    min_minutes: MIN_INTERVAL_MINUTES,
                });
            }
            if minutes > MAX_INTERVAL_DAYS * 24 * 60 {
                return Err(ScheduleError::OutOfRange);
            }
            let first = after_minutes(now, minutes)?;
            return Ok(Recurrence {
                rule: Rule::Interval { minutes },
                time: None,
                anchor: first.date(),
                first,
            });
        }
        RecurTok::Days(n) => {
            if n == 0 {
                return Err(ScheduleError::InvalidAmount);
            }
            if n > MAX_INTERVAL_DAYS {
                return Err(ScheduleError::OutOfRange);
            }
            Rule::Days { every: n }
        }
        RecurTok::Weeks { every, days } => {
            if every == 0 {
                return Err(ScheduleError::InvalidAmount);
            }
            if every > MAX_INTERVAL_DAYS / 7 {
                return Err(ScheduleError::OutOfRange);
            }
            let days = if days.is_empty() {
                super::rule::WeekdaySet::single(today.weekday())
            } else {
                days
            };
            Rule::Weeks { every, days }
        }
        RecurTok::Weekdays => Rule::Weekdays,
        RecurTok::MonthDay(None) => Rule::MonthDay {
            day: today.day() as u8,
        },
        RecurTok::MonthDay(Some(d)) => {
            if !(1..=31).contains(&d) {
                return Err(ScheduleError::InvalidDate);
            }
            Rule::MonthDay { day: d as u8 }
        }
        RecurTok::MonthLast => Rule::MonthLast,
    };
    let clock = spec.time.map(|tm| clock(tm, spec.part)).transpose()?;
    if clock.as_ref().is_some_and(|c| c.next_day) {
        // 「毎日24時」は、どの日の 0 時かが紛らわしいので受け付けない（0時と書いてもらう）。
        return Err(ScheduleError::InvalidTime);
    }
    let time = clock.map_or_else(|| default_time(spec.part), |c| c.time);
    let tz = now.time_zone();
    // 最初の回: 今日から、規則に合う最初の日（周期は見ない）で、基準時刻より後のもの。
    let mut d = today;
    for _ in 0..62 {
        if matches(rule, d, None) {
            let z = zoned(tz, d, time)?;
            if z.timestamp() > now.timestamp() {
                // 周期の起点は、規則に合った日付 `d`（補正で `z` が翌日にずれても `d`）。
                return Ok(Recurrence {
                    rule,
                    time: Some(time),
                    first: z,
                    anchor: d,
                });
            }
        }
        d = add_days(d, 1)?;
    }
    Err(ScheduleError::OutOfRange)
}
