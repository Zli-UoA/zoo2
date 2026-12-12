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

use grammar::{RANGE_CONNECTORS, Tok, list_connector, separator, token, trailing, weekday_word};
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
        // 「毎日9時、夕方」「毎日 夕方、9時」: 時刻を決めた後に、区切りを挟んで時刻を決める語が続く（時刻の列挙）。
        // 区切りを挟まない「今夜9時」「夕方 5時」は、時間帯を時刻で詳しくしたもの。
        let listed = found && list_connector(t, t.skip_ws(end)).is_some();
        if listed && spec.fixes_time() && fixes_time(&toks) {
            err.get_or_insert(ScheduleError::Unsupported(Unsupported::MultipleTimes));
            end = time_chain_end(t, item_end(t, i, e));
            break;
        }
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
        if conflict && !found {
            // 1 つの語の中で組み合わせられない（「next mondays」は毎週と特定の週の両方）。
            // 続く並び（「at 9am」）までを指定とみなす（途中から読み直さない）。
            err.get_or_insert(ScheduleError::Conflict);
            found = true;
            end = run(t, separator(t, e)).map_or(e, |r| r.end.max(e));
            break;
        }
        if conflict {
            // 「毎日9時、17時」: 区切りで続く 2 つ目の時刻。続く時刻の終わりまでを並びとする。
            if spec.has_time() && toks.iter().any(|x| matches!(x, Tok::Time(_))) {
                err.get_or_insert(ScheduleError::Unsupported(Unsupported::MultipleTimes));
                end = time_chain_end(t, item_end(t, i, e));
                break;
            }
            // 「毎日 明日から」: 繰り返しに、開始・終了の日付が続く。対応しない指定の終わりまでを並びとする。
            if (spec.has_recur() || toks.iter().any(|x| matches!(x, Tok::Recur(_))))
                && has_date_like(&toks)
                && let Some(r) = range_word(t, e)
            {
                err.get_or_insert(ScheduleError::Unsupported(Unsupported::RepeatRange));
                end = r;
            } else if (spec.has_recur()
                && toks
                    .iter()
                    .any(|x| matches!(x, Tok::Date(_) | Tok::WeekdayCheck(_))))
                || (spec.has_date() && toks.iter().any(|x| matches!(x, Tok::Recur(_))))
                || (spec.has_date_like() && toks.iter().any(|x| matches!(x, Tok::WeekdayCheck(_))))
            {
                // 「毎週月曜(金)」「明日(木)(金)」: 括弧の曜日は直前の指定の一部。後ろの「(金)」だけを読み直さない。
                // 「毎日 月曜 9時」「明日 毎日9時」: 繰り返しと日付が隣り合う。続く並びの終わりまでを並びとする
                // （後ろの「月曜 9時」だけを読み直さない）。
                err.get_or_insert(ScheduleError::Conflict);
                end = run(t, i).map_or(e, |r| r.end.max(e));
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
    t.lit_any(t.skip_ws(i), RANGE_WORDS)
}

/// 開始・終了を表す語（日付の後に付く）。
const RANGE_WORDS: &[&str] = &["から", "まで", "より", "以降"];

/// 並びの直後に続く、対応しない書き方と、その終わり。
fn unsupported_after(
    t: &Text,
    spec: &Spec,
    last: &[Tok],
    end: usize,
) -> Option<(Unsupported, usize)> {
    // 「9時と17時」「9時と夕方」「9時、13時、17時」「at 9am and 5pm」（最後の時刻まで）
    if fixes_time(last) {
        let j = time_chain_end(t, end);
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

/// 時刻を決める語か（時刻「9時」、または単独で時刻を決める時間帯「夕方」「毎晩」「tonight」）。
/// 時刻の列挙（「と」「、」「and」）は、これを 2 つ以上並べたもの。
fn fixes_time(toks: &[Tok]) -> bool {
    toks.iter()
        .any(|x| matches!(x, Tok::Time(_) | Tok::Part(_)))
}

/// 列挙の項目（`i` から始まり、最初の語が `e` で終わる）の終わり。項目は、そこから始まる日時の語の並び
/// （「every evening at 6pm」「夕方6時」）で、組み合わせられない語か、次の区切り「、」「,」の手前で終わる。
/// 長い列挙でも再帰しないよう、`run` を使わずに読む。
fn item_end(t: &Text, i: usize, e: usize) -> usize {
    let start = i;
    let mut spec = Spec::default();
    let mut end = i;
    let mut i = i;
    while let Some((toks, e)) = token(t, i) {
        if end > start && t.lit_any(t.skip_ws(end), &["、", ","]).is_some() {
            break;
        }
        let mut next = spec;
        if toks.iter().any(|x| matches!(next.add(*x), Ok(Err(_)))) {
            break;
        }
        spec = next;
        end = e;
        i = separator(t, e);
    }
    end.max(e)
}

/// 時刻 `end` の後に「と」「、」「,」「and」「, and」で続く時刻の並びの終わり（続かなければ `end`）。
/// 列挙の各項目は、時刻を決める語から始まる日時の並び全体（「every evening at 6pm」「夕方6時」）。
fn time_chain_end(t: &Text, end: usize) -> usize {
    let mut j = end;
    while let Some(e) = list_connector(t, t.skip_ws(j)) {
        let k = t.skip_ws(e);
        match token(t, k) {
            Some((toks, e)) if fixes_time(&toks) => j = item_end(t, k, e),
            _ => break,
        }
    }
    j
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
    // 開始・終了の日時: 「until friday at 5pm」「from tomorrow」「starting monday at 9am」
    if let Some(e) = t.word_any(
        i,
        &[
            "until",
            "till",
            "through",
            "from",
            "starting",
            "starting from",
            "beginning",
            "since",
        ],
    ) {
        // 期限の日時の並びの終わりまで（「until friday at 5pm」の「at 5pm」も）。
        return Some(run(t, t.skip_ws(e)).map_or(e, |r| r.end));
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
    if let Some(w) = RANGE_WORDS.iter().find(|w| ends_with(w))
        && date_ends_at(t, j - w.chars().count())
    {
        return Err(ScheduleError::Unsupported(Unsupported::RepeatRange));
    }
    Ok(())
}

/// `s` の直前が、範囲の区切り（「〜」「-」「から」「to」など）で、その前が日時の並びか
/// （「10時〜11時」「10時から11時」「10am to 11am」）。範囲の終わりだけを日時として読まない。
fn range_before(t: &Text, s: usize) -> bool {
    let mut j = s;
    while j > 0 && t.at(j - 1) == Some(' ') {
        j -= 1;
    }
    // 範囲の区切りは後ろから照合する。英字の語は直前が英単語の境界のときだけ（「goto」の「to」は違う）。
    let Some((m, symbol)) = RANGE_CONNECTORS.iter().find_map(|c| {
        let n = c.chars().count();
        let k = j.checked_sub(n)?;
        let ascii_word = c.chars().all(|x| x.is_ascii_alphabetic());
        (t.lit(k, c) == Some(j) && (!ascii_word || t.is_word_start(k)))
            .then_some((k, matches!(*c, "~" | "-")))
    }) else {
        return false;
    };
    let mut m = m;
    while m > 0 && t.at(m - 1) == Some(' ') {
        m -= 1;
    }
    // 数だけの始まり（「10〜11時」の「10」）。単独の数で（「B2」「v1.2」の末尾でない）、
    // 区切りが記号（`〜` `-`）なら終わりによらず、「から」などの語なら終わりが時刻・時間帯のときだけ範囲とみなす
    // （「10〜明日」は範囲、「会議室 2から 明日9時」「会議室B2から 明日9時」は範囲でない）。
    let mut d = m;
    while d > 0 && t.at(d - 1).is_some_and(|c| c.is_ascii_digit()) {
        d -= 1;
    }
    if d < m {
        let standalone = d == 0
            || !t
                .at(d - 1)
                .is_some_and(|c| c.is_ascii_alphanumeric() || c == '.');
        // 終わりが時刻か、単独で時刻を決める時間帯の語（「10〜夕方」）。
        let ends_with_time = token(t, s).is_some_and(|(toks, _)| {
            toks.iter()
                .any(|x| matches!(x, Tok::Time(_) | Tok::Part(_)))
        });
        if standalone && (symbol || ends_with_time) {
            return true;
        }
    }
    (m.saturating_sub(24)..m).any(|k| run(t, k).is_some_and(|r| r.end == m))
}

/// 位置 `m` の直前が、日付の語で終わるか（「来月まで」「明日から」「12/31まで」。「総務まで」は違う）。
fn date_ends_at(t: &Text, m: usize) -> bool {
    let words = [
        "来週", "来月", "今週", "今月", "今年", "来年", "年末", "年内",
    ];
    if words.iter().any(|w| {
        let n = w.chars().count();
        m >= n && t.lit(m - n, w) == Some(m)
    }) {
        return true;
    }
    // 日付の語の並びが、ちょうど `m` で終わる。
    (m.saturating_sub(24)..m)
        .any(|k| run(t, k).is_some_and(|r| r.end == m && r.spec.has_date_like()))
}

/// `from` 以降で、末尾まで日時の語だけが続く最も前の位置から読む。
///
/// 読み始めてよい位置は `start_kind` で決める。探索の下限は設けない（入力は `MAX_INPUT_CHARS` 文字まで）。
/// 曖昧な語・対応しない語を含む並びが末尾に届くときは、その理由を返す（途中の「17時」だけを読み直さない）。
/// 末尾に届かない、対応しない並び（本文の中の「9時と17時」など）は、その終わりまで飛ばす。
fn suffix(t: &Text, from: usize) -> Result<Option<Run>, ScheduleError> {
    let len = t.len();
    let mut start = from;
    while start < len {
        if let Start::Skip(next) = start_kind(t, from, start) {
            start = next;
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

/// 末尾の日時を読み始めてよい位置か。
enum Start {
    /// 読み始めてよい（日時の並びが無ければ、次の文字へ進む）。
    Candidate,
    /// 読み始めない。次はこの位置から探す。
    Skip(usize),
}

/// 末尾の日時を読み始める位置の規則。次の 3 つ以外は候補にする。
///
/// 1. 空白。
/// 2. 語の途中（`inside_word`）: 英数字の語・数の途中、数と数の間の記号の後（「1.5」「14:05:00」「10-11」）、
///    日時の語に付いて別の語を作る漢字の後（「徹夜」「先月末」「毎晩」）。そこから読める日時の並びは
///    本文の語の一部なので、並びの終わりか語の終わり（空白・`、` `,` `。`）の早い方まで飛ばす。
///    語の終わりより後ろの独立した日時（「徹夜 明日9時」）は読み、詰めて書いた日時（「徹夜明日9時」）は読まない。
/// 3. 範囲の終わり（`range_before`）: 「10時〜11時」「10時から午後3時」「10am to 11am」「10〜夕方」の、区切りの後。
///    範囲は対応しないので、終わりの日時の並びを飛ばす（「午後3時」の途中の「3時」からも読まない）。
///    並びが範囲の終わりとして矛盾なく続くなら全体を、後ろの独立した日時とぶつかって止まったなら
///    （「10時〜11時 明日9時」）語の終わりまでを飛ばし、その後ろを改めて読む。
fn start_kind(t: &Text, from: usize, s: usize) -> Start {
    if t.at(s) == Some(' ') {
        return Start::Skip(s + 1);
    }
    if s == from {
        return Start::Candidate;
    }
    if inside_word(t, s) {
        // ここから読める日時の並びを、語の終わり（空白・区切り）までで切って飛ばす。
        let Some(r) = run(t, s) else {
            return Start::Skip(s + 1);
        };
        return Start::Skip(word_end(t, s, r.end));
    }
    if range_before(t, s)
        || modified_weekday(t, s)
        || attached_weekday_check(t, s)
        || period_before(t, s)
    {
        let Some(r) = run(t, s) else {
            return Start::Skip(s + 1);
        };
        // 範囲の終わりとして矛盾なく続く並び（「明日の午後3時」「明日 午後3時」）は、まとめて飛ばす。
        // 並びが後ろの独立した日時とぶつかって止まったなら（「11時 明日9時」）、範囲の終わりは
        // 語の終わり（空白・区切り）までとし、その後ろを改めて読む。
        if r.err.is_none() {
            return Start::Skip(r.end.max(s + 1));
        }
        return Start::Skip(word_end(t, s, r.end));
    }
    Start::Candidate
}

/// 週・月・年だけを指す語（日付としては読まない）。
const PERIOD_WORDS: &[&str] = &[
    "来週",
    "今週",
    "先週",
    "再来週",
    "先々週",
    "来月",
    "今月",
    "先月",
    "再来月",
    "先々月",
    "来年",
    "今年",
    "去年",
    "昨年",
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
    "weekend",
];

/// `s` の直前（空白・「の」「に」を挟んでもよい）が、週・月・年だけを指す語か（「来週 9時」「next week at 9am」
/// 「来月の18日」）。その語は日付として読めなかった（読めれば、その前から読み始めている）ので、後ろの日時だけを
/// 読むと、別の週・月・年の予定になる。
fn period_before(t: &Text, s: usize) -> bool {
    let mut m = s;
    loop {
        while m > 0 && t.at(m - 1) == Some(' ') {
            m -= 1;
        }
        if m > 0 && matches!(t.at(m - 1), Some('の' | 'に')) {
            m -= 1;
        } else {
            break;
        }
    }
    if PERIOD_WORDS.iter().any(|w| {
        let n = w.chars().count();
        m.checked_sub(n)
            .is_some_and(|k| t.lit(k, w) == Some(m) && (!w.is_ascii() || t.is_word_start(k)))
    }) {
        return true;
    }
    // 週・月・年の語に、日付の語が続いて 1 語になったもの（「先週月曜 9時」「再来月の18日 9時」）。
    // 続きが日付として読めない語なら本文の語（「来週MTG 明日09:00」）。
    let mut w0 = m;
    while w0 > 0 && t.at(w0 - 1) != Some(' ') {
        w0 -= 1;
    }
    PERIOD_WORDS.iter().any(|w| {
        let Some(e) = t.lit(w0, w) else {
            return false;
        };
        let k = t.lit_any(e, &["の", "に"]).unwrap_or(e);
        k < m && run(t, k).is_some_and(|r| r.end >= m)
    })
}

/// `s` の括弧の曜日が、暦の単位の語に直接付いているか（「来月(金)」「来週(金)」「1月(金)」）。
/// その語は日付として読めなかった（読めれば、その前から読み始めている）ので、括弧の曜日だけを読み直して
/// 次に来る金曜の予定にしない。
fn attached_weekday_check(t: &Text, s: usize) -> bool {
    s > 0 && t.at(s) == Some('(') && matches!(t.at(s - 1), Some('月' | '週' | '年' | '日'))
}

/// `s` の曜日が、読まない語に修飾されているか（読み始める位置にしない）。
///
/// - 対応しない修飾語の後: 「last monday」「the mondays」「previous monday」「先週 月曜」「先々週の月曜」。
///   後ろの曜日だけを読むと、別の日（次に来る月曜）になる。
/// - 曜日の列挙の途中: 「monday and wednesdays」「月曜と 水曜」。並びの先頭から読めなかった列挙の、
///   後ろの曜日だけを読むと、回数が変わる。
fn modified_weekday(t: &Text, s: usize) -> bool {
    if weekday_word(t, s).is_none() {
        return false;
    }
    let mut m = s;
    while m > 0 && t.at(m - 1) == Some(' ') {
        m -= 1;
    }
    let before = |w: &str| {
        let n = w.chars().count();
        m.checked_sub(n).is_some_and(|k| {
            t.lit(k, w) == Some(m)
                && (!w.chars().all(|c| c.is_ascii_alphabetic()) || t.is_word_start(k))
        })
    };
    const EN: &[&str] = &[
        "last",
        "the",
        "previous",
        "past",
        "this",
        "next",
        "coming",
        "following",
        // 「on」「every」「other」の後は、そこから読み始めた並びが全体を読めなかったもの（「every 月曜」「on 月曜」）。
        "on",
        "every",
        "other",
    ];
    if EN.iter().any(|w| before(w)) {
        return true;
    }
    // 日本語の修飾語は「の」を挟んでもよい。
    let mut m2 = if m > 0 && t.at(m - 1) == Some('の') {
        m - 1
    } else {
        m
    };
    while m2 > 0 && t.at(m2 - 1) == Some(' ') {
        m2 -= 1;
    }
    if ["先週", "先々週", "前週", "今週", "来週", "再来週"]
        .iter()
        .any(|w| {
            m2.checked_sub(w.chars().count())
                .is_some_and(|k| t.lit(k, w) == Some(m2))
        })
    {
        return true;
    }
    // 曜日の列挙の途中（直前が列挙の区切りで、その前が曜日）。
    (m.saturating_sub(16)..m).any(|k| {
        t.is_word_start(k)
            && weekday_word(t, k)
                .is_some_and(|e| list_connector(t, t.skip_ws(e)).is_some_and(|c| t.skip_ws(c) == s))
    })
}

/// `s` から、`limit` か語の終わり（空白・`、` `,` `。`）の早い方まで。
fn word_end(t: &Text, s: usize, limit: usize) -> usize {
    let mut e = s + 1;
    while e < limit && !matches!(t.at(e), Some(' ' | '、' | ',' | '。')) {
        e += 1;
    }
    e
}

/// `i` が語の途中か。
///
/// - 英数字の語・数の途中。
/// - 数と数の間の記号の後（小数「1.5」、秒付きの時刻「14:05:00」、「10-11時」「10〜11時」「2026/12/25/10」）。
/// - 日時ではない語の途中（「深夜」「昨夜」「徹夜」の「夜」、「先月末」の「月末」、「先週月曜」の「月曜」、「毎晩」の「晩」）。
///   直前の文字が、日時の語に付いて別の語を作る漢字のとき。
fn inside_word(t: &Text, i: usize) -> bool {
    !boundary_before(t, i)
}

fn boundary_before(t: &Text, i: usize) -> bool {
    let (Some(prev), Some(cur)) = (t.at(i - 1), t.at(i)) else {
        return true;
    };
    if prev.is_ascii_alphanumeric() && cur.is_ascii_alphanumeric() {
        return false;
    }
    let between_digits = matches!(prev, '.' | ':' | '/' | '-' | '~')
        && cur.is_ascii_digit()
        && i >= 2
        && t.at(i - 2).is_some_and(|c| c.is_ascii_digit());
    if between_digits {
        return false;
    }
    const COMPOUND_PREFIX: &[char] = &[
        '先', '昨', '前', '深', '徹', '早', '翌', '真', '終', '一', '半', '隔', '毎', '今', '来',
        '再', '明', '本', '当', '同', '週', '月', '年', '第',
    ];
    !(COMPOUND_PREFIX.contains(&prev) && !cur.is_ascii())
}

/// 本文の前後の空白と区切りを除く。
fn clean(s: &str) -> String {
    let is_sep = |c: char| c.is_whitespace() || matches!(c, '、' | ',' | '，' | '。');
    s.trim_matches(is_sep).to_owned()
}
