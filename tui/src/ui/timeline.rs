//! メッセージ一覧を、幅に合わせて折り返した行の列にする。各メッセージが何行目から
//! 何行目までかを持つので、選択中のメッセージが見えるようにスクロールできる。

use std::{collections::HashMap, ops::Range};
use zoo2_client_core::text::sanitize_display;

use jiff::{Zoned, civil::DateTime, tz::TimeZone};
use ratatui::{
    style::{Color, Modifier, Style},
    text::{Line, Span},
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;
use zoo2_client_core::links::{LinkTarget, replaces_content};

use super::{
    e2ee_chat::{Decryptions, Shown},
    links::{BodyLinks, LinkView},
};
use crate::{
    e2ee::store::SenderTrust,
    electric::rows::{Attachment, Message},
    mfm,
    store::{ReactionGroup, Store},
};

const INDENT: usize = 2;
const SELECTED: Style = Style::new().bg(Color::Rgb(40, 44, 52));
const MARKER: Style = Style::new().fg(Color::Cyan);
pub(super) const DIM: Style = Style::new().fg(Color::DarkGray);
const MINE: Style = Style::new().fg(Color::Cyan).bg(Color::Rgb(24, 48, 56));
const WARN: Style = Style::new().fg(Color::Yellow);
/// リンクの埋め込みの左に付ける線。
const EMBED_BAR: &str = "┃ ";

pub struct Timeline {
    pub lines: Vec<Line<'static>>,
    /// メッセージ id と、それが占める行の範囲。
    pub bodies: Vec<(String, Range<usize>)>,
    pub ranges: Vec<(String, Range<usize>)>,
    /// アプリ内リンクのあるメッセージの id と、その行き先。
    pub links: Vec<(String, Vec<LinkTarget>)>,
}

impl Timeline {
    pub fn range_of(&self, message_id: &str) -> Option<Range<usize>> {
        self.ranges
            .iter()
            .find(|(id, _)| id == message_id)
            .map(|(_, range)| range.clone())
    }
}

pub struct Context<'a> {
    pub store: &'a Store,
    pub me_name: &'a str,
    /// 自分のユーザー ID（復号した `mentions` で、自分あてのメンションかを決める）。
    pub me_id: &'a str,
    /// 暗号化したメッセージの復号の結果（#361）。
    pub decryptions: &'a Decryptions,
    /// 暗号化チャンネルとして表示するか（格下げの検出を含む）。
    pub encrypted: bool,
    /// 暗号化チャンネルで、チャンネルのうち最初の暗号化したメッセージ（暗号文か `epoch` のある行）の作成日時
    /// （#367）。スレッドのように一部の行だけを描くとき、これより後の平文の行にも警告を付けるのに使う。
    pub encrypted_since: Option<DateTime>,
    pub selected: Option<&'a str>,
    /// タイムラインでは返信数を出し、スレッドでは出さない。
    pub reply_counts: Option<&'a HashMap<String, usize>>,
    /// メッセージ ID ごとのリアクション。`Store::reaction_groups_by_message` で描画前に1回だけ作る。
    pub reactions: &'a HashMap<String, Vec<ReactionGroup>>,
    /// 本文のアプリ内リンクの表示（docs/mfm.md の「チャンネル・メッセージのリンクの表示」）。
    pub links: Option<&'a dyn Fn(&str) -> BodyLinks>,
    pub forward: Option<&'a dyn Fn(&str) -> LinkView>,
}

