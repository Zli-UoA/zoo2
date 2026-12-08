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

    fn wrapper(self) -> Option<(&'static str, &'static str)> {
        match self {
            Format::Bold => Some(("**", "**")),
            Format::Italic => Some(("*", "*")),
            Format::Strike => Some(("~~", "~~")),
            Format::InlineCode => Some(("`", "`")),
            _ => None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct FormatResult {
    pub value: String,
    pub selection_start: usize,
    pub selection_end: usize,
}

fn chars(s: &str) -> Vec<char> {
    s.chars().collect()
}

fn text(chars: &[char]) -> String {
    chars.iter().collect()
}

fn splice(value: &[char], start: usize, end: usize, middle: &str) -> String {
    let mut out = text(&value[..start]);
    out.push_str(middle);
    out.push_str(&text(&value[end..]));
    out
}

/// `selection_start` / `selection_end`（文字位置）の範囲に書式を当てる。囲む書式は、すでに付いていれば外す。
pub fn apply(
    value: &str,
    selection_start: usize,
    selection_end: usize,
    format: Format,
) -> FormatResult {
    let chars = chars(value);
    let len = chars.len();
    let start = selection_start.min(selection_end).min(len);
    let end = selection_start.max(selection_end).min(len);
    match format {
        Format::Quote => quote(&chars, start, end),
        Format::CodeBlock => code_block(&chars, start, end),
        Format::Link => link(&chars, start, end),
        _ => wrap(
            &chars,
            start,
            end,
            format.wrapper().expect("wrapping format"),
        ),
    }
}

fn wrap(value: &[char], start: usize, end: usize, (open, close): (&str, &str)) -> FormatResult {
    let open_chars = chars(open);
    let close_chars = chars(close);
    let selected = &value[start..end];
    // 選択の中に記号がある → 外す。
    if selected.len() >= open_chars.len() + close_chars.len()
        && selected.starts_with(&open_chars)
        && selected.ends_with(&close_chars)
    {
        let inner = text(&selected[open_chars.len()..selected.len() - close_chars.len()]);
        return FormatResult {
            value: splice(value, start, end, &inner),
            selection_start: start,
            selection_end: start + inner.chars().count(),
        };
    }
    // 選択のすぐ外に記号がある → 外す。
    if start >= open_chars.len()
        && value[start - open_chars.len()..start] == open_chars[..]
        && value.len() >= end + close_chars.len()
        && value[end..end + close_chars.len()] == close_chars[..]
    {
        let mut out = text(&value[..start - open_chars.len()]);
        out.push_str(&text(selected));
        out.push_str(&text(&value[end + close_chars.len()..]));
        return FormatResult {
            value: out,
            selection_start: start - open_chars.len(),
            selection_end: end - open_chars.len(),
        };
    }
    let mut middle = String::from(open);
    middle.push_str(&text(selected));
    middle.push_str(close);
    FormatResult {
        value: splice(value, start, end, &middle),
        selection_start: start + open_chars.len(),
        selection_end: end + open_chars.len(),
    }
}

fn quote(value: &[char], start: usize, end: usize) -> FormatResult {
    let line_start = value[..start]
        .iter()
        .rposition(|c| *c == '\n')
        .map_or(0, |i| i + 1);
    let line_end = value[end..]
        .iter()
        .position(|c| *c == '\n')
        .map_or(value.len(), |i| end + i);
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
    FormatResult {
        value: splice(value, line_start, line_end, &next),
        selection_start: line_start,
        selection_end: line_start + next.chars().count(),
    }
}

fn code_block(value: &[char], start: usize, end: usize) -> FormatResult {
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
    let open = format!("{before}```\n");
    let close = format!("\n```{after}");
    let middle = format!("{open}{}{close}", text(&value[start..end]));
    let open_len = open.chars().count();
    FormatResult {
        value: splice(value, start, end, &middle),
        selection_start: start + open_len,
        selection_end: end + open_len,
    }
}

fn link(value: &[char], start: usize, end: usize) -> FormatResult {
    let label = text(&value[start..end]);
    let url_start = start + label.chars().count() + 3;
    let url = "https://";
    FormatResult {
        value: splice(value, start, end, &format!("[{label}]({url})")),
        selection_start: url_start,
        selection_end: url_start + url.chars().count(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sel(r: &FormatResult) -> String {
        r.value
            .chars()
            .skip(r.selection_start)
            .take(r.selection_end - r.selection_start)
            .collect()
    }

    #[test]
    fn wraps_the_selection() {
        let r = apply("hello world", 6, 11, Format::Bold);
        assert_eq!(r.value, "hello **world**");
        assert_eq!((r.selection_start, r.selection_end), (8, 13));
    }

    #[test]
    fn puts_the_caret_between_markers_when_nothing_is_selected() {
        let r = apply("ab", 1, 1, Format::Strike);
        assert_eq!(r.value, "a~~~~b");
        assert_eq!((r.selection_start, r.selection_end), (3, 3));
    }

    #[test]
    fn toggles_off_when_the_selection_includes_the_markers() {
        let r = apply("**x**", 0, 5, Format::Bold);
        assert_eq!(
            r,
            FormatResult {
                value: "x".into(),
                selection_start: 0,
                selection_end: 1
            }
        );
    }

    #[test]
    fn toggles_off_when_the_markers_surround_the_selection() {
        let r = apply("a *b* c", 3, 4, Format::Italic);
        assert_eq!(
            r,
            FormatResult {
                value: "a b c".into(),
                selection_start: 2,
                selection_end: 3
            }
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
    fn quotes_the_caret_line_when_nothing_is_selected() {
        let r = apply("a\nb\nc", 3, 3, Format::Quote);
        assert_eq!(r.value, "a\n> b\nc");
        // 先頭が改行の本文でも、その行ではなく選択した行を引用する。
        assert_eq!(apply("\nb", 1, 1, Format::Quote).value, "\n> b");
    }

    #[test]
    fn starts_a_code_block_on_its_own_lines() {
        let r = apply("x y z", 2, 3, Format::CodeBlock);
        assert_eq!(r.value, "x \n```\ny\n```\n z");
        assert_eq!(sel(&r), "y");
    }

    #[test]
    fn selects_the_url_placeholder_of_a_link() {
        let r = apply("see docs", 4, 8, Format::Link);
        assert_eq!(r.value, "see [docs](https://)");
        assert_eq!(sel(&r), "https://");
    }

    #[test]
    fn counts_positions_in_characters() {
        let r = apply("日本語です", 0, 3, Format::Bold);
        assert_eq!(r.value, "**日本語**です");
        assert_eq!(sel(&r), "日本語");
    }

    #[test]
    fn every_format_has_a_distinct_key() {
        for format in Format::ALL {
            assert_eq!(Format::from_key(format.key()), Some(format));
        }
        assert_eq!(Format::from_key('x'), None);
    }
}
