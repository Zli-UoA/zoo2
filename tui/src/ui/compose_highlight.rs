//! 入力欄の即時装飾（ライブレンダリング）の判定。
//!
//! 基本の書式（太字・斜体・取り消し線・インラインコード・コードブロック・引用・リンク）だけを装飾する。
//! 記号は消さずに `marker` として残し、中身に装飾の印を付ける。MFM 固有の記法（`$[関数 …]`、
//! メンション、絵文字ショートコード、ハッシュタグ、`<center>` など）は装飾しない。判定は表示だけに使い、
//! 送る文字列は変えない。条件は、TUI が投稿を描くときの解析（`client-types/src/mfm.rs`）に合わせて、
//! 1 行ずつ（`**`・`~~`・`<i>`・`<s>`・`` ` `` は行をまたがない）見る。

/// 1 文字の装飾の印。
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Cls {
    /// 記号（`**`、`` ` ``、`> `、フェンスなど）。薄く出す。
    pub marker: bool,
    pub bold: bool,
    pub italic: bool,
    pub strike: bool,
    /// インラインコード、またはコードブロックの中身。
    pub code: bool,
    pub link: bool,
    pub quote: bool,
}

/// 入力欄の全行を、文字ごとの装飾の印にする。`result[row][col]` が `lines[row]` の `col` 文字目。
pub fn classify(lines: &[String]) -> Vec<Vec<Cls>> {
    let mut out: Vec<Vec<Cls>> = lines
        .iter()
        .map(|line| vec![Cls::default(); line.chars().count()])
        .collect();
    let mut row = 0;
    while row < lines.len() {
        if lines[row].starts_with("```") {
            // 閉じるフェンス（行末の空白を除いて ``` だけの行）があるときだけ、コードブロックにする。
            if let Some(close) = (row + 1..lines.len()).find(|&r| lines[r].trim_end() == "```") {
                for cls in &mut out[row] {
                    cls.marker = true;
                }
                for line in &mut out[row + 1..close] {
                    for cls in line {
                        cls.code = true;
                    }
                }
                for cls in &mut out[close] {
                    cls.marker = true;
                }
                row = close + 1;
                continue;
            }
            row += 1;
            continue;
        }
        let chars: Vec<char> = lines[row].chars().collect();
        let mut body_start = 0;
        let mut base = Cls::default();
        if chars.starts_with(&['>', ' ']) {
            // 行頭の `> ` を記号にする。
            body_start = 2;
            for cls in &mut out[row][..body_start] {
                cls.marker = true;
                cls.quote = true;
            }
            base.quote = true;
        }
        // 長すぎる 1 行（貼り付けた JSON など）は、再描画のたびに解析しない。
        if chars.len() <= MAX_LINE {
            inline(&chars, body_start, chars.len(), base, &mut out[row], 0);
        }
        row += 1;
    }
    out
}

const MAX_DEPTH: usize = 4;

/// 装飾の対象にする 1 行の最大の文字数。
const MAX_LINE: usize = 1000;

/// 囲み記法。開き、閉じ、当てる印。
type Wrapper = (&'static str, &'static str, fn(&mut Cls));

const WRAPPERS: &[Wrapper] = &[
    ("**", "**", |c| c.bold = true),
    ("~~", "~~", |c| c.strike = true),
    ("<i>", "</i>", |c| c.italic = true),
    ("<s>", "</s>", |c| c.strike = true),
];

fn starts_with(chars: &[char], at: usize, end: usize, pat: &str) -> bool {
    for (i, p) in (at..).zip(pat.chars()) {
        if i >= end || chars[i] != p {
            return false;
        }
    }
    true
}

fn find(chars: &[char], from: usize, end: usize, pat: &str) -> Option<usize> {
    let n = pat.chars().count();
    (from..end.saturating_sub(n - 1).max(from)).find(|&i| starts_with(chars, i, end, pat))
}

/// `http://` か `https://` に、何か続く URL（`https://` だけの入力途中はまだリンクではない）。
fn is_web_url(url: &[char]) -> bool {
    let text: String = url.iter().collect();
    ["http://", "https://"]
        .iter()
        .any(|scheme| text.len() > scheme.len() && text.starts_with(scheme))
}

fn mark(out: &mut [Cls], from: usize, to: usize, base: Cls) {
    for cls in &mut out[from..to] {
        *cls = base;
        cls.marker = true;
    }
}