pub fn build(messages: &[&Message], ctx: &Context, width: u16) -> Timeline {
    let width = usize::from(width).max(INDENT + 4);
    let mut timeline = Timeline {
        lines: Vec::new(),
        bodies: Vec::new(),
        ranges: Vec::new(),
        links: Vec::new(),
    };
    let today = Zoned::now().date();
    // ステータスの期限は描くたびに端末の時計で判定する（期限切れは出さない）。
    let now_utc = super::app::status::now_utc();
    let mut last_date = None;
    // 暗号化チャンネルで、読み込んだうちの暗号化したメッセージを見たか（#367）。
    // 最初のものの前に「ここから暗号化されています」の区切りを出し、それより後ろの、切り替える前の形の行
    // （正しいサーバーは作れない）には警告を付ける。切り替える前のメッセージには印を付けない。
    let mut seen_encrypted = false;
    for (index, message) in messages.iter().enumerate() {
        let created = local(message.created_at);
        let date = created.as_ref().map(|zoned| zoned.date());
        if date.is_some() && date != last_date {
            if let Some(date) = date {
                timeline.lines.push(separator(&date.to_string(), width));
            }
            last_date = date;
        }

        // 暗号化したメッセージは、暗号文か `epoch` のある行（削除しても `epoch` は残る）。削除済みの行も
        // `shown` は `Plain` を返すので、`Shown` ではなく列で見分ける（削除した切り替え前の行を境目にしない）。
        let encrypted_row = message.ciphertext.is_some() || message.epoch.is_some();
        if ctx.encrypted && encrypted_row && !seen_encrypted {
            seen_encrypted = true;
            if index > 0 {
                timeline
                    .lines
                    .push(separator("🔒 ここから暗号化されています", width));
            }
        }
        let unencrypted_after_encrypted = ctx.encrypted
            && !encrypted_row
            && (seen_encrypted
                || ctx
                    .encrypted_since
                    .is_some_and(|since| message.created_at > since));

        let start = timeline.lines.len();
        let selected = ctx.selected == Some(message.id.as_str());
        let (lines, targets, body_end) = message_lines(
            message,
            created.as_ref(),
            today,
            now_utc,
            ctx,
            unencrypted_after_encrypted,
            width - INDENT,
        );
        let mut body = start..start;
        for (i, line) in lines.into_iter().enumerate() {
            if i == 1 {
                body.start = timeline.lines.len();
            }
            if i == body_end {
                body.end = timeline.lines.len();
            }
            for wrapped in wrap(line, width - INDENT) {
                timeline.lines.push(gutter(wrapped, selected));
            }
        }
        if body_end > 1 {
            if body.end == start {
                body.end = timeline.lines.len();
            }
            timeline.bodies.push((message.id.clone(), body));
        }
        if !targets.is_empty() {
            timeline.links.push((message.id.clone(), targets));
        }
        timeline
            .ranges
            .push((message.id.clone(), start..timeline.lines.len()));
    }
    timeline
}

/// ファイル名を表示用にする。制御文字と、表示の向きを変える双方向の制御文字（U+202E など。拡張子を偽装できる）は `_` にする。
fn display_file_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_control()
                || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            {
                '_'
            } else {
                c
            }
        })
        .collect()
}

fn format_file_size(bytes: i64) -> String {
    const KIB: f64 = 1024.0;
    let bytes = bytes.max(0) as f64;
    if bytes < KIB {
        format!("{bytes:.0} B")
    } else if bytes < KIB * KIB {
        format!("{:.1} KiB", bytes / KIB)
    } else if bytes < KIB * KIB * KIB {
        format!("{:.1} MiB", bytes / KIB / KIB)
    } else {
        format!("{:.1} GiB", bytes / KIB / KIB / KIB)
    }
}

fn plain_attachment_label(attachment: &Attachment) -> String {
    let sensitive = if attachment.is_sensitive {
        "センシティブ、"
    } else {
        ""
    };
    format!(
        "📎 {}（{sensitive}{}。TUI では開けません）",
        display_file_name(&attachment.file_name),
        format_file_size(attachment.file_size)
    )
}

