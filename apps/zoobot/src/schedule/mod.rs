//! 日時の解析（`/remind` などの入力から、日時・繰り返しと本文を取り出す）。
//!
//! 入力は「本文 日時」の形（「にんじんを買う 明日21:00」「MTG 21:00」「牛乳を買う 毎日9時」
//! 「standup every weekday at 9am」）。日本語と英語の自然な書き方の日時を読む。DB・ネットワーク・時計に
//! 触れない純粋な関数で、基準時刻とタイムゾーンは呼び出し側が渡す。対応する書式と、曖昧なときの扱いは
//! `apps/zoobot/docs/schedule.md` にまとめている。
//!
//! 日時は、入力の末尾の連続した部分だけを読む。本文の中の「明日」「毎日」「9時」などは、日時として
//! 読まずに本文に残す（「明日にんじんを買う 明日21:00」の本文は「明日にんじんを買う」）。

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
/// 1 回の日時として受け付ける、今日からの日数の上限（約 10 年）。
pub const MAX_DAYS_AHEAD: u32 = 3660;
/// 間隔の繰り返し（N 分ごと）の最小値。短い間隔で投稿が続かないようにする。
pub const MIN_INTERVAL_MINUTES: u32 = 15;
/// N 日ごと・N 週ごと・N 分ごとの N の上限（日数）。
pub const MAX_INTERVAL_DAYS: u32 = 365;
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
    /// 日時だけで、本文が無い（「明日 9時」）。
    #[error("本文がありません（「本文 日時」の形で書いてください）")]
    EmptyMessage,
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
    let parsed = parse_parts(input, now, tz)?;
    if parsed.message.is_empty() {
        return Err(ScheduleError::EmptyMessage);
    }
    Ok(parsed)
}