/// `chars[start..end]` の 1 行を解析して、`out` に印を付ける。
fn inline(chars: &[char], start: usize, end: usize, base: Cls, out: &mut [Cls], depth: usize) {
    for cls in &mut out[start..end] {
        *cls = base;
    }
    let mut i = start;
    'scan: while i < end {
        // 閉じた `<plain>…</plain>` は、記号も含めて文字として表示される。装飾しない。閉じていない
        // `<plain>` はまだ記法ではないので、中を通常どおり装飾する。
        if starts_with(chars, i, end, "<plain>")
            && let Some(close) = find(chars, i + "<plain>".len(), end, "</plain>")
        {
            i = close + "</plain>".len();
            continue;
        }
        // インラインコード: 中は空でなく、記号も解析しない。
        if chars[i] == '`'
            && let Some(close) = find(chars, i + 1, end, "`")
            && close > i + 1
        {
            mark(out, i, i + 1, base);
            for cls in &mut out[i + 1..close] {
                *cls = base;
                cls.code = true;
            }
            mark(out, close, close + 1, base);
            i = close + 1;
            continue;
        }
        // リンク `[ラベル](url)`（`?[…](…)` も）。ラベルに `]` を含まず、url に空白と `)` を含まない。
        if chars[i] == '[' || (chars[i] == '?' && chars.get(i + 1) == Some(&'[')) {
            let open = if chars[i] == '?' { i + 1 } else { i };
            // ラベルは最初の `]` で決まる。そこに `(` が続かなければ、先を探さない。
            if let Some(mid) = (open + 1..end).find(|&j| chars[j] == ']')
                && starts_with(chars, mid, end, "](")
                && let Some(close) = find(chars, mid + 2, end, ")")
                && !chars[mid + 2..close].iter().any(|c| c.is_whitespace())
                && is_web_url(&chars[mid + 2..close])
            {
                mark(out, i, open + 1, base);
                let mut label = base;
                label.link = true;
                if depth < MAX_DEPTH {
                    inline(chars, open + 1, mid, label, out, depth + 1);
                } else {
                    for cls in &mut out[open + 1..mid] {
                        *cls = label;
                    }
                }
                mark(out, mid, mid + 2, base);
                let mut url = base;
                url.link = true;
                for cls in &mut out[mid + 2..close] {
                    *cls = url;
                    cls.marker = true;
                }
                mark(out, close, close + 1, base);
                i = close + 1;
                continue;
            }
        }
        if depth < MAX_DEPTH {
            for (open, close, apply) in WRAPPERS {
                let (on, cn) = (open.chars().count(), close.chars().count());
                if starts_with(chars, i, end, open)
                    && let Some(c) = find(chars, i + on + 1, end, close)
                    // `**` は開きの直後が空白でないとき、`~~` は中に `~` を含まないときだけ。
                    && !(*open == "**" && chars[i + on].is_whitespace())
                    && !(*open == "~~" && chars[i + on..c].contains(&'~'))
                {
                    mark(out, i, i + on, base);
                    let mut inner = base;
                    apply(&mut inner);
                    inline(chars, i + on, c, inner, out, depth + 1);
                    mark(out, c, c + cn, base);
                    i = c + cn;
                    continue 'scan;
                }
            }
        }
        // 英数字と空白だけの `*x*`（`**` の一部ではないもの）。
        if chars[i] == '*'
            && chars.get(i + 1) != Some(&'*')
            && let Some(c) = (i + 1..end).find(|&j| chars[j] == '*')
            && c > i + 1
            && chars[i + 1..c]
                .iter()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(*ch, ' ' | '\t' | '\u{3000}'))
            && chars.get(c + 1) != Some(&'*')
            && (i == start || chars[i - 1] != '*')
        {
            mark(out, i, i + 1, base);
            let mut inner = base;
            inner.italic = true;
            for cls in &mut out[i + 1..c] {
                *cls = inner;
            }
            mark(out, c, c + 1, base);
            i = c + 1;
            continue;
        }
        i += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 行の文字ごとに、記号（`.`）と各印の頭文字を並べた文字列にする。
    fn map(text: &str) -> Vec<String> {
        let lines: Vec<String> = text.split('\n').map(str::to_string).collect();
        classify(&lines)
            .iter()
            .map(|row| {
                row.iter()
                    .map(|c| {
                        if c.marker {
                            '.'
                        } else if c.code {
                            'c'
                        } else if c.link {
                            'l'
                        } else if c.bold && c.italic {
                            'x'
                        } else if c.bold {
                            'b'
                        } else if c.italic {
                            'i'
                        } else if c.strike {
                            's'
                        } else if c.quote {
                            'q'
                        } else {
                            '_'
                        }
                    })
                    .collect()
            })
            .collect()
    }

    fn one(text: &str) -> String {
        map(text).remove(0)
    }

    #[test]
    fn basic_inline_formats() {
        assert_eq!(one("a **b** c"), "__..b..__");
        assert_eq!(one("a <i>b</i> c"), "__...i....__");
        assert_eq!(one("~~x~~"), "..s..");
        assert_eq!(one("<s>x</s>"), "...s....");
        assert_eq!(one("`x`"), ".c.");
    }

    #[test]
    fn markers_are_decorated_only_once_closed() {
        assert_eq!(one("**b"), "___");
        assert_eq!(one("~~x"), "___");
        assert_eq!(one("`x"), "__");
        assert_eq!(one("**b*"), "____");
        assert_eq!(one("<i>x"), "____");
    }

    #[test]
    fn empty_content_is_not_decorated() {
        assert_eq!(one("****"), "____");
        assert_eq!(one("``"), "__");
        assert_eq!(one("~~~~"), "____");
    }

    #[test]
    fn single_asterisk_italic_needs_ascii_words() {
        assert_eq!(one("*ab c*"), ".iiii.");
        assert_eq!(one("*日本*"), "____");
        assert_eq!(one("**b**"), "..b..");
    }

    #[test]
    fn inline_formats_do_not_cross_lines() {
        assert_eq!(map("**a\nb**"), ["___", "___"]);
        assert_eq!(map("`a\nb`"), ["__", "__"]);
    }

    #[test]
    fn code_is_not_parsed_inside() {
        assert_eq!(one("`**x**`"), ".ccccc.");
    }

    #[test]
    fn follows_the_web_composer_rules() {
        // `**` は開きの直後が空白だと、太字にしない。
        assert_eq!(one("** a**"), "______");
        // `~~` の中に `~` は入らない。
        assert_eq!(one("~~a~b~~"), "_______");
        // 引用は `> ` だけ（`>` に続く空白がなければ引用ではない）。
        assert_eq!(one(">a"), "__");
        // 開きフェンスは行頭の ``` だけ。閉じフェンスは行末の空白を除いて ``` だけ。
        assert_eq!(map(" ```\nx\n```"), ["____", "_", "___"]);
        assert_eq!(map("```\nx\n``` "), ["...", "c", "...."]);
    }

    #[test]
    fn formats_nest() {
        let row = classify(&["**a<i>b</i>**".to_string()]).remove(0);
        assert!(row[2].bold && !row[2].italic);
        assert!(row[6].bold && row[6].italic);
    }

    #[test]
    fn links() {
        let row = classify(&["see [ab](https://x)".to_string()]).remove(0);
        assert!(!row[0].link && !row[3].marker);
        // `[` は記号、ラベルはリンク、`](` と `)` は記号、url は記号で薄くリンクの印も持つ。
        assert!(row[4].marker && row[5].link && !row[5].marker && row[6].link);
        assert!(row[7].marker && row[8].marker && row[9].marker && row[9].link);
        assert!(row[18].marker);
        // url に空白があれば、リンクではない。
        assert_eq!(one("[a](https://b c)"), "________________");
        // 入力途中の `https://` だけや、http(s) でない url は、まだリンクではない。
        assert_eq!(one("[docs](https://)"), "________________");
        assert_eq!(one("[a](x)"), "______");
    }

    #[test]
    fn very_long_lines_are_left_alone() {
        let line = "**a** ".repeat(400);
        assert!(
            classify(&[line])
                .remove(0)
                .iter()
                .all(|c| *c == Cls::default())
        );
        let array = (0..2000)
            .map(|n| format!("[{n}]"))
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(classify(&[array]).len(), 1);
    }

    #[test]
    fn closed_plain_is_left_alone_markers_included() {
        assert_eq!(one("<plain>**x**</plain>"), "____________________");
        let row = classify(&["<plain>`x`</plain> **b**".to_string()]).remove(0);
        assert!(row[..18].iter().all(|c| *c == Cls::default()));
        assert!(row[19].marker && row[21].bold);
        // 閉じていない `<plain>` は、まだ記法ではない。
        let row = classify(&["<plain>**a**".to_string()]).remove(0);
        assert!(row[7].marker && row[9].bold);
    }

    #[test]
    fn quotes() {
        let row = classify(&["> a".to_string()]).remove(0);
        assert!(row[0].marker && row[1].marker && row[2].quote && !row[2].marker);
        // 引用の中の書式も装飾する。
        let row = classify(&["> **b**".to_string()]).remove(0);
        assert!(row[4].bold && row[4].quote);
        // 行の途中の `>` は引用ではない。
        assert_eq!(one("a > b"), "_____");
    }

    #[test]
    fn fenced_code_needs_a_closing_fence() {
        assert_eq!(map("```\n**a**\n```"), ["...", "ccccc", "..."]);
        assert_eq!(map("```\n**a**"), ["___", "..b.."]);
        assert_eq!(map("```\nx\n```\n**a**"), ["...", "c", "...", "..b.."]);
    }

    #[test]
    fn mfm_specific_syntax_is_left_alone() {
        assert_eq!(one("$[tada x]"), "_________");
        assert_eq!(one("@alice :smile: #tag"), "___________________");
        assert_eq!(one("<center>x</center>"), "__________________");
    }

    #[test]
    fn counts_characters_not_bytes() {
        assert_eq!(one("**日本語**"), "..bbb..");
        assert_eq!(one("`日`"), ".c.");
    }
}
