//! 入力欄の書式設定（太字・斜体・取り消し線・リンク・引用・コード・コードブロック）。
//!
//! Web 版 `frontend/src/components/chat/messages/composerFormat.ts` と同じ変換を、文字（`char`）
//! 単位の位置で行う純関数。位置は文字数で数え、`end` は含まない。

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Bold,
    Italic,
    Strike,
    Link,
    Quote,
    InlineCode,
    CodeBlock,
}

impl Format {
    /// ツールバーに並べる順。
    pub const ALL: [Format; 7] = [
        Format::Bold,
        Format::Italic,
        Format::Strike,
        Format::Link,
        Format::Quote,
        Format::InlineCode,
        Format::CodeBlock,
    ];

    /// ツールバーで押すキー。
    pub fn key(self) -> char {
        match self {
            Format::Bold => 'b',
            Format::Italic => 'i',
            Format::Strike => 's',
            Format::Link => 'l',
            Format::Quote => 'q',
            Format::InlineCode => 'c',
            Format::CodeBlock => 'k',
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Format::Bold => "太字",
            Format::Italic => "斜体",
            Format::Strike => "取り消し線",
            Format::Link => "リンク",
            Format::Quote => "引用",
            Format::InlineCode => "コード",
            Format::CodeBlock => "コードブロック",
        }
    }

