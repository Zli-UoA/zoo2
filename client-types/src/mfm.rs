//! Misskey MFM の簡易パーサー。太字、斜体、取り消し線、コード、引用、リンク、
//! メンション、ハッシュタグ、絵文字ショートコードを UI に依存しないスタイル付きスパンへ
//! 変換し、アニメーションなどの `$[fn ...]` は中身の文字だけを取り出す。

#[derive(Default)]
struct EmojiCatalog {
    shortcodes: std::collections::HashMap<String, String>,
    custom: std::collections::HashSet<String>,
}
static EMOJI_CATALOG: std::sync::LazyLock<std::sync::RwLock<EmojiCatalog>> =
    std::sync::LazyLock::new(|| std::sync::RwLock::new(EmojiCatalog::default()));
pub fn set_emoji_catalog(
    shortcodes: std::collections::HashMap<String, String>,
    custom: std::collections::HashSet<String>,
) {
    *EMOJI_CATALOG.write().unwrap() = EmojiCatalog { shortcodes, custom };
}
pub fn is_custom_shortcode(name: &str) -> bool {
    EMOJI_CATALOG.read().unwrap().custom.contains(name)
}
impl EmojiCatalog {
    fn resolve_emoji(&self, input: &str) -> Option<String> {
        let input = input.trim();
        let name = input.trim_matches(':');
        if let Some(account) = name.strip_prefix('@')
            && input.starts_with(':')
            && input.ends_with(':')
            && (1..=80).contains(&account.len())
            && account
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(&c))
        {
            return Some(format!(":{name}:"));
        }
        if self.custom.contains(name) {
            return Some(format!(":{name}:"));
        }
        self.unicode(name)
            .or_else(|| emojis::get(input).map(|emoji| emoji.as_str().to_owned()))
            .or_else(|| {
                (input.starts_with(':')
                    && input.ends_with(':')
                    && (1..=64).contains(&name.len())
                    && name.bytes().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-'
                    }))
                .then(|| format!(":{name}:"))
            })
    }
    fn unicode(&self, name: &str) -> Option<String> {
        if self.custom.contains(name) {
            return None;
        }
        if !self.shortcodes.is_empty() {
            return self.shortcodes.get(name).cloned();
        }
        emojis::get_by_shortcode(name).map(|e| e.as_str().to_owned())
    }
}
pub fn resolve_emoji(input: &str) -> Option<String> {
    EMOJI_CATALOG.read().unwrap().resolve_emoji(input)
}
pub fn unicode_shortcode(name: &str) -> Option<String> {
    kitchen_shortcode_label(name).or_else(|| EMOJI_CATALOG.read().unwrap().unicode(name))
}

// Text clients show the two source glyphs for image-only Kitchen shortcodes.
fn kitchen_shortcode_label(name: &str) -> Option<String> {
    let pair = name.strip_prefix("kitchen_")?;
    if pair.len() > 256 {
        return None;
    }
    let (left, right) = pair.split_once('_')?;
    let glyph = |hex: &str| -> Option<String> {
        let value: String = hex
            .split('-')
            .map(|part| char::from_u32(u32::from_str_radix(part, 16).ok()?))
            .collect::<Option<String>>()?;
        emojis::get(&value)?;
        Some(value)
    };
    Some(format!("{} + {}", glyph(left)?, glyph(right)?))
}