/// `parse` の本体。本文が空でもエラーにしない（日時の書式のテストで使う）。
fn parse_parts(input: &str, now: Timestamp, tz: &TimeZone) -> Result<Parsed, ScheduleError> {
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
    // 日時は末尾だけを読む。末尾に日時が無ければ、本文の中の日時の語を拾わずに NotFound。
    let Some(s) = suffix(&t, 0)? else {
        return Err(ScheduleError::NotFound);
    };
    check_range_before(&t, &s, &s.spec)?;
    let schedule = resolve(s.spec, &now)?;
    Ok(Parsed {
        schedule,
        message: clean(t.original(input, 0, s.start)),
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
            // 「毎日 明日から」: 繰り返しに、開始・終了の日付が続く。対応しない指定の終わりまでを並びとする。
            if (spec.has_recur() || toks.iter().any(|x| matches!(x, Tok::Recur(_))))
                && has_date_like(&toks)
                && let Some(r) = range_word(t, e)
            {
                err.get_or_insert(ScheduleError::Unsupported(Unsupported::RepeatRange));
                end = r;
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
    // 対応しない指定が続くなら、その終わりまでを並びとする（末尾の探索で、途中の「17時」だけを読み直さない）。
    if let Some((u, e)) = unsupported_after(t, &spec, &last, end) {
        err.get_or_insert(ScheduleError::Unsupported(u));
        end = e;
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

/// 並びの直後に続く、対応しない書き方と、その終わり。
fn unsupported_after(
    t: &Text,
    spec: &Spec,
    last: &[Tok],
    end: usize,
) -> Option<(Unsupported, usize)> {
    let is_time = |toks: &[Tok]| toks.iter().any(|x| matches!(x, Tok::Time(_)));
    // 「9時と17時」「at 9am and 5pm」（「9時と12時と17時」も、最後の時刻まで）
    if is_time(last) {
        let mut j = end;
        loop {
            let k = t.skip_ws(j);
            let Some(e) = t.lit(k, "と").or_else(|| t.word_any(k, &["and", "&"])) else {
                break;
            };
            match token(t, t.skip_ws(e)) {
                Some((toks, e)) if is_time(&toks) => j = e,
                _ => break,
            }
        }
        if j > end {
            return Some((Unsupported::MultipleTimes, j));
        }
    }
    // 「明日から毎日」「毎週月曜から」
    if has_date_like(last)
        && let Some(e) = range_word(t, end)
    {
        if spec.has_recur() {
            return Some((Unsupported::RepeatRange, e));
        }
        // 「明日から毎日 9時」: 続く繰り返しの並びの終わりまで（途中の「9時」から読み直さない）。
        if let Some(next) = run(t, separator(t, e))
            && next.spec.has_recur()
        {
            return Some((Unsupported::RepeatRange, next.end));
        }
    }
    // 終わりのある繰り返し: 「毎日 全3回」「毎日 来月まで」「every day until friday」「daily for 2 weeks」
    if spec.has_recur()
        && let Some(e) = end_condition(t, separator(t, end))
    {
        return Some((Unsupported::RepeatRange, e));
    }
    None
}

/// 繰り返しの終わりの指定（回数・期限）が `i` から始まるなら、その終わり。
fn end_condition(t: &Text, i: usize) -> Option<usize> {
    // 「全3回」「計5回」「3回」（「3回目」は除く）
    let j = t.lit_any(i, &["全", "計", "合計"]).unwrap_or(i);
    if let Some(n) = t.number(j)
        && let Some(e) = t.lit(n.end, "回")
        && t.lit(e, "目").is_none()
    {
        return Some(e);
    }
    // 「来月まで」「年末まで」（「月末まで」などの日付の語は、並びの中で読む）
    if let Some(e) = t.lit_any(
        i,
        &[
            "来週", "来月", "今週", "今月", "今年", "来年", "年末", "年内",
        ],
    ) && let Some(e) = range_word(t, e)
    {
        return Some(e);
    }
    // 「until friday」「till 12/31」「through friday」
    if let Some(e) = t.word_any(i, &["until", "till", "through"]) {
        return Some(match token(t, t.skip_ws(e)) {
            Some((_, e2)) => e2,
            None => e,
        });
    }
    // 「for 2 weeks」「3 times」
    let j = t.word_any(i, &["for"]).map_or(i, |e| t.skip_ws(e));
    if let Some(n) = t.digits(j)
        && t.is_word_start(j)
    {
        let k = t.skip_ws(n.end);
        if let Some(e) = t.word_any(k, &["times", "time", "x"]) {
            return Some(e);
        }
        if j > i
            && let Some(e) = t.word_any(
                k,
                &[
                    "days", "day", "weeks", "week", "months", "month", "years", "year",
                ],
            )
        {
            return Some(e);
        }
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
/// 探索の下限は設けない（入力は `MAX_INPUT_CHARS` 文字まで）。長い曜日の並び
/// （`every 2 weeks on monday, …, sunday at 9am`）も、最も前の `every` から読む。
/// 曖昧な語・対応しない語を含む並びが末尾に届くときは、その理由を返す（途中の「17時」だけを読み直さない）。
/// 末尾に届かない、対応しない並び（本文の中の「9時と17時」など）は、その終わりまで飛ばす。
fn suffix(t: &Text, from: usize) -> Result<Option<Run>, ScheduleError> {
    let len = t.len();
    let mut start = from;
    while start < len {
        if t.at(start) == Some(' ') || (start > from && !boundary_before(t, start)) {
            start += 1;
            continue;
        }
        let Some(r) = run(t, start) else {
            start += 1;
            continue;
        };
        if trailing(t, r.end) == len {
            return match r.err {
                None => Ok(Some(r)),
                Some(e) => Err(e),
            };
        }
        start = if r.err.is_some() {
            r.end.max(start + 1)
        } else {
            start + 1
        };
    }
    Ok(None)
}

/// 末尾の日時が `i` から始まってよいか（英数字の語・数の途中でなく、小数「1.5」の小数点の後でもない）。
fn boundary_before(t: &Text, i: usize) -> bool {
    let (Some(prev), Some(cur)) = (t.at(i - 1), t.at(i)) else {
        return true;
    };
    if prev.is_ascii_alphanumeric() && cur.is_ascii_alphanumeric() {
        return false;
    }
    let decimal = prev == '.'
        && cur.is_ascii_digit()
        && i >= 2
        && t.at(i - 2).is_some_and(|c| c.is_ascii_digit());
    !decimal
}

/// 本文の前後の空白と区切りを除く。
fn clean(s: &str) -> String {
    let is_sep = |c: char| c.is_whitespace() || matches!(c, '、' | ',' | '，' | '。');
    s.trim_matches(is_sep).to_owned()
}