fn message_lines(
    message: &Message,
    created: Option<&Zoned>,
    today: jiff::civil::Date,
    now_utc: DateTime,
    ctx: &Context,
    unencrypted_after_encrypted: bool,
    width: usize,
) -> (Vec<Line<'static>>, Vec<LinkTarget>, usize) {
    let time = created
        .map(|at| zoo2_client_core::timestamps::message_timestamp(at.datetime(), today))
        .unwrap_or_default();
    let author = ctx.store.user(&message.user_id);
    let mut header = vec![
        Span::styled(time, DIM),
        Span::raw(" "),
        Span::styled(
            ctx.store.display_name(&message.user_id),
            Style::new().add_modifier(Modifier::BOLD),
        ),
    ];
    // 一覧では絵文字だけを添える。文と期限はユーザーの詳細（U）で見る。
    if let Some(status) = author
        .and_then(|user| user.status_at(now_utc))
        .filter(|status| !status.emoji.is_empty())
    {
        header.push(Span::raw(" "));
        header.push(Span::raw(super::app::status::short_emoji(&status.emoji)));
    }
    if author.is_some_and(|user| user.is_bot) {
        header.push(Span::styled(" [bot]", DIM));
    }
    if message.updated_at.is_some() {
        header.push(Span::styled(" (編集済み)", DIM));
    }
    let shown = ctx.decryptions.shown(message, ctx.encrypted);
    match shown {
        Shown::Decrypted { message: d, .. } => {
            header.push(Span::styled(" 🔒", DIM));
            match d.sender {
                SenderTrust::Verified => {}
                SenderTrust::Unverified => header.push(Span::styled(" [未検証の送信者]", WARN)),
                SenderTrust::Unauthenticated => {
                    header.push(Span::styled(" [送信者を確かめられません]", WARN))
                }
            }
        }
        Shown::BeforeEncryption if unencrypted_after_encrypted => {
            header.push(Span::styled(" [暗号化されていません]", WARN))
        }
        Shown::Plain | Shown::BeforeEncryption | Shown::Undecryptable(_) => {}
    }

    let mut lines = vec![Line::from(header)];
    let mut links = BodyLinks::default();
    match shown {
        Shown::Plain | Shown::BeforeEncryption => {
            // メッセージ部品は文字にして出す。本文を隠すフラグがあれば、本文は部品の代わりの文字なので
            // 部品の文字だけを出し、なければ本文の後ろに足す（ボタンなどの操作は Web 版で行う）。
            let doc = message.components_document();
            let text = match &doc {
                Some(d) if d.hides_content() => d.fallback_text(MAX_COMPONENT_TEXT),
                Some(d) => {
                    let parts = d.fallback_text(MAX_COMPONENT_TEXT);
                    if parts.is_empty() {
                        message.content.clone()
                    } else {
                        format!("{}\n{parts}", message.content)
                    }
                }
                None => message.content.clone(),
            };
            // 本文の代わりにカードや部品を描く投稿では、`content` のリンクを扱わない（Web と同じ）。
            if let Some(resolve) = ctx.links.filter(|_| !replaces_content(message)) {
                links = resolve(&message.content);
            }
            lines.extend(mfm::render_linked(
                &text,
                Some(ctx.me_name),
                &ctx.store.account_profiles,
                ctx.store.dotted_user_names(),
                &links.inline,
            ));
            if let Some(app) = message
                .mcp_app_name
                .as_deref()
                .filter(|_| message.deleted_at.is_none())
            {
                lines.push(Line::from(Span::styled(
                    format!("{}から投稿されました", sanitize_display(app)),
                    DIM,
                )));
            }
            if !ctx.encrypted
                && let Some(resolve) = ctx.forward
            {
                links
                    .embeds
                    .extend(super::forwards::sources(message).map(resolve));
            }
            // 添付は、メッセージの行に同梱された `display_attachments` から出す（別の購読や取得はしない）。
            // TUI では開けないので、名前・大きさ・種類だけを示す。
            if message.deleted_at.is_none() {
                for attachment in message.display_attachments.iter().flatten() {
                    lines.push(Line::styled(plain_attachment_label(attachment), DIM));
                }
            }
            // ボタン・select・入力欄は文字にならない（ボタンだけの部品では何も出ない）ので、Web 版で操作できることを示す
            if doc
                .as_ref()
                .is_some_and(|d| d.walk().iter().any(|c| c.custom_id().is_some()))
            {
                lines.push(Line::from(Span::styled("[操作は Web 版で行えます]", DIM)));
            }
        }
        Shown::Decrypted {
            message: d,
            warning,
        } => {
            // 自分あての強調は、復号した `mentions` で決める（本文の `@name` は使わない）。
            let mentions_me = d.mentions.user_ids.iter().any(|id| id == ctx.me_id)
                || d.mentions.channel
                || d.mentions.here;
            // アプリ内リンクは自分のデータから埋め込むので、暗号化チャンネルの投稿でも出す。
            if let Some(resolve) = ctx.links {
                links = resolve(&d.body);
            }
            lines.extend(mfm::render_linked(
                &d.body,
                mentions_me.then_some(ctx.me_name),
                &ctx.store.account_profiles,
                ctx.store.dotted_user_names(),
                &links.inline,
            ));
            for attachment in &d.attachments {
                lines.push(Line::styled(
                    format!(
                        "📎 {}（暗号化した添付。TUI では開けません）",
                        display_file_name(&attachment.name)
                    ),
                    DIM,
                ));
            }
            if let Some(warning) = warning {
                lines.push(Line::styled(format!("⚠ {}", warning.describe()), WARN));
            }
        }
        Shown::Undecryptable(reason) => {
            lines.push(Line::styled(format!("🔒 {}", reason.describe()), DIM));
        }
    }

    for (index, embed) in links.embeds.iter().enumerate() {
        // 続く埋め込みが 1 つに見えないよう、間を空ける。
        if index > 0 {
            lines.push(Line::from(""));
        }
        lines.extend(embed_lines(embed, width));
    }

    let body_end = if message.deleted_at.is_some() || matches!(shown, Shown::Undecryptable(_)) {
        0
    } else {
        lines.len()
    };
    let reactions = ctx
        .reactions
        .get(&message.id)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if !reactions.is_empty() {
        let mut spans = Vec::new();
        for group in reactions {
            let style = if group.mine { MINE } else { DIM };
            spans.push(Span::styled(
                format!(" {} {} ", reaction_label(&group.emoji), group.count),
                style,
            ));
            spans.push(Span::raw(" "));
        }
        lines.push(Line::from(spans));
    }

    if let Some(count) = ctx.reply_counts.and_then(|counts| counts.get(&message.id)) {
        lines.push(Line::from(Span::styled(
            format!("💬 返信 {count} 件"),
            Style::new().fg(Color::Cyan),
        )));
    }
    (lines, links.targets, body_end)
}