#[cfg(test)]
mod shared_shortcode_tests {
    use super::*;
    #[test]
    fn remote_names_override_local_dictionary_but_custom_names_win() {
        let catalog = EmojiCatalog {
            shortcodes: [
                ("remote_alias".to_owned(), "👩‍💻".to_owned()),
                ("smile".to_owned(), "😄".to_owned()),
            ]
            .into(),
            custom: ["smile".to_owned()].into(),
        };
        assert_eq!(
            catalog.resolve_emoji(":remote_alias:").as_deref(),
            Some("👩‍💻")
        );
        assert_eq!(catalog.resolve_emoji(":smile:").as_deref(), Some(":smile:"));
        assert_eq!(
            catalog.resolve_emoji(":custom_unknown:").as_deref(),
            Some(":custom_unknown:")
        );
        assert_eq!(catalog.resolve_emoji(":../cat:"), None);
        assert_eq!(catalog.unicode("remote_alias").as_deref(), Some("👩‍💻"));
        assert_eq!(catalog.unicode("smile"), None);
        assert_eq!(catalog.unicode("thumbsup"), None);
        assert_eq!(
            EmojiCatalog::default().unicode("thumbsup").as_deref(),
            Some("👍")
        );
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Default,
    Code,
    Link,
    Mention,
    Hashtag,
    Math,
    Quote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Style {
    pub tone: Tone,
    pub bold: bool,
    pub italic: bool,
    pub underlined: bool,
    pub crossed_out: bool,
    pub dim: bool,
    pub reversed: bool,
}

impl Default for Style {
    fn default() -> Self {
        Self::new()
    }
}

impl Style {
    pub const fn new() -> Self {
        Self {
            tone: Tone::Default,
            bold: false,
            italic: false,
            underlined: false,
            crossed_out: false,
            dim: false,
            reversed: false,
        }
    }

    pub const fn with_tone(mut self, tone: Tone) -> Self {
        self.tone = tone;
        self
    }

    pub const fn bold(mut self) -> Self {
        self.bold = true;
        self
    }

    pub const fn italic(mut self) -> Self {
        self.italic = true;
        self
    }

    pub const fn underlined(mut self) -> Self {
        self.underlined = true;
        self
    }

    pub const fn crossed_out(mut self) -> Self {
        self.crossed_out = true;
        self
    }

    pub const fn dim(mut self) -> Self {
        self.dim = true;
        self
    }

    pub const fn reversed(mut self) -> Self {
        self.reversed = true;
        self
    }

    pub const fn patch(mut self, other: Self) -> Self {
        if !matches!(other.tone, Tone::Default) {
            self.tone = other.tone;
        }
        self.bold |= other.bold;
        self.italic |= other.italic;
        self.underlined |= other.underlined;
        self.crossed_out |= other.crossed_out;
        self.dim |= other.dim;
        self.reversed |= other.reversed;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Span {
    pub content: String,
    pub style: Style,
    /// リンクの行き先 (`http://` か `https://` で始まるものだけ)。`[label](url)` では
    /// `content` がラベルになるので、行き先はこちらを使う。
    pub href: Option<String>,
    /// URL の文字そのものを書いたリンクか（`[label](url)` は、ラベルが URL でも違う）。
    pub bare: bool,
    /// サイレントリンク `?[label](url)` か。
    pub silent: bool,
    pub avatar_url: Option<String>,
    pub avatar_fallback: Option<String>,
}

impl Span {
    pub fn styled(content: String, style: Style) -> Self {
        Self {
            content,
            style,
            href: None,
            bare: false,
            silent: false,
            avatar_url: None,
            avatar_fallback: None,
        }
    }

    fn link(content: String, href: &str, style: Style) -> Self {
        Self {
            content,
            style,
            href: Some(href.to_string()),
            bare: false,
            silent: false,
            avatar_url: None,
            avatar_fallback: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    pub spans: Vec<Span>,
}

impl Line {
    pub fn from_spans(spans: Vec<Span>) -> Self {
        Self { spans }
    }
}

impl std::fmt::Display for Line {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        for span in &self.spans {
            f.write_str(&span.content)?;
        }
        Ok(())
    }
}

pub const CODE: Style = Style::new().with_tone(Tone::Code);
pub const LINK: Style = Style::new().with_tone(Tone::Link).underlined();
pub const MENTION: Style = Style::new().with_tone(Tone::Mention).bold();
pub const HASHTAG: Style = Style::new().with_tone(Tone::Hashtag);
pub const MATH: Style = Style::new().with_tone(Tone::Math);
pub const QUOTE: Style = Style::new().with_tone(Tone::Quote);

/// 本文を行ごとのスタイル付きスパンにする。`me` は自分の `user_name` で、自分宛ての
/// メンションを反転表示する。
pub fn parse(content: &str, me: Option<&str>) -> Vec<Line> {
    parse_with_accounts(content, me, &crate::accounts::AccountProfiles::new())
}
pub fn parse_with_accounts(
    content: &str,
    me: Option<&str>,
    profiles: &crate::accounts::AccountProfiles,
) -> Vec<Line> {
    parse_with_user_names(content, me, profiles, None)
}

/// 同期済みの名前で文末のピリオドを区別し、ラベルと画像だけ AuthZ から引く。
pub fn parse_with_user_names(
    content: &str,
    me: Option<&str>,
    profiles: &crate::accounts::AccountProfiles,
    dotted_names: Option<&std::collections::HashSet<String>>,
) -> Vec<Line> {
    Inline {
        me,
        profiles,
        dotted_names,
        link_urls: true,
    }
    .lines(content)
}

/// [`parse`] のうち、`[文字](URL)` の後ろに行き先を添えないもの。要約に使う。
pub(crate) fn parse_without_link_urls(content: &str) -> Vec<Line> {
    Inline {
        me: None,
        profiles: &Default::default(),
        dotted_names: None,
        link_urls: false,
    }
    .lines(content)
}

/// 1 行の中の記法を解析して、装飾を外した文字にする（`[文字](URL)` の文字に使う）。
pub(crate) fn inline_text(text: &str) -> String {
    let mut spans = Vec::new();
    let inline = Inline {
        me: None,
        profiles: &Default::default(),
        dotted_names: None,
        link_urls: false,
    };
    inline.parse(text, Style::new(), 0, &mut spans);
    spans.into_iter().map(|span| span.content).collect()
}

/// 入れ子にした記法を解析する深さの上限。これより深い部分は文字のまま表示する。
/// Misskey の `nestLimit` と同じ値。
const MAX_DEPTH: usize = 20;

struct Inline<'a> {
    me: Option<&'a str>,
    profiles: &'a crate::accounts::AccountProfiles,
    dotted_names: Option<&'a std::collections::HashSet<String>>,
    /// `[文字](URL)` の後ろに行き先を添えるか。
    link_urls: bool,
}

/// 囲み記法。開きと閉じの間を `style` で再帰的に解析する。
const WRAPPERS: &[(&str, &str, Style)] = &[
    ("**", "**", Style::new().bold()),
    ("~~", "~~", Style::new().crossed_out()),
    ("<b>", "</b>", Style::new().bold()),
    ("<i>", "</i>", Style::new().italic()),
    ("<s>", "</s>", Style::new().crossed_out()),
    ("<small>", "</small>", Style::new().dim()),
    ("<center>", "</center>", Style::new()),
];

impl Inline<'_> {
    fn lines(&self, content: &str) -> Vec<Line> {
        let mut lines = Vec::new();
        let mut in_code = false;
        // 行をまたぐ `<plain>` の中か。
        let mut in_plain = false;
        // `</plain>` がある最後の行。これより前の行の閉じない `<plain>` は、行をまたいで開く。
        let last_close = content
            .contains("</plain>")
            .then(|| {
                content
                    .split('\n')
                    .enumerate()
                    .filter(|(_, line)| line.contains("</plain>"))
                    .map(|(index, _)| index)
                    .last()
            })
            .flatten();
        for (index, raw) in content.split('\n').enumerate() {
            let line = raw.strip_suffix('\r').unwrap_or(raw);
            // 制御文字を含む行は、記法を解析する前に置き換える。端末に出力されるのを防ぐ。
            let line = &*crate::text::sanitize_display(line);
            let closes_later = last_close.is_some_and(|last| index < last);
            let continued = in_plain;
            let mut spans = Vec::new();
            if in_plain {
                // 終了タグまでは文字のまま出し、後ろは解析する。
                let (inside, after) = match line.split_once("</plain>") {
                    Some((inside, after)) => (inside, Some(after)),
                    None => (line, None),
                };
                if !inside.is_empty() {
                    spans.push(Span::styled(inside.to_string(), Style::new()));
                }
                if let Some(after) = after {
                    in_plain = self.top_level(after, Style::new(), closes_later, &mut spans);
                }
            } else if line.trim_start().starts_with("```") {
                in_code = !in_code;
                continue;
            } else if in_code {
                lines.push(Line::from_spans(vec![Span::styled(line.to_string(), CODE)]));
                continue;
            } else {
                let (body, base) = match line.strip_prefix('>') {
                    Some(rest) => {
                        spans.push(Span::styled("│ ".to_string(), QUOTE));
                        (rest.strip_prefix(' ').unwrap_or(rest), QUOTE)
                    }
                    None => (line, Style::new()),
                };
                in_plain = self.top_level(body, base, closes_later, &mut spans);
            }
            // 行をまたぐ `<plain>` のタグだけの行は出さない。
            if spans.is_empty() && !line.is_empty() && (continued || in_plain) {
                continue;
            }
            lines.push(Line::from_spans(spans));
        }
        lines
    }

    fn parse(&self, text: &str, base: Style, depth: usize, out: &mut Vec<Span>) {
        self.scan(text, base, depth, false, out);
    }

    /// 行の、ほかの記法の中でない部分を解析する。ここで閉じない `<plain>` が後ろの行で閉じる
    /// （`closes_later`）なら、残りを文字のまま出して `true` を返す。コードやリンクなど、先に始まった
    /// 記法の中の `<plain>` は開始タグにしない。
    fn top_level(&self, text: &str, base: Style, closes_later: bool, out: &mut Vec<Span>) -> bool {
        self.scan(text, base, 0, closes_later, out)
    }

    fn scan(
        &self,
        text: &str,
        base: Style,
        depth: usize,
        closes_later: bool,
        out: &mut Vec<Span>,
    ) -> bool {
        let mut scan = Scan::new(text);
        let mut plain = String::new();
        let mut i = 0;
        while i < text.len() {
            let rest = &text[i..];
            if closes_later
                && let Some(literal) = rest.strip_prefix("<plain>")
                && scan.find("</plain>", i + "<plain>".len()).is_none()
            {
                flush(&mut plain, base, out);
                if !literal.is_empty() {
                    out.push(Span::styled(literal.to_string(), base));
                }
                return true;
            }
            let previous = text[..i].chars().next_back();
            if let Some((consumed, spans)) = self.token(&mut scan, i, previous, base, depth) {
                flush(&mut plain, base, out);
                out.extend(spans);
                i += consumed;
                continue;
            }
            let ch = rest.chars().next().expect("i は文字境界");
            plain.push(ch);
            i += ch.len_utf8();
        }
        flush(&mut plain, base, out);
        false
    }

    /// `scan.text[i..]` の先頭が記法なら、消費したバイト数と変換結果を返す。
    fn token(
        &self,
        scan: &mut Scan,
        i: usize,
        previous: Option<char>,
        base: Style,
        depth: usize,
    ) -> Option<(usize, Vec<Span>)> {
        let rest = &scan.text[i..];
        let nestable = depth < MAX_DEPTH;
        if let Some(inner) = scan
            .between(i, "`", "`")
            .filter(|inner| !inner.contains('\n'))
        {
            return Some((
                inner.len() + 2,
                vec![Span::styled(inner.to_string(), base.patch(CODE))],
            ));
        }
        for (open, close, style) in WRAPPERS.iter().filter(|_| nestable) {
            if let Some(inner) = scan
                .between(i, open, close)
                .filter(|inner| !inner.is_empty())
            {
                let mut spans = Vec::new();
                self.parse(inner, base.patch(*style), depth + 1, &mut spans);
                return Some((open.len() + inner.len() + close.len(), spans));
            }
        }
        if let Some(inner) = scan.between(i, "<plain>", "</plain>") {
            return Some((
                inner.len() + 15,
                vec![Span::styled(inner.to_string(), base)],
            ));
        }
        if let Some(inner) = scan.between(i, "\\(", "\\)") {
            return Some((
                inner.len() + 4,
                vec![Span::styled(inner.to_string(), base.patch(MATH))],
            ));
        }
        if nestable && rest.starts_with("$[") {
            return self.function(scan, i, base, depth);
        }
        if rest.starts_with('[') || rest.starts_with("?[") {
            return link(scan, i, base, self.link_urls);
        }
        // URL は、日本語の文に続けて書いてもリンクにする（Web と同じ）。
        if let Some(url) = leading_url(rest) {
            return Some((
                url.len(),
                vec![Span {
                    bare: true,
                    ..Span::link(url.to_string(), url, base.patch(LINK))
                }],
            ));
        }
        let at_boundary = previous.is_none_or(is_boundary);
        if at_boundary && rest.starts_with('@') {
            return self.mention(rest, base);
        }
        if at_boundary && rest.starts_with('#') {
            let tag = rest[1..]
                .split(|c: char| c.is_whitespace() || "#,.!?()[]{}<>\"'「」『』、。".contains(c))
                .next()
                .unwrap_or("");
            if !tag.is_empty() {
                return Some((
                    tag.len() + 1,
                    vec![Span::styled(format!("#{tag}"), base.patch(HASHTAG))],
                ));
            }
        }
        if rest.starts_with(':') {
            if let Some(name) = scan
                .between(i, ":", ":")
                .and_then(|name| name.strip_prefix('@'))
                && let Some(profile) = self.profiles.get(name)
            {
                let mut span = Span::styled(format!(":@{name}:"), base);
                span.avatar_url = profile.avatar_url.clone();
                span.avatar_fallback = Some(account_initial(profile));
                return Some((name.len() + 3, vec![span]));
            }
            return shortcode(scan, i, base);
        }
        None
    }

    /// `$[name.args text]`。対応する `]` までを探し、中身の text だけを解析する。
    fn function(
        &self,
        scan: &mut Scan,
        i: usize,
        base: Style,
        depth: usize,
    ) -> Option<(usize, Vec<Span>)> {
        let end = scan.closing_bracket(i + 1)? - i;
        let rest = &scan.text[i..];
        let inner = &rest[2..end];
        let (name, body) = inner.split_once(' ').unwrap_or((inner, ""));
        if name.is_empty() {
            return None;
        }
        if name.split('.').next() == Some("unixtime") {
            return Some((end + 1, unixtime(body, base)));
        }
        let mut spans = Vec::new();
        self.parse(body, base, depth + 1, &mut spans);
        Some((end + 1, spans))
    }

    fn mention(&self, rest: &str, base: Style) -> Option<(usize, Vec<Span>)> {
        let warm = rest.starts_with("@@");
        let prefix = if warm { "@@" } else { "@" };
        let after = &rest[prefix.len()..];
        let name_len = after
            .find(|c: char| !(c.is_ascii_alphanumeric() || "._-@".contains(c)))
            .unwrap_or(after.len());
        let raw = &after[..name_len];
        let trimmed = raw.trim_end_matches(['.', '@']);
        let broadcast =
            trimmed.eq_ignore_ascii_case("channel") || trimmed.eq_ignore_ascii_case("here");
        if warm
            && (raw.contains('@')
                || broadcast
                || after[name_len..]
                    .chars()
                    .next()
                    .is_some_and(crate::mentions::invalid_warm_suffix))
        {
            return None;
        }
        let name = if raw.ends_with('.')
            && !raw.contains('@')
            && !broadcast
            && (self.me == Some(raw)
                || self.dotted_names.map_or_else(
                    || self.profiles.contains_key(raw),
                    |names| names.contains(raw),
                )) {
            raw
        } else {
            trimmed
        };
        if name.is_empty() {
            return None;
        }
        let mine = matches!(name, "channel" | "here")
            || self.me.is_some_and(|me| name.split('@').next() == Some(me));
        let style = if mine {
            base.patch(MENTION).reversed()
        } else {
            base.patch(MENTION)
        };
        let spans = if let Some(profile) = self.profiles.get(name) {
            let mut icon = Span::styled("◉".to_owned(), style);
            icon.avatar_url = profile.avatar_url.clone();
            icon.avatar_fallback = Some(account_initial(profile));
            vec![
                icon,
                Span::styled(
                    format!(
                        " {}{}",
                        if warm { "@@" } else { "" },
                        crate::text::sanitize_display(if profile.display_name.is_empty() {
                            &profile.username
                        } else {
                            &profile.display_name
                        })
                    ),
                    style,
                ),
            ]
        } else {
            vec![Span::styled(format!("{prefix}{name}"), style)]
        };
        Some((name.len() + prefix.len(), spans))
    }
}

fn account_initial(profile: &crate::accounts::AccountProfile) -> String {
    let label = if profile.display_name.is_empty() {
        &profile.username
    } else {
        &profile.display_name
    };
    let label = crate::text::sanitize_display(label);
    label.chars().next().unwrap_or('?').to_string()
}

fn flush(plain: &mut String, style: Style, out: &mut Vec<Span>) {
    if !plain.is_empty() {
        out.push(Span::styled(std::mem::take(plain), style));
    }
}

/// 1行分の本文の走査結果を覚えておき、閉じ記号の探索を本文の長さに比例する量に抑える。
/// 閉じ記号のない開き記号が並んでも、同じ範囲を何度も探し直さない。
struct Scan<'t> {
    text: &'t str,
    /// 閉じ記号ごとの、直近の探索の開始位置と見つかった位置。
    found: Vec<(&'static str, usize, Option<usize>)>,
    /// `[` の位置から対応する `]` の位置。初めて必要になったときに一度だけ求める。
    brackets: Option<std::collections::HashMap<usize, usize>>,
    /// 空白と、空白でない文字の、直近の探索の開始位置と見つかった位置。
    spaces: [Option<(usize, Option<usize>)>; 2],
}

impl<'t> Scan<'t> {
    fn new(text: &'t str) -> Self {
        Self {
            text,
            found: Vec::new(),
            brackets: None,
            spaces: [None; 2],
        }
    }

    /// `from` 以降で最初に `close` が現れる位置。
    fn find(&mut self, close: &'static str, from: usize) -> Option<usize> {
        let cached = self.found.iter_mut().find(|(c, _, _)| *c == close);
        if let Some((_, start, found)) = &cached
            && *start <= from
            && found.is_none_or(|found| found >= from)
        {
            return *found;
        }
        let found = self.text[from..].find(close).map(|index| from + index);
        match cached {
            Some(entry) => *entry = (close, from, found),
            None => self.found.push((close, from, found)),
        }
        found
    }

    /// `from` 以降で最初の、空白（`space` が偽なら、空白でない文字）の位置。
    fn find_space(&mut self, space: bool, from: usize) -> Option<usize> {
        let cached = &mut self.spaces[usize::from(space)];
        if let Some((start, found)) = *cached
            && start <= from
            && found.is_none_or(|found| found >= from)
        {
            return found;
        }
        let found = self.text[from..]
            .find(|c: char| c.is_whitespace() == space)
            .map(|index| from + index);
        *cached = Some((from, found));
        found
    }

    /// `[label](url)` の行き先が `from` から始まるときの、閉じる `)` の位置。行き先は、`)` の直前の
    /// ほかに空白を含まず、次のリンクの `](` も含まない（閉じ忘れたリンクが、後ろの本文を行き先に
    /// しないように）。
    fn destination_end(&mut self, from: usize) -> Option<usize> {
        let close = self.find(")", from)?;
        if self.find("](", from).is_some_and(|next| next < close) {
            return None;
        }
        match self.find_space(true, from) {
            Some(space) if space < close => {
                (self.find_space(false, space) == Some(close)).then_some(close)
            }
            _ => Some(close),
        }
    }

    /// `i` から `open` で始まるなら、次の `close` までの中身。
    fn between(&mut self, i: usize, open: &str, close: &'static str) -> Option<&'t str> {
        if !self.text[i..].starts_with(open) {
            return None;
        }
        let start = i + open.len();
        let end = self.find(close, start)?;
        Some(&self.text[start..end])
    }

    /// `open` にある `[` に対応する `]` の位置。
    fn closing_bracket(&mut self, open: usize) -> Option<usize> {
        let text = self.text;
        let brackets = self.brackets.get_or_insert_with(|| {
            let mut pairs = std::collections::HashMap::new();
            let mut stack = Vec::new();
            for (index, ch) in text.char_indices() {
                match ch {
                    '[' => stack.push(index),
                    ']' => {
                        if let Some(start) = stack.pop() {
                            pairs.insert(start, index);
                        }
                    }
                    _ => {}
                }
            }
            pairs
        });
        brackets.get(&open).copied()
    }
}

fn is_boundary(ch: char) -> bool {
    ch.is_whitespace() || "([{<（「『\"'。、".contains(ch)
}

/// 閉じていない括弧の対応を探す長さ。閉じない括弧が並ぶ本文で、同じ部分を繰り返し調べないようにする。
const URL_BRACKET_LOOKAHEAD: usize = 1024;

/// `text` の先頭の `http://` か `https://` の URL。Web（`mfm-js`）と同じく、URL に使う ASCII の
/// 文字と、対応のとれた括弧までを URL とし、末尾の `.` と `,` は除く。日本語や全角の記号が続いても、
/// そこで終わる。表示と、本文のリンクの抽出（[`crate::links`]）で同じ位置で切る。
pub(crate) fn leading_url(text: &str) -> Option<&str> {
    let scheme = ["https://", "http://"]
        .into_iter()
        .find(|scheme| {
            text.get(..scheme.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(scheme))
        })?
        .len();
    // 閉じていない括弧の位置と、対応する閉じ括弧。
    let mut open: Vec<(usize, char)> = Vec::new();
    let mut end = text.len();
    for (at, ch) in text.char_indices().skip(scheme) {
        if open
            .first()
            .is_some_and(|(from, _)| at - from > URL_BRACKET_LOOKAHEAD)
        {
            end = at;
            break;
        }
        let used = match ch {
            '(' | '[' => {
                open.push((at, if ch == '(' { ')' } else { ']' }));
                true
            }
            ')' | ']' => {
                // 対応しないときは、開き括弧を残す（閉じていない括弧として、URL から除くため）。
                let paired = open.last().is_some_and(|(_, close)| *close == ch);
                if paired {
                    open.pop();
                }
                paired
            }
            _ => {
                ch.is_ascii_alphanumeric()
                    || matches!(
                        ch,
                        '.' | '_'
                            | ','
                            | '/'
                            | ':'
                            | '%'
                            | '#'
                            | '@'
                            | '$'
                            | '&'
                            | '?'
                            | '!'
                            | '~'
                            | '='
                            | '+'
                            | '-'
                    )
            }
        };
        if !used {
            end = at;
            break;
        }
    }
    // 閉じていない括弧は、URL に含めない。
    if let Some((at, _)) = open.first() {
        end = *at;
    }
    let url = text[..end].trim_end_matches(['.', ',']);
    (url.len() > scheme).then_some(url)
}

/// `[label](url)` と `?[label](url)`。`show_url` なら、ラベルの後に URL を添える。`scan` の本文は
/// 1 行の中。成り立たない候補では、ラベルの中を調べ直さない（`[` が並ぶ本文で 2 乗の時間にならない
/// ように）。
fn link(scan: &mut Scan, i: usize, base: Style, show_url: bool) -> Option<(usize, Vec<Span>)> {
    let offset = usize::from(scan.text[i..].starts_with('?'));
    let label = scan.between(i + offset, "[", "]")?;
    let text = scan.text;
    let after = text[i + offset + label.len() + 2..].strip_prefix('(')?;
    if !(after.starts_with("https://") || after.starts_with("http://")) {
        return None;
    }
    let start = text.len() - after.len();
    let end = scan.destination_end(start)?;
    let url = &text[start..end];
    let consumed = end + 1 - i;
    let mut spans = vec![Span {
        silent: offset == 1,
        ..Span::link(label.to_string(), url, base.patch(LINK))
    }];
    if show_url && label != url {
        spans.push(Span::styled(format!(" <{url}>"), base.dim()));
    }
    Some((consumed, spans))
}

fn shortcode(scan: &mut Scan, i: usize, base: Style) -> Option<(usize, Vec<Span>)> {
    let name = scan.between(i, ":", ":")?;
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_+-".contains(c))
    {
        return None;
    }
    // 辞書の値も、サーバーから届いた文字列として無害化する。
    let emoji = unicode_shortcode(name)?;
    Some((name.len() + 2, shortcode_spans(&emoji, base)))
}

fn shortcode_spans(emoji: &str, base: Style) -> Vec<Span> {
    vec![Span::styled(
        crate::text::sanitize_display(emoji).into_owned(),
        base,
    )]
}

fn unixtime(body: &str, base: Style) -> Vec<Span> {
    let text = body
        .trim()
        .parse::<i64>()
        .ok()
        .and_then(|seconds| jiff::Timestamp::from_second(seconds).ok())
        .map(|timestamp| {
            timestamp
                .to_zoned(jiff::tz::TimeZone::system())
                .strftime("%Y-%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_else(|| body.to_string());
    vec![Span::styled(text, base)]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unclosed_link_does_not_swallow_the_following_text() {
        let shown = |content: &str| {
            let spans = parse(content, None).remove(0).spans;
            let text: String = spans.iter().map(|span| span.content.as_str()).collect();
            let hrefs: Vec<String> = spans.into_iter().filter_map(|span| span.href).collect();
            (text, hrefs)
        };
        let new = "https://a.test/new";
        for (content, kept) in [
            (
                format!("[旧](https://a.test/old を使わず、[新]({new}) を参照"),
                "[旧](https://a.test/old を使わず、新",
            ),
            // 空白がなくても、後ろのリンクは行き先に含めない。
            (
                format!("[旧](https://a.test/oldを使わず、[新]({new})を参照"),
                "[旧](https://a.test/oldを使わず、新",
            ),
        ] {
            let (text, hrefs) = shown(&content);
            assert!(text.starts_with(kept), "{text}");
            assert_eq!(hrefs, ["https://a.test/old", new], "{content}");
        }
        // 閉じる前に本文があれば、リンクにしない。
        let (text, hrefs) = shown("[旧](https://a.test/old は古い（重要)");
        assert_eq!(text, "[旧](https://a.test/old は古い（重要)");
        assert_eq!(hrefs, ["https://a.test/old"]);
        // `)` の直前の空白は、今までどおり扱う。
        let (_, hrefs) = shown("[a](https://a.test/3 　)");
        assert_eq!(hrefs, ["https://a.test/3 　"]);
    }

    #[test]
    fn plain_over_several_lines_shows_its_content_as_is() {
        let text = |content: &str| {
            parse(content, None)
                .iter()
                .map(|line| line.to_string())
                .collect::<Vec<_>>()
        };
        let hrefs = |content: &str| {
            parse(content, None)
                .into_iter()
                .flat_map(|line| line.spans)
                .filter_map(|span| span.href)
                .collect::<Vec<_>>()
        };
        // 中のコードブロックの行も記法も文字のままで、終わったら通常の表示に戻る。
        let content = "<plain>\n```\n**x** https://a.test/in\n\n</plain>\nhttps://a.test/out";
        assert_eq!(
            text(content),
            ["```", "**x** https://a.test/in", "", "https://a.test/out"]
        );
        assert_eq!(hrefs(content), ["https://a.test/out"]);
        // 開く行の前と、閉じる行の後ろは解析する。続けて次の `<plain>` も開ける。
        let content =
            "> **前** <plain>a\n**b**</plain> **後** <plain>\n**c**\n</plain> https://a.test/z";
        assert_eq!(
            text(content),
            ["│ 前 a", "**b** 後 ", "**c**", " https://a.test/z"]
        );
        assert_eq!(hrefs(content), ["https://a.test/z"]);
        // コードの中の `<plain>` は文字で、コードのあとは解析する。
        for content in [
            "```\n<plain>\n```\nhttps://a.test/after\n</plain>",
            "`<plain>`\nhttps://a.test/after\n</plain>",
        ] {
            assert_eq!(hrefs(content), ["https://a.test/after"], "{content}");
        }
        // リンクや装飾など、先に始まった記法の中の `<plain>` は開始タグにしない。
        let content = "[<plain>](https://a.test/l)\n<plain>例</plain>";
        assert_eq!(text(content), ["<plain> <https://a.test/l>", "例"]);
        assert_eq!(hrefs(content), ["https://a.test/l"]);
        for content in [
            "**<plain>**\nhttps://a.test/after\n</plain>",
            "$[x2 <plain>]\nhttps://a.test/after\n</plain>",
            "\\(<plain>\\)\nhttps://a.test/after\n</plain>",
            "[x](https://a.test/after?q=<plain>)\n</plain>",
        ] {
            assert_eq!(hrefs(content).len(), 1, "{content}");
        }
        // 閉じていない `<plain>` は文字にする。
        assert_eq!(
            hrefs("<plain>\nhttps://a.test/open"),
            ["https://a.test/open"]
        );
        assert_eq!(text("<plain>\r\n\u{1}\r\n</plain>"), ["\u{FFFD}"]);
    }

    fn spans(content: &str) -> Vec<(String, Style)> {
        parse(content, Some("alice"))
            .into_iter()
            .flat_map(|line| line.spans)
            .map(|span| (span.content, span.style))
            .collect()
    }

    fn texts(content: &str) -> Vec<String> {
        parse(content, None)
            .iter()
            .map(|line| line.to_string())
            .collect()
    }

    #[test]
    fn shortcode_values_are_sanitized() {
        // 共有の辞書は変えず、辞書の値から Span を作る部分だけを確かめる。
        let spans = shortcode_spans("a\tb\u{1b}", Style::new());
        let text: String = spans.iter().map(|span| span.content.as_str()).collect();
        assert_eq!(text, "a    b\u{FFFD}");
        assert_eq!(shortcode_spans("👍", Style::new())[0].content, "👍");
    }

    #[test]
    fn control_characters_are_replaced_in_every_span() {
        let esc = "\u{1b}]52;c;AAAA\u{7}";
        for content in [
            format!("```\n{esc}\n```"),
            format!("本文{esc}"),
            format!("> 引用{esc}"),
            format!("**太字{esc}**"),
        ] {
            for line in parse(&content, None) {
                for span in line.spans {
                    assert!(
                        !span.content.chars().any(char::is_control),
                        "{content:?} -> {:?}",
                        span.content
                    );
                }
            }
        }
    }

    #[test]
    fn styles_nested_inline_markup() {
        let bold = Style::new().bold();
        assert_eq!(
            spans("a **b ~~c~~** `d`"),
            vec![
                ("a ".into(), Style::new()),
                ("b ".into(), bold),
                ("c".into(), bold.crossed_out()),
                (" ".into(), Style::new()),
                ("d".into(), CODE),
            ]
        );
    }

    /// Slack の取り込み (`backend/domains/slack/src/convert.rs`) が出す書式が、TUI でも書式になる
    #[test]
    fn styles_what_the_slack_import_produces() {
        let styled = spans("これは**太字**で~~消し~~と<i>斜め</i>");
        assert!(styled.contains(&("太字".into(), Style::new().bold())));
        assert!(styled.contains(&("消し".into(), Style::new().crossed_out())));
        assert!(styled.contains(&("斜め".into(), Style::new().italic())));
        // U+200B で無効にした記法は、書式にならない
        assert_eq!(
            texts("*\u{200b}*\u{200b}x*\u{200b}*"),
            ["*\u{200b}*\u{200b}x*\u{200b}*"]
        );
        assert_eq!(texts("<\u{200b}b>y"), ["<\u{200b}b>y"]);
    }

    #[test]
    fn renders_code_blocks_and_quotes_per_line() {
        assert_eq!(
            texts("```\nlet x = **1**;\n```\n> quoted"),
            ["let x = **1**;", "│ quoted"]
        );
    }

    #[test]
    fn keeps_only_text_of_functions_and_plain() {
        assert_eq!(
            texts("$[tada $[spin.speed=2s hi]] <plain>**raw**</plain>"),
            ["hi **raw**"]
        );
        assert_eq!(texts("$[ broken"), ["$[ broken"]);
    }

    #[test]
    fn stops_nesting_at_depth_limit() {
        // backend の文字数上限に収まる深い入れ子でも、スタックを使い切らない。
        let depth = 7_999;
        let content = format!("{}hi{}", "$[x ".repeat(depth), "]".repeat(depth));
        let text = texts(&content).concat();
        assert!(text.starts_with("$[x "), "上限より深い部分は文字のまま出る");
        assert!(text.contains("hi"));

        let bold = format!("{}hi{}", "<b>".repeat(depth), "</b>".repeat(depth));
        assert!(texts(&bold).concat().contains("hi"));
        assert_eq!(texts("$[x $[y ok]]"), ["ok"]);
    }

    #[test]
    fn unclosed_markup_does_not_rescan_the_line() {
        // 閉じ記号のない開き記号を backend の上限近くまで並べても、すぐに描画し終える。
        let started = std::time::Instant::now();
        for unit in ["$[", "<b>", "[", "?[", "\\(", "<plain>"] {
            let content = unit.repeat(40_000 / unit.len());
            assert_eq!(texts(&content).concat(), content);
        }
        let url = format!("(https://a.example/{}", ")".repeat(40_000));
        assert_eq!(texts(&url).concat(), url);
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn links_mentions_hashtags_and_shortcodes() {
        assert_eq!(
            texts(
                "see [docs](https://example.com) (https://a.example/x).\n@bob. #general :thumbsup: :nope:"
            ),
            [
                "see docs <https://example.com> (https://a.example/x).",
                "@bob. #general 👍 :nope:",
            ]
        );
        let styled = spans("hi @alice and @bob and a@b @@alice @@channel @@alice１");
        assert!(styled.contains(&("@@alice".into(), MENTION.reversed())));
        assert!(!styled.contains(&("@@channel".into(), MENTION.reversed())));
        assert!(styled.contains(&("@alice".into(), MENTION.reversed())));
        assert!(styled.contains(&("@bob".into(), MENTION)));
        assert!(!styled.iter().any(|(text, _)| text == "@b"));
    }

    #[test]
    fn urls_end_where_the_web_ends_them() {
        let url = "https://zli.chat/channels/a?message=m";
        for text in [
            format!("{url}を見て"),
            format!("詳しくは{url}。"),
            format!("「{url}」"),
            format!("（{url}）"),
            format!("({url})."),
            format!("<{url}>"),
            format!("{url}(未閉じ"),
        ] {
            let hrefs: Vec<String> = parse(&text, None)
                .into_iter()
                .flat_map(|line| line.spans)
                .filter_map(|span| span.href)
                .collect();
            assert_eq!(hrefs, [url], "{text}");
        }
        assert_eq!(
            leading_url("https://ja.wikipedia.org/wiki/A_(b)_[c] x"),
            Some("https://ja.wikipedia.org/wiki/A_(b)_[c]")
        );
        assert_eq!(leading_url("https://あ"), None);
        assert_eq!(
            leading_url("https://example.com/a(b]"),
            Some("https://example.com/a")
        );
        // 末尾で除くのは `.` と `,` だけ。
        assert_eq!(
            leading_url("https://a.example/x!, y"),
            Some("https://a.example/x!")
        );
        assert_eq!(
            leading_url("https://a.example/x?q=1?."),
            Some("https://a.example/x?q=1?")
        );
    }

    #[test]
    fn links_keep_their_destination() {
        let hrefs: Vec<(String, Option<String>)> =
            parse("[docs](https://example.com) https://a.example/x", None)
                .into_iter()
                .flat_map(|line| line.spans)
                .filter(|span| span.style.tone == Tone::Link)
                .map(|span| (span.content, span.href))
                .collect();
        assert_eq!(
            hrefs,
            [
                ("docs".into(), Some("https://example.com".into())),
                (
                    "https://a.example/x".into(),
                    Some("https://a.example/x".into())
                ),
            ]
        );
    }
    #[test]
    fn mention_prefers_the_exact_dotted_name_over_sentence_punctuation() {
        let profiles = [(
            "alice.".to_owned(),
            crate::accounts::AccountProfile {
                username: "alice.".to_owned(),
                display_name: "Dot".to_owned(),
                avatar_url: None,
            },
        )]
        .into_iter()
        .collect();
        for prefix in ["@", "@@"] {
            let dot = parse(&format!("{prefix}."), Some("."));
            assert_eq!(dot[0].spans[0].style, MENTION.reversed());
            let text = format!("{prefix}alice.");
            let other = parse_with_accounts(&text, Some("alice"), &profiles);
            assert_eq!(other[0].spans[0].style, MENTION);
            assert!(other[0].spans[1].content.ends_with("Dot"));
            let mine = parse_with_accounts(&text, Some("alice."), &profiles);
            assert_eq!(mine[0].spans[0].style, MENTION.reversed());
            let sentence = parse_with_accounts(&text, Some("alice"), &Default::default());
            assert_eq!(sentence[0].spans[0].style, MENTION.reversed());
            assert_eq!(sentence[0].spans[1].content, ".");
        }
    }

    #[test]
    fn authz_account_profiles_render_icons_and_mentions_only_outside_code() {
        let profiles = [(
            "alice".to_owned(),
            crate::accounts::AccountProfile {
                username: "alice".to_owned(),
                display_name: "AuthZ Name".to_owned(),
                avatar_url: Some("https://emoji.example/api/v1/account-images/avatar".to_owned()),
            },
        )]
        .into_iter()
        .collect();
        let lines = parse_with_accounts(
            ":@alice: @alice @@alice :@unknown: `:@alice: @alice` <plain>:@alice:</plain>",
            None,
            &profiles,
        );
        let spans: Vec<_> = lines.into_iter().flat_map(|line| line.spans).collect();
        assert_eq!(
            spans
                .iter()
                .filter(|span| span.avatar_url.is_some())
                .count(),
            3
        );
        let text: String = spans.iter().map(|span| span.content.as_str()).collect();
        assert!(text.contains("AuthZ Name"));
        assert!(text.contains("◉ AuthZ Name"));
        assert!(text.contains("◉ @@AuthZ Name"));
        assert!(!text.contains("@◉ AuthZ Name"));
        assert!(text.contains(":@unknown:"));
        assert!(text.contains(":@alice: @alice"));
        assert!(text.ends_with(":@alice:"));
        assert_eq!(resolve_emoji(":@alice:"), Some(":@alice:".to_owned()));
    }
    #[test]
    fn account_without_image_keeps_terminal_text_and_exposes_native_fallback() {
        let profiles = [(
            "alice".to_owned(),
            crate::accounts::AccountProfile {
                username: "alice".to_owned(),
                display_name: "表示名".to_owned(),
                avatar_url: None,
            },
        )]
        .into_iter()
        .collect();
        let spans: Vec<_> = parse_with_accounts(":@alice: @alice", None, &profiles)
            .into_iter()
            .flat_map(|line| line.spans)
            .collect();
        let icons: Vec<_> = spans
            .iter()
            .filter(|span| span.avatar_fallback.is_some())
            .collect();
        assert_eq!(icons.len(), 2);
        assert!(
            icons
                .iter()
                .all(|span| span.avatar_url.is_none()
                    && span.avatar_fallback.as_deref() == Some("表"))
        );
        assert_eq!(icons[0].content, ":@alice:");
        assert_eq!(
            parse_with_accounts(":@unknown:", None, &profiles)[0].spans[0].avatar_fallback,
            None
        );
    }
}

#[cfg(test)]
mod kitchen_shortcode_tests {
    use super::*;
    #[test]
    fn image_shortcodes_have_readable_text_fallbacks() {
        assert_eq!(
            unicode_shortcode("kitchen_1f431_1f600").as_deref(),
            Some("🐱 + 😀")
        );
        assert!(kitchen_shortcode_label("kitchen_0_1").is_none());
        assert!(kitchen_shortcode_label("kitchen_d800_1f431").is_none());
        assert!(kitchen_shortcode_label("kitchen_1f431_1f600_extra").is_none());
    }
}
