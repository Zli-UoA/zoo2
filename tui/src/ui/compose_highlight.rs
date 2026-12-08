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
    // `</plain>` がある最後の行。これより後ろの行の `<plain>` は、行をまたいで閉じない。
    let last_plain_close = lines.iter().rposition(|line| line.contains("</plain>"));
    // `next_close[r]`: `r` 行目以降で最初の閉じるフェンスの行（後ろから 1 回で求め、行ごとに探し直さない）。
    let mut next_close: Vec<Option<usize>> = vec![None; lines.len() + 2];
    for r in (0..lines.len()).rev() {
        next_close[r] = if lines[r].trim_end() == "```" {
            Some(r)
        } else {
            next_close[r + 1]
        };
    }
    let mut row = 0;
    // 行の途中（閉じた `</plain>` の直後）から再開するときの、開始の桁。
    let mut resume = 0;
    while row < lines.len() {
        // 開きのフェンスは、投稿表示と同じく、行頭の空白を除いて判定する。
        if resume == 0 && lines[row].trim_start().starts_with("```") {
            // 閉じるフェンス（行末の空白を除いて ``` だけの行）があるときだけ、コードブロックにする。
            if let Some(close) = next_close[row + 1] {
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
        let mut body_start = resume;
        let mut base = Cls::default();
        if resume == 0 && chars.starts_with(&['>', ' ']) {
            // 行頭の `> ` を記号にする。
            body_start = 2;
            for cls in &mut out[row][..body_start] {
                cls.marker = true;
                cls.quote = true;
            }
            base.quote = true;
        }
        // 行をまたぐ `<plain>…</plain>`（開きは行末まで閉じず、閉じは後ろの行にある）。中の行は、
        // 引用もフェンスも記号も装飾しない。コードブロックと `<plain>` は、先に始まる方が後の方を飲み込む。
        // 閉じた行は、閉じ記号の直後から、また開始を探す（同じ行で次の `<plain>` が始まることがある）。
        // 先に装飾した範囲（リンクのラベル、太字の中、インラインコードなど）の中で始まる `<plain>` は、
        // 複数行の開始にならない。
        inline(&chars, body_start, chars.len(), base, &mut out[row], 0);
        if let Some((open, close_row, close_col)) = multi_line_plain(
            lines,
            row,
            &chars,
            &out[row],
            base,
            body_start,
            last_plain_close,
        ) {
            // 開きから後ろは、`<plain>` の中。
            for cls in &mut out[row][open..] {
                *cls = Cls::default();
            }
            row = close_row;
            resume = close_col;
            continue;
        }
        row += 1;
        resume = 0;
    }
    out
}

/// `chars`（`lines[row]`）の、同じ行で閉じない最初の `<plain>` が、後ろの行で閉じるなら、その開きの位置と、
/// 閉じる行と、閉じ記号の直後の桁。
fn multi_line_plain(
    lines: &[String],
    row: usize,
    chars: &[char],
    classes: &[Cls],
    base: Cls,
    from: usize,
    last_close_row: Option<usize>,
) -> Option<(usize, usize, usize)> {
    if last_close_row.is_none_or(|last| last <= row) {
        return None;
    }
    let mut i = from;
    while i < chars.len() {
        // すでに装飾した範囲の中は読み飛ばす。
        if classes[i] == base && starts_with(chars, i, chars.len(), "<plain>") {
            match find(chars, i + "<plain>".len(), chars.len(), "</plain>") {
                // 同じ行で閉じる `<plain>` は、行の中の解析が扱う。
                Some(close) => {
                    i = close + "</plain>".len();
                    continue;
                }
                None => {
                    let close_row =
                        (row + 1..lines.len()).find(|&r| lines[r].contains("</plain>"))?;
                    let tail: Vec<char> = lines[close_row].chars().collect();
                    let close = find(&tail, 0, tail.len(), "</plain>")?;
                    return Some((i, close_row, close + "</plain>".len()));
                }
            }
        }
        i += 1;
    }
    None
}

const MAX_DEPTH: usize = 4;

/// 囲み記法。開き、閉じ、当てる印。
type Wrapper = (&'static str, &'static str, fn(&mut Cls));

const WRAPPERS: &[Wrapper] = &[
    ("**", "**", |c| c.bold = true),
    ("~~", "~~", |c| c.strike = true),
    ("<b>", "</b>", |c| c.bold = true),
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
    ["http://", "https://"]
        .iter()
        .any(|scheme| url.len() > scheme.chars().count() && starts_with(url, 0, url.len(), scheme))
}

/// `chars[start..end]` で、`pat` が最後に現れる位置。閉じ記号がもうないと分かれば、以降の開き記号を
/// 調べずに済む（長い行で二乗にならない）。
fn rfind(chars: &[char], start: usize, end: usize, pat: &str) -> Option<usize> {
    (start..end)
        .rev()
        .find(|&i| starts_with(chars, i, end, pat))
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
    // 閉じ記号が最後に現れる位置。これより後ろからは、その閉じ記号を探さない。
    let last_plain = rfind(chars, start, end, "</plain>");
    let last_tick = rfind(chars, start, end, "`");
    let last_star = rfind(chars, start, end, "*");
    let last_close: Vec<Option<usize>> = WRAPPERS
        .iter()
        .map(|(_, close, _)| rfind(chars, start, end, close))
        .collect();
    // 位置 `j` 以降で最初の `)` か空白（なければ `end`）。リンクの URL の終わりを、繰り返し走査せずに引く。
    let mut url_stop = vec![end; end - start + 1];
    for j in (start..end).rev() {
        url_stop[j - start] = if chars[j] == ')' || chars[j].is_whitespace() {
            j
        } else {
            url_stop[j + 1 - start]
        };
    }
    let reachable = |last: Option<usize>, from: usize| last.is_some_and(|l| l >= from);
    let mut i = start;
    'scan: while i < end {
        // 閉じた `<plain>…</plain>` は、記号も含めて文字として表示される。装飾しない。閉じていない
        // `<plain>` はまだ記法ではないので、中を通常どおり装飾する。
        if starts_with(chars, i, end, "<plain>")
            && reachable(last_plain, i + "<plain>".len())
            && let Some(close) = find(chars, i + "<plain>".len(), end, "</plain>")
        {
            i = close + "</plain>".len();
            continue;
        }
        // インラインコード: 中は空でなく、記号も解析しない。
        if chars[i] == '`'
            && reachable(last_tick, i + 1)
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
            // ラベルは `[` を含まず、最初の `]` で決まる。そこに `(` が続かなければ、先を探さない。
            // URL は空白を含まず `)` まで（長さの上限はない）。`)` か空白の位置は、あらかじめ求めた表で引く。
            if let Some(mid) = (open + 1..end)
                .find(|&j| chars[j] == ']' || chars[j] == '[')
                .filter(|&j| chars[j] == ']')
                && starts_with(chars, mid, end, "](")
                && let Some(close) =
                    Some(url_stop[mid + 2 - start]).filter(|&j| j < end && chars[j] == ')')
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
            for ((open, close, apply), last) in WRAPPERS.iter().zip(&last_close) {
                let (on, cn) = (open.chars().count(), close.chars().count());
                if starts_with(chars, i, end, open)
                    && reachable(*last, i + on + 1)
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
            && reachable(last_star, i + 1)
            && chars.get(i + 1) != Some(&'*')
            // 中は英数字と空白だけなので、それ以外が出たところで探すのをやめる。
            && let Some(c) = (i + 1..end)
                .find(|&j| {
                    chars[j] == '*'
                        || !(chars[j].is_ascii_alphanumeric()
                            || matches!(chars[j], ' ' | '\t' | '\u{3000}'))
                })
                .filter(|&j| chars[j] == '*')
            && c > i + 1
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
        // 開きフェンスは、行頭の空白を除いて ``` で始まる行（投稿表示と同じ）。閉じフェンスは行末の空白を除いて ``` だけ。
        assert_eq!(map(" ```\nx\n```"), ["....", "c", "..."]);
        assert_eq!(map(" ```\n**x**\n```"), ["....", "ccccc", "..."]);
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
    fn long_lines_do_not_blow_up() {
        let started = std::time::Instant::now();
        for line in [
            "[".repeat(50_000),
            "<i>".repeat(20_000),
            "**a ".repeat(20_000),
            "`a ".repeat(20_000),
            "*a ".repeat(20_000),
            "[a](https://x ".repeat(5_000),
            "[a](h".repeat(30_000),
            "[a](h".repeat(30_000) + " )",
            "[".repeat(25_000) + &"]".repeat(25_000),
            (0..10_000)
                .map(|n| format!("[{n}]"))
                .collect::<Vec<_>>()
                .join(","),
        ] {
            let _ = classify(&[line]);
        }
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        // 近い対は、長い行でも装飾する。
        let row = classify(&[format!("{}**b**", "x".repeat(5_000))]).remove(0);
        assert!(row[5_002].bold);
    }

    #[test]
    fn code_wins_over_plain_and_urls_have_no_length_limit() {
        // インラインコードの中の `<plain>` は、行をまたぐ記法を始めない。
        assert_eq!(map("`<plain>`\n**a**\n</plain>")[1], "..b..");
        // URL に長さの上限はない。
        let url = format!("[a](https://{})", "x".repeat(5_000));
        let row = classify(&[url]).remove(0);
        assert!(row[0].marker && row[1].link && !row[1].marker);
        // ラベルに `[` を含むときは、後ろの `[` から始まるリンクだけを装飾する。
        let row = classify(&["[a[b](https://x)".to_string()]).remove(0);
        assert!(!row[0].marker && row[2].marker && row[3].link);
    }

    #[test]
    fn a_plain_that_starts_where_another_closes_swallows_the_next_rows() {
        let rows = map("<plain>\n</plain> <plain>\n**例**\n</plain>");
        assert_eq!(rows[2], "_____");
    }

    #[test]
    fn plain_inside_a_link_label_or_bold_does_not_start_a_multi_line_plain() {
        let rows = map("[<plain>](https://a.test/l)\n**重要**\n</plain>");
        assert_eq!(rows[1], "..bb..");
        let rows = map("**<plain>**\n**x**\n</plain>");
        assert_eq!(rows[1], "..b..");
    }

    #[test]
    fn b_tag_is_bold_like_stars() {
        assert_eq!(one("<b>x</b>"), "...b....");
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
    fn multi_line_plain_swallows_quotes_and_fences_and_is_swallowed_by_a_fence() {
        assert_eq!(
            map("<plain>\n> 引用\n</plain>"),
            ["_______", "____", "________"]
        );
        assert_eq!(
            map("<plain>\n```\na\n```\n</plain>"),
            ["_______", "___", "_", "___", "________"]
        );
        // フェンスが先に始まれば、中の `<plain>` はただの文字。
        assert_eq!(
            map("```\n<plain>x</plain>\n```"),
            ["...", "cccccccccccccccc", "..."]
        );
        // 閉じたあとの行は、また装飾する。
        let rows = map("<plain>\n**a**\n</plain> **b**\n**c**");
        assert_eq!(rows[1], "_____");
        assert!(rows[2].ends_with("..b.."));
        assert_eq!(rows[3], "..b..");
        // 開きの前は装飾する。
        assert!(map("**a** <plain>\nx\n</plain>")[0].starts_with("..b.."));
        // 閉じない `<plain>` は、後ろの行を飲み込まない。
        assert_eq!(map("<plain>\n**a**"), ["_______", "..b.."]);
        let many = "<plain>\n".repeat(20_000);
        assert_eq!(
            classify(&many.lines().map(str::to_string).collect::<Vec<_>>()).len(),
            20_000
        );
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