/// リンクの埋め込みを、左の線を付けて幅に収めた行にする。本文は決まった行数で切って `…` を付ける。
pub(super) fn embed_lines(view: &LinkView, width: usize) -> Vec<Line<'static>> {
    let inner = width
        .saturating_sub(UnicodeWidthStr::width(EMBED_BAR))
        .max(2);
    let mut lines: Vec<Line<'static>> = view
        .header
        .iter()
        .flat_map(|line| wrap(line.clone(), inner))
        .collect();
    if let Some(body) = &view.body {
        let mut wrapped = wrap(body.clone(), inner);
        if wrapped.len() > view.body_lines {
            wrapped.truncate(view.body_lines);
            if let Some(last) = wrapped.pop() {
                wrapped.push(with_ellipsis(last, inner));
            }
        }
        lines.extend(wrapped);
    }
    lines
        .into_iter()
        .map(|line| {
            let mut spans = vec![Span::styled(EMBED_BAR, MARKER)];
            spans.extend(line.spans);
            Line::from(spans)
        })
        .collect()
}

/// 末尾に `…` を付けて、合わせて `width` に収まる書記素だけを残す。
fn with_ellipsis(line: Line<'static>, width: usize) -> Line<'static> {
    const ELLIPSIS: &str = "…";
    let mut room = width.saturating_sub(ELLIPSIS.width());
    let mut spans = Vec::new();
    'spans: for span in line.spans {
        let mut kept = String::new();
        for grapheme in span.content.graphemes(true) {
            if grapheme.width() > room {
                spans.push(Span::styled(kept, span.style));
                break 'spans;
            }
            room -= grapheme.width();
            kept.push_str(grapheme);
        }
        spans.push(Span::styled(kept, span.style));
    }
    spans.push(Span::styled(ELLIPSIS, DIM));
    Line::from(spans).style(line.style)
}

/// Emoji Kitchen の合成絵文字 (`kitchen:<a>_<b>`) は画像なので、元の2つを並べて示す。
fn reaction_label(emoji: &str) -> String {
    match emoji.strip_prefix("kitchen:") {
        Some(pair) => sanitize_display(&pair.replacen('_', "+", 1)).into_owned(),
        None => sanitize_display(emoji).into_owned(),
    }
}

