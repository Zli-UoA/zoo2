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
pub fn apply(
    value: &str,
    selection_start: usize,
    selection_end: usize,
    format: Format,
) -> FormatResult {
    let chars = chars(value);
    let size = chars.len();
    let start = selection_start.min(selection_end).min(size);
    let end = selection_start.max(selection_end).min(size);
    match format {
        Format::Quote => quote(&chars, start, end),
        Format::CodeBlock => code_block(&chars, start, end),
        Format::Link => link(&chars, start, end),
        Format::InlineCode => inline_code(&chars, start, end),
        // `*x*` は日本語に効かず太字の `**` と区別もできないので、斜体はタグにする。
        Format::Italic => wrap(&chars, start, end, ("<i>", "</i>"), &[("<i>", "</i>")]),
        // `~~` は 1 行の中だけなので、複数行は `<s>` にする。
        Format::Strike => {
            let multiline = chars[start..end].contains(&'\n');
            let pair = if multiline {
                ("<s>", "</s>")
            } else {
                ("~~", "~~")
            };
            wrap(&chars, start, end, pair, &[("~~", "~~"), ("<s>", "</s>")])
        }
        Format::Bold => wrap(&chars, start, end, ("**", "**"), &[("**", "**")]),
    }
}

/// 選択の中、またはすぐ外にある記号の組を外す。
fn unwrap(value: &[char], start: usize, end: usize, pairs: &[Pair]) -> Option<FormatResult> {
    let selected = &value[start..end];
    for (open, close) in pairs {
        let (open, close) = (chars(open), chars(close));
        if selected.len() >= open.len() + close.len()
            && selected.starts_with(&open)
            && selected.ends_with(&close)
        {
            let inner = text(&selected[open.len()..selected.len() - close.len()]);
            let inner_len = len(&inner);
            return Some(result(
                splice(value, start, end, &inner),
                start,
                start + inner_len,
            ));
        }
        if start >= open.len()
            && value[start - open.len()..start] == open[..]
            && value.len() >= end + close.len()
            && value[end..end + close.len()] == close[..]
        {
            let from = start - open.len();
            return Some(result(
                splice(value, from, end + close.len(), &text(selected)),
                from,
                end - open.len(),
            ));
        }
    }
    None
}

fn wrap(value: &[char], start: usize, end: usize, apply: Pair, pairs: &[Pair]) -> FormatResult {
    if let Some(removed) = unwrap(value, start, end, pairs) {
        return removed;
    }
    let (open, close) = apply;
    let middle = format!("{open}{}{close}", text(&value[start..end]));
    result(
        splice(value, start, end, &middle),
        start + len(open),
        end + len(open),
    )
}

