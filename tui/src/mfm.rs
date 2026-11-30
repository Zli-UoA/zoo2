//! `zoo2-client-core::mfm` の解析結果を `ratatui` の `Line` / `Span` に変換する。

pub use core_mfm::set_emoji_catalog;
use lru::LruCache;
use ratatui::{
    style::{Color, Modifier, Style},
    text::{Line, Span},
};
use std::{
    num::NonZeroUsize,
    sync::{LazyLock, Mutex},
};
use two_face::{
    re_exports::syntect::{easy::HighlightLines, parsing::SyntaxSet},
    theme::{EmbeddedLazyThemeSet, EmbeddedThemeName},
};
use zoo2_client_core::mfm::{self as core_mfm, Tone};

/// 本文を行ごとのスタイル付きテキストにする。`me` は自分の `user_name` で、自分宛ての
/// メンションを反転表示する。
pub fn render(content: &str, me: Option<&str>) -> Vec<Line<'static>> {
    render_with_accounts(content, me, &Default::default())
}
pub fn render_with_accounts(
    content: &str,
    me: Option<&str>,
    profiles: &zoo2_client_core::store::AccountProfiles,
) -> Vec<Line<'static>> {
    render_linked(content, me, profiles, &Default::default())
}

/// [`render_with_accounts`] のうえで、URL の文字そのものを書いたリンクを `short` の短い表示にする
/// （キーは URL。`[文字](URL)` の文字は書き換えない）。
pub fn render_linked(
    content: &str,
    me: Option<&str>,
    profiles: &zoo2_client_core::store::AccountProfiles,
    short: &std::collections::HashMap<String, String>,
) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    for block in append_linked(&mut lines, content, me, profiles, short) {
        if let Some(highlighted) = block.highlight(false) {
            lines.splice(block.start..block.start + block.lines.len(), highlighted);
        }
    }
    lines
}

pub(crate) struct DeferredCode {
    pub start: usize,
    pub lines: Vec<core_mfm::Line>,
}

impl DeferredCode {
    pub fn highlight(&self, cache: bool) -> Option<Vec<Line<'static>>> {
        let language = &self.lines.first()?.code_block.as_ref()?.language;
        highlight_block(&self.lines, language, cache)
    }
}

/// Append ordinary styled lines and record the fenced blocks for later highlighting.
pub(crate) fn append_linked(
    lines: &mut Vec<Line<'static>>,
    content: &str,
    me: Option<&str>,
    profiles: &zoo2_client_core::store::AccountProfiles,
    short: &std::collections::HashMap<String, String>,
) -> Vec<DeferredCode> {
    let parsed = core_mfm::parse_with_accounts(content, me, profiles);
    let mut deferred = Vec::new();
    for group in parsed.chunk_by(|left, right| left.code_block == right.code_block) {
        if group[0].code_block.is_some()
            && group
                .iter()
                .map(|line| line.spans[0].content.len() + 1)
                .sum::<usize>()
                <= 8192
        {
            deferred.push(DeferredCode {
                start: lines.len(),
                lines: group.to_vec(),
            });
        }
        lines.extend(group.iter().map(|line| {
            Line::from_iter(line.spans.iter().map(|span| {
                let label = span
                    .href
                    .as_ref()
                    .filter(|_| span.bare)
                    .and_then(|href| short.get(href));
                Span::styled(
                    label.unwrap_or(&span.content).clone(),
                    to_ratatui_style(span.style),
                )
            }))
        }));
    }
    deferred
}

fn highlight_block(
    lines: &[core_mfm::Line],
    language: &str,
    cache: bool,
) -> Option<Vec<Line<'static>>> {
    static SYNTAXES: LazyLock<SyntaxSet> = LazyLock::new(two_face::syntax::extra_no_newlines);
    static THEMES: LazyLock<EmbeddedLazyThemeSet> = LazyLock::new(two_face::theme::extra);
    type Key = (String, Vec<String>);
    type HighlightCache = LruCache<Key, Option<Vec<Line<'static>>>>;
    // The terminal can redraw a post on every input event. Reuse bounded results
    // for previously seen code instead of running the syntax parser every frame.
    static CACHE: LazyLock<Mutex<HighlightCache>> =
        LazyLock::new(|| Mutex::new(LruCache::new(NonZeroUsize::new(64).unwrap())));

    let key = (
        language.to_owned(),
        lines
            .iter()
            .map(|line| line.spans.first().map(|span| span.content.clone()))
            .collect::<Option<Vec<_>>>()?,
    );
    if cache && let Some(cached) = CACHE.lock().unwrap().get(&key) {
        return cached.clone();
    }

    let highlighted: Option<Vec<Line<'static>>> = (|| {
        let syntax = SYNTAXES.find_syntax_by_token(language)?;
        let theme = THEMES.get(EmbeddedThemeName::Base16OceanDark);
        let mut highlighter = HighlightLines::new(syntax, theme);
        key.1
            .iter()
            .map(|code| {
                let tokens = highlighter.highlight_line(code, &SYNTAXES).ok()?;
                Some(Line::from_iter(tokens.into_iter().map(|(style, token)| {
                    let foreground = style.foreground;
                    let style = if Some(foreground) == theme.settings.foreground {
                        Style::new()
                    } else {
                        Style::new().fg(Color::Rgb(foreground.r, foreground.g, foreground.b))
                    };
                    Span::styled(token.to_owned(), style)
                })))
            })
            .collect()
    })();
    if cache {
        CACHE.lock().unwrap().put(key, highlighted.clone());
    }
    highlighted
}

fn to_ratatui_style(style: core_mfm::Style) -> Style {
    let mut out = match style.tone {
        Tone::Default => Style::new(),
        Tone::Code => Style::new().fg(Color::Yellow),
        Tone::Link => Style::new().fg(Color::Blue),
        Tone::Mention | Tone::Hashtag => Style::new().fg(Color::Cyan),
        Tone::Math => Style::new().fg(Color::Magenta),
        Tone::Quote => Style::new().fg(Color::DarkGray),
    };
    if style.bold {
        out = out.add_modifier(Modifier::BOLD);
    }
    if style.italic {
        out = out.add_modifier(Modifier::ITALIC);
    }
    if style.underlined {
        out = out.add_modifier(Modifier::UNDERLINED);
    }
    if style.crossed_out {
        out = out.add_modifier(Modifier::CROSSED_OUT);
    }
    if style.dim {
        out = out.add_modifier(Modifier::DIM);
    }
    if style.reversed {
        out = out.add_modifier(Modifier::REVERSED);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn highlights_kotlin_keywords_and_leaves_unknown_languages_as_plain_code() {
        let lines = render(
            "```kotlin\nval x = 42\n```\n```unknown-lang\nval x = 42\n```",
            None,
        );
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].to_string(), "val x = 42");
        assert_eq!(lines[1].to_string(), "val x = 42");
        assert!(lines[0].spans.iter().any(|span| {
            span.content == "val" && matches!(span.style.fg, Some(Color::Rgb(..)))
        }));
        assert_eq!(lines[1].spans.len(), 1);
        assert_eq!(lines[1].spans[0].style.fg, Some(Color::Yellow));
    }

    #[test]
    fn converts_core_mfm_styles_to_ratatui_lines() {
        let lines = render("hi **@alice** `code`", Some("alice"));
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].to_string(), "hi @alice code");
    }
}
