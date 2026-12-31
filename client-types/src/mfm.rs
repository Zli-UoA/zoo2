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
    /// `center` の中央寄せ（`<center>...</center>`）。
    pub center: bool,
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
            center: false,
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

    pub const fn center(mut self) -> Self {
        self.center = true;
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
        self.center |= other.center;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FunctionEffect {
    pub id: u32,
    pub name: String,
    pub args: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeBlockInfo {
    pub id: u32,
    pub language: String,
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
    /// AuthZ アカウント名 (`:@name:` とプロフィール解決済みメンションのアイコン)。
    pub account_name: Option<String>,
    /// `\[...\]` のブロック数式か。
    pub math_block: bool,
    /// `$[ruby base reading]` の親文字スパンに付く読み。
    pub ruby_reading: Option<String>,
    /// 同じ読みを持つ親文字スパンの先頭か。
    pub ruby_start: bool,
    /// このスパンを包む `$[fn ...]` の外側から内側への並び。画像対応クライアント向け。
    pub effects: Vec<FunctionEffect>,
    /// `$[unixtime 秒]` の元の Unix 秒。日時の表示形式はクライアントに任せる。
    pub unix_time: Option<i64>,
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
            account_name: None,
            math_block: false,
            ruby_reading: None,
            ruby_start: false,
            effects: Vec::new(),
            unix_time: None,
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
            account_name: None,
            math_block: false,
            ruby_reading: None,
            ruby_start: false,
            effects: Vec::new(),
            unix_time: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    pub spans: Vec<Span>,
    /// `# 見出し` の段階。画像対応クライアント向け。
    pub heading: Option<u8>,
    /// コードブロックの行の情報。画像対応クライアント向け。
    pub code_block: Option<CodeBlockInfo>,
}

impl Line {
    pub fn from_spans(spans: Vec<Span>) -> Self {
        Self {
            spans,
            heading: None,
            code_block: None,
        }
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
        preserve_kitchen: false,
        rich: false,
        next_effect_id: std::cell::Cell::new(1),
    }
    .lines(content)
}

/// Image-capable clients keep `:kitchen_...:` tokens as text spans so they can draw
/// the shared Emoji Kitchen image and use the two-glyph label as a fallback.
pub fn parse_preserving_kitchen(content: &str, me: Option<&str>) -> Vec<Line> {
    parse_rich_with_accounts(content, me, &crate::accounts::AccountProfiles::new())
}

/// Image-capable clients also need block math, ruby readings and AuthZ account profiles.
/// Text-only clients keep [`parse`] so their output does not change.
pub fn parse_rich_with_accounts(
    content: &str,
    me: Option<&str>,
    profiles: &crate::accounts::AccountProfiles,
) -> Vec<Line> {
    Inline {
        me,
        profiles,
        dotted_names: None,
        link_urls: true,
        preserve_kitchen: true,
        rich: true,
        next_effect_id: std::cell::Cell::new(1),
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
        preserve_kitchen: false,
        rich: false,
        next_effect_id: std::cell::Cell::new(1),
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
        preserve_kitchen: false,
        rich: false,
        next_effect_id: std::cell::Cell::new(1),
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
    /// Keep valid `:kitchen_pair_pair:` shortcodes as tokens instead of their text label.
    preserve_kitchen: bool,
    /// Preserve ruby readings, effects, headings and code blocks for native rich renderers.
    rich: bool,
    /// Unique id for each function effect in this parse.
    next_effect_id: std::cell::Cell<u32>,
}

const EFFECT_FUNCTIONS: &[&str] = &[
    "tada",
    "jelly",
    "twitch",
    "shake",
    "spin",
    "jump",
    "bounce",
    "flip",
    "x2",
    "x3",
    "x4",
    "scale",
    "position",
    "fg",
    "bg",
    "border",
    "font",
    "blur",
    "rainbow",
    "sparkle",
    "rotate",
    "clickable",
];

/// 囲み記法。開きと閉じの間を `style` で再帰的に解析する。
const WRAPPERS: &[(&str, &str, Style)] = &[
    ("**", "**", Style::new().bold()),
    ("~~", "~~", Style::new().crossed_out()),
    ("<b>", "</b>", Style::new().bold()),
    ("<i>", "</i>", Style::new().italic()),
    ("<s>", "</s>", Style::new().crossed_out()),
    ("<small>", "</small>", Style::new().dim()),
    ("<center>", "</center>", Style::new().center()),
];

impl Inline<'_> {
    fn lines(&self, content: &str) -> Vec<Line> {
        let mut lines = Vec::new();
        let mut in_code = false;
        let mut code_block: Option<CodeBlockInfo> = None;
        let mut code_has_content = false;
        let mut next_code_block_id = 0u32;
        // 行をまたぐ `<plain>` の中か。
        let mut in_plain = false;
        // 行をまたぐ `<center>` の中か。
        let mut center_open = false;
        let has_center_close = content.contains("</center>");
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
            let mut heading_level = None;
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
                if in_code {
                    if !code_has_content && let Some(info) = code_block.clone() {
                        let mut empty = Line::from_spans(vec![Span::styled(String::new(), CODE)]);
                        empty.code_block = Some(info);
                        lines.push(empty);
                    }
                    in_code = false;
                    code_block = None;
                    code_has_content = false;
                } else {
                    let info = line.trim_start().strip_prefix("```").unwrap_or("");
                    let language = info.split_whitespace().next().unwrap_or("").to_string();
                    next_code_block_id += 1;
                    code_block = Some(CodeBlockInfo {
                        id: next_code_block_id,
                        language,
                    });
                    in_code = true;
                    code_has_content = false;
                }
                continue;
            } else if in_code {
                let mut out = Line::from_spans(vec![Span::styled(line.to_string(), CODE)]);
                out.code_block = code_block.clone();
                lines.push(out);
                code_has_content = true;
                continue;
            } else {
                let mut skip_center_line = false;
                let (body, base) = if center_open {
                    (line, Style::new())
                } else {
                    match line.strip_prefix('>') {
                        Some(rest) => {
                            spans.push(Span::styled("│ ".to_string(), QUOTE));
                            (rest.strip_prefix(' ').unwrap_or(rest), QUOTE)
                        }
                        None => {
                            if self.rich
                                && let Some((level, content)) = heading_line(line)
                            {
                                heading_level = Some(level);
                                (content, Style::new())
                            } else {
                                (line, Style::new())
                            }
                        }
                    }
                };
                if center_open {
                    let normal_base = base;
                    let base = base.center();
                    if let Some((inside, after)) = body.split_once("</center>") {
                        center_open = false;
                        if !inside.is_empty() {
                            in_plain = self.top_level(inside, base, closes_later, &mut spans);
                        }
                        if !after.is_empty() {
                            in_plain = self.top_level(after, normal_base, closes_later, &mut spans);
                        }
                        skip_center_line = spans.is_empty();
                    } else {
                        in_plain = self.top_level(body, base, closes_later, &mut spans);
                    }
                } else if has_center_close && let Some(rest) = body.strip_prefix("<center>") {
                    let normal_base = base;
                    let base = base.center();
                    if let Some((inside, after)) = rest.split_once("</center>") {
                        if !inside.is_empty() {
                            in_plain = self.top_level(inside, base, closes_later, &mut spans);
                        }
                        if !after.is_empty() {
                            in_plain = self.top_level(after, normal_base, closes_later, &mut spans);
                        }
                        skip_center_line = spans.is_empty();
                    } else if rest.is_empty() {
                        center_open = true;
                        skip_center_line = true;
                    } else {
                        center_open = true;
                        in_plain = self.top_level(rest, base, closes_later, &mut spans);
                    }
                } else {
                    in_plain = self.top_level(body, base, closes_later, &mut spans);
                }
                if skip_center_line {
                    continue;
                }
            }
            // 行をまたぐ `<plain>` のタグだけの行は出さない。
            if spans.is_empty() && !line.is_empty() && (continued || in_plain) {
                continue;
            }
            let mut out = Line::from_spans(spans);
            out.heading = heading_level;
            lines.push(out);
        }
        if in_code
            && !code_has_content
            && let Some(info) = code_block
        {
            let mut empty = Line::from_spans(vec![Span::styled(String::new(), CODE)]);
            empty.code_block = Some(info);
            lines.push(empty);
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
        if let Some(inner) = scan.between(i, "\\[", "\\]") {
            let mut span = Span::styled(inner.trim().to_string(), base.patch(MATH));
            span.math_block = true;
            return Some((inner.len() + 4, vec![span]));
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
                && !is_broadcast_account(name)
                && let Some(profile) = self.profiles.get(name)
            {
                let mut span = Span::styled(format!(":@{name}:"), base);
                span.avatar_url = profile.avatar_url.clone();
                span.avatar_fallback = Some(account_initial(profile));
                span.account_name = Some(name.to_owned());
                return Some((name.len() + 3, vec![span]));
            }
            return shortcode(scan, i, base, self.preserve_kitchen);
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
        let (header, body) = match inner.find(char::is_whitespace) {
            Some(index) => {
                let whitespace = inner[index..].chars().next().expect("whitespace");
                (&inner[..index], &inner[index + whitespace.len_utf8()..])
            }
            None => (inner, ""),
        };
        let (name, raw_args) = header.split_once('.').unwrap_or((header, ""));
        if name.is_empty() {
            return None;
        }
        if name == "unixtime" {
            return Some((end + 1, unixtime(body, base)));
        }
        if self.rich && name == "ruby" {
            return Some((end + 1, self.ruby(body, base, depth)));
        }
        if self.rich {
            if !EFFECT_FUNCTIONS.contains(&name) {
                return Some((end + 1, vec![Span::styled(format!("$[{inner}]"), base)]));
            }
            let id = self.next_effect_id.get();
            self.next_effect_id.set(id + 1);
            let effect = FunctionEffect {
                id,
                name: name.to_string(),
                args: parse_function_args(raw_args),
            };
            let mut spans = Vec::new();
            self.parse(body, base, depth + 1, &mut spans);
            for span in &mut spans {
                span.effects.insert(0, effect.clone());
            }
            return Some((end + 1, spans));
        }
        let mut spans = Vec::new();
        self.parse(body, base, depth + 1, &mut spans);
        Some((end + 1, spans))
    }

    /// `$[ruby base reading]` の本文を親文字と読みに分け、親文字の各スパンへ読みを付ける。
    fn ruby(&self, body: &str, base: Style, depth: usize) -> Vec<Span> {
        let mut spans = Vec::new();
        self.parse(body, base, depth + 1, &mut spans);
        let Some(last) = spans.last_mut() else {
            return spans;
        };
        let Some(space) = last.content.find(char::is_whitespace) else {
            return spans;
        };
        let reading = last.content[space..].trim().to_string();
        last.content.truncate(space);
        if last.content.is_empty() {
            spans.pop();
        }
        if !reading.is_empty() {
            for (index, span) in spans.iter_mut().enumerate() {
                span.ruby_reading = Some(reading.clone());
                span.ruby_start = index == 0;
            }
        }
        spans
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
        let spans = if !is_broadcast_account(name)
            && let Some(profile) = self.profiles.get(name)
        {
            let mut icon = Span::styled("◉".to_owned(), style);
            icon.avatar_url = profile.avatar_url.clone();
            icon.avatar_fallback = Some(account_initial(profile));
            icon.account_name = Some(name.to_owned());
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

fn parse_function_args(raw: &str) -> Vec<(String, String)> {
    raw.split(',')
        .filter(|arg| !arg.is_empty())
        .filter_map(|arg| match arg.split_once('=') {
            Some((key, _)) if key.is_empty() => None,
            Some((key, value)) => Some((key.to_string(), value.to_string())),
            None => Some((arg.to_string(), "true".to_string())),
        })
        .collect()
}

/// `# 見出し` の行から段階と本文を取り出す。見出しにならない行は `None`。
fn heading_line(line: &str) -> Option<(u8, &str)> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() && i < 3 && bytes[i] == b' ' {
        i += 1;
    }
    let hash_start = i;
    while i < bytes.len() && bytes[i] == b'#' && i - hash_start < 6 {
        i += 1;
    }
    let level = i - hash_start;
    if level == 0 || i == bytes.len() || !matches!(bytes[i], b' ' | b'\t') {
        return None;
    }
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    let content = &line[i..];
    if content.trim().is_empty() {
        return None;
    }
    Some((level as u8, strip_heading_closing(content)))
}

fn strip_heading_closing(content: &str) -> &str {
    let trimmed = content.trim_end_matches([' ', '\t']);
    let without_hashes = trimmed.trim_end_matches('#');
    if without_hashes.len() == trimmed.len() {
        return content;
    }
    if without_hashes.ends_with([' ', '\t']) {
        return without_hashes.trim_end_matches([' ', '\t']);
    }
    content
}

fn is_broadcast_account(name: &str) -> bool {
    name.eq_ignore_ascii_case("channel") || name.eq_ignore_ascii_case("here")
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

fn shortcode(
    scan: &mut Scan,
    i: usize,
    base: Style,
    preserve_kitchen: bool,
) -> Option<(usize, Vec<Span>)> {
    let name = scan.between(i, ":", ":")?;
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_+-".contains(c))
    {
        return None;
    }
    if preserve_kitchen && name.starts_with("kitchen_") && kitchen_shortcode_label(name).is_some() {
        return Some((name.len() + 2, shortcode_spans(&format!(":{name}:"), base)));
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
    let parsed = body.trim().parse::<i64>().ok().and_then(|seconds| {
        jiff::Timestamp::from_second(seconds).ok().map(|timestamp| {
            let text = timestamp
                .to_zoned(jiff::tz::TimeZone::system())
                .strftime("%Y-%m-%d %H:%M")
                .to_string();
            (seconds, text)
        })
    });
    let mut span = Span::styled(
        parsed
            .as_ref()
            .map_or_else(|| body.to_string(), |(_, text)| text.clone()),
        base,
    );
    span.unix_time = parsed.map(|(seconds, _)| seconds);
    vec![span]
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

    #[test]
    fn rich_clients_get_math_block_ruby_and_account_metadata() {
        let profiles = [(
            "alice".to_owned(),
            crate::accounts::AccountProfile {
                username: "alice".to_owned(),
                display_name: "AuthZ Name".to_owned(),
                avatar_url: Some("https://emoji.example/avatar".to_owned()),
            },
        )]
        .into_iter()
        .collect();
        let lines = parse_rich_with_accounts(
            "\\(x^2\\) \\[\\frac{a}{b}\\] $[ruby **漢字** かんじ] :@alice: @alice `\\(x\\)` <plain>$[ruby 漢字 かんじ]</plain>",
            Some("alice"),
            &profiles,
        );
        let spans: Vec<_> = lines.into_iter().flat_map(|line| line.spans).collect();
        let math: Vec<_> = spans
            .iter()
            .filter(|span| span.style.tone == Tone::Math)
            .collect();
        assert_eq!(math.len(), 2);
        assert_eq!(math[0].content, "x^2");
        assert!(!math[0].math_block);
        assert_eq!(math[1].content, "\\frac{a}{b}");
        assert!(math[1].math_block);
        assert!(
            spans
                .iter()
                .filter(|span| span.style.tone != Tone::Code)
                .all(|span| !span.content.contains("\\("))
        );

        let ruby: Vec<_> = spans
            .iter()
            .filter(|span| span.ruby_reading.as_deref() == Some("かんじ"))
            .collect();
        assert_eq!(ruby.len(), 1);
        assert_eq!(ruby[0].content, "漢字");
        assert!(ruby[0].style.bold);
        // Text-only clients keep the previous ruby text without metadata.
        let tui = parse("$[ruby **漢字** かんじ]", None);
        assert_eq!(tui[0].to_string(), "漢字 かんじ");
        assert!(tui[0].spans.iter().all(|span| span.ruby_reading.is_none()));

        let accounts: Vec<_> = spans
            .iter()
            .filter(|span| span.account_name.is_some())
            .collect();
        assert_eq!(accounts.len(), 2);
        assert!(
            accounts
                .iter()
                .all(|span| span.account_name.as_deref() == Some("alice"))
        );
        // Code and plain never resolve accounts or math.
        assert!(spans.iter().any(|span| span.content == "\\(x\\)"));
        assert!(
            spans
                .iter()
                .any(|span| span.content == "$[ruby 漢字 かんじ]")
        );
    }

    #[test]
    fn rich_clients_get_function_effects_headings_and_code_blocks() {
        let lines = parse_rich_with_accounts(
            "# 見出し #\n## **小見出し**\n> # 引用内は見出しにしない\n$[jelly.speed=2s,alternate **hi**] $[x2 $[fg.color=00f blue]] $[unknown.foo=1 raw]\n```rust\nfn main() {}\n\n```\n```\n```",
            None,
            &Default::default(),
        );

        assert_eq!(lines[0].heading, Some(1));
        assert_eq!(lines[0].to_string(), "見出し");
        assert_eq!(lines[1].heading, Some(2));
        assert_eq!(lines[1].spans[0].content, "小見出し");
        assert!(lines[1].spans[0].style.bold);
        assert_eq!(lines[2].heading, None);
        assert!(lines[2].to_string().contains("# 引用内は見出しにしない"));

        let effects: Vec<_> = lines[3]
            .spans
            .iter()
            .filter(|span| !span.effects.is_empty())
            .collect();
        let jelly = effects
            .iter()
            .find(|span| span.content == "hi")
            .expect("jelly span");
        assert_eq!(jelly.effects.len(), 1);
        assert_eq!(jelly.effects[0].name, "jelly");
        assert_eq!(
            jelly.effects[0].args,
            vec![
                ("speed".to_owned(), "2s".to_owned()),
                ("alternate".to_owned(), "true".to_owned())
            ]
        );
        let blue = effects
            .iter()
            .find(|span| span.content == "blue")
            .expect("blue span");
        assert_eq!(
            blue.effects
                .iter()
                .map(|effect| effect.name.as_str())
                .collect::<Vec<_>>(),
            ["x2", "fg"]
        );
        // Unknown functions show their source in rich clients.
        assert!(
            lines[3]
                .spans
                .iter()
                .any(|span| span.content == "$[unknown.foo=1 raw]" && span.effects.is_empty())
        );
        // Text-only clients still see the function body without metadata.
        let tui = parse("$[jelly.speed=2s **hi**]", None);
        assert_eq!(tui[0].to_string(), "hi");
        assert!(tui[0].spans.iter().all(|span| span.effects.is_empty()));
        let tui_heading = parse("# 見出し", None);
        assert_eq!(tui_heading[0].heading, None);
        assert_eq!(tui_heading[0].to_string(), "# 見出し");

        let code: Vec<_> = lines
            .iter()
            .filter_map(|line| line.code_block.as_ref().map(|info| (line, info)))
            .collect();
        assert_eq!(code.len(), 3);
        assert!(
            code[..2]
                .iter()
                .all(|(_, info)| info.id == 1 && info.language == "rust")
        );
        assert_eq!(code[0].0.to_string(), "fn main() {}");
        assert_eq!(code[1].0.to_string(), "");
        // Empty fenced block is kept as one empty line with its block metadata.
        assert_eq!(lines.last().unwrap().code_block.as_ref().unwrap().id, 2);
        assert_eq!(
            lines.last().unwrap().code_block.as_ref().unwrap().language,
            ""
        );
        assert_eq!(lines.last().unwrap().to_string(), "");
    }

    #[test]
    fn rich_clients_get_center_and_unixtime_metadata() {
        let lines = parse_rich_with_accounts(
            "<center>one line</center> after\n<center>first\nsecond</center>\n<center>\nmultiline\n</center>\n$[unixtime 0] $[unixtime invalid] $[clickable.ev=ping open]",
            None,
            &Default::default(),
        );
        let text: Vec<_> = lines.iter().map(|line| line.to_string()).collect();
        assert_eq!(text.len(), 5);
        assert_eq!(
            text[..4],
            ["one line after", "first", "second", "multiline"]
        );
        assert!(text[4].contains("open") && !text[4].contains("$[unixtime"));
        let first = &lines[0].spans;
        assert!(
            first
                .iter()
                .any(|span| span.content == "one line" && span.style.center)
        );
        assert!(
            first
                .iter()
                .any(|span| span.content == " after" && !span.style.center)
        );
        assert!(lines[1].spans.iter().all(|span| span.style.center));
        assert!(lines[2].spans.iter().all(|span| span.style.center));
        assert!(lines[3].spans.iter().all(|span| span.style.center));

        let last = &lines.last().unwrap().spans;
        let timestamp = last
            .iter()
            .find(|span| span.unix_time == Some(0))
            .expect("unixtime span");
        assert!(timestamp.content.contains("1970") || timestamp.content.contains("1969"));
        let invalid = last
            .iter()
            .find(|span| span.content == "invalid")
            .expect("invalid unixtime");
        assert_eq!(invalid.unix_time, None);
        let clickable = last
            .iter()
            .find(|span| span.content == "open")
            .expect("clickable span");
        assert_eq!(clickable.effects[0].name, "clickable");
        assert_eq!(
            clickable.effects[0].args[0],
            ("ev".to_owned(), "ping".to_owned())
        );

        // Text-only clients keep the previous plain text, including center tags stripped.
        let tui = parse("<center>中央</center> $[unixtime 0]", None);
        assert_eq!(tui[0].spans[0].content, "中央");
        assert!(tui[0].spans[0].style.center);
        assert!(tui[0].spans.iter().any(|span| span.unix_time == Some(0)));
    }
}

#[cfg(test)]
mod kitchen_shortcode_tests {
    use super::*;
    #[test]
    fn preserving_kitchen_keeps_image_shortcode_tokens() {
        let plain = parse("Hello :kitchen_1f431_1f600:", None);
        assert_eq!(plain[0].to_string(), "Hello 🐱 + 😀");
        // Known glyph pair: 1f431 is a cat and 1f600 is a grinning face.
        let rich = parse_preserving_kitchen("Hello :kitchen_1f431_1f600:", None);
        assert_eq!(rich[0].to_string(), "Hello :kitchen_1f431_1f600:");
        let code = parse_preserving_kitchen("`:kitchen_1f431_1f600:`", None);
        assert_eq!(code[0].to_string(), ":kitchen_1f431_1f600:");
        let plain_block = parse_preserving_kitchen("<plain>:kitchen_1f431_1f600:</plain>", None);
        assert_eq!(plain_block[0].to_string(), ":kitchen_1f431_1f600:");
    }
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
