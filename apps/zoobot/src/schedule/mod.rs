//! 日時の解析（`/remind` などの入力から、日時・繰り返しと本文を取り出す）。
//!
//! 日本語と英語の自然な書き方（「明日 9時に」「3時間後」「毎週月曜 10:00」「in 20 minutes」
//! 「every weekday at 9am」など）を読む。DB・ネットワーク・時計に触れない純粋な関数で、
//! 基準時刻とタイムゾーンは呼び出し側が渡す。対応する書式と、曖昧なときの扱いは
//! `apps/zoobot/docs/schedule.md` にまとめている。
//!
//! 日時の語は、入力の先頭か末尾の連続した部分だけを読む（本文の途中の「月曜」などは本文のまま残す）。
//! 先頭と末尾の両方にあるとき（「明日 資料を送る 9時」）は、両方を合わせる。

mod grammar;
mod resolve;
mod rule;
mod text;

#[cfg(test)]
mod tests;

use jiff::civil::{Date, Weekday};
use jiff::tz::TimeZone;
use jiff::{Timestamp, Zoned};

pub use rule::{Recurrence, Rule, WeekdaySet};

use grammar::{Tok, separator, token, trailing};
use resolve::{Spec, resolve};
use text::Text;

/// 入力の長さの上限（文字数）。
pub const MAX_INPUT_CHARS: usize = 4000;
/// 末尾の日時を探す範囲（文字数）。日時の部分がこれより長くなることはない。
const SUFFIX_WINDOW: usize = 80;
/// 1 回の日時として受け付ける、今日からの日数の上限（約 10 年）。
pub const MAX_DAYS_AHEAD: u32 = 3660;
/// 間隔の繰り返し（N 分ごと）の最小値。短い間隔で投稿が続かないようにする。
pub const MIN_INTERVAL_MINUTES: u32 = 15;
/// 既定のタイムゾーン（クライアントの `client_timezone` が無い・読めないとき）。
pub const DEFAULT_TIME_ZONE: &str = "Asia/Tokyo";

/// 解析の結果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parsed {
    pub schedule: Schedule,
    /// 日時の部分を除いた本文（元の表記のまま、前後の空白と助詞を除く）。空のこともある。
    pub message: String,
}

/// 1 回の日時か、繰り返し。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Schedule {
    Once(Zoned),
    Repeat(Recurrence),
}

impl Schedule {
    /// 最初の回。
    pub fn first(&self) -> &Zoned {
        match self {
            Schedule::Once(z) => z,
            Schedule::Repeat(r) => &r.first,
        }
    }

    /// 最初の回から `n` 回分（1 回の日時なら 1 つだけ）。確認の表示に使う。
    pub fn upcoming(&self, n: usize) -> Vec<Zoned> {
        match self {
            Schedule::Once(z) => (n > 0).then(|| z.clone()).into_iter().collect(),
            Schedule::Repeat(r) => r.upcoming(n),
        }
    }
}

/// 解釈が 1 つに決まらない書き方。推測せず、書き直してもらう。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ambiguity {
    /// 「午前12時」「午後12時」（正午か深夜か、人によって読みが分かれる）。
    TwelveOClock,
    /// 「明日の夜1時」「明日の深夜2時」（明日の 1 時か、明日の夜が明けた後の 1 時か）。
    LateNightWithDate,
    /// 英語の「next friday」で、次に来る金曜と来週の金曜が違う日。
    NextWeekday { coming: Date, next_week: Date },
    /// 「N日おき」（N ≥ 2）。「2日おき」を 2 日ごととも 3 日ごととも読めるため。
    DaysOki { n: u32 },
}

/// 対応しない書き方。基準日などで補って別の予定にせず、エラーにする。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unsupported {
    /// 年の繰り返し（「毎年」「every year」）。
    Yearly,
    /// 第 N 曜日（「毎月第2火曜」「every 2nd tuesday」）。
    NthWeekday,
    /// 繰り返しの開始・終了（「来週から毎日」「明日から毎日」「来月まで毎日」）。
    RepeatRange,
    /// 1 つの指定での複数の時刻（「毎日 9時と17時」）。
    MultipleTimes,
}