    pub fn from_key(key: char) -> Option<Format> {
        Format::ALL
            .into_iter()
            .find(|format| format.key() == key.to_ascii_lowercase())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct FormatResult {
    pub value: String,
    pub selection_start: usize,
    pub selection_end: usize,
}

type Pair = (&'static str, &'static str);

fn chars(s: &str) -> Vec<char> {
    s.chars().collect()
}

fn text(chars: &[char]) -> String {
    chars.iter().collect()
}

fn len(s: &str) -> usize {
    s.chars().count()
}

fn splice(value: &[char], start: usize, end: usize, middle: &str) -> String {
    let mut out = text(&value[..start]);
    out.push_str(middle);
    out.push_str(&text(&value[end..]));
    out
}

fn result(value: String, selection_start: usize, selection_end: usize) -> FormatResult {
    FormatResult {
        value,
        selection_start,
        selection_end,
    }
}

/// `selection_start` / `selection_end`（文字位置）の範囲に書式を当てる。どの書式も、すでに付いていれば外す。
#[cfg(test)]
pub fn apply(
    value: &str,
    selection_start: usize,
    selection_end: usize,
    format: Format,
) -> FormatResult {
    apply_after(value, selection_start, selection_end, format, false)
}

/// [`apply`]。`repeat` は、直前に同じ書式を同じ選択へ当てた直後であること。コードブロックの中の
/// インラインコードは、そのとき選択のすぐ外の 1 組（直前に付けたもの）だけを外す。
pub fn apply_after(
    value: &str,
    selection_start: usize,
    selection_end: usize,
    format: Format,
    repeat: bool,
) -> FormatResult {
    let chars = chars(value);
    let size = chars.len();
    let start = selection_start.min(selection_end).min(size);
    let end = selection_start.max(selection_end).min(size);
    match format {
        Format::Quote => quote(&chars, start, end),
        Format::CodeBlock => code_block(&chars, start, end),
        Format::Link => link(&chars, start, end),
        // コードブロックの中は原文なので、既存のバッククォートを動かさず、選択をそのまま囲む。
        Format::InlineCode if in_code_block_at(&chars, start) => {
            inline_code(&chars, start, end, true, repeat)
        }
        Format::InlineCode => match expand_to_code(&chars, start, end) {
            Expanded::Range(from, to) => inline_code(&chars, from, to, false, false),
            Expanded::Inside(open, close) => split_code(&chars, start, end, open, close),
        },
        // `*x*` は日本語に効かず太字の `**` と区別もできないので、斜体はタグにする。
        Format::Italic => wrap(&chars, start, end, ("<i>", "</i>"), &[("<i>", "</i>")]),
        Format::Strike => wrap(
            &chars,
            start,
            end,
            ("~~", "~~"),
            &[("~~", "~~"), ("<s>", "</s>")],
        ),
        Format::Bold => wrap(&chars, start, end, ("**", "**"), &[("**", "**")]),
    }
}

/// 選択の中、またはすぐ外にある記号の組を外す。
/// インラインコードと閉じた `<plain>…</plain>` の中の記号は、書式の記号ではないので数えず、
/// 解除する組の両端も、その外になければならない。
fn unwrap(value: &[char], start: usize, end: usize, pairs: &[Pair]) -> Option<FormatResult> {
    unwrap_with(value, start, end, pairs, false)
}

/// `outer_only` のときは、選択のすぐ外にある組だけを外す（選択に含まれる記号は本文として残す）。
fn unwrap_with(
    value: &[char],
    start: usize,
    end: usize,
    pairs: &[Pair],
    outer_only: bool,
) -> Option<FormatResult> {
    let selected = &value[start..end];
    let selected_text = text(selected);
    // 解除する記号がバッククォート自身のときは、コードの区切りそのものなので保護しない。
    let backtick = pairs.iter().any(|(open, _)| *open == "`");
    let all = if backtick {
        Vec::new()
    } else {
        doc_spans(value)
    };
    // 選択の中の保護範囲（`selected_text` のバイト位置）。
    let offsets: Vec<usize> = selected_text
        .char_indices()
        .map(|(i, _)| i)
        .chain(std::iter::once(selected_text.len()))
        .collect();
    let spans: Vec<(usize, usize)> = all
        .iter()
        .filter(|&&(s, e)| s < end && e > start)
        .map(|&(s, e)| (offsets[s.max(start) - start], offsets[e.min(end) - start]))
        .collect();
    // `inner`（選択のバイト範囲 `lo..hi`）に、`needle` が書式の記号として現れるか。
    let has = |lo: usize, hi: usize, needle: &str| {
        let inner: Vec<(usize, usize)> = spans
            .iter()
            .filter(|&&(s, e)| s < hi && e > lo)
            .map(|&(s, e)| (s.max(lo) - lo, e.min(hi) - lo))
            .collect();
        !outside_code(&selected_text[lo..hi], needle, &inner).is_empty()
    };
    for (open, close) in pairs {
        let (open_chars, close_chars) = (chars(open), chars(close));
        if !outer_only
            && selected.len() >= open_chars.len() + close_chars.len()
            && selected.starts_with(&open_chars)
            && selected.ends_with(&close_chars)
            && !covered(&all, start)
            && !covered(&all, end - close_chars.len())
            && !has(open.len(), selected_text.len() - close.len(), open)
            && !has(open.len(), selected_text.len() - close.len(), close)
        {
            let inner = text(&selected[open_chars.len()..selected.len() - close_chars.len()]);
            let inner_len = len(&inner);
            return Some(result(
                splice(value, start, end, &inner),
                start,
                start + inner_len,
            ));
        }
        if start >= open_chars.len()
            && value[start - open_chars.len()..start] == open_chars[..]
            && value.len() >= end + close_chars.len()
            && value[end..end + close_chars.len()] == close_chars[..]
            && !covered(&all, start - open_chars.len())
            && !covered(&all, end)
            // 繰り返しの解除（`outer_only`）は、選択に元からある記号を本文として残すので、数えない。
            && (outer_only
                || (!has(0, selected_text.len(), open) && !has(0, selected_text.len(), close)))
        {
            let from = start - open_chars.len();
            return Some(result(
                splice(value, from, end + close_chars.len(), &text(selected)),
                from,
                end - open_chars.len(),
            ));
        }
    }
    None
}

/// `base` から始まる `block` の各行の（文書全体での）開始位置と本文。
fn line_starts(base: usize, block: &str) -> Vec<(usize, &str)> {
    let mut from = base;
    block
        .split('\n')
        .map(|line| {
            let at = from;
            from += len(line) + 1;
            (at, line)
        })
        .collect()
}

/// 複数行にまたがる選択は、空でない行ごとに囲む。TUI は MFM を 1 行ずつ解析するので、全体を 1 組で
/// 囲むと記号が本文に露出する。すべての行が囲まれていれば（行ごとに別の組でもよい）外す。
fn wrap_each_line(
    value: &[char],
    start: usize,
    end: usize,
    apply: Pair,
    pairs: &[Pair],
) -> FormatResult {
    // 改行の直後で終わる選択は、次の行を含めない。その改行は、そのまま選択に残す。
    if end > start && value[end - 1] == '\n' {
        let mut result = wrap_lines(value, start, end - 1, apply, pairs);
        result.selection_end += 1;
        return result;
    }
    wrap_lines(value, start, end, apply, pairs)
}

/// 片側の記号だけが選択の中にあり、もう片側が選択のすぐ外にある（選択全体を囲む）とき、外す。
fn unwrap_split(value: &[char], start: usize, end: usize, pairs: &[Pair]) -> Option<FormatResult> {
    let selected = &value[start..end];
    for (open, close) in pairs {
        // バッククォート自身は、コードの区切りなので保護しない。
        let all = if *open == "`" {
            Vec::new()
        } else {
            doc_spans(value)
        };
        let (open, close) = (chars(open), chars(close));
        // 開きは選択の先頭、閉じは選択のすぐ後ろ。
        // 選択の中ですでに閉じている記号（`**A**` など）は、選択全体を囲む組とはみなさない。
        if selected.starts_with(&open)
            && value[end..].starts_with(&close)
            && !covered(&all, start)
            && !covered(&all, end)
            && !has_mark(value, &all, start + open.len(), end, &close)
        {
            let inner = text(&selected[open.len()..]);
            let inner_len = len(&inner);
            return Some(result(
                splice(value, start, end + close.len(), &inner),
                start,
                start + inner_len,
            ));
        }
        // 開きは選択のすぐ前、閉じは選択の末尾。
        if start >= open.len()
            && value[..start].ends_with(&open)
            && selected.ends_with(&close)
            && selected.len() >= close.len()
            && !covered(&all, start - open.len())
            && !covered(&all, end - close.len())
            && !has_mark(value, &all, start, end - close.len(), &open)
        {
            let inner = text(&selected[..selected.len() - close.len()]);
            let inner_len = len(&inner);
            return Some(result(
                splice(value, start - open.len(), end, &inner),
                start - open.len(),
                start - open.len() + inner_len,
            ));
        }
    }
    None
}

fn wrap_lines(
    value: &[char],
    start: usize,
    end: usize,
    apply: Pair,
    pairs: &[Pair],
) -> FormatResult {
    let (mut start, mut end) = (start, end);
    // コードブロックの行は原文なので、書式の記号を足しも外しもしない。
    let first_row = value[..start].iter().filter(|c| **c == '\n').count();
    let doc_lines: Vec<String> = text(value).split('\n').map(str::to_string).collect();
    let classes = super::compose_highlight::classify(&doc_lines);
    let in_code_block = |index: usize| {
        classes
            .get(first_row + index)
            .and_then(|row| row.first())
            .is_some_and(|cls| cls.code)
    };
    if text(&value[start..end])
        .split('\n')
        .enumerate()
        .all(|(index, line)| line.is_empty() || in_code_block(index))
        && start != end
    {
        return result(text(value), start, end);
    }
    // 行を囲んでいる組。`**A** **B**` のように、中ですでに閉じている記号を含むものは、行全体を囲む
    // 組とはみなさない。インラインコードと閉じた `<plain>` の中の記号は、数えない。
    let enclosing = |line: &str, from: usize| -> Option<Pair> {
        pairs.iter().copied().find(|(open, close)| {
            if len(line) < len(open) + len(close)
                || !line.starts_with(open)
                || !line.ends_with(close)
            {
                return false;
            }
            let inner = &line[open.len()..line.len() - close.len()];
            if *open == "`" {
                return !inner.contains(open);
            }
            // 選択の外にある `` ` `` も数えるため、保護範囲は行全体から求める。
            let spans = clipped_spans(value, from, from + len(line));
            let close_at = line.len() - close.len();
            !spans.iter().any(|&(s, e)| s == 0 && e > 0)
                && !spans.iter().any(|&(s, e)| s <= close_at && close_at < e)
                && outside_code(
                    inner,
                    open,
                    &spans
                        .iter()
                        .filter(|&&(s, e)| s < line.len() - close.len() && e > open.len())
                        .map(|&(s, e)| {
                            (
                                s.max(open.len()) - open.len(),
                                e.min(line.len() - close.len()) - open.len(),
                            )
                        })
                        .collect::<Vec<_>>(),
                )
                .is_empty()
        })
    };
    // 選択が記号の途中から始まる・記号の手前で終わるときは、広げた行が記号で完結する場合に限り、
    // その記号まで広げる。
    let last_from = |from: usize, to: usize| {
        let block = text(&value[from..to]);
        to - len(block.split('\n').next_back().unwrap_or_default())
    };
    let first_line = |from: usize, to: usize| {
        let block = text(&value[from..to]);
        block.split('\n').next().unwrap_or_default().to_string()
    };
    let last_line = |from: usize, to: usize| {
        let block = text(&value[from..to]);
        block
            .split('\n')
            .next_back()
            .unwrap_or_default()
            .to_string()
    };
    // 片側のタグだけを選択に含めた `<s>…</s>` も外す（どの行も、それ自身では囲まれていないとき）。
    let whole = text(&value[start..end]);
    if !line_starts(start, &whole)
        .iter()
        .any(|&(from, line)| enclosing(line, from).is_some())
        && let Some(removed) = unwrap_split(value, start, end, pairs)
    {
        return removed;
    }
    for (open, _) in pairs {
        let n = len(open);
        if start >= n
            && value[start - n..start] == chars(open)[..]
            && enclosing(&first_line(start - n, end), start - n).is_some()
        {
            start -= n;
            break;
        }
    }
    for (_, close) in pairs {
        let n = len(close);
        if value.len() >= end + n
            && value[end..end + n] == chars(close)[..]
            && enclosing(&last_line(start, end + n), last_from(start, end + n)).is_some()
        {
            end += n;
            break;
        }
    }
    let selected = text(&value[start..end]);
    let lines: Vec<&str> = selected.split('\n').collect();
    let target = |index: usize, line: &&str| !line.is_empty() && !in_code_block(index);
    let froms: Vec<usize> = line_starts(start, &selected)
        .iter()
        .map(|&(from, _)| from)
        .collect();
    let all_wrapped = lines
        .iter()
        .enumerate()
        .filter(|(index, line)| target(*index, line))
        .all(|(index, line)| enclosing(line, froms[index]).is_some());
    // どの行も囲まれていなければ、選択全体の中か外にある 1 組（Web 版の `<s>…</s>` など）を外す。
    let none_wrapped = !lines
        .iter()
        .enumerate()
        .filter(|(index, line)| target(*index, line))
        .any(|(index, line)| enclosing(line, froms[index]).is_some());
    if none_wrapped && let Some(removed) = unwrap(value, start, end, pairs) {
        return removed;
    }
    // 各行断片の位置（行全体のコード範囲を求めるため）。
    let mut offset = start;
    let next = lines
        .iter()
        .enumerate()
        .map(|(index, line)| {
            let from = offset;
            offset += len(line) + 1;
            (from, index, line)
        })
        .map(|(from, index, line)| match enclosing(line, from) {
            _ if line.is_empty() => String::new(),
            _ if in_code_block(index) => line.to_string(),
            Some((open, close)) if all_wrapped => {
                line[open.len()..line.len() - close.len()].to_string()
            }
            // すでに囲まれている行は、そのまま残す（二重に付けない）。
            Some(_) => line.to_string(),
            // 行の中ですでに囲まれた部分は、行全体の組にまとめる（`**A** と` → `**A と**`）。
            None => {
                let inner = if apply.0 == "`" {
                    strip_backticks(line)
                } else {
                    strip_pairs_in(line, apply, &clipped_spans(value, from, from + len(line)))
                };
                format!("{}{}{}", apply.0, inner, apply.1)
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let next_len = len(&next);
    result(splice(value, start, end, &next), start, start + next_len)
}

/// `line` の中の、`apply` の組で閉じている部分の記号を取り除く。閉じていない記号は残す。
/// 対になる `` ` `` を、前から 2 個ずつ取り除く（奇数個なら、最後の 1 個は残す）。
fn strip_backticks(line: &str) -> String {
    let ticks = line.matches('`').count() / 2 * 2;
    let mut seen = 0;
    line.chars()
        .filter(|c| {
            if *c == '`' && seen < ticks {
                seen += 1;
                return false;
            }
            true
        })
        .collect()
}

/// 行の中のインラインコード（対になる `` ` `` から `` ` `` まで。空の `` `` `` は除く）のバイト範囲。
fn code_spans(line: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut i = 0;
    while let Some(t) = line[i..].find('`').map(|k| k + i) {
        match line[t + 1..].find('`') {
            Some(end) if end > 0 => {
                spans.push((t, t + 1 + end + 1));
                i = t + end + 2;
            }
            Some(_) => i = t + 1,
            None => break,
        }
    }
    spans
}

/// 記号に触れない範囲（インラインコードと、閉じた `<plain>…</plain>`）。重なるものは 1 つにまとめる。
fn protected_spans(line: &str) -> Vec<(usize, usize)> {
    let mut spans = code_spans(line);
    let mut i = 0;
    while let Some(o) = line[i..].find("<plain>").map(|k| k + i) {
        let Some(c) = line[o..].find("</plain>").map(|k| k + o) else {
            break;
        };
        spans.push((o, c + "</plain>".len()));
        i = c + "</plain>".len();
    }
    merge_spans(spans)
}

/// 範囲を昇順に並べ、重なるものを 1 つにまとめる。
fn merge_spans(mut spans: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    spans.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (s, e) in spans {
        match merged.last_mut() {
            Some(last) if s < last.1 => last.1 = last.1.max(e),
            _ => merged.push((s, e)),
        }
    }
    merged
}

/// 本文全体の、記号に触れない範囲（文字位置）。インラインコードは行ごと、閉じた `<plain>…</plain>` は
/// 改行をまたいでも 1 つとして数える。
fn doc_spans(value: &[char]) -> Vec<(usize, usize)> {
    let full = text(value);
    let offsets: Vec<usize> = full
        .char_indices()
        .map(|(i, _)| i)
        .chain(std::iter::once(full.len()))
        .collect();
    let to_char = |byte: usize| offsets.binary_search(&byte).unwrap_or_else(|i| i);
    // 本文の先頭から順に、インラインコード（行の中）と閉じた `<plain>…</plain>` を見つける。
    // `<plain>` に入ったら、最初の `</plain>` までは、バッククォートも文字として扱う。
    let mut spans = Vec::new();
    let mut pos = 0;
    // 閉じのないバッククォートがあった行の終わりまでは、コードを探さない。
    let mut no_code_until = 0;
    // 次の `<plain>`・改行の位置と、閉じのない `<plain>` があったか。探し直しを避けて、1 回の走査で終える。
    let mut next_plain: Option<usize> = None;
    let mut plain_done = false;
    let mut next_newline: Option<usize> = None;
    let mut newline_done = false;
    let mut next_tick: Option<usize> = None;
    let mut tick_done = false;
    let mut unclosed = false;
    loop {
        if !plain_done && next_plain.is_none_or(|p| p < pos) {
            next_plain = full[pos..].find("<plain>").map(|i| pos + i);
            plain_done = next_plain.is_none();
        }
        let from = pos.max(no_code_until);
        if !tick_done && next_tick.is_none_or(|t| t < from) {
            next_tick = full[from..].find('`').map(|i| from + i);
            tick_done = next_tick.is_none();
        }
        let code = next_tick.filter(|&t| t >= from);
        let plain = next_plain.filter(|&p| p >= pos);
        match (code, plain) {
            (None, None) => break,
            (Some(t), p) if p.is_none_or(|p| t < p) => {
                if !newline_done && next_newline.is_none_or(|n| n < t) {
                    next_newline = full[t..].find('\n').map(|i| t + i);
                    newline_done = next_newline.is_none();
                }
                let line_end = next_newline.filter(|&n| n >= t).unwrap_or(full.len());
                match full[t + 1..line_end].find('`') {
                    Some(len) if len > 0 => {
                        let end = t + 1 + len + 1;
                        spans.push((t, end));
                        pos = end;
                    }
                    Some(_) => pos = t + 1,
                    None => {
                        no_code_until = line_end;
                        pos = t + 1;
                    }
                }
            }
            (_, Some(o)) => match (!unclosed)
                .then(|| full[o + "<plain>".len()..].find("</plain>"))
                .flatten()
            {
                Some(k) => {
                    let end = o + "<plain>".len() + k + "</plain>".len();
                    spans.push((o, end));
                    pos = end;
                }
                None => {
                    unclosed = true;
                    pos = o + "<plain>".len();
                }
            },
            (Some(_), None) => unreachable!(),
        }
    }
    merge_spans(spans)
        .into_iter()
        .map(|(s, e)| (to_char(s), to_char(e)))
        .collect()
}

fn covered(spans: &[(usize, usize)], pos: usize) -> bool {
    spans.iter().any(|&(s, e)| s <= pos && pos < e)
}

/// `value[from..to]` に、`needle` が書式の記号として（`spans` の外に）現れるか。
fn has_mark(
    value: &[char],
    spans: &[(usize, usize)],
    from: usize,
    to: usize,
    needle: &[char],
) -> bool {
    needle.len() <= to.saturating_sub(from)
        && (from..=to - needle.len()).any(|p| value[p..].starts_with(needle) && !covered(spans, p))
}

/// `needle` の出現位置のうち、`spans`（昇順）の外にあるもの。1 回の走査で求める。
fn outside_code(line: &str, needle: &str, spans: &[(usize, usize)]) -> Vec<usize> {
    let mut j = 0;
    line.match_indices(needle)
        .map(|(p, _)| p)
        .filter(|&p| {
            while j < spans.len() && spans[j].1 <= p {
                j += 1;
            }
            !(j < spans.len() && spans[j].0 <= p)
        })
        .collect()
}

/// `line` の中の、`apply` の組で閉じている部分の記号を取り除く（`spans` の中の記号は文字なので残す）。
/// 開き・閉じの位置を先に 1 回で求め、前から 1 度ずつ進めるので、行の長さに比例する時間で終わる。
fn strip_pairs_in(line: &str, (open, close): Pair, spans: &[(usize, usize)]) -> String {
    let opens = outside_code(line, open, spans);
    let closes = outside_code(line, close, spans);
    let mut out = String::new();
    let (mut pos, mut oi, mut ci) = (0, 0, 0);
    loop {
        while oi < opens.len() && opens[oi] < pos {
            oi += 1;
        }
        let Some(&o) = opens.get(oi) else { break };
        while ci < closes.len() && closes[ci] < o + open.len() {
            ci += 1;
        }
        let Some(&c) = closes.get(ci) else { break };
        out.push_str(&line[pos..o]);
        out.push_str(&line[o + open.len()..c]);
        pos = c + close.len();
    }
    out.push_str(&line[pos..]);
    out
}

fn wrap(value: &[char], start: usize, end: usize, apply: Pair, pairs: &[Pair]) -> FormatResult {
    if value[start..end].contains(&'\n') {
        return wrap_each_line(value, start, end, apply, pairs);
    }
    // インラインコードの中の記号は本文なので、解除しない。
    if code_span_at(value, start).is_none()
        && let Some(removed) = unwrap(value, start, end, pairs)
    {
        return removed;
    }
    let (open, close) = apply;
    // コードブロックの行は原文なので、中の記号に触れない。それ以外は、選択の中で閉じている同じ書式の
    // 記号（`**A** と` → `**A と**`、別々のコード区間）を、1 組にまとめる。
    let selected = text(&value[start..end]);
    let spans = clipped_spans(value, start, end);
    let inner = if in_code_block_at(value, start) {
        selected
    } else if open == "`" {
        strip_backticks(&selected)
    } else {
        strip_pairs_in(&selected, apply, &spans)
    };
    let middle = format!("{open}{inner}{close}");
    result(
        splice(value, start, end, &middle),
        start + len(open),
        start + len(open) + len(&inner),
    )
}

/// 1 行の中の範囲 `start..end` と重なるインラインコードのバイト範囲（範囲の先頭が 0）。
/// 範囲の外にある `` ` `` も数えるため、行全体から求める。
fn clipped_spans(value: &[char], start: usize, end: usize) -> Vec<(usize, usize)> {
    let line_start = value[..start]
        .iter()
        .rposition(|c| *c == '\n')
        .map_or(0, |i| i + 1);
    let line_end = value[end..]
        .iter()
        .position(|c| *c == '\n')
        .map_or(value.len(), |i| end + i);
    let full = text(&value[line_start..line_end]);
    let byte = |n: usize| full.char_indices().nth(n).map_or(full.len(), |(i, _)| i);
    let (from, to) = (byte(start - line_start), byte(end - line_start));
    protected_spans(&full)
        .into_iter()
        .filter(|&(s, e)| s < to && e > from)
        .map(|(s, e)| (s.max(from) - from, e.min(to) - from))
        .collect()
}

/// 選択の端が既存のインラインコードの途中にあれば、そのコード全体まで広げる
/// （コードの一部だけを残して記号が余らないように）。選択なしのときは広げない。
fn expand_to_code(value: &[char], start: usize, end: usize) -> Expanded {
    if start == end {
        return Expanded::Range(start, end);
    }
    // `pos` を、途中で横切るコード区間の（行頭からでなく、文書全体での）文字位置。
    // 端の位置をバイト位置にしてから、その区間の端だけを文字位置に戻す（区間ごとに数え直さない）。
    let from_span = code_span_at(value, start);
    let to_span = code_span_at(value, end);
    // 選択が 1 つのコードの中に収まるなら、その一部だけを扱う（広げない）。
    if let (Some((open, close)), true) = (from_span, from_span == to_span) {
        return Expanded::Inside(open, close);
    }
    Expanded::Range(
        from_span.map_or(start, |(s, _)| s),
        to_span.map_or(end, |(_, e)| e),
    )
}

/// `pos` を、途中で横切る（両端の記号は含まない）インラインコードの、文書全体での文字位置の範囲。
/// 位置をバイト位置にしてから、その区間の端だけを文字位置に戻す（区間ごとに数え直さない）。
fn code_span_at(value: &[char], pos: usize) -> Option<(usize, usize)> {
    let ls = value[..pos]
        .iter()
        .rposition(|c| *c == '\n')
        .map_or(0, |i| i + 1);
    let le = value[pos..]
        .iter()
        .position(|c| *c == '\n')
        .map_or(value.len(), |i| pos + i);
    let full = text(&value[ls..le]);
    let byte = full
        .char_indices()
        .nth(pos - ls)
        .map_or(full.len(), |(i, _)| i);
    let &(s, e) = code_spans(&full)
        .iter()
        .find(|&&(s, e)| s < byte && byte < e)?;
    Some((
        ls + full[..s].chars().count(),
        ls + full[..e].chars().count(),
    ))
}

/// 選択の扱い。
enum Expanded {
    /// この範囲に適用する（コードの途中から始まる・コードをまたぐ選択は、コード全体まで広げた範囲）。
    Range(usize, usize),
    /// 1 つのコード（開きの記号の位置、閉じの記号の次の位置）の中に収まる。
    Inside(usize, usize),
}

/// コードの一部だけを選んだとき、その部分のコードを外す。選択の左右に残る空でない部分は、
/// それぞれ別のコードとして囲み直す（`` `abc` `` の `b` → `` `a`b`c` ``、`a` → `` a`bc` ``）。
fn split_code(value: &[char], start: usize, end: usize, open: usize, close: usize) -> FormatResult {
    let side = |part: &[char]| {
        if part.is_empty() {
            String::new()
        } else {
            format!("`{}`", text(part))
        }
    };
    let left = side(&value[open + 1..start]);
    let right = side(&value[end..close - 1]);
    let selected = text(&value[start..end]);
    let start_at = open + len(&left);
    result(
        splice(value, open, close, &format!("{left}{selected}{right}")),
        start_at,
        start_at + len(&selected),
    )
}

/// `pos` のある行が、閉じたコードブロックの中か。
fn in_code_block_at(value: &[char], pos: usize) -> bool {
    let row = value[..pos].iter().filter(|c| **c == '\n').count();
    let doc_lines: Vec<String> = text(value).split('\n').map(str::to_string).collect();
    super::compose_highlight::classify(&doc_lines)
        .get(row)
        .and_then(|cls| cls.first())
        .is_some_and(|cls| cls.code)
}

/// インラインコードは MFM で改行をまたげないので、空でない行ごとに囲む。
/// `raw` は、コードブロックの中。原文なので、既存のバッククォートは外さず、選択をそのまま囲む。
fn inline_code(value: &[char], start: usize, end: usize, raw: bool, repeat: bool) -> FormatResult {
    // コードブロックの中は原文なので、元からあるバッククォートを外さない（外すと、コード例の意味が
    // 変わる）。直前に付けた 1 組だけを、同じ選択への繰り返しで外す。
    let unwrap = |value: &[char], start, end, pairs: &[Pair]| {
        if raw && !repeat {
            None
        } else {
            unwrap_with(value, start, end, pairs, raw)
        }
    };
    if start == end {
        // キャレットの両側に記号があれば外し、なければ 2 個入れて間にキャレットを置く。
        return unwrap(value, start, end, &[("`", "`")])
            .unwrap_or_else(|| result(splice(value, start, end, "``"), start + 1, start + 1));
    }
    if value[start..end].contains(&'\n') {
        return wrap_each_line(value, start, end, ("`", "`"), &[("`", "`")]);
    }
    unwrap(value, start, end, &[("`", "`")])
        .unwrap_or_else(|| wrap(value, start, end, ("`", "`"), &[]))
}

/// 選択がかかる最初の行の頭と、最後の行の終わり。改行の直後で終わる選択は、次の行まで届かない。
fn line_range(value: &[char], start: usize, end: usize) -> (usize, usize) {
    let line_start = value[..start]
        .iter()
        .rposition(|c| *c == '\n')
        .map_or(0, |i| i + 1);
    let last = if end > start && value[end - 1] == '\n' {
        end - 1
    } else {
        end
    };
    let line_end = value[last..]
        .iter()
        .position(|c| *c == '\n')
        .map_or(value.len(), |i| last + i);
    (line_start, line_end)
}

fn quote(value: &[char], start: usize, end: usize) -> FormatResult {
    let (line_start, line_end) = line_range(value, start, end);
    let block = text(&value[line_start..line_end]);
    let lines: Vec<&str> = block.split('\n').collect();
    let all_quoted = lines.iter().all(|line| line.starts_with("> "));
    let next = lines
        .iter()
        .map(|line| {
            if all_quoted {
                line[2..].to_string()
            } else {
                format!("> {line}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let next_len = len(&next);
    // 空行に選択なしで付けたときは、`> ` の直後にキャレットを置く（続けて書けるように）。
    if start == end && line_start == line_end && !all_quoted {
        return result(
            splice(value, line_start, line_end, &next),
            line_start + 2,
            line_start + 2,
        );
    }
    result(
        splice(value, line_start, line_end, &next),
        line_start,
        line_start + next_len,
    )
}

const FENCE_OPEN: &str = "```\n";
const FENCE_CLOSE: &str = "\n```";

/// コードブロックは行を単位にするので、選択がかかる行の全体を囲む。適用で改行を足さないため、
/// 同じ操作で元の行に戻る。
fn code_block(value: &[char], start: usize, end: usize) -> FormatResult {
    let mut result = code_block_lines(value, start, end);
    // 選択なしなら、適用でも解除でも、本文を選択状態にせずキャレットだけを置く。
    if start == end {
        result.selection_start = result.selection_end;
    }
    result
}

fn code_block_lines(value: &[char], start: usize, end: usize) -> FormatResult {
    let open = chars(FENCE_OPEN);
    let close = chars(FENCE_CLOSE);
    // 中にフェンスの行がない（1 組のブロックだけを囲んでいる）。
    let single = |inner: &[char]| {
        let inner = text(inner);
        !inner.split('\n').any(|line| line.trim_end() == "```")
    };
    let selected = &value[start..end];
    // 選択がフェンスを含む → 外す。
    if selected.len() >= open.len() + close.len()
        && selected.starts_with(&open)
        && selected.ends_with(&close)
        && single(&selected[open.len()..selected.len() - close.len()])
    {
        let inner = text(&selected[open.len()..selected.len() - close.len()]);
        let inner_len = len(&inner);
        return result(splice(value, start, end, &inner), start, start + inner_len);
    }
    let (line_start, line_end) = line_range(value, start, end);
    // 選択行そのものがフェンスで囲まれている（閉じフェンスの次の行頭までの選択など）→ 外す。
    let lines = &value[line_start..line_end];
    if lines.len() >= open.len() + close.len()
        && lines.starts_with(&open)
        && lines.ends_with(&close)
        && single(&lines[open.len()..lines.len() - close.len()])
    {
        let inner = text(&lines[open.len()..lines.len() - close.len()]);
        let inner_len = len(&inner);
        return result(
            splice(value, line_start, line_end, &inner),
            line_start,
            line_start + inner_len,
        );
    }
    // 選択行の直前直後がフェンス行 → 外す。
    if line_start >= open.len()
        && value[line_start - open.len()..line_start] == open[..]
        && value.len() >= line_end + close.len()
        && value[line_end..line_end + close.len()] == close[..]
        && single(&value[line_start..line_end])
    {
        let from = line_start - open.len();
        let inner = text(&value[line_start..line_end]);
        let inner_len = len(&inner);
        return result(
            splice(value, from, line_end + close.len(), &inner),
            from,
            from + inner_len,
        );
    }
    let inner = text(&value[line_start..line_end]);
    let inner_len = len(&inner);
    let open_len = open.len();
    result(
        splice(
            value,
            line_start,
            line_end,
            &format!("{FENCE_OPEN}{inner}{FENCE_CLOSE}"),
        ),
        line_start + open_len + if start == end { inner_len } else { 0 },
        line_start + open_len + inner_len,
    )
}

/// `rest` の先頭が `](url)`（url に `)` と空白を含まない）なら、その長さ。
fn link_tail(rest: &[char]) -> Option<usize> {
    if !rest.starts_with(&[']', '(']) {
        return None;
    }
    let close = rest.iter().position(|c| *c == ')')?;
    rest[2..close]
        .iter()
        .all(|c| !c.is_whitespace())
        .then_some(close + 1)
}

fn link(value: &[char], start: usize, end: usize) -> FormatResult {
    let selected = &value[start..end];
    // 改行をまたぐ選択は、リンクにも解除にもせず、本文を変えない。
    if selected.contains(&'\n') {
        return result(text(value), start, end);
    }
    // 選択したリンク全体、またはラベルだけを選んだ場合は、ラベルに戻す。
    if selected.first() == Some(&'[')
        && let Some(close) = selected.iter().position(|c| *c == ']')
        && link_tail(&selected[close..]) == Some(selected.len() - close)
    {
        let label = text(&selected[1..close]);
        let label_len = len(&label);
        return result(splice(value, start, end, &label), start, start + label_len);
    }
    // URL だけを選んでいる（リンクを作った直後）→ ラベルに戻す。
    if start >= 2
        && value[start - 2..start] == ['\u{5d}', '(']
        && value.get(end) == Some(&')')
        && !selected.iter().any(|c| c.is_whitespace())
        && let Some(open) = value[..start - 2].iter().rposition(|c| *c == '[')
        && !value[open + 1..start - 2]
            .iter()
            .any(|c| *c == ']' || *c == '\n')
    {
        let label = text(&value[open + 1..start - 2]);
        let label_len = len(&label);
        return result(splice(value, open, end + 1, &label), open, open + label_len);
    }
    if start > 0
        && value[start - 1] == '['
        && let Some(tail) = link_tail(&value[end..])
    {
        return result(
            splice(value, start - 1, end + tail, &text(selected)),
            start - 1,
            start - 1 + selected.len(),
        );
    }
    // ラベルに改行は入れられない（複数行では、本文を変えない）。
    if selected.contains(&'\n') {
        return result(text(value), start, end);
    }
    let label = text(selected);
    let url_start = start + selected.len() + 3;
    let url = "https://";
    result(
        splice(value, start, end, &format!("[{label}]({url})")),
        url_start,
        url_start + len(url),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 結果の値と、選択されている文字列。
    fn run(value: &str, start: usize, end: usize, format: Format) -> (String, String) {
        let r = apply(value, start, end, format);
        let selected = r
            .value
            .chars()
            .skip(r.selection_start)
            .take(r.selection_end - r.selection_start)
            .collect();
        (r.value, selected)
    }

    fn value(v: &str, start: usize, end: usize, format: Format) -> String {
        run(v, start, end, format).0
    }

    #[test]
    fn wraps_the_selection() {
        let r = apply("hello world", 6, 11, Format::Bold);
        assert_eq!(r, result("hello **world**".into(), 8, 13));
    }

    #[test]
    fn puts_the_caret_between_markers_when_nothing_is_selected() {
        assert_eq!(
            apply("ab", 1, 1, Format::Strike),
            result("a~~~~b".into(), 3, 3)
        );
        assert_eq!(
            apply("ab", 1, 1, Format::InlineCode),
            result("a``b".into(), 2, 2)
        );
    }

    #[test]
    fn toggles_off_when_the_selection_includes_the_markers() {
        assert_eq!(apply("**x**", 0, 5, Format::Bold), result("x".into(), 0, 1));
    }

    #[test]
    fn toggles_off_when_the_markers_surround_the_selection() {
        assert_eq!(
            apply("a <i>b</i> c", 5, 6, Format::Italic),
            result("a b c".into(), 2, 3)
        );
    }

    #[test]
    fn italic_uses_the_tag_form_and_stays_apart_from_bold() {
        assert_eq!(value("重要", 0, 2, Format::Italic), "<i>重要</i>");
        let (v, selected) = run("**text**", 2, 6, Format::Italic);
        assert_eq!(v, "**<i>text</i>**");
        assert_eq!(selected, "text");
        assert_eq!(value(&v, 5, 9, Format::Italic), "**text**");
    }

    #[test]
    fn multi_line_selections_are_wrapped_line_by_line() {
        // TUI は MFM を 1 行ずつ解析するので、行ごとに囲む。
        assert_eq!(value("a", 0, 1, Format::Strike), "~~a~~");
        assert_eq!(value("A\nB", 0, 3, Format::Strike), "~~A~~\n~~B~~");
        assert_eq!(value("A\n\nB", 0, 4, Format::Bold), "**A**\n\n**B**");
        assert_eq!(
            value("一\n二", 0, 3, Format::Italic),
            "<i>一</i>\n<i>二</i>"
        );
        assert_eq!(value("~~A~~\n~~B~~", 0, 11, Format::Strike), "A\nB");
        assert_eq!(value("**A**\n**B**", 0, 11, Format::Bold), "A\nB");
        assert_eq!(value("~~a~~", 0, 5, Format::Strike), "a");
        // Web 版が作った複数行の `<s>` も外せる（1 行ずつ付けた形ではない）。
        assert_eq!(value("<s>A</s>\n<s>B</s>", 0, 17, Format::Strike), "A\nB");
    }

    #[test]
    fn unwrap_ignores_marks_inside_plain_and_code() {
        // `<plain>` の中の `**` は書式の記号ではないので、外側の太字を 1 組だけ外せる。
        let bolded = value("p <plain>**x**</plain>", 0, 22, Format::Bold);
        assert_eq!(bolded, "**p <plain>**x**</plain>**");
        assert_eq!(
            value(&bolded, 0, 26, Format::Bold),
            "p <plain>**x**</plain>"
        );
        assert_eq!(
            value(&bolded, 2, 24, Format::Bold),
            "p <plain>**x**</plain>"
        );
        // 選択がコードの外で始まり、中で終わるとき、コード内の `**` を解除の相手にしない。
        assert_eq!(value("**x `y**` ", 0, 8, Format::Bold), "****x `y****` ");
        // コードブロックの中では、既存のバッククォートを外さず囲む。
        assert_eq!(
            value("```\n`abc`\n```", 4, 9, Format::InlineCode),
            "```\n``abc``\n```"
        );
    }

    #[test]
    fn multi_line_toggle_ignores_marks_inside_plain_and_repeats_in_code_blocks() {
        let text = "p <plain>**x**</plain>\nq";
        let once = value(text, 0, 24, Format::Bold);
        assert_eq!(once, "**p <plain>**x**</plain>**\n**q**");
        assert_eq!(value(&once, 0, 32, Format::Bold), text);
        // コードブロックの中は原文。元からあるバッククォートは外さず、選択をそのまま囲む。
        assert_eq!(
            value("```\nconst s = `abc`;\n```", 15, 18, Format::InlineCode),
            "```\nconst s = ``abc``;\n```"
        );
        // 同じ選択へ直後に繰り返すと、直前に付けた 1 組だけを外す。
        let fenced = "```\nabc\n```";
        let first = apply(fenced, 4, 7, Format::InlineCode);
        assert_eq!(first.value, "```\n`abc`\n```");
        let second = apply_after(
            &first.value,
            first.selection_start,
            first.selection_end,
            Format::InlineCode,
            true,
        );
        assert_eq!(second.value, fenced);
        // 元からあるバッククォートは、繰り返しでも外さない。
        let code = "```\nconst s = `abc`;\n```";
        let wrapped = apply(code, 15, 18, Format::InlineCode);
        let again = apply_after(
            &wrapped.value,
            wrapped.selection_start,
            wrapped.selection_end,
            Format::InlineCode,
            true,
        );
        assert_eq!(again.value, code);
        // 複数行を一組として解除する経路でも、選択の外の `` ` `` を数える。
        let out = value("X `**x`\ny**", 3, 11, Format::Bold);
        assert!(out.contains("`**x`") || out.contains("**x`"), "{out}");
        // 開きの記号がコードの中にあるときは、複数行でも解除しない（コード内の `**` を残す）。
        let out = value("X `**x`**\n**a**", 3, 15, Format::Bold);
        assert_eq!(out, "X `****x`****\n**a**");
    }

    #[test]
    fn multi_line_toggle_sees_code_that_crosses_the_selection() {
        let text = "**a**\n**x `y**`";
        // コード内の `**` は残り、2 行目は組で囲まれる（1 行目はすでに太字）。
        assert_eq!(value(text, 0, 14, Format::Bold), "**a**\n****x `y****`");
    }

    #[test]
    fn split_unwrap_and_multi_line_plain_respect_protected_marks() {
        // 開き記号だけを含む選択でも、コード内の `**` を外さない。
        let out = value("X `**x`\ny**", 3, 9, Format::Bold);
        assert_eq!(out, "X `****x`**\n**y****");
        // 改行をまたぐ `<plain>` の中の `<s>` は数えず、外側の 1 組だけを外す。
        let text = "<s><plain>\n<s>\n</plain></s>";
        assert_eq!(value(text, 0, 29, Format::Strike), "<plain>\n<s>\n</plain>");
    }

    #[test]
    fn plain_tags_written_in_code_do_not_protect_other_lines() {
        let text = "開始タグは `<plain>`\n**太字**\n終了タグは `</plain>`";
        let start = text.chars().position(|c| c == '太').unwrap();
        assert_eq!(
            value(text, start, start + 2, Format::Bold),
            "開始タグは `<plain>`\n太字\n終了タグは `</plain>`"
        );
        // 選択にバッククォートを含むコードブロックの繰り返しも、直前に付けた 1 組を外す。
        let code = "```\nconst s = `abc`;\n```";
        let first = apply(code, 14, 19, Format::InlineCode);
        assert_eq!(first.value, "```\nconst s = ``abc``;\n```");
        let second = apply_after(
            &first.value,
            first.selection_start,
            first.selection_end,
            Format::InlineCode,
            true,
        );
        assert_eq!(second.value, code);
    }

    #[test]
    fn backticks_inside_plain_do_not_hide_its_closing_tag() {
        let text = "<plain>**例** と `</plain>、次は `code`";
        let start = text.chars().position(|c| c == '例').unwrap();
        assert_eq!(
            value(text, start, start + 1, Format::Bold),
            "<plain>****例**** と `</plain>、次は `code`"
        );
    }

    #[test]
    fn many_code_spans_and_unclosed_plain_tags_stay_linear() {
        let code = format!("{}z", "`x` a ".repeat(40000));
        let started = std::time::Instant::now();
        let _ = value(&code, 100, 104, Format::Bold);
        let plain = format!("{}z", "<plain>a ".repeat(40000));
        let _ = value(&plain, 100, 104, Format::Bold);
        assert!(started.elapsed().as_secs() < 5);
    }

    #[test]
    fn inline_code_wraps_each_non_empty_line_and_toggles_off() {
        assert_eq!(value("A\n\nB", 0, 4, Format::InlineCode), "`A`\n\n`B`");
        assert_eq!(value("`A`\n`B`", 0, 7, Format::InlineCode), "A\nB");
        assert_eq!(value("x `y` z", 3, 4, Format::InlineCode), "x y z");
    }

    #[test]
    fn review_edge_cases() {
        // 選択なしのコードブロックは、本文を保ち、キャレットを中身の末尾に置く。
        assert_eq!(
            apply("abc", 3, 3, Format::CodeBlock),
            result("```\nabc\n```".into(), 7, 7)
        );
        // 閉じフェンスの次の行頭までの選択でも外せる。
        let fenced = "```\nA\n```\nB";
        assert_eq!(value(fenced, 0, 10, Format::CodeBlock), "A\nB");
        // 空のインラインコードは、同じ操作で外れる。
        let made = apply("", 0, 0, Format::InlineCode);
        assert_eq!(made, result("``".into(), 1, 1));
        assert_eq!(apply(&made.value, 1, 1, Format::InlineCode).value, "");
        // 選択全体を囲む `<s>…</s>` は、複数行でも外せる。
        assert_eq!(value("<s>A\nB</s>", 3, 6, Format::Strike), "A\nB");
        assert_eq!(value("<s>A\nB</s>", 0, 11, Format::Strike), "A\nB");
    }

    #[test]
    fn mixed_lines_are_not_unwrapped_across_each_other() {
        assert_eq!(
            value("**A**\nB\n**C**", 0, 13, Format::Bold),
            "**A**\n**B**\n**C**"
        );
        // 選択なしで外したときも、キャレットだけを元の行の末尾に置く。
        let made = apply("abc", 3, 3, Format::CodeBlock);
        let back = apply(
            &made.value,
            made.selection_start,
            made.selection_end,
            Format::CodeBlock,
        );
        assert_eq!(back, result("abc".into(), 3, 3));
    }

    #[test]
    fn selections_that_cut_through_the_markers_keep_each_line_whole() {
        // `**A**` の `**` の内側から、`**C**` の `**` の手前までを選ぶ。
        let v = "**A**\nB\n**C**";
        assert_eq!(value(v, 2, 11, Format::Bold), "**A**\n**B**\n**C**");
        // 2 種類の取り消し線が混在していても、全行にあれば外す。
        assert_eq!(value("~~A~~\n<s>B</s>", 0, 14, Format::Strike), "A\nB");
    }

    #[test]
    fn a_selection_ending_at_the_next_line_start_leaves_that_line_alone() {
        assert_eq!(value("A\n**B**", 0, 2, Format::Bold), "**A**\n**B**");
        assert_eq!(value("A\n**B**", 0, 2, Format::Italic), "<i>A</i>\n**B**");
    }

    #[test]
    fn keeps_the_line_break_in_the_selection_and_takes_off_half_selected_tags() {
        // 次の行頭までの選択は、適用後も次の行頭までを選んだままにする。
        assert_eq!(
            apply("A\nB", 0, 2, Format::Bold),
            result("**A**\nB".into(), 0, 6)
        );
        // 片側のタグを含めて選んでも、`<s>…</s>` を外す。
        assert_eq!(value("<s>A\nB</s>", 0, 6, Format::Strike), "A\nB");
        assert_eq!(value("<s>A\nB</s>", 3, 10, Format::Strike), "A\nB");
    }

    #[test]
    fn closed_markers_inside_the_selection_are_not_paired_with_outside_ones() {
        // 選択の先頭の `A` は閉じていて、選択直後の `B` の開き記号とは組にならない。
        // 選択外の `**B**` は壊さず、選択内の `**A**` は行全体の太字にまとめる。
        let v = value("**A** と\n次は **B**", 0, 11, Format::Bold);
        assert_eq!(v, "**A と**\n**次は ****B**");
    }

    #[test]
    fn merging_keeps_code_and_does_not_unwrap_separate_runs() {
        // コード例の中の `**` は、書式の記号ではない。
        assert_eq!(
            value("例: `**x**`\n説明", 0, 13, Format::Bold),
            "**例: `**x**`**\n**説明**"
        );
        // 別々の太字区間の先頭と末尾を、1 組として外さない。
        assert_eq!(
            value("**A** と **B**\n次は **C**", 0, 22, Format::Bold),
            "**A と B**\n**次は C**"
        );
        // 1 行の選択は、そのまま囲む（中の記号は触らない）。
        assert_eq!(value("`A` と `B`", 0, 9, Format::InlineCode), "`A と B`");
        assert_eq!(value("例: `**x**`", 0, 10, Format::Bold), "**例: `**x**`**");
        // 繰り返すと元に戻る。
        let made = apply("例: `**x**`", 0, 10, Format::Bold);
        let back = apply(
            &made.value,
            made.selection_start,
            made.selection_end,
            Format::Bold,
        );
        assert_eq!(back.value, "例: `**x**`");
        // コードブロックの中の演算子は消さない。
        assert_eq!(
            value("```\nreturn a ** b ** c\n```", 4, 22, Format::Bold),
            "```\n**return a ** b ** c**\n```"
        );
    }

    #[test]
    fn quotes_every_selected_line_and_toggles_back() {
        let quoted = apply("a\nb\nc", 0, 3, Format::Quote);
        assert_eq!(quoted.value, "> a\n> b\nc");
        let back = apply(
            &quoted.value,
            quoted.selection_start,
            quoted.selection_end,
            Format::Quote,
        );
        assert_eq!(back.value, "a\nb\nc");
    }

    #[test]
    fn quote_boundaries() {
        // キャレットが先頭のとき、前の行には触れない（先頭が改行でも）。
        assert_eq!(value("\na", 0, 0, Format::Quote), "> \na");
        assert_eq!(value("a\nb\nc", 3, 3, Format::Quote), "a\n> b\nc");
        // 改行の直後で終わる選択は、次の行を含めない。
        assert_eq!(value("a\nb", 0, 2, Format::Quote), "> a\nb");
        // 空行に選択なしで付けたら、`> ` の直後にキャレットを置く。
        assert_eq!(apply("", 0, 0, Format::Quote), result("> ".into(), 2, 2));
    }

    #[test]
    fn code_block_starts_on_its_own_lines_and_toggles_off() {
        // 文の途中だけ選んでも、行全体を囲む。
        let (v, selected) = run("a b c", 2, 3, Format::CodeBlock);
        assert_eq!(v, "```\na b c\n```");
        assert_eq!(selected, "a b c");
        // 同じ操作で、改行を残さず元の行に戻る。
        let made = apply("abc", 1, 2, Format::CodeBlock);
        let back = apply(
            &made.value,
            made.selection_start,
            made.selection_end,
            Format::CodeBlock,
        );
        assert_eq!(back.value, "abc");
        let in_text = apply("x\nabc\ny", 3, 4, Format::CodeBlock);
        assert_eq!(in_text.value, "x\n```\nabc\n```\ny");
        let back = apply(
            &in_text.value,
            in_text.selection_start,
            in_text.selection_end,
            Format::CodeBlock,
        );
        assert_eq!(back.value, "x\nabc\ny");
        let (made, _) = run("a", 0, 1, Format::CodeBlock);
        assert_eq!(made, "```\na\n```");
        assert_eq!(value(&made, 0, 9, Format::CodeBlock), "a");
    }

    #[test]
    fn link_selects_the_placeholder_and_toggles_off() {
        let (v, selected) = run("see docs", 4, 8, Format::Link);
        assert_eq!(v, "see [docs](https://)");
        assert_eq!(selected, "https://");
        // 作った直後（URL を選んだ状態）でもう一度押すと、ラベルに戻す。
        let made = apply("docs", 0, 4, Format::Link);
        let back = apply(
            &made.value,
            made.selection_start,
            made.selection_end,
            Format::Link,
        );
        assert_eq!(back, result("docs".into(), 0, 4));
        assert_eq!(value("[docs](https://a.b)", 1, 5, Format::Link), "docs");
        assert_eq!(value("[docs](https://a.b)", 0, 19, Format::Link), "docs");
    }

    #[test]
    fn review_round_edge_cases() {
        // コードブロック内の行は、解除でも本文を消さない。
        let block = "```\n<i>A</i>\n<i>B</i>\n```";
        assert_eq!(value(block, 4, 19, Format::Italic), block);
        // 閉じ記号を探すときも、インラインコードの中は読み飛ばす。
        assert_eq!(
            value("**A `**` B**\nC", 0, 15, Format::Bold),
            "**A `**` B**\n**C**"
        );
        // 別々のコードブロックを 1 組として外さない。
        let two = "```\nA\n```\n```\nB\n```";
        assert!(value(two, 0, two.chars().count(), Format::CodeBlock).starts_with("```\n```\nA"));
        // 複数行の選択からリンクは作らない。
        assert_eq!(value("A\nB", 0, 3, Format::Link), "A\nB");
        // 組が多い行でも、線形の時間で終わる。
        let long = format!("{}\nx", "**A** ".repeat(20000));
        let n = long.chars().count();
        let started = std::time::Instant::now();
        let _ = value(&long, 0, n, Format::Bold);
        assert!(started.elapsed().as_secs() < 5);
    }

    #[test]
    fn single_line_merges_outside_code_blocks_only() {
        assert_eq!(value("**A** と **B**", 0, 14, Format::Bold), "**A と B**");
        // コードブロックの中の行は、原文のまま囲む。
        let block = "```\nconst s = `hello`;\n```";
        assert_eq!(
            value(block, 4, 22, Format::InlineCode),
            "```\n`const s = `hello`;`\n```"
        );
    }

    #[test]
    fn third_review_round() {
        // 選択がコードの中なら、中の記号を取り除かない。
        assert_eq!(
            value("例: `a ** b ** c` ", 4, 15, Format::Bold),
            "例: `**a ** b ** c**` "
        );
        // 文字どおりの ```rust の 1 行も、囲んで解除できる。
        let wrapped = value("```rust", 0, 7, Format::CodeBlock);
        assert_eq!(wrapped, "```\n```rust\n```");
        // 改行をまたぐリンクは、解除もしない。
        let link = "[A\nB](https://a.b)";
        assert_eq!(value(link, 0, link.chars().count(), Format::Link), link);
    }

    #[test]
    fn code_spans_overlapping_the_selection_keep_their_markers() {
        // コードの途中まで（閉じのバッククォートを含めない）を選んでも、中の記号は残る。
        assert_eq!(
            value("例: `a ** b ** c` ", 0, 15, Format::Bold),
            "**例: `a ** b ** c**` "
        );
        // 短いコードが多数ある行でも、線形の時間で終わる。
        let long = format!("{}z", "`x` a ".repeat(20000));
        let n = long.chars().count();
        let started = std::time::Instant::now();
        let _ = value(&long, 0, n, Format::Italic);
        let _ = value(&format!("<i>{long}</i>"), 0, n + 7, Format::Italic);
        assert!(started.elapsed().as_secs() < 5);
    }

    #[test]
    fn multi_line_formats_respect_code_and_merge_backticks() {
        assert_eq!(
            value("説明\n例: `a ** b ** c` ", 0, 20, Format::Bold),
            "**説明**\n**例: `a ** b ** c` **"
        );
        assert_eq!(
            value("a `b` c\nd", 0, 9, Format::InlineCode),
            "`a b c`\n`d`"
        );
    }

    #[test]
    fn inline_code_expands_to_cover_partly_selected_code() {
        // `abc` の途中から選んでも、既存のコードをまとめて 1 組にする。
        assert_eq!(
            value("`abc` と `def`\n次", 2, 16, Format::InlineCode),
            "`abc と def`\n`次`"
        );
    }

    #[test]
    fn a_selection_inside_one_code_span_is_not_expanded() {
        assert_eq!(value("`abc`", 2, 3, Format::InlineCode), "`a`b`c`");
        let long = format!("{}z", "`x` a ".repeat(20000));
        let started = std::time::Instant::now();
        let _ = value(&long, 100, 104, Format::InlineCode);
        assert!(started.elapsed().as_secs() < 5);
    }

    #[test]
    fn partly_selected_code_is_split_around_the_selection() {
        assert_eq!(value("`abc`", 1, 2, Format::InlineCode), "a`bc`");
        assert_eq!(value("`abc`", 2, 4, Format::InlineCode), "`a`bc");
        assert_eq!(value("`abc`", 1, 4, Format::InlineCode), "abc");
    }

    #[test]
    fn code_blocks_plain_and_inline_code_keep_their_text() {
        // コードブロック内では、選択をそのまま囲み、既存のバッククォートを動かさない。
        let block = "```\nconst s = `hello`;\n```";
        assert_eq!(
            value(block, 15, 17, Format::InlineCode),
            "```\nconst s = ``he`llo`;\n```"
        );
        // <plain> の中の記号は、まとめない。
        assert_eq!(
            value("p <plain>**x**</plain>", 0, 22, Format::Bold),
            "**p <plain>**x**</plain>**"
        );
        // コードの中の `**x**` だけを選んでも、記号を解除しない。
        assert_eq!(value("`**x**`", 1, 6, Format::Bold), "`****x****`");
    }

    #[test]
    fn counts_positions_in_characters() {
        let (v, selected) = run("日本語です", 0, 3, Format::Bold);
        assert_eq!(v, "**日本語**です");
        assert_eq!(selected, "日本語");
        assert_eq!(value("[日本](https://a.b)", 1, 3, Format::Link), "日本");
    }

    #[test]
    fn every_format_has_a_distinct_key() {
        for format in Format::ALL {
            assert_eq!(Format::from_key(format.key()), Some(format));
        }
        assert_eq!(Format::from_key('x'), None);
    }
}
