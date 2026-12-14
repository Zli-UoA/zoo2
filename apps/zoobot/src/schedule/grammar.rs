//! 日時の語（トークン）の読み取り。
//!
//! ここでは書式だけを見て、値の範囲（25 時、13 月など）や基準時刻との比較は `resolve` で行う。
//! 書式に合っても値が範囲外なら、本文に回さずエラーにするため。

use jiff::civil::Weekday;

use super::rule::WeekdaySet;
use super::text::{Num, Text};
use super::{Ambiguity, Unsupported};

/// 時間帯。時刻に付いて午前・午後を決めるか、単独で既定の時刻を決める。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DayPart {
    /// 午前
    Am,
    /// 午後
    Pm,
    /// 朝・今朝・morning（単独なら 9:00）
    Morning,
    /// 昼（単独なら 12:00）
    Noon,
    /// 夕方・evening（単独なら 17:00）
    Evening,
    /// 夜・晩・今夜・tonight（単独なら 20:00）
    Night,
    /// 深夜
    LateNight,
}

/// 英語の am・pm。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EnMeridiem {
    Am,
    Pm,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct TimeTok {
    pub hour: u32,
    pub minute: u32,
    pub part: Option<DayPart>,
    pub en: Option<EnMeridiem>,
}

/// 週の指定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WeekRef {
    /// 曜日だけ: 今日を含めて、次に来るその曜日。
    Nearest,
    /// 今週（月曜始まり）
    This,
    /// 来週
    Next,
    /// 再来週
    AfterNext,
    /// 英語の `next <曜日>`: 来週と、次に来るその曜日が違う日なら曖昧。
    NextEn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DateTok {
    /// 今日から n 日後（今日・明日・明後日・N日後・N週間後）。
    Days(u32),
    /// 今夜・tonight。深夜の時刻（0〜4 時）は翌日として扱う。
    Tonight,
    /// 今日から n か月後（無い日は月末に丸める）。
    Months(u32),
    /// 年月日（年は省略可）。
    Absolute {
        year: Option<u32>,
        month: u32,
        day: u32,
    },
    /// 日だけ（`months_ahead`: なし=次に来るその日、0=今月、1=来月）。
    DayOfMonth {
        day: u32,
        months_ahead: Option<u32>,
    },
    /// 月末（0=今月、1=来月）。
    EndOfMonth {
        months_ahead: u32,
    },
    Weekday {
        weekday: Weekday,
        week: WeekRef,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RecurTok {
    Days(u32),
    /// 曜日が空なら、基準日の曜日。
    Weeks {
        every: u32,
        days: WeekdaySet,
    },
    Weekdays,
    /// `None` なら基準日の日（「毎月」「monthly」）。
    MonthDay(Option<u32>),
    MonthLast,
    Interval {
        minutes: u32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Tok {
    Date(DateTok),
    /// 日付の後ろの「(金)」。日付と曜日が合うかを確かめる。
    WeekdayCheck(Weekday),
    Time(TimeTok),
    Part(DayPart),
    /// 今から n 分後。
    Relative {
        minutes: u32,
    },
    Recur(RecurTok),
    /// 書式は日時だが、解釈が 1 つに決まらない（本文には回さない）。
    Ambiguous(Ambiguity),
    /// 対応しない書き方（「毎年」「第2火曜」）。別の予定として読まないよう、エラーにする。
    Unsupported(Unsupported),
}

/// 位置 `i` から読める語の列（1 つの語が 2 つの意味を持つことがある: 今夜 = 今日 + 夜）と、その終わり。
pub(super) type Match = (Vec<Tok>, usize);

pub(super) fn token(t: &Text, i: usize) -> Option<Match> {
    let candidates = [
        ja_words(t, i),
        ja_recur(t, i),
        ja_weekday(t, i),
        ja_month_words(t, i),
        ja_numeric(t, i),
        ja_time_with_part(t, i),
        ja_part(t, i),
        slash_date(t, i),
        en_tokens(t, i),
    ];
    // 最も長いものを選ぶ。同じ長さなら先に書いたもの。
    let mut best: Option<Match> = None;
    for m in candidates.into_iter().flatten() {
        if best.as_ref().is_none_or(|b| m.1 > b.1) {
            best = Some(m);
        }
    }
    best
}

/// 語と語の間に置ける区切り（空白・の・に・読点）を飛ばした位置。
pub(super) fn separator(t: &Text, i: usize) -> usize {
    let mut j = t.skip_ws(i);
    loop {
        let k = t.lit_any(j, &["の", "に", "、", ","]).unwrap_or(j);
        if k == j {
            return j;
        }
        j = t.skip_ws(k);
    }
}

// ---------------------------------------------------------------- 区切り・接続の文法
//
// 日時の語の間に置く語は、次の 3 種類に分ける。照合は `connective` で揃える。
// - 並びの区切り（`separator`）: 1 つの日時の語をつなぐ「の」「に」「、」「,」（「明日の9時」「毎週月曜、9時」）。
// - 列挙の区切り（`list_connector`）: 同じ種類の語を並べる「、」「,」「と」「and」「&」と、英語の最後の区切り
//   「, and」「, &」（「9時と17時」「mon, wed and fri」「9am, noon, and 5pm」）。
// - 範囲の区切り（`RANGE_CONNECTORS`）: 「~」「-」「から」「to」「until」「till」「through」（「10〜11時」）。

/// `pats` のうち `i` から続く最も長いものの終わり。英字だけの語（「and」）は前後が英単語の境界のときだけ一致とし、
/// 記号（「&」「,」）と日本語（「と」）は文字のとおりに照合する（「9am&5pm」の「&」も区切り）。
pub(super) fn connective(t: &Text, i: usize, pats: &[&str]) -> Option<usize> {
    pats.iter()
        .filter_map(|p| {
            let e = t.lit(i, p)?;
            let word = p.chars().all(|c| c.is_ascii_alphabetic());
            (!word || (t.is_word_start(i) && t.is_word_end(e))).then_some(e)
        })
        .max()
}

/// 列挙の区切りの記号。
const LIST_MARKS: &[&str] = &["、", ","];
/// 列挙の接続語。
const LIST_WORDS: &[&str] = &["と", "and", "&"];

/// 列挙の区切り（記号、接続語、または記号に接続語が続くもの）が `i` から始まるなら、その終わり。
pub(super) fn list_connector(t: &Text, i: usize) -> Option<usize> {
    let mark = connective(t, i, LIST_MARKS);
    let k = mark.map_or(i, |e| t.skip_ws(e));
    connective(t, k, LIST_WORDS).or(mark)
}

/// 範囲の区切り（`~` は「〜」「～」を正規化したもの）。
pub(super) const RANGE_CONNECTORS: &[&str] = &["~", "-", "から", "to", "until", "till", "through"];

// ---------------------------------------------------------------- 日付として読まない修飾語
//
// 日付として読む語（明日・来週月曜・next friday・12/25 など）は `token` が読む。ここに挙げる語は、それだけでは
// 日付として読まず、後ろの日時を修飾する語。末尾の日時の探索では、これらの語の直後から読み始めない
// （修飾語を本文に残して、後ろの日時だけの別の日の予定にしない）。修飾語を含めて読めるもの（「来週の月曜」
// 「next friday」「monday next week」）は、修飾語の位置から読み始めた並びが使われる。

/// 修飾する対象。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Modifies {
    /// 週・月・年だけを指す語。後ろのどの日時も修飾する（「来週 9時」「next week at 9am」）。
    Period,
    /// 曜日を修飾する語。後ろの曜日だけを修飾する（「last monday」「the mondays」「every 月曜」）。
    Weekday,
}

/// 日付として読まない修飾語の表。語の中の空白は 1 つ以上の空白に一致する（`Text::lit`）。
pub(super) const MODIFIERS: &[(&str, Modifies)] = &[
    ("来週", Modifies::Period),
    ("今週", Modifies::Period),
    ("先週", Modifies::Period),
    ("前週", Modifies::Period),
    ("再来週", Modifies::Period),
    ("先々週", Modifies::Period),
    ("週末", Modifies::Period),
    ("来月", Modifies::Period),
    ("今月", Modifies::Period),
    ("先月", Modifies::Period),
    ("再来月", Modifies::Period),
    ("先々月", Modifies::Period),
    ("来年", Modifies::Period),
    ("今年", Modifies::Period),
    ("去年", Modifies::Period),
    ("昨年", Modifies::Period),
    ("再来年", Modifies::Period),
    ("年末", Modifies::Period),
    ("年内", Modifies::Period),
    ("week", Modifies::Period),
    ("weekend", Modifies::Period),
    ("month", Modifies::Period),
    ("year", Modifies::Period),
    ("last", Modifies::Weekday),
    ("the", Modifies::Weekday),
    ("previous", Modifies::Weekday),
    ("past", Modifies::Weekday),
    ("this", Modifies::Weekday),
    ("next", Modifies::Weekday),
    ("coming", Modifies::Weekday),
    ("following", Modifies::Weekday),
    // 「on」「every」「other」の後は、そこから読み始めた並びが全体を読めなかったもの（「every 月曜」「on 月曜」）。
    ("on", Modifies::Weekday),
    ("every", Modifies::Weekday),
    ("each", Modifies::Weekday),
    ("other", Modifies::Weekday),
];

/// 位置 `end` で終わる修飾語（`kind` のもの）の始まり。
pub(super) fn modifier_before(t: &Text, end: usize, kind: Modifies) -> Option<usize> {
    MODIFIERS
        .iter()
        .filter(|(_, k)| *k == kind)
        .find_map(|(w, _)| t.lit_back(end, w))
}

/// 位置 `i` から始まる修飾語（`kind` のもの）の終わり。
pub(super) fn modifier_at(t: &Text, i: usize, kind: Modifies) -> Option<usize> {
    MODIFIERS
        .iter()
        .filter(|(_, k)| *k == kind)
        .filter_map(|(w, _)| t.lit(i, w))
        .max()
}

/// 日時の後ろに付く助詞など（本文の始まりから除く）。
///
/// 「に」「には」「は」は、日時に直接付くときだけ除く（「明日は休み」→「休み」）。空白の後なら本文の語の始まり
/// とみなして残す（「明日 にんじんを買う」「明日 はさみを買う」）。
pub(super) fn trailing(t: &Text, i: usize) -> usize {
    let j = t.lit_any(i, &["には", "に", "は"]).unwrap_or(i);
    let j = t.skip_ws(j);
    let j = t.lit_any(j, &["、", ",", ":", "。"]).unwrap_or(j);
    t.skip_ws(j)
}

fn one(tok: Tok, end: usize) -> Option<Match> {
    Some((vec![tok], end))
}

// ---------------------------------------------------------------- 日本語

fn ja_words(t: &Text, i: usize) -> Option<Match> {
    let table: &[(&str, &[Tok])] = &[
        ("今日", &[Tok::Date(DateTok::Days(0))]),
        ("きょう", &[Tok::Date(DateTok::Days(0))]),
        ("本日", &[Tok::Date(DateTok::Days(0))]),
        ("明日", &[Tok::Date(DateTok::Days(1))]),
        ("あした", &[Tok::Date(DateTok::Days(1))]),
        ("あす", &[Tok::Date(DateTok::Days(1))]),
        ("明後日", &[Tok::Date(DateTok::Days(2))]),
        ("あさって", &[Tok::Date(DateTok::Days(2))]),
        ("明々後日", &[Tok::Date(DateTok::Days(3))]),
        ("明明後日", &[Tok::Date(DateTok::Days(3))]),
        ("しあさって", &[Tok::Date(DateTok::Days(3))]),
        (
            "今夜",
            &[Tok::Date(DateTok::Tonight), Tok::Part(DayPart::Night)],
        ),
        (
            "今晩",
            &[Tok::Date(DateTok::Tonight), Tok::Part(DayPart::Night)],
        ),
        (
            "今朝",
            &[Tok::Date(DateTok::Days(0)), Tok::Part(DayPart::Morning)],
        ),
        (
            "正午",
            // 明示的な正午（午後 12 時）。時間帯と矛盾すればエラー（「今夜 正午」）。
            &[Tok::Time(TimeTok {
                hour: 12,
                minute: 0,
                part: None,
                en: Some(EnMeridiem::Pm),
            })],
        ),
        (
            "月末",
            &[Tok::Date(DateTok::EndOfMonth { months_ahead: 0 })],
        ),
        (
            "今月末",
            &[Tok::Date(DateTok::EndOfMonth { months_ahead: 0 })],
        ),
        (
            "来月末",
            &[Tok::Date(DateTok::EndOfMonth { months_ahead: 1 })],
        ),
    ];
    let mut best: Option<Match> = None;
    for (pat, toks) in table {
        if let Some(end) = t.lit(i, pat)
            && best.as_ref().is_none_or(|b| end > b.1)
        {
            // 時間帯の語（今夜・今朝）の直後に時刻が続くなら、時刻の方で時間帯を読む。
            let mut toks = toks.to_vec();
            if let [.., Tok::Part(part)] = toks[..]
                && let Some((time, tend)) = ja_clock(t, t.skip_ws(end))
            {
                toks.pop();
                toks.push(Tok::Time(TimeTok {
                    part: Some(part),
                    ..time
                }));
                best = Some((toks, tend));
                continue;
            }
            best = Some((toks, end));
        }
    }
    best
}

/// 時刻の前に付ける時間帯の語。
const PART_PREFIXES: &[(&str, DayPart)] = &[
    ("午前", DayPart::Am),
    ("午後", DayPart::Pm),
    ("朝", DayPart::Morning),
    ("昼", DayPart::Noon),
    ("夕方", DayPart::Evening),
    ("夜", DayPart::Night),
    ("晩", DayPart::Night),
    ("深夜", DayPart::LateNight),
    ("am", DayPart::Am),
    ("pm", DayPart::Pm),
];

/// 「午後3時」「朝 7:30」のような、時間帯の付いた時刻。
fn ja_time_with_part(t: &Text, i: usize) -> Option<Match> {
    let mut best: Option<Match> = None;
    for (pat, part) in PART_PREFIXES {
        let Some(end) = t.lit(i, pat) else { continue };
        if pat.is_ascii() && !t.is_word_start(i) {
            continue;
        }
        let Some((time, tend)) = ja_clock(t, t.skip_ws(end)) else {
            continue;
        };
        if best.as_ref().is_none_or(|b| tend > b.1) {
            best = one(
                Tok::Time(TimeTok {
                    part: Some(*part),
                    ..time
                }),
                tend,
            );
        }
    }
    best
}

/// 単独の時間帯（明日の朝、夜など）。直後が語の続き（「夜ご飯」「昼食」）なら読まない。
fn ja_part(t: &Text, i: usize) -> Option<Match> {
    let table = [
        ("朝", DayPart::Morning),
        ("昼", DayPart::Noon),
        ("夕方", DayPart::Evening),
        ("夜", DayPart::Night),
        ("晩", DayPart::Night),
    ];
    let mut best: Option<Match> = None;
    for (pat, part) in table {
        if let Some(end) = t.lit(i, pat)
            && ja_boundary(t, end)
            && best.as_ref().is_none_or(|b| end > b.1)
        {
            best = one(Tok::Part(part), end);
        }
    }
    best
}

/// 漢字・ひらがなの語の後で、次の文字が語の続きでないか（区切り・助詞・終わり）。
fn ja_boundary(t: &Text, i: usize) -> bool {
    match t.at(i) {
        None => true,
        Some(c) => {
            c == ' '
                || c.is_ascii_punctuation()
                || c.is_ascii_digit()
                || matches!(
                    c,
                    'に' | 'の' | 'は' | 'ま' | 'か' | 'と' | '、' | '。' | '(' | ')'
                )
        }
    }
}

/// 「H時[M分|半]」「H:MM」。
fn ja_clock(t: &Text, i: usize) -> Option<(TimeTok, usize)> {
    let n = t.number(i)?;
    if let Some(end) = t.lit(n.end, "時") {
        if t.lit(end, "間").is_some() {
            return None;
        }
        let time = |minute, end| {
            (
                TimeTok {
                    hour: n.value,
                    minute,
                    part: None,
                    en: None,
                },
                end,
            )
        };
        if let Some(e) = t.lit(end, "半") {
            return kanji_ok(t, n, e).then(|| time(30, e));
        }
        if let Some(m) = t.number(t.skip_ws(end))
            && let Some(e) = t.lit(m.end, "分")
            && t.lit(e, "後").is_none()
            && t.lit_any(e, &["ごと", "毎", "おき"]).is_none()
        {
            return kanji_ok(t, m, e).then(|| time(m.value, e));
        }
        return kanji_ok(t, n, end).then(|| time(0, end));
    }
    colon_clock(t, n)
}

/// 「H:MM」（算用数字だけ）。
fn colon_clock(t: &Text, n: Num) -> Option<(TimeTok, usize)> {
    if n.kanji || n.digits > 2 {
        return None;
    }
    let colon = t.lit(n.end, ":")?;
    let m = t.digits(colon)?;
    if m.digits != 2 {
        return None;
    }
    Some((
        TimeTok {
            hour: n.value,
            minute: m.value,
            part: None,
            en: None,
        },
        m.end,
    ))
}

/// 漢数字の語（「一時」「一日」）は、直後が区切りか時刻のときだけ日時として読む（「一時的」「一日中」を避け、
/// 「十二月二十五日午後三時」は読む）。
fn kanji_ok(t: &Text, n: Num, end: usize) -> bool {
    !n.kanji || ja_boundary(t, end) || time_starts(t, end)
}

/// `i` から時刻が始まりそうか（数と「時」、または時間帯の語）。再帰せずに、始まりだけを見る。
fn time_starts(t: &Text, i: usize) -> bool {
    if let Some(n) = t.number(i) {
        return t.lit_any(n.end, &["時", ":"]).is_some();
    }
    PART_PREFIXES
        .iter()
        .any(|(pat, _)| !pat.is_ascii() && t.lit(i, pat).is_some())
}

/// 数で始まる日本語の語（年月日・N日後・N時間後・H時 など）。
fn ja_numeric(t: &Text, i: usize) -> Option<Match> {
    let n = t.number(i)?;
    if !n.kanji && !t.is_word_start(i) {
        return None;
    }
    let v = n.value;
    // 年月日
    if let Some(e) = t.lit(n.end, "年") {
        let m = t.number(e)?;
        let e = t.lit(m.end, "月")?;
        let d = t.number(e)?;
        let e = t.lit(d.end, "日")?;
        return one(
            Tok::Date(DateTok::Absolute {
                year: Some(v),
                month: m.value,
                day: d.value,
            }),
            e,
        );
    }
    if let Some(e) = t.lit(n.end, "月")
        && let Some(d) = t.number(e)
        && let Some(e) = t.lit(d.end, "日")
        && kanji_ok(t, d, e)
    {
        return one(
            Tok::Date(DateTok::Absolute {
                year: None,
                month: v,
                day: d.value,
            }),
            e,
        );
    }
    // N日後・N日ごと・N日おき・D日
    if let Some(e) = t.lit(n.end, "日") {
        if let Some(e) = t.lit(e, "後") {
            return one(Tok::Date(DateTok::Days(v)), e);
        }
        if let Some(e) = t.lit_any(e, &["ごと", "毎"]) {
            return one(Tok::Recur(RecurTok::Days(v)), e);
        }
        if let Some(e) = t.lit_any(e, &["おき", "置き"]) {
            // 「1日おき」は隔日（2 日ごと）。2 以上は「N日ごと」と取り違えやすいので曖昧とする。
            let tok = if v == 1 {
                Tok::Recur(RecurTok::Days(2))
            } else {
                Tok::Ambiguous(Ambiguity::DaysOki { n: v })
            };
            return one(tok, e);
        }
        if !n.kanji && day_of_month_end(t, e) {
            return one(
                Tok::Date(DateTok::DayOfMonth {
                    day: v,
                    months_ahead: None,
                }),
                e,
            );
        }
        return None;
    }
    // N週間後・N週間ごと
    if let Some(e) = t.lit_any(n.end, &["週間", "週"]) {
        if let Some(e) = t.lit(e, "後") {
            return one(Tok::Date(DateTok::Days(v.checked_mul(7)?)), e);
        }
        if let Some(e) = t.lit_any(e, &["ごと", "毎", "おき"]) {
            // 「2週間ごとの月曜」「2週間おきに月・木」
            let j = t.skip_ws(t.lit_any(t.skip_ws(e), &["の", "に"]).unwrap_or(e));
            let (days, e) = ja_weekday_list(t, j).unwrap_or((WeekdaySet::EMPTY, e));
            return one(Tok::Recur(RecurTok::Weeks { every: v, days }), e);
        }
        return None;
    }
    // Nか月後
    if let Some(e) = t.lit_any(
        n.end,
        &["か月", "ヶ月", "ケ月", "カ月", "ヵ月", "箇月", "ヵ月"],
    ) && let Some(e) = t.lit(e, "後")
    {
        return one(Tok::Date(DateTok::Months(v)), e);
    }
    // N時間後・N時間M分後・N時間半後・N時間ごと
    if let Some(e) = t.lit(n.end, "時間") {
        if let Some(e) = t.lit(e, "後") {
            return one(
                Tok::Relative {
                    minutes: v.checked_mul(60)?,
                },
                e,
            );
        }
        if let Some(e) = t.lit(e, "半")
            && let Some(e) = t.lit(e, "後")
        {
            return one(
                Tok::Relative {
                    minutes: v.checked_mul(60)?.checked_add(30)?,
                },
                e,
            );
        }
        if let Some(m) = t.number(t.skip_ws(e))
            && let Some(e) = t.lit(m.end, "分")
            && let Some(e) = t.lit(e, "後")
        {
            return one(
                Tok::Relative {
                    minutes: v.checked_mul(60)?.checked_add(m.value)?,
                },
                e,
            );
        }
        if let Some(e) = t.lit_any(e, &["ごと", "毎", "おき"]) {
            return one(
                Tok::Recur(RecurTok::Interval {
                    minutes: v.checked_mul(60)?,
                }),
                e,
            );
        }
        return None;
    }
    // N分後・N分ごと
    if let Some(e) = t.lit(n.end, "分") {
        if let Some(e) = t.lit(e, "後") {
            return one(Tok::Relative { minutes: v }, e);
        }
        if let Some(e) = t.lit_any(e, &["ごと", "毎", "おき"]) {
            return one(Tok::Recur(RecurTok::Interval { minutes: v }), e);
        }
        return None;
    }
    // H時・H:MM
    let (time, end) = ja_clock(t, i)?;
    one(Tok::Time(time), end)
}

/// 算用数字の「N日」の後が、日付として読める続きか。「3日間」「1日中」「2日目」「1日1回」は日付ではない。
fn day_of_month_end(t: &Text, e: usize) -> bool {
    match t.at(e) {
        Some('間' | '中' | '目' | '前' | '以' | '分' | '程' | '当' | '連') => false,
        // 数が続くなら、時刻（「25日10時」）のときだけ。
        Some(c) if c.is_ascii_digit() => ja_clock(t, e).is_some(),
        _ => true,
    }
}

/// 「第2火曜」「第1日曜日」（第 N 曜日。対応しない）。
fn ja_nth_weekday(t: &Text, i: usize) -> Option<usize> {
    let e = t.lit(i, "第")?;
    let n = t.number(e)?;
    if let Some((_, e)) = ja_weekday_full(t, n.end) {
        return Some(e);
    }
    let _ = ja_weekday_char(t.at(n.end)?)?;
    ja_boundary(t, n.end + 1).then_some(n.end + 1)
}

/// 「12/25」「2026/12/25」「2026-12-25」。
fn slash_date(t: &Text, i: usize) -> Option<Match> {
    if !t.is_word_start(i) {
        return None;
    }
    let a = t.digits(i)?;
    if a.digits == 4 {
        let sep = if t.lit(a.end, "/").is_some() {
            "/"
        } else {
            "-"
        };
        let e = t.lit(a.end, sep)?;
        let m = t.digits(e)?;
        let e = t.lit(m.end, sep)?;
        let d = t.digits(e)?;
        if m.digits > 2 || d.digits > 2 || !t.is_word_end(d.end) {
            return None;
        }
        return one(
            Tok::Date(DateTok::Absolute {
                year: Some(a.value),
                month: m.value,
                day: d.value,
            }),
            d.end,
        );
    }
    if a.digits > 2 {
        return None;
    }
    let e = t.lit(a.end, "/")?;
    let d = t.digits(e)?;
    if d.digits > 2 || t.lit(d.end, "/").is_some() || !t.is_word_end(d.end) {
        return None;
    }
    one(
        Tok::Date(DateTok::Absolute {
            year: None,
            month: a.value,
            day: d.value,
        }),
        d.end,
    )
}

const JA_WEEKDAYS: &[(char, Weekday)] = &[
    ('月', Weekday::Monday),
    ('火', Weekday::Tuesday),
    ('水', Weekday::Wednesday),
    ('木', Weekday::Thursday),
    ('金', Weekday::Friday),
    ('土', Weekday::Saturday),
    ('日', Weekday::Sunday),
];

fn ja_weekday_char(c: char) -> Option<Weekday> {
    JA_WEEKDAYS.iter().find(|(k, _)| *k == c).map(|(_, w)| *w)
}

/// 「X曜日」「X曜」。
fn ja_weekday_full(t: &Text, i: usize) -> Option<(Weekday, usize)> {
    let wd = ja_weekday_char(t.at(i)?)?;
    let e = t.lit_any(i + 1, &["曜日", "曜"])?;
    Some((wd, e))
}

/// 曜日の並び: 「月曜」「月・水・金曜」「月曜と木曜」「月、水」「土日」「月水金」。
/// 1 文字の曜日は、並びの中だけで許す。
///
/// 並びの最後が 1 文字の曜日で、その直後が語の続きなら（「金曜、日報」の「日」）、その曜日は本文の始まりとみなし、
/// 直前の曜日までを並びとする。
fn ja_weekday_list(t: &Text, i: usize) -> Option<(WeekdaySet, usize)> {
    let mut set = WeekdaySet::EMPTY;
    let mut j = i;
    let mut count = 0;
    // 並びとして終われる位置のうち、最も後ろのもの。
    let mut best = None;
    loop {
        let (wd, e, bare) = match ja_weekday_full(t, j) {
            Some((wd, e)) => (wd, e, false),
            None => match t.at(j).and_then(ja_weekday_char) {
                Some(wd) => (wd, j + 1, true),
                None => break,
            },
        };
        set = set.with(wd);
        count += 1;
        j = e;
        // 1 文字だけの曜日（「毎週水やり」の「水」）は、並びとして終われない。
        // 1 文字の曜日で終わるなら、直後が語の続きでないこと。
        if !bare || (count > 1 && ja_boundary(t, j)) {
            best = Some((set, j));
        }
        // 次の曜日が続くか（区切りを挟むか、1 文字の曜日が続けて並ぶ「土日」）。
        // 列挙の区切りに、曜日の並びだけの「・」「/」を加えたもの。
        // 区切りの前後の空白は飛ばす（「月曜 と 水曜」）。
        let k = t.skip_ws(j);
        let next = match connective(t, k, &["・", "/"]).or_else(|| list_connector(t, k)) {
            Some(sep) => t.skip_ws(sep),
            None if bare => j,
            None => break,
        };
        if t.at(next).and_then(ja_weekday_char).is_none() {
            break;
        }
        j = next;
    }
    best
}

/// 「月曜」「今週の金曜」「来週の月曜日」「(金)」。
fn ja_weekday(t: &Text, i: usize) -> Option<Match> {
    // 括弧の曜日（日付の後ろ）
    if let Some(e) = t.lit(i, "(")
        && let Some(wd) = t.at(e).and_then(ja_weekday_char)
    {
        let e = t.lit_any(e + 1, &["曜日)", "曜)", ")"])?;
        return one(Tok::WeekdayCheck(wd), e);
    }
    let (week, j) = match t.lit_any(i, &["今週", "来週", "再来週"]) {
        Some(e) => {
            let week = match e - i {
                3 => WeekRef::AfterNext,
                _ if t.lit(i, "今週").is_some() => WeekRef::This,
                _ => WeekRef::Next,
            };
            (week, t.skip_ws(t.lit(t.skip_ws(e), "の").unwrap_or(e)))
        }
        None => (WeekRef::Nearest, i),
    };
    let (wd, e) = ja_weekday_full(t, j)?;
    one(Tok::Date(DateTok::Weekday { weekday: wd, week }), e)
}

/// 「来月15日」「今月末」など、月の語で始まるもの。
fn ja_month_words(t: &Text, i: usize) -> Option<Match> {
    let (ahead, e) = match t.lit(i, "今月") {
        Some(e) => (0, e),
        None => (1, t.lit(i, "来月")?),
    };
    let j = t.skip_ws(t.lit(e, "の").unwrap_or(e));
    let d = t.number(j)?;
    let e = t.lit(d.end, "日")?;
    if t.lit(e, "後").is_some() {
        return None;
    }
    one(
        Tok::Date(DateTok::DayOfMonth {
            day: d.value,
            months_ahead: Some(ahead),
        }),
        e,
    )
}

/// 繰り返し: 毎日・毎朝・毎晩・毎週X曜・隔週X曜・平日・毎月N日・毎月末・隔日・毎時。
fn ja_recur(t: &Text, i: usize) -> Option<Match> {
    let simple: &[(&str, &[Tok])] = &[
        ("毎日", &[Tok::Recur(RecurTok::Days(1))]),
        ("隔日", &[Tok::Recur(RecurTok::Days(2))]),
        (
            "毎朝",
            &[Tok::Recur(RecurTok::Days(1)), Tok::Part(DayPart::Morning)],
        ),
        (
            "毎晩",
            &[Tok::Recur(RecurTok::Days(1)), Tok::Part(DayPart::Night)],
        ),
        (
            "毎夜",
            &[Tok::Recur(RecurTok::Days(1)), Tok::Part(DayPart::Night)],
        ),
        (
            "毎夕",
            &[Tok::Recur(RecurTok::Days(1)), Tok::Part(DayPart::Evening)],
        ),
        ("平日", &[Tok::Recur(RecurTok::Weekdays)]),
        ("毎平日", &[Tok::Recur(RecurTok::Weekdays)]),
        ("平日毎日", &[Tok::Recur(RecurTok::Weekdays)]),
        ("毎時", &[Tok::Recur(RecurTok::Interval { minutes: 60 })]),
        ("毎月末日", &[Tok::Recur(RecurTok::MonthLast)]),
        ("毎月末", &[Tok::Recur(RecurTok::MonthLast)]),
        ("毎月月末", &[Tok::Recur(RecurTok::MonthLast)]),
    ];
    let mut best: Option<Match> = None;
    let mut consider = |m: Match| {
        if best.as_ref().is_none_or(|b| m.1 > b.1) {
            best = Some(m);
        }
    };
    for (pat, toks) in simple {
        if let Some(end) = t.lit(i, pat) {
            // 「毎朝7時」は、時刻の方で時間帯を読む。
            let mut toks = toks.to_vec();
            if let [.., Tok::Part(part)] = toks[..]
                && let Some((time, tend)) = ja_clock(t, t.skip_ws(end))
            {
                toks.pop();
                toks.push(Tok::Time(TimeTok {
                    part: Some(part),
                    ..time
                }));
                consider((toks, tend));
            } else {
                consider((toks, end));
            }
        }
    }
    // 毎年・第N曜日（対応しない）
    if let Some(end) = t.lit(i, "毎年") {
        consider((vec![Tok::Unsupported(Unsupported::Yearly)], end));
    }
    if let Some(end) = ja_nth_weekday(t, i) {
        consider((vec![Tok::Unsupported(Unsupported::NthWeekday)], end));
    }
    // 毎月曜・毎日曜日（「毎」+「X曜」「X曜日」。毎週と同じ）。最長一致で「毎月」「毎日」より優先する。
    if let Some(j) = t.lit(i, "毎")
        && ja_weekday_full(t, j).is_some()
        && let Some((days, end)) = ja_weekday_list(t, j)
    {
        consider(one(Tok::Recur(RecurTok::Weeks { every: 1, days }), end)?);
    }
    // 毎週・隔週（曜日は省略可）
    for (pat, every) in [("毎週", 1u32), ("隔週", 2)] {
        if let Some(e) = t.lit(i, pat) {
            let j = t.skip_ws(t.lit(t.skip_ws(e), "の").unwrap_or(e));
            match ja_weekday_list(t, j) {
                Some((days, end)) => {
                    consider(one(Tok::Recur(RecurTok::Weeks { every, days }), end)?)
                }
                None if fills_base_day(t, e) => consider(one(
                    Tok::Recur(RecurTok::Weeks {
                        every,
                        days: WeekdaySet::EMPTY,
                    }),
                    e,
                )?),
                None => {}
            }
        }
    }
    // 毎月N日・毎月（日は省略可）・毎月第N曜日（対応しない）
    if let Some(e) = t.lit(i, "毎月") {
        let j = t.skip_ws(t.lit(t.skip_ws(e), "の").unwrap_or(e));
        if let Some(end) = ja_nth_weekday(t, j) {
            consider((vec![Tok::Unsupported(Unsupported::NthWeekday)], end));
        } else if let Some(d) = t.number(j)
            && let Some(end) = t.lit(d.end, "日")
        {
            consider(one(Tok::Recur(RecurTok::MonthDay(Some(d.value))), end)?);
        } else if fills_base_day(t, e) {
            consider(one(Tok::Recur(RecurTok::MonthDay(None)), e)?);
        }
    }
    best
}

/// 曜日・日を省いた「毎週」「毎月」を基準日で補ってよいか。直後が区切り・時刻・入力の終わりのときだけ
/// （「毎週 水やり」「毎週10時」は補い、「毎週水やり」「毎月第2火曜」は補わない）。
fn fills_base_day(t: &Text, e: usize) -> bool {
    if matches!(t.at(e), None | Some(' ' | '、' | ',' | '。')) {
        return true;
    }
    let j = separator(t, e);
    j == t.len()
        || ja_clock(t, j).is_some()
        || ja_time_with_part(t, j).is_some()
        || ja_part(t, j).is_some()
}

// ---------------------------------------------------------------- 英語

const EN_WEEKDAYS_FULL: &[(&str, Weekday)] = &[
    ("monday", Weekday::Monday),
    ("tuesday", Weekday::Tuesday),
    ("wednesday", Weekday::Wednesday),
    ("thursday", Weekday::Thursday),
    ("friday", Weekday::Friday),
    ("saturday", Weekday::Saturday),
    ("sunday", Weekday::Sunday),
];

const EN_WEEKDAYS_SHORT: &[(&str, Weekday)] = &[
    ("mon", Weekday::Monday),
    ("tue", Weekday::Tuesday),
    ("tues", Weekday::Tuesday),
    ("wed", Weekday::Wednesday),
    ("thu", Weekday::Thursday),
    ("thur", Weekday::Thursday),
    ("thurs", Weekday::Thursday),
    ("fri", Weekday::Friday),
    ("sat", Weekday::Saturday),
    ("sun", Weekday::Sunday),
];

const EN_MONTHS: &[(&str, u32)] = &[
    ("january", 1),
    ("jan", 1),
    ("february", 2),
    ("feb", 2),
    ("march", 3),
    ("mar", 3),
    ("april", 4),
    ("apr", 4),
    ("may", 5),
    ("june", 6),
    ("jun", 6),
    ("july", 7),
    ("jul", 7),
    ("august", 8),
    ("aug", 8),
    ("september", 9),
    ("sep", 9),
    ("sept", 9),
    ("october", 10),
    ("oct", 10),
    ("november", 11),
    ("nov", 11),
    ("december", 12),
    ("dec", 12),
];

/// 英単語の表から、最も長く一致するもの（複数形の `s` も許す）。
fn en_table<T: Copy>(t: &Text, i: usize, table: &[(&str, T)], plural: bool) -> Option<(T, usize)> {
    if !t.is_word_start(i) {
        return None;
    }
    let mut best: Option<(T, usize)> = None;
    for (w, v) in table {
        let Some(e) = t.lit(i, w) else { continue };
        let e = if plural {
            t.lit(e, "s").filter(|&e| t.is_word_end(e)).unwrap_or(e)
        } else {
            e
        };
        if t.is_word_end(e) && best.is_none_or(|b| e > b.1) {
            best = Some((*v, e));
        }
    }
    best
}

/// 英語の曜日。`short` なら略称（mon など）も許す。
fn en_weekday(t: &Text, i: usize, short: bool) -> Option<(Weekday, usize)> {
    let full = en_table(t, i, EN_WEEKDAYS_FULL, true);
    let abbr = if short {
        en_table(t, i, EN_WEEKDAYS_SHORT, false)
    } else {
        None
    };
    match (full, abbr) {
        (Some(a), Some(b)) => Some(if a.1 >= b.1 { a } else { b }),
        (a, b) => a.or(b),
    }
}

/// 複数形の英語の曜日（「mondays」）。複数形は「毎週」の意味で、1 回の日付には使わない。
fn en_weekday_plural(t: &Text, i: usize) -> Option<(Weekday, usize)> {
    EN_WEEKDAYS_FULL.iter().find_map(|(w, v)| {
        let e = t.lit(t.lit(i, w)?, "s")?;
        t.is_word_end(e).then_some((*v, e))
    })
}

/// 毎週の曜日と特定の週の曜日を同時に指す語（「next mondays」「mondays next week」）。2 つの語は組み合わせられず、
/// 並びは `Conflict` になる（毎週・1 回のどちらとも決めない）。
fn weekly_and_date(wd: Weekday, week: WeekRef) -> Vec<Tok> {
    vec![
        Tok::Recur(RecurTok::Weeks {
            every: 1,
            days: WeekdaySet::single(wd),
        }),
        Tok::Date(DateTok::Weekday { weekday: wd, week }),
    ]
}

/// 英語の毎週の曜日（`j` から `end` までの並び）。特定の週（「next week」「this week」）が続くなら
/// （「every monday next week」「mondays next week」）、毎週と特定の週の日付を同時に指すので、組み合わせられない語として返す。
fn en_weekly(t: &Text, j: usize, every: u32, days: WeekdaySet, end: usize) -> Option<Match> {
    let k = t.skip_ws(end);
    let week = [("next week", WeekRef::Next), ("this week", WeekRef::This)]
        .iter()
        .find_map(|(w, r)| t.word_any(k, &[w]).map(|e| (*r, e)));
    match (week, en_weekday(t, j, true)) {
        (Some((week, e)), Some((wd, _))) => Some((weekly_and_date(wd, week), e)),
        _ => one(Tok::Recur(RecurTok::Weeks { every, days }), end),
    }
}

/// 曜日の語が `i` から始まるなら、その終わり（英語の単数形・複数形・略称、日本語の「月曜」「月曜日」）。
pub(super) fn weekday_word(t: &Text, i: usize) -> Option<usize> {
    en_weekday(t, i, true)
        .or_else(|| ja_weekday_full(t, i))
        .map(|(_, e)| e)
}

/// 英語の曜日の並び: 「monday」「mon, wed and fri」「monday and thursday」。
fn en_weekday_list(t: &Text, i: usize) -> Option<(WeekdaySet, usize)> {
    let (wd, mut j) = en_weekday(t, i, true)?;
    let mut set = WeekdaySet::single(wd);
    loop {
        // 列挙の区切り（空白だけでも並べられる: 「mon wed」）。
        let k = t.skip_ws(j);
        let k = list_connector(t, k).map_or(k, |e| t.skip_ws(e));
        if k == j {
            break;
        }
        match en_weekday(t, k, true) {
            Some((wd, e)) => {
                set = set.with(wd);
                j = e;
            }
            None => break,
        }
    }
    Some((set, j))
}

/// 英語の数（算用数字、a・an は 1）。
fn en_count(t: &Text, i: usize) -> Option<(u32, usize)> {
    if let Some(n) = t.digits(i)
        && t.is_word_start(i)
    {
        return Some((n.value, n.end));
    }
    let e = t.word_any(i, &["a", "an", "one"])?;
    Some((1, e))
}

#[derive(Clone, Copy)]
enum EnUnit {
    Minute,
    Hour,
    Day,
    Week,
    Month,
}

/// 単位（数の直後でも、空白を挟んでもよい: 20min、20 minutes、2h）。
fn en_unit(t: &Text, i: usize) -> Option<(EnUnit, usize)> {
    let j = t.skip_ws(i);
    let table: &[(&str, EnUnit)] = &[
        ("minutes", EnUnit::Minute),
        ("minute", EnUnit::Minute),
        ("mins", EnUnit::Minute),
        ("min", EnUnit::Minute),
        ("m", EnUnit::Minute),
        ("hours", EnUnit::Hour),
        ("hour", EnUnit::Hour),
        ("hrs", EnUnit::Hour),
        ("hr", EnUnit::Hour),
        ("h", EnUnit::Hour),
        ("days", EnUnit::Day),
        ("day", EnUnit::Day),
        ("d", EnUnit::Day),
        ("weeks", EnUnit::Week),
        ("week", EnUnit::Week),
        ("w", EnUnit::Week),
        ("months", EnUnit::Month),
        ("month", EnUnit::Month),
    ];
    let mut best: Option<(EnUnit, usize)> = None;
    for (w, u) in table {
        if let Some(e) = t.lit(j, w)
            && t.is_word_end(e)
            && best.is_none_or(|b| e > b.1)
        {
            best = Some((*u, e));
        }
    }
    best
}

/// 英語の時刻: 「9am」「9:30 pm」「21:00」「at 9」「noon」「midnight」。
fn en_clock(t: &Text, i: usize) -> Option<(TimeTok, usize)> {
    let (at, j) = match t.word_any(i, &["at"]) {
        Some(e) => (true, t.skip_ws(e)),
        None => (false, i),
    };
    if let Some(e) = t.word_any(j, &["noon"]) {
        // 明示的な正午（12pm）。夜の「12」のように翌日 0 時にしない（「tonight at noon」はエラー）。
        return Some((
            TimeTok {
                hour: 12,
                minute: 0,
                part: None,
                en: Some(EnMeridiem::Pm),
            },
            e,
        ));
    }
    if let Some(e) = t.word_any(j, &["midnight"]) {
        return Some((
            TimeTok {
                hour: 0,
                minute: 0,
                part: None,
                en: None,
            },
            e,
        ));
    }
    if !t.is_word_start(j) {
        return None;
    }
    let h = t.digits(j)?;
    if h.digits > 2 {
        return None;
    }
    let (minute, end, colon) = match t.lit(h.end, ":").and_then(|c| t.digits(c)) {
        Some(m) if m.digits == 2 => (m.value, m.end, true),
        Some(_) => return None,
        None => (0, h.end, false),
    };
    let k = t.skip_ws(end);
    let mer = [
        ("am", EnMeridiem::Am),
        ("a.m.", EnMeridiem::Am),
        ("pm", EnMeridiem::Pm),
        ("p.m.", EnMeridiem::Pm),
    ]
    .iter()
    .filter_map(|(w, m)| {
        let e = t.lit(k, w)?;
        (w.ends_with('.') || t.is_word_end(e)).then_some((*m, e))
    })
    .max_by_key(|(_, e)| *e);
    match mer {
        Some((m, e)) => Some((
            TimeTok {
                hour: h.value,
                minute,
                part: None,
                en: Some(m),
            },
            e,
        )),
        // am・pm が無いときは、「:」か「at」が要る（数だけの「9」は時刻と見なさない）。
        None if (colon || at) && t.is_word_end(end) => Some((
            TimeTok {
                hour: h.value,
                minute,
                part: None,
                en: None,
            },
            end,
        )),
        None => None,
    }
}

fn en_tokens(t: &Text, i: usize) -> Option<Match> {
    if !t.is_word_start(i) || !t.at(i).is_some_and(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let candidates = [
        en_words(t, i),
        en_relative(t, i),
        en_recur(t, i),
        en_date(t, i),
        en_clock(t, i).map(|(tm, e)| (vec![Tok::Time(tm)], e)),
    ];
    let mut best: Option<Match> = None;
    for m in candidates.into_iter().flatten() {
        if best.as_ref().is_none_or(|b| m.1 > b.1) {
            best = Some(m);
        }
    }
    best
}

fn en_words(t: &Text, i: usize) -> Option<Match> {
    let table: &[(&str, &[Tok])] = &[
        ("today", &[Tok::Date(DateTok::Days(0))]),
        ("tomorrow", &[Tok::Date(DateTok::Days(1))]),
        ("tmrw", &[Tok::Date(DateTok::Days(1))]),
        ("the day after tomorrow", &[Tok::Date(DateTok::Days(2))]),
        ("day after tomorrow", &[Tok::Date(DateTok::Days(2))]),
        (
            "tonight",
            &[Tok::Date(DateTok::Tonight), Tok::Part(DayPart::Night)],
        ),
        (
            "this morning",
            &[Tok::Date(DateTok::Days(0)), Tok::Part(DayPart::Morning)],
        ),
        (
            "this evening",
            &[Tok::Date(DateTok::Days(0)), Tok::Part(DayPart::Evening)],
        ),
        ("in the morning", &[Tok::Part(DayPart::Morning)]),
        ("in the evening", &[Tok::Part(DayPart::Evening)]),
        ("morning", &[Tok::Part(DayPart::Morning)]),
        ("evening", &[Tok::Part(DayPart::Evening)]),
        ("at night", &[Tok::Part(DayPart::Night)]),
        (
            "end of month",
            &[Tok::Date(DateTok::EndOfMonth { months_ahead: 0 })],
        ),
    ];
    let mut best: Option<Match> = None;
    for (w, toks) in table {
        if let Some(e) = t.word_any(i, &[w])
            && best.as_ref().is_none_or(|b| e > b.1)
        {
            best = Some((toks.to_vec(), e));
        }
    }
    best
}

/// 「in 20 minutes」「in an hour」「in half an hour」「in 2 hours 30 minutes」「in 3 days」。
fn en_relative(t: &Text, i: usize) -> Option<Match> {
    let e = t.word_any(i, &["in"])?;
    let j = t.ws1(e)?;
    if let Some(e) = t.word_any(j, &["half an hour"]) {
        return one(Tok::Relative { minutes: 30 }, e);
    }
    let (n, e) = en_count(t, j)?;
    let (unit, e) = en_unit(t, e)?;
    match unit {
        EnUnit::Minute => one(Tok::Relative { minutes: n }, e),
        EnUnit::Hour => {
            let mut minutes = n.checked_mul(60)?;
            let mut end = e;
            // 続けて「30 minutes」「and 30 minutes」
            let k = t.skip_ws(e);
            let k = t.word_any(k, &["and"]).map(|x| t.skip_ws(x)).unwrap_or(k);
            if let Some(m) = t.digits(k)
                && let Some((EnUnit::Minute, e2)) = en_unit(t, m.end)
            {
                minutes = minutes.checked_add(m.value)?;
                end = e2;
            }
            one(Tok::Relative { minutes }, end)
        }
        EnUnit::Day => one(Tok::Date(DateTok::Days(n)), e),
        EnUnit::Week => one(Tok::Date(DateTok::Days(n.checked_mul(7)?)), e),
        EnUnit::Month => one(Tok::Date(DateTok::Months(n)), e),
    }
}

/// 序数の接尾辞（st・nd・rd・th）を飛ばす。
fn ordinal_end(t: &Text, n: Num) -> Option<usize> {
    let e = t.lit_any(n.end, &["st", "nd", "rd", "th"]).unwrap_or(n.end);
    t.is_word_end(e).then_some(e)
}

/// 英語の日付と曜日: 「on monday」「this friday」「next friday」「december 25」「25 dec 2026」「the 15th」。
fn en_date(t: &Text, i: usize) -> Option<Match> {
    let (on, j) = match t.word_any(i, &["on"]) {
        Some(e) => (true, t.skip_ws(e)),
        None => (false, i),
    };
    // 複数形の曜日（「on mondays」）は毎週の繰り返し（`en_recur`）。1 回の日付としては読まない。
    if en_weekday_plural(t, j).is_some() {
        return None;
    }
    // 曜日
    let week = [("this", WeekRef::This), ("next", WeekRef::NextEn)]
        .iter()
        .find_map(|(w, r)| t.word_any(j, &[w]).map(|e| (*r, t.skip_ws(e))));
    if let Some((week, k)) = week {
        // 「next mondays」: 毎週（複数形）と特定の週の日付を同時に指す。組み合わせられない語として返す。
        if let Some((wd, e)) = en_weekday_plural(t, k) {
            return Some((weekly_and_date(wd, week), e));
        }
        if let Some((wd, e)) = en_weekday(t, k, true) {
            return one(Tok::Date(DateTok::Weekday { weekday: wd, week }), e);
        }
    }
    if let Some((wd, e)) = en_weekday(t, j, on) {
        // 「monday next week」
        let k = t.skip_ws(e);
        if let Some(e2) = t.word_any(k, &["next week"]) {
            return one(
                Tok::Date(DateTok::Weekday {
                    weekday: wd,
                    week: WeekRef::Next,
                }),
                e2,
            );
        }
        if let Some(e2) = t.word_any(k, &["this week"]) {
            return one(
                Tok::Date(DateTok::Weekday {
                    weekday: wd,
                    week: WeekRef::This,
                }),
                e2,
            );
        }
        return one(
            Tok::Date(DateTok::Weekday {
                weekday: wd,
                week: WeekRef::Nearest,
            }),
            e,
        );
    }
    // 月名 日 [年]
    if let Some((month, e)) = en_table(t, j, EN_MONTHS, false) {
        let k = t.skip_ws(e);
        let d = t.digits(k)?;
        let end = ordinal_end(t, d)?;
        let (year, end) = en_year(t, end);
        return one(
            Tok::Date(DateTok::Absolute {
                year,
                month,
                day: d.value,
            }),
            end,
        );
    }
    // 日 [of] 月名 [年]・the 15th
    let (the, k) = match t.word_any(j, &["the"]) {
        Some(e) => (true, t.skip_ws(e)),
        None => (false, j),
    };
    let d = t.digits(k)?;
    if d.digits > 2 {
        return None;
    }
    let end = ordinal_end(t, d)?;
    let has_ordinal = end > d.end;
    let m = t.skip_ws(end);
    let m = t.word_any(m, &["of"]).map(|e| t.skip_ws(e)).unwrap_or(m);
    if let Some((month, e)) = en_table(t, m, EN_MONTHS, false) {
        let (year, e) = en_year(t, e);
        return one(
            Tok::Date(DateTok::Absolute {
                year,
                month,
                day: d.value,
            }),
            e,
        );
    }
    if the && has_ordinal {
        // 「the 15th of every month」は繰り返しの方で読む。
        return one(
            Tok::Date(DateTok::DayOfMonth {
                day: d.value,
                months_ahead: None,
            }),
            end,
        );
    }
    None
}

/// 日付の後ろの年（「, 2026」「 2026」）。
fn en_year(t: &Text, i: usize) -> (Option<u32>, usize) {
    let k = t.lit(i, ",").unwrap_or(i);
    let k = t.skip_ws(k);
    match t.digits(k) {
        Some(y) if y.digits == 4 && t.is_word_end(y.end) => (Some(y.value), y.end),
        _ => (None, i),
    }
}

/// 英単語の表記 `pat` が `i` から続くなら、その終わり。`every` で始まる表記は、`each` で始めても同じに読む
/// （`each day` `each month on the 15th` `each monday`）。`every other`（1 つおき）は `each other` にしない。
fn en_every(t: &Text, i: usize, pat: &str) -> Option<usize> {
    let each = pat
        .strip_prefix("every")
        .filter(|rest| rest.is_empty() || (rest.starts_with(' ') && !rest.starts_with(" other")))
        .and_then(|rest| t.word_any(i, &[&format!("each{rest}")]));
    t.word_any(i, &[pat]).max(each)
}

/// 英語の月の指定（`every month` `each month` は毎月で `None`、`the month` `this month` は今月で `Some(0)`、
/// `next month` は来月で `Some(1)`）。繰り返しは `every` `each` を明示したときだけ（`the month` は 1 回）。
fn en_month_ref(t: &Text, i: usize) -> Option<(Option<u32>, usize)> {
    [
        ("every month", None),
        ("each month", None),
        ("the month", Some(0)),
        ("this month", Some(0)),
        ("next month", Some(1)),
    ]
    .iter()
    .filter_map(|(w, r)| t.word_any(i, &[w]).map(|e| (*r, e)))
    .max_by_key(|(_, e)| *e)
}

/// 日・曜日の後の月の指定（「of every month」「every month」「of the month」「of next month」）。
fn en_of_month(t: &Text, i: usize) -> Option<(Option<u32>, usize)> {
    match t.word_any(i, &["of"]) {
        Some(e) => en_month_ref(t, t.skip_ws(e)),
        // 「of」なしは繰り返しだけ（「the 15th every month」）。
        None => en_month_ref(t, i).filter(|(r, _)| r.is_none()),
    }
}

/// 月末: `[on|at] [the] last day of <月>` `[at] [the] end of <月>`（<月> は `en_month_ref`）。
/// 毎月なら繰り返し（`MonthLast`）、今月・来月なら 1 回の日付（`EndOfMonth`）。
fn en_month_last(t: &Text, i: usize) -> Option<Match> {
    let j = t.word_any(i, &["on", "at"]).map_or(i, |e| t.skip_ws(e));
    let j = t.word_any(j, &["the"]).map_or(j, |e| t.skip_ws(e));
    let k = t.word_any(j, &["last day of", "end of"])?;
    let (r, e) = en_month_ref(t, t.skip_ws(k))?;
    match r {
        None => one(Tok::Recur(RecurTok::MonthLast), e),
        Some(months_ahead) => one(Tok::Date(DateTok::EndOfMonth { months_ahead }), e),
    }
}

/// 英語の繰り返し。
fn en_recur(t: &Text, i: usize) -> Option<Match> {
    let mut best: Option<Match> = None;
    let mut consider = |m: Option<Match>| {
        if let Some(m) = m
            && best.as_ref().is_none_or(|b| m.1 > b.1)
        {
            best = Some(m);
        }
    };
    let simple: &[(&str, &[Tok])] = &[
        ("every day", &[Tok::Recur(RecurTok::Days(1))]),
        ("everyday", &[Tok::Recur(RecurTok::Days(1))]),
        ("daily", &[Tok::Recur(RecurTok::Days(1))]),
        ("every other day", &[Tok::Recur(RecurTok::Days(2))]),
        (
            "every morning",
            &[Tok::Recur(RecurTok::Days(1)), Tok::Part(DayPart::Morning)],
        ),
        (
            "every evening",
            &[Tok::Recur(RecurTok::Days(1)), Tok::Part(DayPart::Evening)],
        ),
        (
            "every night",
            &[Tok::Recur(RecurTok::Days(1)), Tok::Part(DayPart::Night)],
        ),
        ("every weekday", &[Tok::Recur(RecurTok::Weekdays)]),
        ("weekdays", &[Tok::Recur(RecurTok::Weekdays)]),
        ("on weekdays", &[Tok::Recur(RecurTok::Weekdays)]),
        (
            "every week",
            &[Tok::Recur(RecurTok::Weeks {
                every: 1,
                days: WeekdaySet::EMPTY,
            })],
        ),
        (
            "weekly",
            &[Tok::Recur(RecurTok::Weeks {
                every: 1,
                days: WeekdaySet::EMPTY,
            })],
        ),
        (
            "every other week",
            &[Tok::Recur(RecurTok::Weeks {
                every: 2,
                days: WeekdaySet::EMPTY,
            })],
        ),
        (
            "every hour",
            &[Tok::Recur(RecurTok::Interval { minutes: 60 })],
        ),
        ("hourly", &[Tok::Recur(RecurTok::Interval { minutes: 60 })]),
        ("every month", &[Tok::Recur(RecurTok::MonthDay(None))]),
        ("monthly", &[Tok::Recur(RecurTok::MonthDay(None))]),
        ("every year", &[Tok::Unsupported(Unsupported::Yearly)]),
        ("yearly", &[Tok::Unsupported(Unsupported::Yearly)]),
        ("annually", &[Tok::Unsupported(Unsupported::Yearly)]),
        (
            "every month on the last day",
            &[Tok::Recur(RecurTok::MonthLast)],
        ),
        (
            "monthly on the last day",
            &[Tok::Recur(RecurTok::MonthLast)],
        ),
    ];
    // 月末: 「on the last day of every month」（繰り返し）「at the end of the month」（1 回）
    consider(en_month_last(t, i));
    for (w, toks) in simple {
        consider(en_every(t, i, w).map(|e| (toks.to_vec(), e)));
    }
    // [on] <複数形の曜日の並び>（「on mondays」「mondays and thursdays」）: every <曜日の並び> と同じ毎週の繰り返し。
    let j = t.word_any(i, &["on"]).map_or(i, |e| t.skip_ws(e));
    if en_weekday_plural(t, j).is_some()
        && let Some((days, end)) = en_weekday_list(t, j)
    {
        consider(en_weekly(t, j, 1, days, end));
    }
    // every [other] <曜日の並び>（each も every と同じ。「each other」は 1 つおきの意味にしない）
    if let Some(e) = en_every(t, i, "every") {
        let j = t.skip_ws(e);
        let other = t
            .word_any(j, &["other"])
            .filter(|_| t.word_any(i, &["every"]).is_some());
        let (every, j) = match other {
            Some(e) => (2, t.skip_ws(e)),
            None => (1, j),
        };
        if let Some((days, end)) = en_weekday_list(t, j) {
            consider(en_weekly(t, j, every, days, end));
        }
        // every N <単位>
        if every == 1
            && let Some(n) = t.digits(j)
            && let Some((unit, end)) = en_unit(t, n.end)
        {
            let v = n.value;
            let tok = match unit {
                EnUnit::Minute => Some(RecurTok::Interval { minutes: v }),
                EnUnit::Hour => v
                    .checked_mul(60)
                    .map(|minutes| RecurTok::Interval { minutes }),
                EnUnit::Day => Some(RecurTok::Days(v)),
                EnUnit::Week => {
                    // every 2 weeks on monday
                    let k = t.skip_ws(end);
                    if let Some(e) = t.word_any(k, &["on"])
                        && let Some((days, e2)) = en_weekday_list(t, t.skip_ws(e))
                    {
                        consider(en_weekly(t, t.skip_ws(e), v, days, e2));
                    }
                    Some(RecurTok::Weeks {
                        every: v,
                        days: WeekdaySet::EMPTY,
                    })
                }
                EnUnit::Month => None,
            };
            if let Some(tok) = tok {
                consider(one(Tok::Recur(tok), end));
            }
        }
    }
    // every month on the 15th・monthly on the 15th・on the 15th of every month・every 15th
    for pre in [
        "every month on the",
        "monthly on the",
        "every month on",
        "monthly on",
        "on the",
        "the",
        "every",
    ] {
        let Some(e) = en_every(t, i, pre) else {
            continue;
        };
        let j = t.skip_ws(e);
        let Some(d) = t.digits(j) else { continue };
        if d.digits > 2 {
            continue;
        }
        let Some(end) = ordinal_end(t, d) else {
            continue;
        };
        // 「every 2nd tuesday」「the 2nd tuesday of every month」（第 N 曜日。対応しない）
        if end > d.end
            && let Some((_, e)) = en_weekday(t, t.skip_ws(end), true)
        {
            let e = en_of_month(t, t.skip_ws(e)).map_or(e, |(_, e)| e);
            consider(one(Tok::Unsupported(Unsupported::NthWeekday), e));
            continue;
        }
        let starts_monthly = pre.starts_with("every month") || pre.starts_with("monthly");
        if starts_monthly || (pre == "every" && end > d.end) {
            consider(one(Tok::Recur(RecurTok::MonthDay(Some(d.value))), end));
            continue;
        }
        // 「the 15th of every month」は毎月、「the 15th of the month」「the 15th of next month」は 1 回。
        match en_of_month(t, t.skip_ws(end)) {
            Some((None, e)) => consider(one(Tok::Recur(RecurTok::MonthDay(Some(d.value))), e)),
            Some((Some(n), e)) => consider(one(
                Tok::Date(DateTok::DayOfMonth {
                    day: d.value,
                    months_ahead: Some(n),
                }),
                e,
            )),
            None => {}
        }
    }
    // weekly on monday・every other week on monday
    for (pats, every) in [
        (&["weekly on", "every week on"][..], 1),
        (&["every other week on"][..], 2),
    ] {
        if let Some(e) = pats.iter().filter_map(|p| en_every(t, i, p)).max()
            && let Some((days, end)) = en_weekday_list(t, t.skip_ws(e))
        {
            consider(en_weekly(t, t.skip_ws(e), every, days, end));
        }
    }
    best
}