/// 解析の失敗。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ScheduleError {
    #[error("入力が空です")]
    Empty,
    #[error("入力が長すぎます（{max} 文字まで）")]
    TooLong { max: usize },
    #[error("日時を読み取れませんでした")]
    NotFound,
    #[error("その日時は過ぎています（{at}）")]
    InPast { at: Zoned },
    /// 日付だけ（時刻・時間帯なし）で、その日が今日、既定の時刻（9:00）が過ぎている（10 時に「今日」）。
    /// 時刻を書いてもらう。
    #[error("{date} の既定の時刻（9:00）は過ぎています。時刻を書いてください")]
    NeedsTime { date: Date },
    #[error("存在しない日付です")]
    InvalidDate,
    #[error("存在しない時刻です")]
    InvalidTime,
    #[error("数が 0 です")]
    InvalidAmount,
    #[error("日時が先すぎます")]
    OutOfRange,
    #[error("日時の指定が重なっています")]
    Conflict,
    #[error("曜日が日付と合いません（{actual:?} の日付に {expected:?} が指定されています）")]
    WeekdayMismatch { expected: Weekday, actual: Weekday },
    #[error("間隔が短すぎます（{min_minutes} 分以上）")]
    IntervalTooShort { min_minutes: u32 },
    #[error("解釈が 1 つに決まりません: {0:?}")]
    Ambiguous(Ambiguity),
    #[error("対応していない書き方です: {0:?}")]
    Unsupported(Unsupported),
    #[error("タイムゾーン {name} が見つかりません")]
    UnknownTimeZone { name: String },
}

/// 利用者のタイムゾーンを決める。`client`（IANA 名）が読めればそれを、無い・読めなければ `default` を使う。
/// `default` も読めなければエラー（設定の誤り）。
pub fn resolve_time_zone(client: Option<&str>, default: &str) -> Result<TimeZone, ScheduleError> {
    if let Some(name) = client.map(str::trim).filter(|s| !s.is_empty())
        && let Ok(tz) = TimeZone::get(name)
    {
        return Ok(tz);
    }
    TimeZone::get(default).map_err(|_| ScheduleError::UnknownTimeZone {
        name: default.to_owned(),
    })
}

/// `input` から日時と本文を取り出す。`now` は基準時刻、`tz` は利用者のタイムゾーン。
///
/// 1 回の日時は必ず `now` より後になる。過ぎた日時を明示したとき（「今日 9時」を 10 時に入力など）は
/// `InPast` を返し、勝手に翌日へずらさない（時刻だけのとき・年の無い日付は、次に来る日時を選ぶ）。
pub fn parse(input: &str, now: Timestamp, tz: &TimeZone) -> Result<Parsed, ScheduleError> {
    if input.trim().is_empty() {
        return Err(ScheduleError::Empty);
    }
    if input.chars().count() > MAX_INPUT_CHARS {
        return Err(ScheduleError::TooLong {
            max: MAX_INPUT_CHARS,
        });
    }
    let now = now.to_zoned(tz.clone());
    let t = Text::new(input);

    let prefix = run(&t, t.skip_ws(0));
    if let Some(e) = prefix.as_ref().and_then(|p| p.err.clone()) {
        return Err(e);
    }
    let (spec, message) = match prefix {
        Some(p) => {
            // 「明日の会議」のように、日時の直後が「の」で本文へ続くなら、日時の語も本文に残す。
            let possessive = t.lit(t.skip_ws(p.end), "の").is_some();
            let body_start = trailing(&t, p.end);
            // 先頭に日時があるので、末尾の曖昧な語・対応しない語は本文として扱う（「明日 9時 薬を3日おきに飲む」）。
            let rest = suffix(&t, body_start, false)?;
            let (spec, body_end) = match rest {
                Some(s) => match p.spec.merge(s.spec) {
                    Ok(spec) => {
                        check_range_before(&t, &s, &spec)?;
                        (spec, s.start)
                    }
                    Err(_) => (p.spec, t.len()),
                },
                None => (p.spec, t.len()),
            };
            let message = if possessive {
                t.original(input, 0, body_end)
            } else {
                strip_leading_to(t.original(input, body_start, body_end.max(body_start)))
            };
            (spec, message)
        }
        None => match suffix(&t, 0, true)? {
            Some(s) => {
                check_range_before(&t, &s, &s.spec)?;
                (s.spec, t.original(input, 0, s.start))
            }
            None => return Err(ScheduleError::NotFound),
        },
    };
    let schedule = resolve(spec, &now)?;
    Ok(Parsed {
        schedule,
        message: clean(message),
    })
}

/// 読み取った日時の部分。
struct Run {
    spec: Spec,
    start: usize,
    end: usize,
    /// 並びの中の曖昧な語・対応しない語（最初の 1 つ）。並びは、その語の後も読み続ける。
    err: Option<ScheduleError>,
}

/// `start` から、日時の語が続く限り読む。1 つも無ければ `None`。
fn run(t: &Text, start: usize) -> Option<Run> {
    let mut spec = Spec::default();
    let mut end = start;
    let mut i = start;
    let mut found = false;
    let mut err = None;
    let mut last: Vec<Tok> = Vec::new();
    while let Some((toks, e)) = token(t, i) {
        let mut next = spec;
        let mut conflict = false;
        for tok in &toks {
            match next.add(*tok) {
                Ok(Ok(())) => {}
                Ok(Err(_)) => {
                    conflict = true;
                    break;
                }
                Err(x) => {
                    err.get_or_insert(x);
                }
            }
        }
        if conflict {
            // 「毎日 明日から」: 繰り返しに、開始・終了の日付が続く。
            if (spec.has_recur() || toks.iter().any(|x| matches!(x, Tok::Recur(_))))
                && has_date_like(&toks)
                && range_word(t, e).is_some()
            {
                err.get_or_insert(ScheduleError::Unsupported(Unsupported::RepeatRange));
            }
            break;
        }
        spec = next;
        found = true;
        end = e;
        last = toks;
        i = separator(t, e);
    }
    if !found {
        return None;
    }
    if let Some(u) = unsupported_after(t, &spec, &last, end) {
        err.get_or_insert(ScheduleError::Unsupported(u));
    }
    Some(Run {
        spec,
        start,
        end,
        err,
    })
}

