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

use grammar::{separator, token, trailing};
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

    let prefix = run(&t, t.skip_ws(0))?;
    let (spec, message) = match prefix {
        Some(p) => {
            // 「明日の会議」のように、日時の直後が「の」で本文へ続くなら、日時の語も本文に残す。
            let possessive = t.lit(t.skip_ws(p.end), "の").is_some();
            let body_start = trailing(&t, p.end);
            let rest = suffix(&t, body_start)?;
            let (spec, body_end) = match rest {
                Some(s) => match p.spec.merge(s.spec) {
                    Ok(spec) => (spec, s.start),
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
        None => match suffix(&t, 0)? {
            Some(s) => (s.spec, t.original(input, 0, s.start)),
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
}

/// `start` から、日時の語が続く限り読む。1 つも無ければ `None`。
fn run(t: &Text, start: usize) -> Result<Option<Run>, ScheduleError> {
    let mut spec = Spec::default();
    let mut end = start;
    let mut i = start;
    let mut found = false;
    while let Some((toks, e)) = token(t, i) {
        let mut next = spec;
        let mut conflict = false;
        for tok in toks {
            if next.add(tok)?.is_err() {
                conflict = true;
                break;
            }
        }
        if conflict {
            break;
        }
        spec = next;
        found = true;
        end = e;
        i = separator(t, e);
    }
    Ok(found.then_some(Run { spec, start, end }))
}

/// `from` 以降で、末尾まで日時の語だけが続く最も前の位置から読む。
fn suffix(t: &Text, from: usize) -> Result<Option<Run>, ScheduleError> {
    let len = t.len();
    let lo = from.max(len.saturating_sub(SUFFIX_WINDOW));
    // 曖昧な語（「2日おき」など）があり、ほかに日時が無ければ、NotFound ではなくその理由を返す。
    let mut first_err = None;
    for start in lo..len {
        if t.at(start) == Some(' ') || (start > from && !boundary_before(t, start)) {
            continue;
        }
        match run(t, start) {
            Ok(Some(r)) if trailing(t, r.end) == len => return Ok(Some(r)),
            Ok(_) => {}
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    first_err.map_or(Ok(None), Err)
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