/// インラインコードは MFM で改行をまたげないので、空でない行ごとに囲む。
fn inline_code(value: &[char], start: usize, end: usize) -> FormatResult {
    let selected = text(&value[start..end]);
    let lines: Vec<&str> = selected.split('\n').collect();
    let wrapped = lines.iter().any(|line| !line.is_empty())
        && lines
            .iter()
            .filter(|line| !line.is_empty())
            .all(|line| len(line) >= 2 && line.starts_with('`') && line.ends_with('`'));
    if wrapped {
        let next = lines
            .iter()
            .map(|line| {
                if line.is_empty() {
                    String::new()
                } else {
                    line[1..line.len() - 1].to_string()
                }
            })
            .collect::<Vec<_>>()
            .join("\n");
        let next_len = len(&next);
        return result(splice(value, start, end, &next), start, start + next_len);
    }
    if lines.len() == 1 {
        if let Some(outside) = unwrap(value, start, end, &[("`", "`")]) {
            return outside;
        }
        // 選択なしでも、記号だけを入れてキャレットを中に置く。
        return wrap(value, start, end, ("`", "`"), &[]);
    }
    let next = lines
        .iter()
        .map(|line| {
            if line.is_empty() {
                String::new()
            } else {
                format!("`{line}`")
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let next_len = len(&next);
    result(splice(value, start, end, &next), start, start + next_len)
}

fn quote(value: &[char], start: usize, end: usize) -> FormatResult {
    let line_start = value[..start]
        .iter()
        .rposition(|c| *c == '\n')
        .map_or(0, |i| i + 1);
    // 改行の直後で終わる選択は、次の行まで届かない。
    let last = if end > start && value[end - 1] == '\n' {
        end - 1
    } else {
        end
    };
    let line_end = value[last..]
        .iter()
        .position(|c| *c == '\n')
        .map_or(value.len(), |i| last + i);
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
    result(
        splice(value, line_start, line_end, &next),
        line_start,
        line_start + next_len,
    )
}

const FENCE_OPEN: &str = "```\n";
const FENCE_CLOSE: &str = "\n```";

fn code_block(value: &[char], start: usize, end: usize) -> FormatResult {
    // 選択の中、またはすぐ外にあるフェンスを外す。
    if let Some(removed) = unwrap(value, start, end, &[(FENCE_OPEN, FENCE_CLOSE)]) {
        return removed;
    }
    let before = if start > 0 && value[start - 1] != '\n' {
        "\n"
    } else {
        ""
    };
    let after = if end < value.len() && value[end] != '\n' {
        "\n"
    } else {
        ""
    };
    let open = format!("{before}{FENCE_OPEN}");
    let close = format!("{FENCE_CLOSE}{after}");
    let middle = format!("{open}{}{close}", text(&value[start..end]));
    let open_len = len(&open);
    result(
        splice(value, start, end, &middle),
        start + open_len,
        end + open_len,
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
    // 選択したリンク全体、またはラベルだけを選んだ場合は、ラベルに戻す。
    if selected.first() == Some(&'[')
        && let Some(close) = selected.iter().position(|c| *c == ']')
        && link_tail(&selected[close..]) == Some(selected.len() - close)
    {
        let label = text(&selected[1..close]);
        let label_len = len(&label);
        return result(splice(value, start, end, &label), start, start + label_len);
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
    fn strike_uses_tilde_for_one_line_and_tag_across_lines() {
        assert_eq!(value("a", 0, 1, Format::Strike), "~~a~~");
        assert_eq!(value("A\nB", 0, 3, Format::Strike), "<s>A\nB</s>");
        assert_eq!(value("<s>A\nB</s>", 3, 6, Format::Strike), "A\nB");
        assert_eq!(value("~~a~~", 0, 5, Format::Strike), "a");
    }

    #[test]
    fn inline_code_wraps_each_non_empty_line_and_toggles_off() {
        assert_eq!(value("A\n\nB", 0, 4, Format::InlineCode), "`A`\n\n`B`");
        assert_eq!(value("`A`\n`B`", 0, 7, Format::InlineCode), "A\nB");
        assert_eq!(value("x `y` z", 3, 4, Format::InlineCode), "x y z");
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
    }

    #[test]
    fn code_block_starts_on_its_own_lines_and_toggles_off() {
        let (v, selected) = run("x y z", 2, 3, Format::CodeBlock);
        assert_eq!(v, "x \n```\ny\n```\n z");
        assert_eq!(selected, "y");
        let (made, _) = run("a", 0, 1, Format::CodeBlock);
        assert_eq!(made, "```\na\n```");
        assert_eq!(value(&made, 4, 5, Format::CodeBlock), "a");
        assert_eq!(value(&made, 0, 9, Format::CodeBlock), "a");
    }

    #[test]
    fn link_selects_the_placeholder_and_toggles_off() {
        let (v, selected) = run("see docs", 4, 8, Format::Link);
        assert_eq!(v, "see [docs](https://)");
        assert_eq!(selected, "https://");
        assert_eq!(value("[docs](https://a.b)", 1, 5, Format::Link), "docs");
        assert_eq!(value("[docs](https://a.b)", 0, 19, Format::Link), "docs");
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