/// 日付・繰り返しの語を含むか（時刻・時間帯だけではない）。
fn has_date_like(toks: &[Tok]) -> bool {
    toks.iter()
        .any(|x| matches!(x, Tok::Date(_) | Tok::Recur(_) | Tok::WeekdayCheck(_)))
}

/// `i` の後（空白を飛ばして）に「から」「まで」が続くなら、その終わり。
fn range_word(t: &Text, i: usize) -> Option<usize> {
    t.lit_any(t.skip_ws(i), &["から", "まで"])
}

/// 並びの直後に続く、対応しない書き方。
fn unsupported_after(t: &Text, spec: &Spec, last: &[Tok], end: usize) -> Option<Unsupported> {
    let k = t.skip_ws(end);
    // 「9時と17時」「at 9am and 5pm」
    if last.iter().any(|x| matches!(x, Tok::Time(_)))
        && let Some(e) = t.lit(k, "と").or_else(|| t.word_any(k, &["and", "&"]))
        && token(t, t.skip_ws(e))
            .is_some_and(|(toks, _)| toks.iter().any(|x| matches!(x, Tok::Time(_))))
    {
        return Some(Unsupported::MultipleTimes);
    }
    // 「明日から毎日」「毎週月曜から」
    if has_date_like(last)
        && let Some(e) = range_word(t, end)
        && (spec.has_recur()
            || token(t, separator(t, e))
                .is_some_and(|(toks, _)| toks.iter().any(|x| matches!(x, Tok::Recur(_)))))
    {
        return Some(Unsupported::RepeatRange);
    }
    None
}

/// 末尾の繰り返しの直前に「から」「まで」があれば（「来週から毎日」「来月まで毎日」）、対応しない。
fn check_range_before(t: &Text, s: &Run, spec: &Spec) -> Result<(), ScheduleError> {
    if !spec.has_recur() {
        return Ok(());
    }
    let mut j = s.start;
    while j > 0 && matches!(t.at(j - 1), Some(' ' | '、' | ',')) {
        j -= 1;
    }
    let ends_with = |w: &str| {
        let n = w.chars().count();
        j >= n && t.lit(j - n, w) == Some(j)
    };
    if ends_with("から") || ends_with("まで") {
        return Err(ScheduleError::Unsupported(Unsupported::RepeatRange));
    }
    Ok(())
}

/// `from` 以降で、末尾まで日時の語だけが続く最も前の位置から読む。
///
/// 曖昧な語・対応しない語を含む並びは、`report` のとき（先頭に日時が無いとき）だけ、その理由を返す。
/// それ以外は本文の一部とみなし、より後ろから始まる並びを探す。
fn suffix(t: &Text, from: usize, report: bool) -> Result<Option<Run>, ScheduleError> {
    let len = t.len();
    let lo = from.max(len.saturating_sub(SUFFIX_WINDOW));
    for start in lo..len {
        if t.at(start) == Some(' ') || (start > from && !boundary_before(t, start)) {
            continue;
        }
        let Some(r) = run(t, start) else { continue };
        if trailing(t, r.end) != len {
            continue;
        }
        match r.err {
            None => return Ok(Some(r)),
            Some(e) if report => return Err(e),
            Some(_) => {}
        }
    }
    Ok(None)
}

/// 末尾の日時が `i` から始まってよいか（英数字の語・数の途中でない）。
fn boundary_before(t: &Text, i: usize) -> bool {
    let (Some(prev), Some(cur)) = (t.at(i - 1), t.at(i)) else {
        return true;
    };
    !(prev.is_ascii_alphanumeric() && cur.is_ascii_alphanumeric())
}

/// 英語の「in 20 minutes to call mom」の「to」を除く。
fn strip_leading_to(s: &str) -> &str {
    let trimmed = s.trim_start();
    match trimmed.get(..3) {
        Some(p) if p.eq_ignore_ascii_case("to ") => &trimmed[3..],
        _ => s,
    }
}

/// 本文の前後の空白と区切りを除く。
fn clean(s: &str) -> String {
    let is_sep = |c: char| c.is_whitespace() || matches!(c, '、' | ',' | '，' | '。');
    s.trim_matches(is_sep).to_owned()
}