/// 選択中のメッセージには左端に印を付け、背景色を変える。
fn gutter(line: Line<'static>, selected: bool) -> Line<'static> {
    let (marker, style) = if selected {
        (Span::styled("▌ ", MARKER), SELECTED)
    } else {
        (Span::raw("  "), Style::new())
    };
    let mut spans = vec![marker];
    spans.extend(line.spans);
    Line::from(spans).style(style)
}

fn separator(label: &str, width: usize) -> Line<'static> {
    let label = format!(" {label} ");
    // 表示幅で数える（バイト数で数えると、日本語や絵文字のラベルで区切りが短くなる）。
    let side = width.saturating_sub(UnicodeWidthStr::width(label.as_str())) / 2;
    Line::from(Span::styled(
        format!("{}{label}{}", "─".repeat(side), "─".repeat(side)),
        DIM,
    ))
}

/// 時刻は UTC の naive 値で届くので、端末のタイムゾーンに直す。
pub fn local(at: DateTime) -> Option<Zoned> {
    at.to_zoned(TimeZone::UTC)
        .ok()
        .map(|zoned| zoned.with_time_zone(TimeZone::system()))
}

/// 文字の表示幅で折り返す。日本語は単語の区切りがないため、文字単位で折る。
/// ZWJ でつないだ絵文字などを途中で分けないよう、書記素クラスタを1文字として数える。
pub fn wrap(line: Line<'static>, width: usize) -> Vec<Line<'static>> {
    let width = width.max(1);
    let mut lines = Vec::new();
    let mut current: Vec<Span<'static>> = Vec::new();
    let mut used = 0;
    for span in line.spans {
        let mut chunk = String::new();
        for grapheme in span.content.graphemes(true) {
            let w = grapheme.width();
            if used + w > width && used > 0 {
                if !chunk.is_empty() {
                    current.push(Span::styled(std::mem::take(&mut chunk), span.style));
                }
                lines.push(Line::from(std::mem::take(&mut current)).style(line.style));
                used = 0;
            }
            chunk.push_str(grapheme);
            used += w;
        }
        if !chunk.is_empty() {
            current.push(Span::styled(chunk, span.style));
        }
    }
    lines.push(Line::from(current).style(line.style));
    lines
}

/// `range` が高さ `height` の表示領域に入るよう、スクロール位置を調整する。
/// `range` が領域より長いときは、先頭から `inner` 行進めた位置を出す。`inner` は
/// 末尾が見える位置で止め、詰めた値も返す。
pub fn scroll_to(
    scroll: usize,
    range: Range<usize>,
    height: usize,
    inner: usize,
) -> (usize, usize) {
    if range.len() > height {
        let inner = inner.min(range.len() - height);
        return (range.start + inner, inner);
    }
    let scroll = if range.start < scroll {
        range.start
    } else if range.end > scroll + height {
        range.end - height
    } else {
        scroll
    };
    (scroll, 0)
}

/// 部品から作る文字の上限（本文の上限と同じ）。
const MAX_COMPONENT_TEXT: usize = 40_000;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::electric::{Batch, Change, ShapeId};

    #[test]
    fn keeps_grapheme_clusters_together() {
        let family = "👨\u{200d}👩\u{200d}👧\u{200d}👦";
        let line = Line::from(format!("aaaa{family}b"));
        let wrapped: Vec<String> = wrap(line, 6).iter().map(|l| l.to_string()).collect();
        assert_eq!(wrapped, [format!("aaaa{family}"), "b".to_string()]);

        let thumbs = "👍🏽";
        let line = Line::from(format!("aaaaa{thumbs}"));
        let wrapped: Vec<String> = wrap(line, 6).iter().map(|l| l.to_string()).collect();
        assert_eq!(wrapped, ["aaaaa".to_string(), thumbs.to_string()]);
    }

    #[test]
    fn truncated_embeds_stay_within_the_width() {
        let view = LinkView {
            body: Some(Line::from("あいうえおかきくけこ")),
            body_lines: 3,
            ..Default::default()
        };
        for width in 4..10 {
            let lines = embed_lines(&view, width);
            assert_eq!(lines.len(), 3, "{width}");
            assert!(lines.iter().all(|line| line.width() <= width), "{width}");
            assert!(lines[2].to_string().ends_with('…'), "{width}");
        }
    }

    #[test]
    fn wraps_by_display_width() {
        let line = Line::from(vec![Span::raw("ab"), Span::styled("あいう", DIM)]);
        let wrapped: Vec<String> = wrap(line, 4).iter().map(|l| l.to_string()).collect();
        assert_eq!(wrapped, ["abあ", "いう"]);
        assert_eq!(wrap(Line::from(""), 4).len(), 1);
    }

    #[test]
    fn scroll_keeps_range_visible() {
        assert_eq!(scroll_to(10, 2..4, 5, 0), (2, 0));
        assert_eq!(scroll_to(0, 6..8, 5, 0), (3, 0));
        assert_eq!(scroll_to(3, 4..6, 5, 0), (3, 0));
        assert_eq!(scroll_to(0, 6..20, 5, 0), (6, 0));
        // 長いメッセージの中は末尾が見える位置までしか進まない。
        assert_eq!(scroll_to(0, 6..20, 5, 4), (10, 4));
        assert_eq!(scroll_to(0, 6..20, 5, 99), (15, 9));
        // 収まるメッセージでは内側の位置を使わない。
        assert_eq!(scroll_to(3, 4..6, 5, 7), (3, 0));
    }

    #[test]
    fn builds_ranges_with_date_separators_and_reply_counts() {
        let mut store = Store::default();
        let row = |id: &str, at: &str| Change::Upsert {
            key: id.into(),
            row: json!({ "id": id, "user_id": "u1", "channel_id": "c1", "content": "line1\nline2",
                         "created_at": at })
            .as_object()
            .unwrap()
            .clone(),
        };
        store.apply(
            &ShapeId::Messages("c1".into()),
            Batch {
                changes: vec![
                    row("m1", "2026-11-01 00:00:00"),
                    row("m2", "2026-11-03 00:00:00"),
                ],
                ..Default::default()
            },
        );
        let messages = store.root_messages("c1");
        let counts = HashMap::from([("m2".to_string(), 3)]);
        let decryptions = Decryptions::default();
        let ctx = Context {
            store: &store,
            me_name: "alice",
            me_id: "u1",
            decryptions: &decryptions,
            encrypted: false,
            encrypted_since: None,
            selected: Some("m2"),
            reply_counts: Some(&counts),
            reactions: &HashMap::new(),
            links: None,
            forward: None,
        };
        let timeline = build(&messages, &ctx, 40);

        // 区切り + (ヘッダー + 本文2行) / 区切り + (ヘッダー + 本文2行 + 返信数)
        assert_eq!(timeline.range_of("m1"), Some(1..4));
        assert_eq!(timeline.range_of("m2"), Some(5..9));
        assert!(timeline.lines[8].to_string().contains("返信 3 件"));
        assert!(timeline.lines[5].to_string().starts_with("▌ "));
        assert!(timeline.lines[1].to_string().starts_with("  "));
    }

    #[test]
    fn displays_mcp_attribution_as_text_after_post_and_reply_bodies() {
        let name = "<b>記録ツール</b> & 🐈";
        let message = |id: &str, parent_id: Option<&str>, app_name: Option<&str>| -> Message {
            serde_json::from_value(json!({
                "id": id, "user_id": "u1", "channel_id": "c1", "parent_id": parent_id,
                "content": "本文", "created_at": "2026-11-01 00:00:00", "mcp_app_name": app_name,
            }))
            .unwrap()
        };
        let store = Store::default();
        let decryptions = Decryptions::default();
        let ctx = Context {
            store: &store,
            me_name: "alice",
            me_id: "u1",
            decryptions: &decryptions,
            encrypted: false,
            encrypted_since: None,
            selected: None,
            reply_counts: None,
            reactions: &HashMap::new(),
            links: None,
            forward: None,
        };
        for entry in [
            message("post", None, Some(name)),
            message("reply", Some("post"), Some(name)),
            message("fallback", None, Some("MCP")),
            message("ordinary", None, None),
        ] {
            let timeline = build(&[&entry], &ctx, 80);
            let lines: Vec<String> = timeline.lines.iter().map(ToString::to_string).collect();
            let expected = entry
                .mcp_app_name
                .as_ref()
                .map(|app| format!("{app}から投稿されました"))
                .unwrap_or_else(|| "本文".into());
            assert_eq!(lines.last().unwrap().trim(), expected);
        }
    }

    #[test]
    fn lists_plain_attachments_from_the_message_row_without_opening_them() {
        let message: Message = serde_json::from_value(json!({
            "id": "m1", "user_id": "u1", "channel_id": "c1", "content": "資料です",
            "created_at": "2026-11-01 00:00:00",
            "display_attachments": [
                { "id": "a1", "message_id": "m1", "uploader_id": "u1", "channel_id": "c1",
                  "file_name": "report\u{202e}fdp.exe", "file_size": 1536, "content_type": "application/pdf",
                  "storage_key": "k", "is_sensitive": true, "created_at": "2026-11-01 00:00:00" },
                { "id": "a2", "message_id": "m1", "uploader_id": "u1", "channel_id": "c1",
                  "file_name": "会議\t資料\n1.txt", "file_size": 12, "content_type": "text/plain",
                  "storage_key": "k", "created_at": "2026-11-01 00:00:00" }
            ],
        }))
        .unwrap();
        let store = Store::default();
        let decryptions = Decryptions::default();
        let ctx = Context {
            store: &store,
            me_name: "alice",
            me_id: "u1",
            decryptions: &decryptions,
            encrypted: false,
            encrypted_since: None,
            selected: None,
            reply_counts: None,
            reactions: &HashMap::new(),
            links: None,
            forward: None,
        };
        let timeline = build(&[&message], &ctx, 80);
        let lines: Vec<String> = timeline.lines.iter().map(ToString::to_string).collect();
        assert!(lines.iter().any(|line| line.contains("資料です")));
        assert!(
            lines.iter().any(|line| line.trim()
                == "📎 report_fdp.exe（センシティブ、1.5 KiB。TUI では開けません）")
        );
        assert!(
            lines
                .iter()
                .any(|line| line.trim() == "📎 会議_資料_1.txt（12 B。TUI では開けません）")
        );
        assert!(!lines.iter().any(|line| line.contains('\u{202e}')));
    }

    #[test]
    fn interactive_components_point_to_the_web_version() {
        let mut store = Store::default();
        let doc = json!({"flags":32768,"components":[{"type":1,"components":[
            {"type":2,"style":1,"label":"","custom_id":"go"}]}]})
        .to_string();
        store.apply(
            &ShapeId::Messages("c1".into()),
            Batch {
                changes: vec![Change::Upsert {
                    key: "m1".into(),
                    row: json!({ "id": "m1", "user_id": "u1", "channel_id": "c1", "content": "",
                                 "components": doc, "created_at": "2026-11-01 00:00:00" })
                    .as_object()
                    .unwrap()
                    .clone(),
                }],
                ..Default::default()
            },
        );
        let messages = store.root_messages("c1");
        let decryptions = Decryptions::default();
        let ctx = Context {
            store: &store,
            me_name: "alice",
            me_id: "u1",
            decryptions: &decryptions,
            encrypted: false,
            encrypted_since: None,
            selected: None,
            reply_counts: None,
            reactions: &HashMap::new(),
            links: None,
            forward: None,
        };
        let timeline = build(&messages, &ctx, 60);
        // ボタンだけの部品は文字にならないので、Web 版で操作できることを示す
        assert!(
            timeline
                .lines
                .iter()
                .any(|l| l.to_string().contains("操作は Web 版で行えます"))
        );
    }

    #[test]
    fn deleted_rows_before_encryption_do_not_start_the_encrypted_part() {
        // 平文 A、削除した切り替え前の平文 B、平文 C、epoch だけの行 D（削除した暗号化メッセージ）、
        // 平文 E（D より後ろなので警告する）。B を境目にすると C に警告が付いてしまう。
        let row = |id: &str, at: &str, extra: serde_json::Value| -> Message {
            let mut value = json!({ "id": id, "user_id": "u1", "channel_id": "c1",
                                    "content": format!("本文 {id}"), "created_at": at });
            value
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value(value).unwrap()
        };
        let rows = [
            row("a", "2026-11-01 00:00:00", json!({})),
            row(
                "b",
                "2026-11-01 00:01:00",
                json!({ "deleted_at": "2026-11-02 00:00:00" }),
            ),
            row("c", "2026-11-01 00:02:00", json!({})),
            row(
                "d",
                "2026-11-01 00:03:00",
                json!({ "epoch": 1, "deleted_at": "2026-11-02 00:00:00" }),
            ),
            row("e", "2026-11-01 00:04:00", json!({})),
        ];
        let messages: Vec<&Message> = rows.iter().collect();
        let store = Store::default();
        let decryptions = Decryptions::default();
        let ctx = Context {
            store: &store,
            me_name: "alice",
            me_id: "u1",
            decryptions: &decryptions,
            encrypted: true,
            encrypted_since: None,
            selected: None,
            reply_counts: None,
            reactions: &HashMap::new(),
            links: None,
            forward: None,
        };
        let text: Vec<String> = build(&messages, &ctx, 80)
            .lines
            .iter()
            .map(|line| line.to_string())
            .collect();
        let line_of = |needle: &str| text.iter().position(|line| line.contains(needle));
        let divider = line_of("ここから暗号化されています").expect("区切りがある");
        assert_eq!(
            text.iter()
                .filter(|line| line.contains("ここから暗号化されています"))
                .count(),
            1,
            "{text:#?}"
        );
        assert!(divider > line_of("本文 c").unwrap(), "{text:#?}");
        assert_eq!(
            text.iter()
                .filter(|line| line.contains("[暗号化されていません]"))
                .count(),
            1,
            "{text:#?}"
        );
        let warned = line_of("[暗号化されていません]").unwrap();
        assert_eq!(
            text[warned + 1].trim_start_matches(['▌', ' ']),
            "本文 e",
            "{text:#?}"
        );
    }

    #[test]
    fn plaintext_after_the_channel_became_encrypted_is_warned_in_threads() {
        // スレッドは親と返信だけを描くので、チャンネルのうち最初の暗号化したメッセージの日時で決める。
        let row = |id: &str, at: &str| -> Message {
            serde_json::from_value(json!({ "id": id, "user_id": "u1", "channel_id": "c1",
                                           "content": format!("本文 {id}"), "created_at": at }))
            .unwrap()
        };
        let rows = [
            row("root", "2026-11-01 00:00:00"),
            row("old", "2026-11-01 00:01:00"),
            row("new", "2026-11-01 00:03:00"),
        ];
        let messages: Vec<&Message> = rows.iter().collect();
        let store = Store::default();
        let decryptions = Decryptions::default();
        let render = |since: &str| -> Vec<String> {
            let ctx = Context {
                store: &store,
                me_name: "alice",
                me_id: "u1",
                decryptions: &decryptions,
                encrypted: true,
                encrypted_since: Some(since.parse().unwrap()),
                selected: None,
                reply_counts: None,
                reactions: &HashMap::new(),
                links: None,
                forward: None,
            };
            build(&messages, &ctx, 80)
                .lines
                .iter()
                .map(|line| line.to_string())
                .collect()
        };
        let warned = |text: &[String]| -> Vec<String> {
            text.iter()
                .enumerate()
                .filter(|(_, line)| line.contains("[暗号化されていません]"))
                .map(|(index, _)| text[index + 1].trim_start_matches(['▌', ' ']).to_owned())
                .collect()
        };
        // 返信の途中で暗号化に切り替わった：後の返信だけに警告を付ける。
        assert_eq!(warned(&render("2026-11-01T00:02:00")), ["本文 new"]);
        // 親より前に切り替わっていた：親にも警告を付ける。
        assert_eq!(
            warned(&render("2026-10-31T00:00:00")),
            ["本文 root", "本文 old", "本文 new"]
        );
    }

    #[test]
    fn separators_are_sized_by_display_width() {
        let width = |label: &str| UnicodeWidthStr::width(separator(label, 80).to_string().as_str());
        assert_eq!(width("2026-11-01"), 80);
        // 日本語と絵文字のラベルも、日付の区切りと同じ幅になる（奇数の余りで 1 桁短くなるのは同じ）。
        assert!((79..=80).contains(&width("🔒 ここから暗号化されています")));
    }
}
