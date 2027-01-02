//! 画面の描画。左にチャンネル一覧、中央にタイムライン、右にスレッド (開いたときだけ)、
//! 下に入力欄と状態表示を置く。

use std::{collections::HashMap, time::Instant};

use ratatui::{
    Frame,
    layout::{Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap},
};

use super::compose_format::Format;
use super::{
    app::{
        App, Focus, Mode, SELF_DM_LABEL, SidebarItem, Target,
        commands::{CommandMenu, CommandPostConfirm, Listing, MENU_ROWS, ShortcutPicker},
        presence::{Presence, clock_label},
        status::{
            Field, OutsideState, STATUS_MAX_CHARS, Scroll, ZoneRead, expiry_label, now_utc,
            short_emoji,
        },
        zone,
    },
    e2ee_chat::{self, ChannelEncryption, CreateForm, CreateKind},
    encryption::Screen,
    global_search,
    links::DrawCache,
    timeline::{self, Context, Timeline},
};
use crate::api::SearchKind;
use crate::e2ee::reauth;
use crate::e2ee::setup::{E2eeStatus, LockReason};
use crate::electric::ShapeId;
use zoo2_client_core::text::sanitize_display;
use zoo2_client_core::{electric::LinkedKey, links::LinkTarget};

const ACCENT: Color = Color::Cyan;
const DIM: Style = Style::new().fg(Color::DarkGray);
/// 全文検索の結果で、検索語に当たった部分。
const HIGHLIGHT: Style = Style::new().fg(Color::Black).bg(Color::Yellow);

pub fn draw(frame: &mut Frame, app: &mut App) {
    // 画面の近くに出ているリンク先は、描くたびに集め直す。
    app.visible_bodies.clear();
    app.links.visible.clear();
    app.forwards.visible.clear();
    app.parsed_links.next_frame();
    // 書式バーは、狭い端末では折り返して、全項目が見えるだけの行数を取る。
    let bar_lines = if app.mode == Mode::Insert && app.format_bar {
        bar_lines_for(
            app,
            usize::from(frame.area().width.saturating_sub(2)),
            frame.area().height,
        )
    } else {
        Vec::new()
    };
    let composer_height =
        (app.composer.lines().len() as u16).clamp(1, 6) + 2 + bar_lines.len() as u16;
    // 長い表示（増えた配布先、配れない相手）は、タイムラインと同じ折り返し（表示幅で切る）で自分で
    // 折り返し、その行数を高さにする（画面の半分まで）。`Paragraph` の語ごとの折り返しでは、行数が
    // 表示幅から計算した数より増えて、末尾が切れることがあるため。収まらなければ人数だけを出し、
    // 全員は `V` の詳細の画面で確かめる。
    // 入れられる行数は、画面の半分と、タイムライン（5 行）、入力欄、状態表示を残した残りの少ない方。
    let room = frame
        .area()
        .height
        .saturating_sub(5 + composer_height + 1)
        .min(frame.area().height / 2);
    let notice = encryption_notice(app, usize::from(frame.area().width), usize::from(room));
    let notice_height = notice.len() as u16;
    // 状態欄の通知（数秒で消える）は、タイムラインを 3 行まで縮めて、入るだけ折り返して出す。
    let main_min = if !bar_lines.is_empty() {
        1
    } else if app.notice.is_some() {
        3
    } else {
        5
    };
    let status_room = frame
        .area()
        .height
        .saturating_sub(main_min + notice_height + composer_height)
        .max(1);
    let status_lines = status_notice(
        app,
        usize::from(frame.area().width),
        usize::from(status_room),
    );
    let status_height = status_lines.as_ref().map_or(1, |lines| lines.len() as u16);
    let [main, notice_area, composer, status] = Layout::vertical([
        // 書式バーを開いているときは、全キーを見せるため、タイムラインを最小限（1 行）まで縮める。
        Constraint::Min(main_min),
        Constraint::Length(notice_height),
        Constraint::Length(composer_height),
        Constraint::Length(status_height),
    ])
    .areas(frame.area());
    if !notice.is_empty() {
        frame.render_widget(Paragraph::new(notice), notice_area);
    }

    let sidebar_width = (main.width / 4).clamp(18, 32);
    let [sidebar, rest] =
        Layout::horizontal([Constraint::Length(sidebar_width), Constraint::Min(20)]).areas(main);
    draw_sidebar(frame, app, sidebar);
    if app.thread.is_some() {
        let [messages, thread] =
            Layout::horizontal([Constraint::Percentage(55), Constraint::Percentage(45)])
                .areas(rest);
        draw_messages(frame, app, messages);
        draw_thread(frame, app, thread);
    } else {
        draw_messages(frame, app, rest);
    }
    draw_composer(frame, app, composer);
    match status_lines {
        Some(lines) => frame.render_widget(Paragraph::new(lines), status),
        None => draw_status(frame, app, status),
    }
    if app.mode == Mode::Insert
        && let Some(menu) = app
            .command_menu
            .as_ref()
            .filter(|menu| !menu.dismissed && app.current.as_ref() == Some(&menu.channel_id))
    {
        let complete = draw_command_menu(frame, menu, composer);
        // 暗号化チャンネルで書き始めたコマンドは、本文として暗号化して送る案内を最後まで見せたら、
        // 1 回の Enter で送る。平文のときに書き始めたコマンドは、案内を見せても最初の送信を止める。
        // 平文のときに書き始めた下書きは、補完を閉じて開き直しても、ここでは確認済みにしない。
        if complete
            && menu.listing == Listing::Unavailable(super::app::commands::ENCRYPTED_COMMANDS)
            && !menu.began_plain
            && app.encrypted_command.typed.as_deref() == Some(menu.channel_id.as_str())
        {
            app.encrypted_command.confirmed = super::app::commands::EncryptedCommandWarning::new(
                &menu.channel_id,
                &app.composer.lines().join("\n"),
            );
        }
    }

    match &app.mode {
        Mode::Omikuji => draw_omikuji(frame, app),
        Mode::Help { scroll } => {
            let scroll = *scroll;
            let show_omikuji = app.omikuji_year.is_some();
            app.mode = Mode::Help {
                scroll: draw_help(frame, scroll, show_omikuji),
            }
        }
        Mode::Inbox { index } => draw_inbox(frame, app, *index),
        Mode::Keywords => draw_keywords(frame, app),
        Mode::StatusEditor => draw_status_editor(frame, app),
        Mode::UserDetail { user_id } => {
            let user_id = user_id.clone();
            draw_user_detail(frame, app, &user_id);
        }
        Mode::OwnMenu => draw_own_menu(frame, app),
        Mode::ConfirmDelete { .. } => draw_popup(
            frame,
            "削除の確認",
            vec![
                Line::from("このメッセージを削除しますか?"),
                Line::from(""),
                Line::from("y: 削除 / その他: やめる"),
            ],
        ),
        Mode::Encryption => draw_encryption(frame, app),
        Mode::Devices => super::devices_view::draw(frame, app),
        Mode::Create(form) => draw_create(frame, form),
        Mode::ConfirmEncryptDm(_) => {
            if let Mode::ConfirmEncryptDm(confirm) = &mut app.mode {
                draw_confirm_encrypt_dm(frame, confirm);
            }
        }
        Mode::Recipients { scroll } => {
            let scroll = *scroll;
            draw_recipients(frame, app, scroll);
        }
        Mode::GlobalSearch => draw_global_search(frame, app),
        Mode::Forward(form) => draw_forward(frame, app, form),
        Mode::ConfirmCommandPost(_) => {
            if let Mode::ConfirmCommandPost(confirm) = &mut app.mode {
                draw_command_post(frame, confirm);
            }
        }
        Mode::Shortcuts(_) => {
            if let Mode::Shortcuts(picker) = &mut app.mode {
                draw_shortcuts(frame, picker);
            }
        }
        Mode::Links { targets, index } => {
            // 一覧に出した行き先は取得する（本文ごとの取得の上限を超えたリンクも分かるように）。
            let shown = draw_links(frame, app, targets, *index);
            app.links.visible.extend(shown);
        }
        _ => {}
    }
    // 他のユーザーの検証は、どの画面にいても前面に出す。
    if app.devices.has_open_verification() {
        super::devices_view::draw_verification(frame, app);
    }
    scrub_buffer(frame.buffer_mut());
}

/// 描画したセルから制御文字を取り除く。
///
/// ratatui の `Paragraph` などは、ESC や BEL をセルにそのまま残し、バックエンドはセルの
/// 中身をそのまま端末へ出力する。サーバーから届いた文字列（本文、表示名、チャンネル名、
/// 説明など）が、端末の制御シーケンスとして解釈されないよう、出力の直前に置き換える。
pub(super) fn scrub_buffer(buffer: &mut ratatui::buffer::Buffer) {
    let area = buffer.area;
    for y in area.top()..area.bottom() {
        for x in area.left()..area.right() {
            let cell = &mut buffer[(x, y)];
            if cell.symbol().chars().any(char::is_control) {
                // セルの占有幅を変えないよう、1 文字（幅 1）に置き換える。幅が変わると、
                // `Buffer::diff` が後続のセルを読み飛ばして、表示が崩れる。
                cell.set_symbol(if cell.symbol() == "\t" {
                    " "
                } else {
                    "\u{FFFD}"
                });
            }
        }
    }
}

/// 暗号化チャンネルの送信画面の表示（docs/e2ee.md の「鍵の配布先の判定」。React の
/// `EncryptionRecipientsNotice` と同じ）。入力欄の上に、前回から増えた配布先と、鍵を配れない相手と理由を、
/// あるときだけ出す。配布先の数は、毎回同じで読み流されるので出さない（`V` の詳細の画面で確かめられる）。
/// 格下げを見つけたら、送らないことを出す。解錠していなければ解錠を案内する。平文のチャンネルでは何も出さない。
fn encryption_notice(app: &App, width: usize, max_lines: usize) -> Vec<Line<'static>> {
    let wrap = |lines: Vec<Line<'static>>| -> Vec<Line<'static>> {
        lines
            .into_iter()
            .flat_map(|line| timeline::wrap(line, width))
            .collect()
    };
    let Some(channel_id) = app.current.as_deref() else {
        return Vec::new();
    };
    match app.channel_encryption(channel_id) {
        ChannelEncryption::Plain => return Vec::new(),
        ChannelEncryption::Downgraded => {
            return wrap(vec![Line::styled(
                format!(" ⚠ {}", e2ee_chat::DOWNGRADED),
                Style::new().fg(Color::Red),
            )]);
        }
        ChannelEncryption::Encrypted => {}
    }
    let Some(summary) = app.recipients.get(channel_id) else {
        // 配布先をまだ判定していない。解錠していなければ、送る前に解錠を案内する。
        if matches!(app.encryption.status, Some(E2eeStatus::Unlocked)) {
            return Vec::new();
        }
        return wrap(vec![Line::styled(
            " 🔒 暗号化チャンネルに送るには、この端末で暗号化を解錠してください (E)",
            DIM,
        )]);
    };
    if summary.added_user_ids.is_empty() && summary.undeliverable.is_empty() {
        return Vec::new();
    }
    let name = |id: &str| app.store.display_name(id);
    let added_style = Style::new().add_modifier(Modifier::BOLD);
    let warn = Style::new().fg(Color::Yellow);
    // 全部を出す形。全員は `V` の詳細の画面でも確かめられる。
    let mut full = vec![Line::styled(" 🔒 V: 配布先の詳細", DIM)];
    if !summary.added_user_ids.is_empty() {
        let names: Vec<String> = summary.added_user_ids.iter().map(|id| name(id)).collect();
        full.push(Line::styled(
            format!(" 前回の送信から増えた配布先：{}", names.join(", ")),
            added_style,
        ));
    }
    if !summary.undeliverable.is_empty() {
        let reasons: Vec<String> = summary
            .undeliverable
            .iter()
            .map(|(id, reason)| reason.describe(&name(id)))
            .collect();
        full.push(Line::styled(
            format!(
                " 次の人は新しいメッセージを読めません：{}",
                reasons.join("、")
            ),
            warn,
        ));
    }
    let full = wrap(full);
    if full.len() <= max_lines {
        return full;
    }
    // 収まらなければ人数だけを出し、全員は `V` の詳細の画面で確かめてもらう（増えた人と配れない人を、
    // 末尾が切れて見落とさないように、どちらも必ず 1 行は出す）。
    let mut compact = Vec::new();
    if !summary.added_user_ids.is_empty() {
        compact.push(Line::styled(
            format!(
                " 前回の送信から増えた配布先：{} 人（V で一覧）",
                summary.added_user_ids.len()
            ),
            added_style,
        ));
    }
    if !summary.undeliverable.is_empty() {
        compact.push(Line::styled(
            format!(
                " 次の人は新しいメッセージを読めません：{} 人（V で一覧）",
                summary.undeliverable.len()
            ),
            warn,
        ));
    }
    let compact = wrap(compact);
    if compact.len() <= max_lines {
        return compact;
    }
    // それでも収まらない小さな端末では、両方の人数と詳細の案内を短い 1 行にまとめる（配れない人を先に
    // 出す。幅 40 でも折り返さない長さにする）。
    let mut counts = Vec::new();
    if !summary.undeliverable.is_empty() {
        counts.push(format!("読めない人 {}", summary.undeliverable.len()));
    }
    if !summary.added_user_ids.is_empty() {
        counts.push(format!("増えた人 {}", summary.added_user_ids.len()));
    }
    counts.push("V で詳細".to_owned());
    let style = if summary.undeliverable.is_empty() {
        added_style
    } else {
        warn
    };
    let mut minimal = wrap(vec![Line::styled(
        format!(" 🔒 {}", counts.join("・")),
        style,
    )]);
    minimal.truncate(max_lines.max(1));
    minimal
}

/// 配布先の詳細（`V`）。増えた配布先と、鍵を配れない相手と理由を、1 人 1 行で全員出す。
pub(super) fn recipient_details(app: &App) -> Option<Vec<Line<'static>>> {
    let channel_id = app.current.as_deref()?;
    let summary = app.recipients.get(channel_id)?;
    let name = |id: &str| app.store.display_name(id);
    let mut lines = vec![Line::from(format!(
        "{} 人の {} 台の端末あてに暗号化しています。",
        summary.user_count, summary.device_count
    ))];
    lines.push(Line::from(""));
    lines.push(Line::styled(
        format!(
            "前回の送信から増えた配布先（{} 人）",
            summary.added_user_ids.len()
        ),
        Style::new().add_modifier(Modifier::BOLD),
    ));
    for id in &summary.added_user_ids {
        lines.push(Line::from(format!("  {}", name(id))));
    }
    lines.push(Line::from(""));
    lines.push(Line::styled(
        format!(
            "次の人は新しいメッセージを読めません（{} 人）",
            summary.undeliverable.len()
        ),
        Style::new().fg(Color::Yellow),
    ));
    for (id, reason) in &summary.undeliverable {
        lines.push(Line::from(format!("  {}", reason.describe(&name(id)))));
    }
    Some(lines)
}

/// 配布先の詳細の画面。`scroll` 行目から、画面に入るだけ出す。
fn draw_recipients(frame: &mut Frame, app: &App, scroll: usize) {
    let Some(lines) = recipient_details(app) else {
        return;
    };
    let height = usize::from(frame.area().height.saturating_sub(4)).max(1);
    let total = lines.len();
    let scroll = scroll.min(total.saturating_sub(1));
    let mut visible: Vec<Line<'static>> = lines.into_iter().skip(scroll).take(height).collect();
    visible.push(Line::styled(
        format!(
            "j/k: スクロール ({}-{} / {}) / Esc: 閉じる",
            scroll + 1,
            (scroll + height).min(total),
            total
        ),
        DIM,
    ));
    draw_popup_sized(frame, "配布先の詳細", visible, 72);
}

/// 全文検索の画面（docs/search.md）。結果は 2 行ずつ（行き先・投稿者・日付と、抜粋）。
fn draw_global_search(frame: &mut Frame, app: &App) {
    const WIDTH: u16 = 84;
    let search = &app.global_search;
    let accent = Style::new().fg(ACCENT);
    let inner = usize::from(WIDTH.min(frame.area().width).saturating_sub(2));
    let kind = |value: SearchKind, label: &'static str| {
        if search.kind == value {
            Span::styled(format!("[{label}]"), accent.add_modifier(Modifier::BOLD))
        } else {
            Span::styled(format!(" {label} "), DIM)
        }
    };
    let mut lines = vec![
        Line::from(vec![
            Span::styled("検索: ", accent),
            // 検索語は残したまま、入力欄は 1 行にする。長ければ末尾（入力位置）が見えるよう先頭を省く。
            Span::raw(tail_width(&search.query, inner.saturating_sub(7))),
            Span::styled("▏", accent),
        ]),
        Line::from(vec![
            kind(SearchKind::All, "すべて"),
            Span::raw(" "),
            kind(SearchKind::Messages, "メッセージ"),
            Span::raw(" "),
            kind(SearchKind::Files, "ファイル"),
            Span::styled(
                "   絞り込み: from:@名前 in:#チャンネル after:/before:YYYY-MM-DD with:me -is:bot",
                DIM,
            ),
        ]),
        Line::from(""),
    ];
    let status = if search.loading {
        Line::styled("検索中…", DIM)
    } else if let Some(error) = &search.error {
        Line::styled(
            format!("検索できませんでした: {error}  Enter で再試行します。"),
            Style::new().fg(Color::Red),
        )
    } else if search.searched.is_none() {
        Line::styled(
            "語を入れて Enter。空白で区切ると、すべての語を含むものを探します。",
            DIM,
        )
    } else {
        match (
            &search.next_cursor,
            &search.searched_until,
            search.items.is_empty(),
        ) {
            (Some(_), Some(month), true) => Line::styled(
                format!("{month} までに見つかりませんでした。↓ でさらに古い期間を検索します。"),
                DIM,
            ),
            (Some(_), Some(month), false) => Line::styled(
                format!(
                    "{month} まで検索しました。末尾で ↓ を押すと、さらに古い結果を検索します。"
                ),
                DIM,
            ),
            // 最後まで見終わったときも、どこまで見たかは出す。
            (None, Some(month), true) => Line::styled(
                format!("{month} まで検索しました。見つかりませんでした。"),
                DIM,
            ),
            (None, Some(month), false) => Line::styled(
                format!("{} 件（{month} まで検索しました）", search.items.len()),
                DIM,
            ),
            (_, _, true) => Line::styled("見つかりませんでした。", DIM),
            _ => Line::styled(format!("{} 件", search.items.len()), DIM),
        }
    };
    let footer = vec![
        Line::from(""),
        status,
        Line::styled("暗号化されたチャンネルは検索の対象外です。", DIM),
        Line::styled("Enter: 検索 / 開く  ↑↓: 選ぶ  Tab: 種類  Esc: 閉じる", DIM),
    ];
    // 結果は 1 件 2 行（見出しと抜粋はどちらも 1 行に切り詰める）。見出しと末尾の案内が折り返した後の
    // 行数と枠の 2 行を先に取り、残りの高さに入る件数だけ、選択が見える範囲を出す。
    let width = WIDTH.min(frame.area().width);
    let fixed = popup_rows(&lines, width) + popup_rows(&footer, width) + 2;
    let room = (usize::from(frame.area().height).saturating_sub(fixed) / 2).max(1);
    let first = search.selected.saturating_sub(room.saturating_sub(1));
    let terms = global_search::highlight_terms(search);
    let now = jiff::Zoned::now();
    for (index, item) in search.items.iter().enumerate().skip(first).take(room) {
        let selected = index == search.selected;
        let place = match app.store.channel(&item.channel_id) {
            Some(channel) if channel.is_dm => app.store.channel_label(channel, &app.me.id),
            _ => format!("#{}", item.channel_name),
        };
        let marker = Span::styled(if selected { "▶ " } else { "  " }, accent);
        let time = global_search::result_time(&item.created_at, &now);
        let metadata = search_result_metadata(
            &time,
            item.parent_id.is_some(),
            inner,
            marker.width(),
            &place,
        );
        let mut head = vec![
            marker,
            Span::styled(place, if selected { accent } else { Style::new() }),
        ];
        if let Some(author) = &item.author {
            head.push(Span::styled(format!("  {author}"), DIM));
        }
        let reserved = metadata.as_ref().map_or(0, Span::width);
        head = truncate_spans(head, inner.saturating_sub(reserved));
        head.extend(metadata);
        lines.push(Line::from(head));
        let text = item.file_name.as_deref().unwrap_or(&item.snippet);
        let text: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
        // 検索語に当たった部分を強調する（Web の `<mark>` と同じ）。
        let base = if selected {
            Style::new().add_modifier(Modifier::BOLD)
        } else {
            Style::new()
        };
        // 一致箇所が後ろにあっても見えるよう、その前を省いてから末尾を切り詰める。
        let body = global_search::focus_first_hit(
            global_search::highlight_segments(&text, &terms),
            inner.saturating_sub(4),
        )
        .into_iter()
        .map(|(piece, hit)| Span::styled(piece, if hit { base.patch(HIGHLIGHT) } else { base }))
        .collect();
        let mut row = vec![Span::raw("    ")];
        row.extend(truncate_spans(body, inner.saturating_sub(4)));
        lines.push(Line::from(row));
    }
    lines.extend(footer);
    draw_popup_sized(frame, "全文検索", lines, WIDTH);
}

/// 選択マークと行き先の先頭を残し、残り幅に収まる日時・返信ラベルを選ぶ。
fn search_result_metadata(
    time: &str,
    reply: bool,
    width: usize,
    marker_width: usize,
    place: &str,
) -> Option<Span<'static>> {
    use unicode_segmentation::UnicodeSegmentation;
    use unicode_width::UnicodeWidthStr;
    let (prefix_width, name) = place.strip_prefix('#').map_or((0, place), |name| (1, name));
    let first = name.graphemes(true).next().unwrap_or("");
    let place_width = place.width();
    let destination_width = marker_width + place_width;
    let minimum_place = place_width.min(prefix_width + first.width() + "…".width());
    let available = width.saturating_sub(marker_width + minimum_place);
    let date = time.split_once(' ').map(|(date, _)| date);
    let labels: &[&str] = if reply {
        &[" スレッドの返信", " 返信"]
    } else {
        &[""]
    };
    for stamp in std::iter::once(time).chain(date) {
        for &label in labels {
            let budget = if label == " スレッドの返信" {
                width.saturating_sub(destination_width)
            } else {
                available
            };
            if stamp.width() + label.width() < budget {
                return Some(Span::styled(format!(" {stamp}{label}"), DIM));
            }
        }
    }
    let compact = date.unwrap_or(time);
    if reply && !compact.is_empty() && compact.width() < available {
        return Some(Span::styled(format!(" {compact}"), DIM));
    }
    if reply && " 返信".width() <= available {
        return Some(Span::styled(" 返信", DIM));
    }
    None
}

/// 表示幅で切り詰める（全角は 2）。切ったら末尾を `…` にする。
/// 幅 `width` に収まるよう末尾を残し、先頭を省いたら `…` を付ける（全角は 2）。
fn tail_width(text: &str, width: usize) -> String {
    use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};
    if text.width() <= width {
        return text.to_string();
    }
    let mut kept = Vec::new();
    let mut used = 1; // `…`
    for ch in text.chars().rev() {
        let w = ch.width().unwrap_or(0);
        if used + w > width {
            break;
        }
        used += w;
        kept.push(ch);
    }
    std::iter::once('…').chain(kept.into_iter().rev()).collect()
}

/// 幅 `width` に収まるよう、はみ出す span を `…` で切り、その後ろを捨てる。
fn truncate_spans(spans: Vec<Span<'_>>, width: usize) -> Vec<Span<'_>> {
    use unicode_width::UnicodeWidthStr;
    let mut out = Vec::new();
    let mut used = 0;
    for span in spans {
        if used >= width {
            break;
        }
        let w = span.content.width();
        if used + w <= width {
            used += w;
            out.push(span);
            continue;
        }
        out.push(Span::styled(
            truncate_width(&span.content, width - used),
            span.style,
        ));
        break;
    }
    out
}

fn truncate_width(text: &str, width: usize) -> String {
    use unicode_segmentation::UnicodeSegmentation;
    use unicode_width::UnicodeWidthStr;
    let mut out = String::new();
    let mut used = 0;
    for cluster in text.graphemes(true) {
        let w = cluster.width();
        if used + w > width.saturating_sub(1) {
            out.push('…');
            break;
        }
        used += w;
        out.push_str(cluster);
    }
    out
}

/// チャンネルか DM の作成の入力欄（#361）。
fn draw_create(frame: &mut Frame, form: &CreateForm) {
    let accent = Style::new().fg(ACCENT);
    let (title, label) = match form.kind {
        CreateKind::Channel => ("新しいチャンネル", "名前: "),
        CreateKind::Dm => ("新しい DM", "相手 (@ユーザー名を空白区切り): "),
    };
    let mut lines = vec![Line::from(vec![
        Span::styled(label, accent),
        Span::raw(form.input.clone()),
        Span::styled("▏", accent),
    ])];
    lines.push(Line::from(""));
    match form.kind {
        CreateKind::Channel => lines.push(Line::from(vec![
            Span::styled("公開範囲: ", accent),
            Span::raw(form.visibility.label()),
        ])),
        CreateKind::Dm => lines.push(Line::from(vec![
            Span::styled("暗号化: ", accent),
            Span::raw(if form.encrypted() {
                "エンドツーエンドで暗号化する"
            } else {
                "しない"
            }),
        ])),
    }
    if form.encrypted() {
        let help = match form.kind {
            CreateKind::Channel => {
                "メッセージはメンバーの検証済みの端末だけが読めます。暗号化はあとから解除できません。"
            }
            CreateKind::Dm => {
                "メッセージは参加者の検証済みの端末だけが読めます。1 対 1 の DM の場合、既存の DM があればその DM が暗号化に切り替わり、あとから解除できません。"
            }
        };
        lines.push(Line::styled(help, DIM));
    }
    lines.push(Line::from(""));
    lines.push(Line::styled(
        "Tab: 切り替え / Enter: 作る / Esc: やめる",
        DIM,
    ));
    draw_popup(frame, title, lines);
}

fn pane(title: Line<'static>, focused: bool) -> Block<'static> {
    let style = if focused {
        Style::new().fg(ACCENT)
    } else {
        DIM
    };
    Block::new()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(style)
        .title(title)
}

fn draw_sidebar(frame: &mut Frame, app: &mut App, area: Rect) {
    let matches = match &app.mode {
        Mode::Search(query) => Some(app.search_matches(query)),
        _ => None,
    };
    let sidebar_items = app.sidebar_items();
    let now_utc = now_utc();
    let (rows, items): (Vec<usize>, Vec<ListItem>) = sidebar_items
        .iter()
        .enumerate()
        .filter_map(|(index, item)| {
            (|| -> Option<ListItem> {
                if let SidebarItem::Thread { id, channel_id, .. } = item {
                    let thread = app.threads().find(|thread| thread.id == *id);
                    let archived = app.thread_is_archived(channel_id, id);
                    let content = app.thread_content(channel_id, id)?;
                    let name = content.split_whitespace().collect::<Vec<_>>().join(" ");
                    let name = if name.is_empty() {
                        "無題のスレッド"
                    } else {
                        &name
                    };
                    let selected = app
                        .thread
                        .as_ref()
                        .is_some_and(|thread| thread.root_id == *id);
                    let style = if selected {
                        Style::new().fg(ACCENT)
                    } else if archived {
                        DIM
                    } else {
                        Style::new()
                    };
                    let style = if matches
                        .as_ref()
                        .is_some_and(|matches| !matches.contains(&index))
                    {
                        style.add_modifier(Modifier::DIM)
                    } else {
                        style
                    };
                    let marker = if archived { "▣" } else { "↳" };
                    return Some(ListItem::new(Line::styled(
                        format!(
                            "    {marker} {name} ({})",
                            thread.map(|thread| thread.reply_count).unwrap_or_else(|| {
                                app.store
                                    .reply_counts(channel_id)
                                    .get(id)
                                    .copied()
                                    .unwrap_or(0) as u64
                            })
                        ),
                        style,
                    )));
                }
                if let SidebarItem::MoreThreads { archived } = item {
                    return Some(ListItem::new(
                        if app.thread_failed_append[usize::from(*archived)].is_some() {
                            if *archived {
                                "  履歴の取得を再試行"
                            } else {
                                "  スレッドの取得を再試行"
                            }
                        } else if *archived {
                            "  履歴をさらに表示"
                        } else {
                            "  スレッドをさらに表示"
                        },
                    ));
                }
                if matches!(item, SidebarItem::SelfDm) {
                    let style = if matches
                        .as_ref()
                        .is_some_and(|matches| !matches.contains(&index))
                    {
                        DIM.add_modifier(Modifier::DIM)
                    } else {
                        DIM
                    };
                    return Some(ListItem::new(Line::from(vec![
                        Span::raw("  "),
                        Span::styled(SELF_DM_LABEL, style),
                    ])));
                }
                let (id, pinned) = match item {
                    SidebarItem::Channel(id) => (id, false),
                    SidebarItem::Pinned(id) => (id, true),
                    _ => return None,
                };
                let channel = app.store.channel(id)?;
                let member = app.store.is_member(&channel.id, &app.me.id);
                let open = app.current.as_deref() == Some(channel.id.as_str());
                let mut style = if member { Style::new() } else { DIM };
                if open {
                    style = style.add_modifier(Modifier::BOLD);
                }
                if matches
                    .as_ref()
                    .is_some_and(|matches| !matches.contains(&index))
                {
                    style = style.add_modifier(Modifier::DIM);
                }
                let unread = app.unread.contains(&channel.id);
                if unread {
                    style = style.add_modifier(Modifier::BOLD);
                }
                let mut spans = vec![Span::styled(
                    if unread { "● " } else { "  " },
                    Style::new().fg(ACCENT),
                )];
                if pinned {
                    spans.push(Span::styled("★ ", Style::new().fg(Color::Yellow)));
                }
                // 同じ相手との平文の DM と暗号化 DM は別の行になる（自分自身との DM も）ので、印で分ける。
                // 幅の狭いサイドバーで名前が切れても見えるよう、名前の前に置く。
                if channel.is_dm && (channel.encrypted || channel.channel_name.starts_with("edm:"))
                {
                    spans.push(Span::styled("🔒 ", DIM));
                }
                spans.push(Span::styled(
                    app.store.channel_label(channel, &app.me.id),
                    style,
                ));
                // 1 対 1 DM には相手の在席の記号（不明なら出さない）とステータスの絵文字を添える。
                let peer = app.store.dm_peer(channel, &app.me.id);
                if let Some(presence) = peer.and_then(|peer| app.presence_of(peer)) {
                    spans.push(presence_span(presence));
                }
                if let Some(status) = peer
                    .and_then(|peer| app.store.user_status(peer, now_utc))
                    .filter(|status| !status.emoji.is_empty())
                {
                    spans.push(Span::raw(format!(" {}", short_emoji(&status.emoji))));
                }
                if channel.is_private && !channel.is_dm {
                    spans.push(Span::styled(" 🔒", DIM));
                }
                if channel.is_nsfw {
                    spans.push(Span::styled(" NSFW", DIM));
                }
                if channel.archive_at.is_some() {
                    spans.push(Span::styled(" (アーカイブ)", DIM));
                }
                Some(ListItem::new(Line::from(spans)))
            })()
            .map(|row| (index, row))
        })
        .unzip();
    let heights: Vec<usize> = items.iter().map(ListItem::height).collect();

    let title = if app.store.is_synced(&ShapeId::Channels) {
        Line::from(" チャンネル ")
    } else {
        Line::from(" チャンネル (読み込み中) ")
    };
    let list = List::new(items)
        .block(pane(title, app.focus == Focus::Sidebar))
        .highlight_style(Style::new().bg(Color::Rgb(40, 44, 52)).fg(ACCENT));
    let mut state = ListState::default()
        .with_selected((!sidebar_items.is_empty()).then_some(app.sidebar_index));
    frame.render_stateful_widget(list, area, &mut state);
    // 枠の内側に収まった行のチャンネル。在席の照会で、画面外の DM より先に聞く。
    let inner = usize::from(area.height.saturating_sub(2));
    let mut used = 0;
    app.sidebar_visible.clear();
    for (row, height) in rows.iter().zip(&heights).skip(state.offset()) {
        if used >= inner {
            break;
        }
        used += height;
        if let Some(SidebarItem::Channel(id) | SidebarItem::Pinned(id)) = sidebar_items.get(*row) {
            app.sidebar_visible.insert(id.clone());
        }
    }
}

fn draw_messages(frame: &mut Frame, app: &mut App, area: Rect) {
    let Some(channel_id) = app.current.clone() else {
        let block = pane(Line::from(" zoo2 "), app.focus == Focus::Messages);
        let help = Paragraph::new(vec![
            Line::from(""),
            Line::from("  j/k でチャンネルを選び、Enter で開きます。"),
            Line::from("  ? でキー操作の一覧を表示します。"),
        ])
        .block(block);
        frame.render_widget(help, area);
        return;
    };

    let channel = app.store.channel(&channel_id);
    let mut title = vec![Span::raw(" ")];
    title.push(Span::styled(
        channel
            .map(|c| app.store.channel_label(c, &app.me.id))
            .unwrap_or_default(),
        Style::new().add_modifier(Modifier::BOLD),
    ));
    match app.channel_encryption(&channel_id) {
        ChannelEncryption::Encrypted => title.push(Span::styled(" 🔒 暗号化", DIM)),
        ChannelEncryption::Downgraded => title.push(Span::styled(
            " ⚠ 暗号化の状態が変わりました",
            Style::new().fg(Color::Red),
        )),
        ChannelEncryption::Plain => {}
    }
    if let Some(description) = channel
        .and_then(|c| c.description.as_deref())
        .filter(|d| !d.is_empty())
    {
        title.push(Span::styled(
            format!(" — {}", sanitize_display(description)),
            DIM,
        ));
    }
    title.push(Span::raw(" "));
    let block = pane(Line::from(title), app.focus == Focus::Messages);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let shape = ShapeId::Messages(channel_id.clone());
    if !app.store.is_synced(&shape) {
        frame.render_widget(Paragraph::new(Line::styled("読み込み中…", DIM)), inner);
        return;
    }

    let messages = app.store.root_messages(&channel_id);
    if messages.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::styled("まだメッセージがありません", DIM)),
            inner,
        );
        return;
    }
    let counts = app.store.reply_counts(&channel_id);
    let reactions = app
        .store
        .reaction_groups_by_message(&channel_id, &app.me.id);
    let encrypted = app.channel_encryption(&channel_id).treat_as_encrypted();
    let now = Instant::now();
    let cache = DrawCache::default();
    let body_links = |body: &str| app.body_links(body, now, &cache);
    let ctx = Context {
        store: &app.store,
        me_name: &app.me.user_name,
        me_id: &app.me.id,
        decryptions: &app.decryptions,
        encrypted,
        // チャンネルの一覧は、並びの中で最初の暗号化したメッセージを見て決める。
        encrypted_since: None,
        selected: app.selected.as_deref(),
        reply_counts: Some(&counts),
        reactions: &reactions,
        links: Some(&body_links),
        forward: Some(&|id| app.forward_view(id, now, &cache)),
    };
    let built = timeline::build(&messages, &ctx, inner.width);
    let height = usize::from(inner.height);
    let (scroll, inner_scroll) = match app.selected.as_deref().and_then(|id| built.range_of(id)) {
        Some(range) => timeline::scroll_to(app.scroll, range, height, app.inner_scroll),
        // 未選択なら最新を表示し続ける。
        None => (built.lines.len().saturating_sub(height), 0),
    };
    let near = near_links(app, &built, scroll, height);
    app.links.visible.extend(near);
    if !encrypted {
        app.forwards.visible.extend(near_forwards(
            &app.store,
            &channel_id,
            &built,
            scroll,
            height,
        ));
    }
    app.visible_bodies.extend(
        built
            .bodies
            .iter()
            .filter(|(_, range)| {
                height > 0
                    && range
                        .end
                        .min(scroll + height)
                        .saturating_sub(range.start.max(scroll))
                        >= range.len().min(height)
            })
            .map(|(id, _)| id.clone()),
    );
    app.scroll = scroll;
    app.inner_scroll = inner_scroll;
    // 画面の下端にあるメッセージの位置。範囲は行の順に並ぶので二分探索で求め、既読判定と
    // 「最新のメッセージへ」の案内で共有する（さかのぼった量に比例して走査しない）。
    let last_shown = built
        .ranges
        .partition_point(|(_, range)| range.start < scroll + height)
        .checked_sub(1);
    // `G` がメッセージ欄に効くとき（通常の操作で、メッセージ欄にフォーカスがあり、キーを先に受け取る
    // 検証のダイアログが開いていない）だけ案内する。
    let far_from_latest = app.mode == Mode::Normal
        && app.focus == Focus::Messages
        && !app.devices.has_open_verification()
        && last_shown.is_some_and(|index| is_far_from_latest(index, built.ranges.len()));
    // 全文検索の画面、端末と検証の画面、検証のダイアログ、リンクを選ぶ画面、ステータスの編集、
    // ユーザーの詳細、本人メニューが覆っている間は、背後のタイムラインを読んだことにしない（既読を進めない）。
    if app.mode != Mode::GlobalSearch
        && app.mode != Mode::Devices
        && app.mode != Mode::Omikuji
        && !matches!(
            app.mode,
            Mode::Links { .. }
                | Mode::Forward(_)
                | Mode::ConfirmEncryptDm(_)
                | Mode::StatusEditor
                | Mode::UserDetail { .. }
                | Mode::OwnMenu
        )
        && !app.devices.has_open_verification()
    {
        app.newest_shown = last_shown
            .and_then(|index| built.ranges.get(index))
            .map(|(id, _)| (channel_id.clone(), id.clone()));
    }
    let visible: Vec<Line> = built.lines.into_iter().skip(scroll).take(height).collect();
    frame.render_widget(Paragraph::new(visible), inner);
    if far_from_latest {
        // Web・Android の「最新のメッセージへ」ボタンに当たる案内。枠の下辺に重ねる。
        frame.render_widget(
            Block::new().title_bottom(
                Line::styled(" ↓ G: 最新のメッセージへ ", Style::new().fg(ACCENT)).centered(),
            ),
            area,
        );
    }
}

/// 「最新のメッセージへ」を案内する、画面の下に隠れたメッセージの件数。Web・Android と同じ値。
const RETURN_TO_LATEST_THRESHOLD: usize = 100;

/// 画面の下端にあるメッセージの位置から、最新までに隠れている件数がしきい値以上かを返す。
fn is_far_from_latest(last_shown: usize, count: usize) -> bool {
    count.saturating_sub(1).saturating_sub(last_shown) >= RETURN_TO_LATEST_THRESHOLD
}

/// 表示範囲と、その前後の半画面にあるメッセージの、取得が要るリンク先。
fn near_links(app: &App, built: &Timeline, scroll: usize, height: usize) -> Vec<LinkedKey> {
    let near = scroll.saturating_sub(height / 2)..scroll + height + height / 2;
    let ranges: HashMap<&str, &std::ops::Range<usize>> = built
        .ranges
        .iter()
        .map(|(id, range)| (id.as_str(), range))
        .collect();
    built
        .links
        .iter()
        .filter(|(id, _)| {
            ranges
                .get(id.as_str())
                .is_some_and(|range| range.start < near.end && range.end > near.start)
        })
        .flat_map(|(_, targets)| targets)
        .filter_map(|target| app.link_key(target))
        .collect()
}

fn near_forwards(
    store: &crate::store::Store,
    channel: &str,
    built: &Timeline,
    scroll: usize,
    height: usize,
) -> Vec<String> {
    let near = scroll.saturating_sub(height / 2)..scroll + height + height / 2;
    built
        .ranges
        .iter()
        .filter(|(_, range)| range.start < near.end && range.end > near.start)
        .filter_map(|(id, _)| store.message(channel, id))
        .flat_map(super::forwards::sources)
        .map(str::to_owned)
        .collect()
}

fn draw_forward(frame: &mut Frame, app: &App, form: &super::forwards::Form) {
    let width = usize::from(frame.area().width.min(POPUP_WIDTH).saturating_sub(2)).max(1);
    let mut lines = Vec::new();
    if let Some(id) = &form.destination {
        let label = form
            .selected()
            .filter(|dest| &dest.id == id)
            .map_or("転送できません", |dest| dest.label.as_str());
        lines.push(Line::from(format!("転送先  {}", sanitize_display(label))));
        let view = app.link_view(&form.source, Instant::now(), &DrawCache::default());
        lines.extend(timeline::embed_lines(&view, width));
        lines.push(Line::from("コメント（任意）"));
        let comment = format!("{}▏", form.comment);
        let wrapped: Vec<_> = comment
            .split('\n')
            .flat_map(|line| timeline::wrap(Line::from(sanitize_display(line).into_owned()), width))
            .collect();
        let room = usize::from(frame.area().height)
            .saturating_sub(lines.len() + 4)
            .max(1);
        let skip = wrapped.len().saturating_sub(room);
        lines.extend(wrapped.into_iter().skip(skip));
        lines.push(Line::styled(
            if form.sending {
                "転送中…"
            } else {
                "Enter: 転送する / Esc: 転送先に戻る"
            },
            DIM,
        ));
    } else {
        lines.push(Line::from(format!(
            "転送先を検索  {}▏",
            sanitize_display(&form.query)
        )));
        let room = usize::from(frame.area().height).saturating_sub(5).max(1);
        if form.results().len() == 0 {
            lines.push(Line::from("転送先がありません"));
        }
        for (i, dest) in form
            .results()
            .enumerate()
            .skip(form.index.saturating_sub(room - 1))
            .take(room)
        {
            let marker = if form.index == i { "▶ " } else { "  " };
            lines.push(Line::from(format!(
                "{marker}{}",
                sanitize_display(&dest.label)
            )));
        }
        lines.push(Line::styled("↑ ↓: 選ぶ / Enter: 次へ / Esc: 閉じる", DIM));
    }
    draw_popup(frame, "メッセージを転送", lines);
}

/// 入力欄の先頭の `/` で出す、App のコマンドの補完。入力欄のすぐ上に重ねる。
/// 補完を描く。返すのは、中身を最後まで出せたか。
fn draw_command_menu(frame: &mut Frame, menu: &CommandMenu, composer: Rect) -> bool {
    let candidates = menu.candidates();
    let width = composer.width.min(POPUP_WIDTH);
    // 入力欄の上に出せる、枠の内側の行数。
    let room = usize::from(composer.y.saturating_sub(2));
    if room == 0 {
        return false;
    }
    let mut lines: Vec<Line<'static>> = match &menu.listing {
        Listing::Loading => vec![Line::styled("コマンドを読み込んでいます…", DIM)],
        Listing::Failed(err) => vec![Line::styled(
            format!("コマンドを読み込めませんでした: {}", sanitize_display(err)),
            Style::new().fg(Color::Red),
        )],
        Listing::Unavailable(reason) => {
            vec![Line::styled(*reason, Style::new().fg(Color::Yellow))]
        }
        Listing::Loaded(commands) if commands.is_empty() => vec![Line::styled(
            "このチャンネルで使える App のコマンドはありません",
            DIM,
        )],
        Listing::Loaded(_) if candidates.is_empty() => vec![Line::styled(
            format!("/{} で始まるコマンドはありません", menu.query),
            DIM,
        )],
        Listing::Loaded(_) => {
            // 狭い端末でも、確定する候補（選択中）が枠の中に残るように、実際の高さから出す行数を決める。
            // 候補は 1 行に切り詰め、操作の案内は候補を 1 行以上出せるときだけ出す。
            let hint = Line::styled("Tab / Enter: 入れる  ↑↓: 選ぶ  Esc: 閉じる", DIM);
            let hint_rows = popup_rows(std::slice::from_ref(&hint), width);
            let inner = usize::from(width.saturating_sub(2)).max(1);
            let index = menu.index.min(candidates.len() - 1);
            // 選択中の候補は、名前と App 名を別の行にして最後まで折り返す（同じ名前のコマンドを持つ
            // App を、確定する前に見分けられるように）。入らなければ、操作の案内、名前（入力欄にも
            // 見えている）の順に縮め、App 名の末尾（違いが出やすい）を必ず残す。
            // 名前と App の表示名がほかの候補と同じなら、送り先を見分けられるように App の ID も出す。
            let ambiguous = candidates
                .iter()
                .filter(|c| {
                    c.name == candidates[index].name && c.app_name == candidates[index].app_name
                })
                .count()
                > 1;
            let mut selected = selected_command_lines(candidates[index], ambiguous, inner, room);
            let hint = (room >= selected.len() + hint_rows).then_some(hint);
            let budget = (room - hint.as_ref().map_or(0, |_| hint_rows)).max(1);
            if selected.len() > budget {
                selected = selected_command_lines(candidates[index], ambiguous, inner, budget);
            }
            // ほかの候補は 1 行に切り詰め、選択中の候補の行を引いた残りに入る数だけ出す。
            let others = (MENU_ROWS - 1)
                .min(budget.saturating_sub(selected.len()))
                .min(candidates.len() - 1);
            let first = index
                .saturating_sub(others)
                .min(candidates.len() - 1 - others);
            let mut lines: Vec<Line<'static>> = Vec::new();
            for (i, command) in candidates.iter().enumerate().skip(first).take(others + 1) {
                if i == index {
                    lines.append(&mut selected);
                    continue;
                }
                let line = Line::from(vec![
                    Span::raw(format!("  /{}", sanitize_display(&command.name))),
                    Span::styled(format!("  {}", sanitize_display(&command.app_name)), DIM),
                ]);
                lines.push(timeline::wrap(line, inner).swap_remove(0));
            }
            lines.extend(hint);
            lines
        }
    };
    let rows = popup_rows(&lines, width) as u16;
    let height = (rows + 2).min(composer.y);
    if height < 3 {
        return false;
    }
    let complete = rows + 2 <= height;
    lines.truncate(usize::from(height - 2).max(1));
    let area = Rect {
        x: composer.x,
        y: composer.y - height,
        width,
        height,
    };
    frame.render_widget(Clear, area);
    frame.render_widget(
        Paragraph::new(lines)
            .wrap(Wrap { trim: false })
            .block(pane(Line::from(" App のコマンド "), true)),
        area,
    );
    complete
}

/// 補完の選択中の候補の行（名前の行と、App 名の行）。`rows` に入らなければ、名前を 1 行に切り詰め、
/// それでも入らなければ App 名の先頭を省き、App の ID を添えて末尾を残す。1 行しかなければ App 名だけを
/// 出す。
fn selected_command_lines(
    command: &zoo2_client_core::api::AppCommand,
    ambiguous: bool,
    inner: usize,
    rows: usize,
) -> Vec<Line<'static>> {
    let style = Style::new().fg(ACCENT).add_modifier(Modifier::BOLD);
    let name = format!("▶ /{}", sanitize_display(&command.name));
    // 末尾を残して縮めるので、ID は後ろに置く（違いが必ず見える）。
    let app_name = if ambiguous {
        format!(
            "{} (ID: {})",
            sanitize_display(&command.app_name),
            sanitize_display(&command.app_id)
        )
    } else {
        sanitize_display(&command.app_name).into_owned()
    };
    let name_lines = timeline::wrap(Line::styled(name.clone(), style), inner);
    let app_line = |text: String| Line::styled(text, Style::new().fg(ACCENT));
    let app_lines = timeline::wrap(app_line(format!("    {app_name}")), inner);
    if name_lines.len() + app_lines.len() <= rows {
        return name_lines.into_iter().chain(app_lines).collect();
    }
    let app_rows = rows.saturating_sub(1).max(1);
    let mut lines = Vec::new();
    if rows >= 2 {
        lines.push(Line::styled(truncate_width(&name, inner), style));
    }
    if app_lines.len() <= app_rows {
        lines.extend(app_lines);
    } else {
        // 先頭を「…」で省き、入る分だけ末尾を残す。省くと、先頭だけが違う App 名は同じ表示になり
        // うるので、App の ID を末尾に添える（ID の末尾で見分けられる）。
        let app_name = format!(
            "{} (ID: {})",
            sanitize_display(&command.app_name),
            sanitize_display(&command.app_id)
        );
        let tail = tail_width(&app_name, (app_rows * inner).saturating_sub(2 + app_rows));
        let mut wrapped = timeline::wrap(app_line(format!("  {tail}")), inner);
        wrapped.truncate(app_rows);
        lines.extend(wrapped);
    }
    lines
}

/// メッセージのショートカットで App に渡すもの（`backend/domains/apps/src/ui.rs` の `invoke` の `shortcut` と、
/// docs/apps.md の「対話イベントの共通の値」）。
const SHORTCUT_SHARES: &str = "App に本文は渡しません。渡すのは、メッセージの ID・チャンネル・投稿者の ID・投稿日時・リンクと、あなたの ID・管理者か・タイムゾーン・言語です";

/// 選択中のメッセージに使う、App のメッセージのショートカットを選ぶ。選択中の項目の操作名と App を
/// 最後まで出せたら、`picker.fully_shown` に書く（出せなければ、`Enter` で全文を確かめる画面に移る）。
fn draw_shortcuts(frame: &mut Frame, picker: &mut ShortcutPicker) {
    // App に渡すものと操作の案内は、狭い端末でも最後まで出す（空行は、高さに余裕があるときだけ）。
    // 語ごとの折り返しは行を余らせるので、表示幅で折り返しておく。
    let width = frame.area().width.min(POPUP_WIDTH);
    let inner = usize::from(width.saturating_sub(2)).max(1);
    let style = Style::new().fg(ACCENT).add_modifier(Modifier::BOLD);
    picker.fully_shown = None;
    if let (Some(scroll), Listing::Loaded(shortcuts)) = (picker.confirming, &picker.listing)
        && !shortcuts.is_empty()
    {
        let index = picker.index.min(shortcuts.len() - 1);
        let (lines, scroll, end_shown) = shortcut_confirm_lines(
            shortcuts,
            index,
            scroll,
            inner,
            usize::from(frame.area().height),
        );
        picker.confirming = Some(scroll);
        // 文書の最後の行が見えているときだけ、Enter で実行できる（上に戻ったら、Enter は続き）。
        picker.confirm_read = end_shown;
        draw_popup(frame, "このショートカットを実行しますか", lines);
        return;
    }
    let mut footer: Vec<Line<'static>> = timeline::wrap(Line::styled(SHORTCUT_SHARES, DIM), inner);
    if frame.area().height >= 16 {
        footer.insert(0, Line::from(""));
    }
    // 操作の案内は 1 行に収める（狭ければ、↑↓ でも動かせる選び方を省く）。選択中の項目を最後まで
    // 出せないときの Enter は、全文を確かめる画面を開く。
    let keys = |cut: bool| {
        let enter = if cut {
            "Enter: 全文"
        } else {
            "Enter: 実行"
        };
        let full = format!("j k: 選ぶ / {enter} / Esc: 閉じる");
        let keys = if unicode_width::UnicodeWidthStr::width(full.as_str()) <= inner {
            full
        } else {
            format!("{enter} / Esc: 閉じる")
        };
        Line::styled(truncate_width(&keys, inner), DIM)
    };
    let mut lines: Vec<Line<'static>> = match &picker.listing {
        Listing::Loading => vec![Line::styled("読み込んでいます…", DIM)],
        Listing::Failed(err) => vec![Line::styled(
            format!("読み込めませんでした: {}", sanitize_display(err)),
            Style::new().fg(Color::Red),
        )],
        Listing::Unavailable(reason) => {
            vec![Line::styled(*reason, Style::new().fg(Color::Yellow))]
        }
        Listing::Loaded(shortcuts) if shortcuts.is_empty() => vec![Line::styled(
            "メッセージのショートカットを持つ App はありません",
            DIM,
        )],
        Listing::Loaded(shortcuts) => {
            // 選択中の項目が枠の中に残るように、案内が折り返す行も数えて出す行数を決める。選択中の
            // 項目は、操作名を折り返して最後まで出し（末尾だけが違う操作を見分けられるように）、次の
            // 行に App 名を出す。ほかの項目は 1 行に切り詰める。
            let room = usize::from(frame.area().height)
                .saturating_sub(3 + footer.len())
                .max(1);
            let index = picker.index.min(shortcuts.len() - 1);
            let mut selected = shortcut_selected_lines(shortcuts, index, inner);
            if selected.len() <= room {
                picker.fully_shown = Some(index);
            } else {
                // 入らない分は省き、Enter で全文を確かめる画面に移る。
                selected.truncate(room);
                if let Some(last) = selected.last_mut() {
                    *last = Line::styled(truncate_width(&format!("{last}…"), inner), style);
                }
            }
            let others = room.saturating_sub(selected.len()).min(shortcuts.len() - 1);
            let first = index
                .saturating_sub(others)
                .min(shortcuts.len() - 1 - others);
            let mut lines = Vec::new();
            for (i, shortcut) in shortcuts.iter().enumerate().skip(first).take(others + 1) {
                if i == index {
                    lines.append(&mut selected);
                    continue;
                }
                lines.push(Line::raw(truncate_width(
                    &format!(
                        "  {}: {}",
                        sanitize_display(&shortcut.app_name),
                        sanitize_display(&shortcut.name)
                    ),
                    inner,
                )));
            }
            lines
        }
    };
    let cut = matches!(&picker.listing, Listing::Loaded(shortcuts) if !shortcuts.is_empty())
        && picker.fully_shown.is_none();
    lines.extend(footer);
    lines.push(keys(cut));
    draw_popup(frame, "App のショートカット", lines);
}

/// 選択中のショートカットの行。操作名と App 名を別の行にして、どちらも折り返して最後まで出す（末尾
/// だけが違う操作や App を見分けられるように）。App の表示名と操作名がほかの項目と同じなら、送り先を
/// 見分けられるように App の ID も添える。
fn shortcut_selected_lines(
    shortcuts: &[zoo2_client_core::api::MessageShortcut],
    index: usize,
    inner: usize,
) -> Vec<Line<'static>> {
    let style = Style::new().fg(ACCENT).add_modifier(Modifier::BOLD);
    let current = &shortcuts[index];
    let app_name = sanitize_display(&current.app_name);
    let ambiguous = shortcuts
        .iter()
        .filter(|s| s.app_name == current.app_name && s.name == current.name)
        .count()
        > 1;
    let app_text = if ambiguous {
        format!("    {app_name} (ID: {})", sanitize_display(&current.app_id))
    } else {
        format!("    {app_name}")
    };
    let mut lines = timeline::wrap(
        Line::styled(format!("▶ {}", sanitize_display(&current.name)), style),
        inner,
    );
    lines.extend(timeline::wrap(Line::styled(app_text, style), inner));
    lines
}

/// 確かめてから実行する画面（投稿の確認・ショートカットの確認）の行。本文と、最後の確定のキーの案内
/// （`Enter: …`）を 1 つの文書にして、枠の内側に入る分だけ `scroll` 行目から出す。返すのは、行と、
/// 画面に合わせて詰めたスクロール位置と、確定できる状態か。
///
/// | 状態 | 条件 | 表示 | Enter | `j` `k` |
/// |---|---|---|---|---|
/// | 読んでいる | 文書の最後の行が見えていない | 文書の一部。余裕があれば下に `j: 続き` | 1 行送る（確定しない） | 送る・戻す |
/// | 確定できる | 文書の最後の行（確定のキーの案内の最後）が見えていて、枠の内側に 1 行以上ある | 文書の末尾。`j: 続き` は出さない | 確定する | 戻すと「読んでいる」 |
/// | 読めない | 枠の内側が 1 行もない（高さ 2 行以下） | 枠だけ | 1 行送る（確定しない） | 送る・戻す |
///
/// 文書は先頭から順に送らないと末尾が出ないので、確定できるときには本文と確定のキーの案内を読み終えて
/// いる。`j: 続き` を出しているときは必ず「読んでいる」（Enter で確定しない）。状態は描画のたびに決め
/// 直し、キーで送ったら次の描画までは確定させない（呼び出し側）。
fn confirm_page(
    mut doc: Vec<Line<'static>>,
    keys: &'static str,
    short_keys: &'static str,
    scroll: usize,
    inner: usize,
    height: usize,
) -> (Vec<Line<'static>>, usize, bool) {
    // 確定のキーの案内は、なるべく 1 行に収める（狭ければ、Enter だけの短い案内にする。それでも
    // 折り返すなら、その最後の行まで送る）。
    let mut keys_lines = timeline::wrap(Line::styled(keys, DIM), inner);
    if keys_lines.len() > 1 {
        keys_lines = timeline::wrap(Line::styled(short_keys, DIM), inner);
    }
    doc.extend(keys_lines);
    let hint = timeline::wrap(Line::styled("j: 続き", DIM), inner);
    let rows = height.saturating_sub(2).max(1);
    let sticky = doc.len() > rows && rows >= hint.len() + 2;
    let page = if sticky { rows - hint.len() } else { rows };
    let scroll = scroll.min(doc.len().saturating_sub(page));
    let at_end = scroll + page >= doc.len();
    let mut lines: Vec<Line<'static>> = doc.into_iter().skip(scroll).take(page).collect();
    if sticky && !at_end {
        lines.extend(hint);
    }
    (lines, scroll, height >= 3 && at_end)
}

/// 実行する前に、選択中のショートカットの操作名と App を全文で見せる画面の行（[`confirm_page`]）。
fn shortcut_confirm_lines(
    shortcuts: &[zoo2_client_core::api::MessageShortcut],
    index: usize,
    scroll: usize,
    inner: usize,
    height: usize,
) -> (Vec<Line<'static>>, usize, bool) {
    confirm_page(
        shortcut_selected_lines(shortcuts, index, inner),
        "Enter: 実行 / Esc: 戻る",
        "Enter: 実行",
        scroll,
        inner,
        height,
    )
}

/// 1 対 1 DM を暗号化する前の確認画面（[`confirm_page`]）。小さい端末で入りきらないときは
/// `j` / `k` で末尾まで送らないと `y` を受け付けない。
fn draw_confirm_encrypt_dm(frame: &mut Frame, confirm: &mut super::app::EncryptDmConfirm) {
    let width = frame.area().width.min(POPUP_WIDTH);
    let inner = usize::from(width.saturating_sub(2)).max(1);
    let lead = if confirm.plain_channel_id.is_some() {
        format!("既存の DM（{}）を暗号化に切り替えます。", confirm.label)
    } else {
        format!(
            "{} との暗号化 DM を開始します。すでに平文の DM がある場合は、その DM が暗号化に切り替わります。",
            confirm.label
        )
    };
    let paragraphs = [
        lead,
        "・暗号化はあとから解除できません（元に戻せません）。".to_owned(),
        "・これまでのメッセージは暗号化されず、「ここから暗号化されています」の区切りより前に平文のまま残ります（編集できなくなります）。".to_owned(),
        "・これからのメッセージは参加者の検証済みの端末だけが読めます。".to_owned(),
    ];
    let mut doc = Vec::new();
    for (index, paragraph) in paragraphs.iter().enumerate() {
        if index > 0 {
            doc.push(Line::from(""));
        }
        doc.extend(timeline::wrap(Line::from(paragraph.clone()), inner));
    }
    doc.push(Line::from(""));
    let (lines, scroll, at_end) = confirm_page(
        doc,
        "y: 暗号化する / n・Esc: やめる",
        "y: 暗号化 / Esc: やめる",
        confirm.scroll,
        inner,
        usize::from(frame.area().height),
    );
    confirm.scroll = scroll;
    // 本文を描けない幅（枠の内幅が 0）では、末尾まで読んだことにしない。
    confirm.read = at_end && width > 2;
    draw_popup(frame, "この DM を暗号化しますか？", lines);
}

/// 暗号化チャンネルで、コマンドの形の本文を本文として投稿してよいか確かめる（[`confirm_page`]）。入り
/// きらなければ `j` `k`（と、確定できるまでの Enter）で送る。確定できる状態（文書の最後の行が見えて
/// いる）かを `confirm.read` に書く（でなければ Enter で投稿しない）。
fn draw_command_post(frame: &mut Frame, confirm: &mut CommandPostConfirm) {
    let width = frame.area().width.min(POPUP_WIDTH);
    let inner = usize::from(width.saturating_sub(2)).max(1);
    let doc = timeline::wrap(
        Line::styled(
            super::app::commands::ENCRYPTED_COMMAND_POST,
            Style::new().fg(Color::Yellow),
        ),
        inner,
    );
    let (lines, scroll, at_end) = confirm_page(
        doc,
        "Enter: 投稿 / Esc: やめる",
        "Enter: 投稿",
        confirm.scroll,
        inner,
        usize::from(frame.area().height),
    );
    confirm.scroll = scroll;
    // 文書の最後の行が見えているときだけ、Enter で投稿できる（上に戻ったら、Enter は続き）。
    confirm.read = at_end;
    draw_popup(frame, "本文として投稿しますか", lines);
}

/// 選択中のメッセージにリンクがいくつもあるとき、開くものを選ぶ。返すのは、出した候補の取得が要る
/// リンク先。
fn draw_links(
    frame: &mut Frame,
    app: &App,
    targets: &[LinkTarget],
    index: usize,
) -> Vec<LinkedKey> {
    let now = Instant::now();
    let cache = DrawCache::default();
    // 画面に収まらないときは、選んでいる候補が見える範囲だけを出す（枠と操作の案内の分を空ける）。
    // 候補は 1 行にする。
    let room = usize::from(frame.area().height).saturating_sub(4).max(1);
    let width = usize::from(frame.area().width.min(POPUP_WIDTH).saturating_sub(2));
    let first = index.saturating_sub(room - 1);
    let mut requests = Vec::new();
    let mut lines: Vec<Line<'static>> = targets
        .iter()
        .enumerate()
        .skip(first)
        .take(room)
        .map(|(i, target)| {
            // 転送元は一括解決済みなので、リンク選択のためだけに Shape を開かない。
            let view = if let Some(id) = target.linked_message_id()
                && app
                    .forwards
                    .get(id, now)
                    .and_then(super::forwards::Source::target)
                    .as_ref()
                    == Some(target)
            {
                app.forward_view(id, now, &cache)
            } else {
                requests.extend(app.link_key(target));
                app.link_view(target, now, &cache)
            };
            let label = view
                .inline
                .or_else(|| view.header.first().map(|line| line.to_string()))
                .unwrap_or_default();
            let marker = if i == index { "▶ " } else { "  " };
            let style = if i == index {
                Style::new().fg(ACCENT).add_modifier(Modifier::BOLD)
            } else {
                Style::new()
            };
            let line = Line::styled(format!("{marker}{}. {label}", i + 1), style);
            timeline::wrap(line, width).swap_remove(0)
        })
        .collect();
    lines.push(Line::from(""));
    lines.push(Line::styled("j k: 選ぶ / Enter: 開く / Esc: 閉じる", DIM));
    draw_popup(frame, "リンクを開く", lines);
    requests
}

fn draw_thread(frame: &mut Frame, app: &mut App, area: Rect) {
    let (Some(channel_id), Some(thread)) = (app.current.clone(), app.thread.as_ref()) else {
        return;
    };
    let archived = app.thread_is_archived(&channel_id, &thread.root_id);
    let title = if archived {
        " スレッド (u:再Open / J:参加) "
    } else {
        " スレッド "
    };
    let block = pane(Line::from(title), app.focus == Focus::Thread);
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let replies = app.store.replies(&channel_id, &thread.root_id);
    let mut inner = inner;
    let mut messages = Vec::new();
    match app.store.message(&channel_id, &thread.root_id) {
        Some(root) => messages.push(root),
        None => {
            let synced = app.store.is_synced(&ShapeId::Messages(channel_id.clone()));
            let notice = Paragraph::new(Line::styled(
                if synced {
                    "元のメッセージは削除されました"
                } else {
                    "読み込み中…"
                },
                DIM,
            ));
            // 親が削除されても返信は残る（全文検索から開くこともある）。返信があれば、知らせの下に描く。
            if !synced || replies.is_empty() {
                frame.render_widget(notice, inner);
                return;
            }
            frame.render_widget(
                notice,
                Rect {
                    height: 1.min(inner.height),
                    ..inner
                },
            );
            inner = Rect {
                y: inner.y + 1.min(inner.height),
                height: inner.height.saturating_sub(1),
                ..inner
            };
        }
    }
    messages.extend(replies);
    let reactions = app
        .store
        .reaction_groups_by_message(&channel_id, &app.me.id);
    let encrypted = app.channel_encryption(&channel_id).treat_as_encrypted();
    // スレッドは親と返信だけを描くので、チャンネルのうち最初の暗号化したメッセージの日時を渡し、それより後の
    // 平文の親や返信にも警告を付ける（#367。Web の `encryptedSince` と同じ）。
    let encrypted_since = encrypted
        .then(|| {
            app.store
                .root_messages(&channel_id)
                .into_iter()
                .filter(|message| message.ciphertext.is_some() || message.epoch.is_some())
                .map(|message| message.created_at)
                .min()
        })
        .flatten();
    let mut reply_counts = app.store.reply_counts(&channel_id);
    reply_counts.remove(&thread.root_id);
    let now = Instant::now();
    let cache = DrawCache::default();
    let body_links = |body: &str| app.body_links(body, now, &cache);
    let ctx = Context {
        store: &app.store,
        me_name: &app.me.user_name,
        me_id: &app.me.id,
        decryptions: &app.decryptions,
        encrypted,
        encrypted_since,
        selected: thread.selected.as_deref(),
        reply_counts: Some(&reply_counts),
        reactions: &reactions,
        links: Some(&body_links),
        forward: Some(&|id| app.forward_view(id, now, &cache)),
    };
    let built = timeline::build(&messages, &ctx, inner.width);
    let height = usize::from(inner.height);
    let (scroll, inner_scroll) = match thread.selected.as_deref().and_then(|id| built.range_of(id))
    {
        Some(range) => timeline::scroll_to(thread.scroll, range, height, thread.inner_scroll),
        None => (built.lines.len().saturating_sub(height), 0),
    };
    let near = near_links(app, &built, scroll, height);
    app.links.visible.extend(near);
    if !encrypted {
        app.forwards.visible.extend(near_forwards(
            &app.store,
            &channel_id,
            &built,
            scroll,
            height,
        ));
    }
    app.visible_bodies.extend(
        built
            .bodies
            .iter()
            .filter(|(_, range)| {
                height > 0
                    && range
                        .end
                        .min(scroll + height)
                        .saturating_sub(range.start.max(scroll))
                        >= range.len().min(height)
            })
            .map(|(id, _)| id.clone()),
    );
    if let Some(thread) = app.thread.as_mut() {
        thread.scroll = scroll;
        thread.inner_scroll = inner_scroll;
    }
    let visible: Vec<Line> = built.lines.into_iter().skip(scroll).take(height).collect();
    frame.render_widget(Paragraph::new(visible), inner);
}

fn draw_composer(frame: &mut Frame, app: &mut App, area: Rect) {
    let insert = app.mode == Mode::Insert;
    let bar_lines = if insert && app.format_bar {
        bar_lines_for(
            app,
            usize::from(area.width.saturating_sub(2)),
            frame.area().height,
        )
    } else {
        Vec::new()
    };
    let target = match &app.target {
        Target::Channel => app
            .current
            .as_deref()
            .and_then(|id| app.store.channel(id))
            .map(|channel| format!(" {} へ送信 ", app.store.channel_label(channel, &app.me.id)))
            .unwrap_or_else(|| " 入力 ".to_string()),
        Target::Reply(_) => " スレッドに返信 ".to_string(),
        Target::Edit(_) => " メッセージを編集 ".to_string(),
    };
    let hint = if insert {
        " Enter: 送信 / Alt+Enter: 改行 / Ctrl+T: 書式 / 先頭の /: コマンド / Esc: 戻る "
    } else {
        " i: 書く "
    };
    let mut block =
        pane(Line::from(target), insert).title_bottom(Line::styled(hint, DIM).right_aligned());
    if let Some(typing) = typing_line(app) {
        block = block.title_bottom(Line::styled(typing, Style::new().fg(ACCENT)).left_aligned());
    }
    // 枠は自分で描き、中の文字は書式を装飾しながら描く。
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let text_area = if insert && app.format_bar {
        // 書式バーは、入力欄と同じ枠の中の上部に出す。
        let bar_height = (bar_lines.len() as u16).min(inner.height.saturating_sub(1));
        let [bar, rest] =
            Layout::vertical([Constraint::Length(bar_height), Constraint::Min(1)]).areas(inner);
        frame.render_widget(Paragraph::new(bar_lines), bar);
        rest
    } else {
        inner
    };
    // `tui-textarea` の表示位置の状態（ページ送りなどが使う）を保つため、見えない先に描いておく。
    app.composer.remove_block();
    let mut scratch = ratatui::buffer::Buffer::empty(text_area);
    ratatui::widgets::Widget::render(&app.composer, text_area, &mut scratch);
    let lines = draw_composer_text(&app.composer, text_area, insert, &mut app.composer_scroll);
    frame.render_widget(Paragraph::new(lines), text_area);
}

/// 入力欄の印に当てる端末の装飾。斜体や取り消し線に対応しない端末でも区別できるよう、色も添える。
fn highlight_style(cls: super::compose_highlight::Cls) -> Style {
    let mut style = Style::new();
    if cls.quote {
        style = style.fg(Color::Green);
    }
    if cls.link {
        style = style.fg(Color::Cyan).add_modifier(Modifier::UNDERLINED);
    }
    if cls.code {
        style = style.fg(Color::Yellow);
    }
    if cls.bold {
        style = style.add_modifier(Modifier::BOLD);
    }
    if cls.italic {
        style = style.fg(Color::Magenta).add_modifier(Modifier::ITALIC);
    }
    if cls.strike {
        style = style.fg(Color::Red).add_modifier(Modifier::CROSSED_OUT);
    }
    if cls.marker {
        // 記号は消さずに薄く残す。
        style = style.fg(Color::DarkGray).remove_modifier(Modifier::BOLD);
    }
    style
}

/// 入力欄の表示行。表示幅（全角は 2 桁）で桁を数え、キャレットが見えるように、縦横に送る
/// （`scroll` は先頭の行と、左端の桁）。選択とキャレットは反転で示す。
fn draw_composer_text(
    composer: &tui_textarea::TextArea<'static>,
    area: Rect,
    focused: bool,
    scroll: &mut (usize, usize),
) -> Vec<Line<'static>> {
    use unicode_segmentation::UnicodeSegmentation;
    use unicode_width::UnicodeWidthStr;
    let width = usize::from(area.width);
    let height = usize::from(area.height);
    if width == 0 || height == 0 {
        return Vec::new();
    }
    let lines = composer.lines();
    let classes = super::compose_highlight::classify(lines);
    let (cursor_row, cursor_col) = composer.cursor();
    let selection = composer.selection_range();
    // 行を書記素クラスタに分けて、表示の桁に並べる。タブは `tui-textarea` と同じ 4 桁の区切りまで空白にする。
    let layout = |line: &str| -> (Vec<Cluster>, usize) {
        let mut clusters = Vec::new();
        let mut x = 0;
        let mut col = 0;
        for text in line.graphemes(true) {
            let chars = text.chars().count();
            let w = if text == "\t" {
                TAB_WIDTH - x % TAB_WIDTH
            } else {
                text.width()
            };
            clusters.push(Cluster {
                text: text.to_string(),
                col,
                chars,
                x,
                w,
            });
            x += w;
            col += chars;
        }
        (clusters, x)
    };
    let (cursor_clusters, cursor_end) = layout(&lines[cursor_row]);
    let (cursor_x, cursor_w) = cursor_clusters
        .iter()
        .find(|c| c.col <= cursor_col && cursor_col < c.col + c.chars)
        .map_or((cursor_end, 1), |c| (c.x, c.w.max(1)));
    let (mut top, mut left) = *scroll;
    if cursor_row < top {
        top = cursor_row;
    } else if cursor_row >= top + height {
        top = cursor_row + 1 - height;
    }
    if cursor_x < left {
        left = cursor_x;
    } else if cursor_x + cursor_w > left + width {
        left = cursor_x + cursor_w - width;
    }
    top = top.min(lines.len().saturating_sub(1));
    *scroll = (top, left);
    let selected = |row: usize, col: usize| {
        selection.is_some_and(|(from, to)| (row, col) >= from && (row, col) < to)
    };
    let selection_style = Style::new().bg(Color::LightBlue);
    let cursor_style = Style::new().add_modifier(Modifier::REVERSED);
    let push = |text: &str, style: Style, spans: &mut Vec<Span<'static>>| {
        if let Some(last) = spans.last_mut()
            && last.style == style
        {
            last.content.to_mut().push_str(text);
        } else {
            spans.push(Span::styled(text.to_string(), style));
        }
    };
    let mut out = Vec::new();
    for row in top..lines.len().min(top + height) {
        let mut spans: Vec<Span<'static>> = Vec::new();
        let (clusters, line_end) = layout(&lines[row]);
        for cluster in &clusters {
            // 左に隠れる文字と、右にはみ出す文字は出さない。タブは、表示範囲に入る桁だけ空白にする。
            let tab = cluster.text == "\t";
            let visible_from = cluster.x.max(left);
            let visible_to = (cluster.x + cluster.w).min(left + width);
            if tab {
                if visible_from >= visible_to {
                    continue;
                }
            } else if cluster.x < left && cluster.x + cluster.w > left {
                // 左端にかかる文字は出せないが、表示範囲に残る桁は空けて、後ろの桁をずらさない。
                let mut style = highlight_style(classes[row][cluster.col]);
                if selected(row, cluster.col) {
                    style = style.patch(selection_style);
                }
                push(&" ".repeat(cluster.x + cluster.w - left), style, &mut spans);
                continue;
            } else if cluster.x < left || cluster.x + cluster.w > left + width {
                continue;
            }
            let mut style = highlight_style(classes[row][cluster.col]);
            if selected(row, cluster.col) {
                style = style.patch(selection_style);
            }
            if focused
                && row == cursor_row
                && cluster.col <= cursor_col
                && cursor_col < cluster.col + cluster.chars
            {
                style = style.patch(cursor_style);
            }
            if tab {
                push(&" ".repeat(visible_to - visible_from), style, &mut spans);
            } else {
                push(&cluster.text, style, &mut spans);
            }
        }
        // 行末のキャレット。
        if focused
            && row == cursor_row
            && cursor_col >= lines[row].chars().count()
            && line_end >= left
            && line_end < left + width
        {
            push(" ", cursor_style, &mut spans);
        }
        out.push(Line::from(spans));
    }
    out
}

/// タブの区切りの桁数（`tui-textarea` の既定）。
const TAB_WIDTH: usize = 4;

/// 入力欄の 1 行を分けた、書記素クラスタ 1 個。
struct Cluster {
    text: String,
    /// 行の中での、先頭の文字の位置。
    col: usize,
    /// 文字の数。
    chars: usize,
    /// 表示の桁と幅。
    x: usize,
    w: usize,
}

/// 書式バーの行。画面の高さから、タイムライン（最小 1 行）・状態表示・入力欄の枠と本文を引いた残りに収める。
fn bar_lines_for(app: &App, width: usize, frame_height: u16) -> Vec<Line<'static>> {
    let text_rows = app.composer.lines().len().clamp(1, 6);
    let room = usize::from(frame_height).saturating_sub(1 + 1 + 2 + text_rows);
    format_bar_lines(width, room.max(1))
}

/// 入力欄の書式のツールバー (`Ctrl+T`)。キーを押すと、選択範囲（なければキャレット位置）に当てる。
/// `max_lines` に収まらないときは、キーだけの表示にし、それでも収まらなければ、キーの間の空白も詰める。
fn format_bar_lines(width: usize, max_lines: usize) -> Vec<Line<'static>> {
    use unicode_width::UnicodeWidthStr;
    let mut items: Vec<Vec<Span<'static>>> =
        vec![vec![Span::styled(" 書式", Style::new().fg(ACCENT))]];
    for format in Format::ALL {
        items.push(vec![
            Span::styled(format!("[{}]", format.key()), Style::new().fg(ACCENT)),
            Span::raw(format.label()),
        ]);
    }
    items.push(vec![Span::styled("Esc: 閉じる", DIM)]);
    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut current: Vec<Span<'static>> = Vec::new();
    let mut used = 0;
    for item in items {
        let item_width: usize = item.iter().map(|span| span.content.width()).sum();
        if item_width > width && width >= 2 {
            // 1 項目だけでも幅に収まらないときは、キーを残して、ラベルを折り返す。
            if !current.is_empty() {
                lines.push(Line::from(std::mem::take(&mut current)));
            }
            let mut line_width = 0;
            for span in item {
                let mut chunk = String::new();
                for c in span.content.chars() {
                    let w = unicode_width::UnicodeWidthChar::width(c).unwrap_or(0);
                    if line_width + w > width && line_width > 0 {
                        if !chunk.is_empty() {
                            current.push(Span::styled(std::mem::take(&mut chunk), span.style));
                        }
                        lines.push(Line::from(std::mem::take(&mut current)));
                        line_width = 0;
                    }
                    chunk.push(c);
                    line_width += w;
                }
                if !chunk.is_empty() {
                    current.push(Span::styled(chunk, span.style));
                }
            }
            used = line_width;
            continue;
        }
        if !current.is_empty() && used + 1 + item_width > width {
            lines.push(Line::from(std::mem::take(&mut current)));
            used = 0;
        }
        if !current.is_empty() {
            current.push(Span::raw(" "));
            used += 1;
        }
        used += item_width;
        current.extend(item);
    }
    lines.push(Line::from(current));
    if lines.len() <= max_lines {
        return lines;
    }
    // 縦に収まらないほど折り返すときは、キーだけの短い表示にする。まだ収まらなければ空白も詰める。
    let keys = |gap: usize| {
        let mut compact: Vec<Line<'static>> = Vec::new();
        let mut current: Vec<Span<'static>> = Vec::new();
        let mut used = 0;
        for format in Format::ALL {
            let key = format!("[{}]", format.key());
            let need = key.len() + if used > 0 { gap } else { 0 };
            if used > 0 && used + need > width {
                compact.push(Line::from(std::mem::take(&mut current)));
                used = 0;
            }
            if used > 0 && gap > 0 {
                current.push(Span::raw(" ".repeat(gap)));
                used += gap;
            }
            used += key.len();
            current.push(Span::styled(key, Style::new().fg(ACCENT)));
        }
        compact.push(Line::from(current));
        compact
    };
    let spaced = keys(1);
    if spaced.len() <= max_lines {
        return spaced;
    }
    let tight = keys(0);
    if tight.len() <= max_lines {
        return tight;
    }
    // 1 行しかないときは、括弧も省いて、キーの文字だけを並べる。
    let letters: String = Format::ALL.iter().map(|format| format.key()).collect();
    vec![Line::styled(letters, Style::new().fg(ACCENT))]
}

/// 入力欄の送り先 (タイムラインかスレッド) で入力中の人。
fn typing_line(app: &App) -> Option<String> {
    let scope = match &app.target {
        Target::Reply(root_id) => Some(root_id.clone()),
        _ => None,
    };
    let users = app.typing.get(&scope).filter(|users| !users.is_empty())?;
    let names: Vec<_> = users
        .iter()
        .map(|user| sanitize_display(&user.display_name))
        .collect();
    Some(match names.as_slice() {
        [one] => format!(" {one} が入力中… "),
        [a, b] => format!(" {a}、{b} が入力中… "),
        _ => format!(" {} 人が入力中… ", names.len()),
    })
}

/// 状態欄に出す通知の行（なければ `None`）。長い通知（実行されたかもしれない警告と、下書きの戻し方
/// など）は、端末の幅で折り返して、`max_rows`（タイムラインと入力欄を残した高さ）まで出す。
fn status_notice(app: &App, width: usize, max_rows: usize) -> Option<Vec<Line<'static>>> {
    if matches!(app.mode, Mode::React { .. } | Mode::Search(_)) {
        return None;
    }
    let (notice, _) = app.notice.as_ref()?;
    let line = Line::styled(
        format!(" {}", sanitize_display(notice)),
        Style::new().fg(Color::Yellow),
    );
    let mut lines = timeline::wrap(line, width);
    lines.truncate(max_rows.max(1));
    Some(lines)
}

fn draw_keywords(frame: &mut Frame, app: &App) {
    let editor = &app.keywords;
    let device = |only| {
        if only {
            "端末通知 オフ"
        } else {
            "端末通知 オン"
        }
    };
    let width = frame.area().width.min(POPUP_WIDTH);
    let mut lines = Vec::new();
    if editor.failed {
        lines.push(Line::from("通信に失敗しました。r: 再読み込み / Esc: 戻る"));
    } else if editor.busy {
        lines.push(Line::from("通信中…"));
    }
    if let Some(draft) = &editor.draft {
        lines.push(Line::styled(format!("> {}▏", draft.word), ACCENT));
        lines.push(Line::from(device(draft.in_app_only)));
        if let Some(issue) = editor.issue() {
            lines.push(Line::from(issue));
        }
        lines.push(Line::styled(
            "Tab: 端末通知を切り替え / Enter: 追加 / Esc: 戻る",
            DIM,
        ));
    } else {
        lines.push(Line::from("端末通知をオフにしても、Zoo 内には届きます。"));
        lines.push(Line::from(
            "参加中のチャンネルのみ。大文字と小文字を区別します。DM・暗号化・ミュートは対象外です。",
        ));
        lines.push(Line::styled(
            "a: 追加 / j k: 選ぶ / Space: 端末通知を切り替え",
            DIM,
        ));
        lines.push(Line::styled("d: 削除 / r: 再読み込み / Esc: 閉じる", DIM));
        let inner = usize::from(width.saturating_sub(2)).max(1);
        let selected = editor
            .entries
            .get(editor.index)
            .map(|entry| {
                let label = format!("▶ {}  {}", device(entry.in_app_only), entry.word);
                timeline::wrap(Line::styled(label, ACCENT), inner)
            })
            .unwrap_or_default();
        let extra = selected.len().saturating_sub(1);
        let room = usize::from(frame.area().height)
            .saturating_sub(popup_rows(&lines, width) + extra + 2)
            .max(1);
        let first = (editor.index + 1).saturating_sub(room);
        for (i, entry) in editor.entries.iter().enumerate().skip(first).take(room) {
            if i == editor.index {
                // 操作対象の語は長くても全文を見せる。ほかの語は1行ずつ表示する。
                lines.extend_from_slice(&selected);
            } else {
                let row = Line::from(format!("  {}  {}", device(entry.in_app_only), entry.word));
                lines.push(timeline::wrap(row, inner).swap_remove(0));
            }
        }
    }
    draw_popup(
        frame,
        &format!("キーワード通知 ({}/10)", editor.entries.len()),
        lines,
    );
}

fn draw_status_editor(frame: &mut Frame, app: &App) {
    let editor = &app.status_editor;
    let now = jiff::Timestamp::now();
    let field = |field: Field, label: &str, value: String| {
        let focused = editor.field == field;
        let marker = if focused { "▶ " } else { "  " };
        let style = if focused {
            Style::new().fg(ACCENT)
        } else {
            Style::new()
        };
        Line::styled(format!("{marker}{label}: {value}"), style)
    };
    let caret = |field: Field| if editor.field == field { "▏" } else { "" };
    let expiry = editor.expiry();
    let until = expiry
        .at(now)
        .map(|at| expiry_label(at.to_zoned(jiff::tz::TimeZone::UTC).datetime()))
        .unwrap_or_else(|| "期限なし".into());
    let mut lines = vec![
        field(
            Field::Emoji,
            "絵文字",
            format!("{}{}", editor.emoji, caret(Field::Emoji)),
        ),
        field(
            Field::Text,
            "ステータス",
            format!("{}{}", editor.text, caret(Field::Text)),
        ),
        field(
            Field::Expiry,
            "期限",
            format!("◀ {} ▶ ({until})", expiry.label()),
        ),
        Line::styled(
            format!(
                "  {}/{STATUS_MAX_CHARS} 文字。絵文字は 🎉・tada・:name: で入力",
                editor.text.trim().chars().count()
            ),
            DIM,
        ),
    ];
    let focused = match editor.field {
        Field::Emoji => 0,
        Field::Text => 1,
        Field::Expiry => 2,
    };
    if editor.busy {
        lines.push(Line::from("保存中…"));
    } else if let Some(error) = &editor.error {
        lines.push(Line::styled(
            sanitize_display(error).into_owned(),
            Style::new().fg(Color::Red),
        ));
    } else if let Some(issue) = editor.issue(now) {
        lines.push(Line::styled(issue, Style::new().fg(Color::Yellow)));
    }
    let message = lines.len() - 1;
    // 409 の後は、サーバーに今保存されている値を入力の下に示す（期限は今の時点で判定する）。
    let mut conflict_lines = None;
    if let Some(current) = &editor.conflict {
        let start = lines.len();
        let utc = now.to_zoned(jiff::tz::TimeZone::UTC).datetime();
        let live = current.clone().live(utc);
        let (emoji, text, expires_at) = live.parts();
        let warn = Style::new().fg(Color::Yellow);
        lines.push(Line::styled("保存されている今のステータス:", warn));
        if emoji.is_empty() && text.is_empty() {
            lines.push(Line::styled("  未設定", warn));
        } else {
            let value = sanitize_display(&format!("{} {text}", short_emoji(emoji)))
                .trim()
                .to_owned();
            lines.push(Line::styled(format!("  {value}"), warn));
            let until = expires_at.map_or_else(|| "自動で解除しない".into(), expiry_label);
            lines.push(Line::styled(format!("  期限: {until}"), warn));
        }
        lines.push(Line::styled("  Ctrl+R: この内容を編集する", DIM));
        conflict_lines = Some((start, lines.len() - 1));
    }
    lines.push(Line::from(""));
    lines.push(Line::styled(
        "Tab: 項目を移動 / ←→: 期限を選ぶ / Enter: 保存",
        DIM,
    ));
    lines.push(Line::styled("Ctrl+D: ステータスを消す / Esc: やめる", DIM));
    lines.push(Line::styled(
        "ステータスは zoo のメンバーと、読み取りを許可した App に表示されます。",
        DIM,
    ));
    // 小さい端末では、長い本文の折り返しで期限や保存できない理由が枠の外に出ないよう、選択中の
    // 項目の末尾と理由の行までを見せる位置から表示する（選択中の項目の末尾を優先する）。
    let inner = usize::from(frame.area().width.min(POPUP_WIDTH).saturating_sub(2)).max(1);
    let room = usize::from(frame.area().height.saturating_sub(2)).max(1);
    let mut rows = Vec::new();
    let (mut focused_end, mut message_end) = (0, 0);
    let (mut conflict_start, mut conflict_end) = (0, 0);
    for (i, line) in lines.into_iter().enumerate() {
        if conflict_lines.is_some_and(|(start, _)| start == i) {
            conflict_start = rows.len();
        }
        rows.extend(timeline::wrap(line, inner));
        if conflict_lines.is_some_and(|(_, end)| end == i) {
            conflict_end = rows.len();
        }
        if i == focused {
            focused_end = rows.len();
        }
        if i == message {
            message_end = rows.len();
        }
    }
    let anchor = |body: usize| {
        if conflict_lines.is_some() {
            // 409 の後は、今の値を全文と期限、写す操作の案内まで見せる（入らなければ先頭から。
            // 残りと下書きは PgUp・PgDn で見る）。
            conflict_end.saturating_sub(body).min(conflict_start)
        } else {
            message_end
                .saturating_sub(body)
                .min(focused_end.saturating_sub(1))
        }
    };
    let rows = scrolled(rows, room, anchor, &editor.view);
    draw_popup(frame, "ステータス", rows);
}

/// 枠（`room` 行）に入らない行を、既定の位置（`anchor` に本文の行数を渡して決める）から
/// `scroll` だけずらして見せる。入らないときは、最後の行に PgUp・PgDn の案内と続きの有無（▲▼）を
/// 固定する（スクロールしても消えない）。
fn scrolled(
    mut rows: Vec<Line<'static>>,
    room: usize,
    anchor: impl FnOnce(usize) -> usize,
    scroll: &Scroll,
) -> Vec<Line<'static>> {
    let overflow = rows.len() > room;
    let body = if overflow {
        room.saturating_sub(1).max(1)
    } else {
        room
    };
    let anchor = anchor(body);
    let last = rows.len().saturating_sub(body).max(anchor);
    let first = anchor.saturating_add_signed(scroll.offset).min(last);
    scroll.drawn.set((anchor, first, last));
    rows.drain(..first);
    if overflow {
        let below = rows.len() > body;
        rows.truncate(body);
        let marks = match (first > 0, below) {
            (true, true) => " ▲▼",
            (true, false) => " ▲",
            (false, true) => " ▼",
            (false, false) => "",
        };
        rows.push(Line::styled(
            format!("PgUp・PgDn: スクロール{marks}"),
            Style::new().fg(ACCENT),
        ));
    }
    rows
}

fn draw_user_detail(frame: &mut Frame, app: &App, user_id: &str) {
    let mut lines = Vec::new();
    let user = app.store.user(user_id);
    // 名簿にいない相手（共通のチャンネルがない）は、開いたときに読んだプロフィールを使う。
    let outside = match (&app.outside.current, user) {
        (Some((id, state)), None) if id == user_id => Some(state),
        _ => None,
    };
    let display = match outside {
        Some(OutsideState::Loaded {
            name: Some(name), ..
        }) => sanitize_display(name).into_owned(),
        _ => app.store.display_name(user_id),
    };
    let mut name = vec![Span::styled(
        display,
        Style::new().add_modifier(Modifier::BOLD),
    )];
    if let Some(user) = user {
        name.push(Span::raw(format!(
            " (@{})",
            sanitize_display(&user.user_name)
        )));
        if user.is_bot {
            name.push(Span::styled(" [bot]", DIM));
        }
        if user.is_guest {
            name.push(Span::styled(" [ゲスト]", DIM));
        }
    }
    lines.push(Line::from(name));
    lines.push(Line::from(""));
    // 在席は記号と文字で示す。不明なら出さない。
    if let Some(presence) = app.presence_of(user_id) {
        lines.push(Line::from(vec![
            Span::raw("在席:"),
            presence_span(presence),
            Span::raw(format!(" {}", presence.label())),
        ]));
    }
    let status = match outside {
        Some(OutsideState::WaitingRoster | OutsideState::Loading) => {
            lines.push(Line::styled("ステータス: 読み込み中…", DIM));
            None
        }
        Some(OutsideState::Failed) => {
            lines.push(Line::styled(
                "ステータスを読み込めませんでした（r: 再試行）",
                Style::new().fg(Color::Red),
            ));
            None
        }
        Some(OutsideState::Loaded { status, .. }) => {
            let live = status.clone().live(now_utc());
            let (emoji, text, expires_at) = live.parts();
            Some((
                short_emoji(emoji),
                sanitize_display(text).into_owned(),
                expires_at,
            ))
        }
        None => app
            .store
            .user_status(user_id, now_utc())
            .map(|status| (status.emoji, status.text, status.expires_at)),
    };
    let unset_known = !matches!(
        outside,
        Some(OutsideState::WaitingRoster | OutsideState::Loading | OutsideState::Failed)
    );
    match status.filter(|(emoji, text, _)| !emoji.is_empty() || !text.is_empty()) {
        Some((emoji, text, expires_at)) => {
            let label = [emoji, text]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            lines.push(Line::from(format!("ステータス: {label}")));
            lines.push(Line::from(format!(
                "期限: {}",
                expires_at
                    .map(expiry_label)
                    .unwrap_or_else(|| "自動で解除しない".into())
            )));
        }
        None if unset_known => lines.push(Line::from("ステータス: 未設定")),
        None => {}
    }
    // 現地時刻。自分は本人の設定、相手は開いたときに読んだプロフィール。未設定・未取得なら省く。
    let own_zone = app.own.zone.zone.as_ref().filter(|_| user_id == app.me.id);
    let read = app
        .outside
        .zone
        .as_ref()
        .filter(|(id, _)| id == user_id && own_zone.is_none())
        .map(|(_, read)| read);
    let zone = match (own_zone, read) {
        (Some(own), _) => own.name.clone(),
        (None, Some(ZoneRead::Loaded(zone))) => zone.clone(),
        (None, Some(ZoneRead::Loading)) => {
            lines.push(Line::styled("現地時刻: 読み込み中…", DIM));
            None
        }
        (None, Some(ZoneRead::Failed)) => {
            lines.push(Line::from("現地時刻を読み込めませんでした（r: 再試行）"));
            None
        }
        (None, None) => None,
    };
    if let Some(zone) = zone {
        lines.push(Line::from(format!(
            "現地時刻: {}",
            sanitize_display(&zone::local_time_label(
                jiff::Timestamp::now(),
                &zone,
                &jiff::tz::TimeZone::system(),
            ))
        )));
    }
    if let Some(own) = own_zone {
        lines.push(Line::styled(
            if own.automatic {
                // 自動の値は、最後に端末の設定が変わったどの端末のものでもありうる。
                "タイムゾーン: 自動"
            } else {
                "タイムゾーン: 手動"
            },
            DIM,
        ));
        lines.push(Line::styled(
            "タイムゾーンと現地時刻は zoo の全員に表示され、地域を推測できます。自動と手動は Web などの設定の「アカウントとプロフィール」で切り替えます。",
            DIM,
        ));
    }
    lines.push(Line::from(""));
    if user_id == app.me.id {
        lines.push(Line::styled(
            "s: ステータスを編集 / A: 在席と通知 / Esc: 閉じる",
            DIM,
        ));
    } else {
        lines.push(Line::styled("Esc: 閉じる", DIM));
    }
    // 狭い端末で長い本文を折り返すと期限が枠の外に出るため、先頭から見せて PgUp・PgDn で続きを読む。
    let inner = usize::from(frame.area().width.min(POPUP_WIDTH).saturating_sub(2)).max(1);
    let room = usize::from(frame.area().height.saturating_sub(2)).max(1);
    let rows = lines
        .into_iter()
        .flat_map(|line| timeline::wrap(line, inner))
        .collect();
    draw_popup(
        frame,
        "ユーザーの詳細",
        scrolled(rows, room, |_| 0, &app.user_detail),
    );
}

/// 在席の記号。アクティブは緑の丸、離席は灰色の輪。
fn presence_span(presence: Presence) -> Span<'static> {
    let color = match presence {
        Presence::Active => Color::Green,
        Presence::Away => Color::DarkGray,
    };
    Span::styled(format!(" {}", presence.mark()), Style::new().fg(color))
}

/// 本人メニュー（在席の手動切替と通知の一時停止）。
fn draw_own_menu(frame: &mut Frame, app: &App) {
    let now = jiff::Timestamp::now();
    let own = &app.own;
    let mut name = vec![Span::styled(
        sanitize_display(&app.me.display_name).to_string(),
        Style::new().add_modifier(Modifier::BOLD),
    )];
    if let Some(presence) = own.presence {
        name.push(presence_span(presence));
        name.push(Span::raw(format!(" {}", presence.label())));
    }
    let mut lines = vec![Line::from(name)];
    // 本人の設定を読むまでは、オンともオフとも示さない（読み込みは失敗しても再試行する）。
    lines.push(Line::from(match own.dnd_at(now) {
        Some(until) => format!("通知: オフ（{} まで）", clock_label(until)),
        None if own.profile.is_none() => "通知: 確認中…".to_owned(),
        None => "通知: オン".to_owned(),
    }));
    lines.push(Line::from(""));
    let actions = own.actions(now);
    let choice = own.menu.selected(&actions);
    let first = lines.len();
    for (i, action) in actions.iter().enumerate() {
        let (marker, style) = if Some(i) == choice {
            ("▶ ", Style::new().fg(ACCENT).add_modifier(Modifier::BOLD))
        } else {
            ("  ", Style::new())
        };
        lines.push(Line::styled(format!("{marker}{}", action.label()), style));
    }
    let mut tail = vec![Line::from("")];
    if own.menu.busy {
        tail.push(Line::styled("保存しています…", DIM));
    }
    if let Some(error) = &own.menu.error {
        tail.push(Line::styled(error.clone(), Style::new().fg(Color::Red)));
    }
    tail.push(Line::styled("j k: 選ぶ / Enter: 変更 / Esc: 閉じる", DIM));
    // 小さい端末では、保存の状態・エラー・案内を残し、選んでいる操作が見える所まで上を削る。
    let width = POPUP_WIDTH.min(frame.area().width);
    let room = usize::from(frame.area().height.saturating_sub(2));
    if popup_rows(&lines, width) + popup_rows(&tail, width) > room {
        tail.remove(0);
        let keep = room.saturating_sub(popup_rows(&tail, width));
        let target = choice.map_or(first, |i| first + i);
        let mut start = 0;
        while start < target && popup_rows(&lines[start..=target], width) > keep {
            start += 1;
        }
        let mut end = target + 1;
        while end < lines.len() && popup_rows(&lines[start..=end], width) <= keep {
            end += 1;
        }
        lines.truncate(end);
        lines.drain(..start);
    }
    lines.extend(tail);
    draw_popup(frame, "在席と通知", lines);
}

fn draw_inbox(frame: &mut Frame, app: &App, index: usize) {
    let room = usize::from(frame.area().height).saturating_sub(4).max(1);
    let width = usize::from(frame.area().width.min(POPUP_WIDTH).saturating_sub(2)).max(1);
    let first = index.saturating_sub(room - 1);
    let mut lines = Vec::new();
    for (i, id) in app
        .unread_messages
        .iter()
        .enumerate()
        .skip(first)
        .take(room)
    {
        let Some(row) = app.store.notification(id) else {
            continue;
        };
        let Some(channel) = app.store.channel(&row.channel_id) else {
            continue;
        };
        let kind = match row.notification_type.as_str() {
            "mention" => "メンション",
            "keyword" => "キーワード",
            "reply" => "返信",
            "reaction" => "リアクション",
            "dm" => "DM",
            _ => "投稿",
        };
        let quiet = if row.in_app_only {
            "（Zoo 内のみ）"
        } else {
            ""
        };
        let actor = app.store.display_name(&row.actor_id);
        let channel = app.store.channel_label(channel, &app.me.id);
        let time = timeline::local(row.created_at)
            .map(|local| local.strftime("%m/%d %H:%M").to_string())
            .unwrap_or_default();
        let marker = if i == index { "▶ " } else { "  " };
        let style = if i == index {
            Style::new().fg(ACCENT).add_modifier(Modifier::BOLD)
        } else {
            Style::new()
        };
        // 通知のプレビューから本文を取り出さない。閲覧できる本文は開いた先で表示する。
        let line = Line::styled(
            format!("{marker}{kind}{quiet}  {actor}  {channel}  {time}"),
            style,
        );
        lines.push(timeline::wrap(line, width).swap_remove(0));
    }
    if lines.is_empty() {
        lines.push(Line::from(if app.inbox_ready() {
            "未読のメッセージ通知はありません"
        } else {
            "通知を同期しています"
        }));
    }
    lines.push(Line::from(""));
    lines.push(Line::styled("j k: 選ぶ / Enter: 開く / Esc: 閉じる", DIM));
    draw_popup(
        frame,
        &format!("未読の通知 ({})", app.unread_messages.len()),
        lines,
    );
}

fn draw_status(frame: &mut Frame, app: &App, area: Rect) {
    let line = if let Mode::React { input, .. } = &app.mode {
        Line::from(vec![
            Span::styled(" リアクション: ", Style::new().fg(ACCENT)),
            Span::raw(input.clone()),
            Span::styled("▏", Style::new().fg(ACCENT)),
            Span::styled(
                "  例: thumbsup, :tada:, 👍  Enter: 付ける/外す / Esc: やめる",
                DIM,
            ),
        ])
    } else if let Mode::Search(query) = &app.mode {
        Line::from(vec![
            Span::styled(" 検索: ", Style::new().fg(ACCENT)),
            Span::raw(query.clone()),
            Span::styled("▏", Style::new().fg(ACCENT)),
            Span::styled("  Enter: 開く / Esc: やめる", DIM),
        ])
    } else {
        let mut spans = vec![Span::styled(
            format!(
                " {} (@{})",
                sanitize_display(&app.me.display_name),
                sanitize_display(&app.me.user_name)
            ),
            DIM,
        )];
        // 自分の在席と、通知の一時停止の期限。
        if let Some(presence) = app.own.presence {
            spans.push(presence_span(presence));
            spans.push(Span::styled(format!(" {}", presence.label()), DIM));
        }
        if let Some(until) = app.own.dnd_at(jiff::Timestamp::now()) {
            spans.push(Span::styled(
                format!(" 通知オフ（{} まで）", clock_label(until)),
                Style::new().fg(Color::Yellow),
            ));
        }
        // 自分のステータス。長い文は先頭だけにする（全文は U で見る）。
        match app.store.user_status(&app.me.id, now_utc()) {
            Some(status) => {
                let text: String = status.text.chars().take(20).collect();
                let more = if status.text.chars().count() > 20 {
                    "…"
                } else {
                    ""
                };
                let label = [short_emoji(&status.emoji), format!("{text}{more}")]
                    .into_iter()
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                spans.push(Span::raw(format!(" {label}")));
            }
            None => spans.push(Span::styled("  s: ステータス", DIM)),
        }
        if !app.unread_messages.is_empty() {
            spans.push(Span::styled(
                format!("  n: 未読 {}", app.unread_messages.len()),
                Style::new().fg(ACCENT),
            ));
        }
        if app.omikuji_year.is_some() {
            spans.push(Span::styled(
                "  O: おみくじ",
                Style::new().fg(Color::Yellow),
            ));
        }
        if app.store.invalid_rows > 0 {
            spans.push(Span::styled(
                format!("  読めない行: {}", app.store.invalid_rows),
                Style::new().fg(Color::Red),
            ));
        }
        if let Some(version) = &app.update_available {
            spans.push(Span::styled(
                format!("  新しい版 v{version} があります"),
                Style::new().fg(Color::Green),
            ));
        }
        match app.encryption.status {
            Some(E2eeStatus::NotSetUp) => spans.push(Span::styled(
                "  暗号化: 未設定 (E)",
                Style::new().fg(Color::Yellow),
            )),
            Some(E2eeStatus::Locked(_)) => spans.push(Span::styled(
                "  暗号化: 解錠が必要 (E)",
                Style::new().fg(Color::Yellow),
            )),
            _ => {}
        }
        spans.push(Span::styled("  ?: ヘルプ  q: 終了", DIM));
        Line::from(spans)
    };
    frame.render_widget(Paragraph::new(line), area);
}

fn draw_omikuji(frame: &mut Frame, app: &App) {
    let Some(year) = app.omikuji_year else {
        return;
    };
    let rank = zoo2_client_core::omikuji::rank(&app.me.id, year);
    let red = Style::new().fg(Color::Red).add_modifier(Modifier::BOLD);
    let gold = Style::new().fg(Color::Yellow);
    draw_popup(
        frame,
        "元旦おみくじ",
        vec![
            Line::styled("          ＼  │  ／", gold),
            Line::styled("       ───  ☀  ───", gold.add_modifier(Modifier::BOLD)),
            Line::styled("          ／  │  ＼", gold),
            Line::from(""),
            Line::styled(format!("   {year}年 元旦おみくじ"), red),
            Line::styled("   今年の運勢を占いました。何度でも見られます。", DIM),
            Line::from(""),
            Line::styled(format!("        ──  {}  ──", rank.label()), red),
            Line::from(""),
            Line::from(format!("   {}", rank.message())),
            Line::from(""),
            Line::styled("   今年もよい一年になりますように", DIM),
            Line::styled("   Enter / Esc: とじる", DIM),
        ],
    );
}

const HELP: &[(&str, &str)] = &[
    ("Tab / Shift+Tab", "ペインを移動"),
    ("j k / ↓ ↑", "選択を移動"),
    ("g / G", "先頭 / 末尾へ"),
    ("Ctrl+D / Ctrl+U", "長いメッセージの中を下 / 上へ"),
    ("Enter", "チャンネルを開く / スレッドを開く"),
    ("Esc", "選択を外す / スレッドを閉じる"),
    ("o", "選択中のメッセージのリンクを開く"),
    ("f", "選択中のメッセージを転送する"),
    ("a", "選択中のメッセージに App のショートカットを使う"),
    ("i", "書く (スレッドでは返信)"),
    ("@@名前", "温かいメンション (Zoo 内だけに通知)"),
    ("Ctrl+T (入力中)", "書式のツールバーを開く (b i s l q c k)"),
    (
        "/ (入力欄の先頭)",
        "App のコマンドを補完 (Tab / Enter で入れる)",
    ),
    ("e", "自分のメッセージを編集"),
    ("d", "自分のメッセージを削除"),
    ("r", "リアクションを付ける / 外す"),
    ("p", "ピン留め / 解除"),
    ("[ / ] / Alt+↑↓", "ピン留めを上 / 下へ (ピン留め選択中)"),
    ("J / L", "チャンネル・スレッドに参加 / 退出"),
    ("n", "未読のメッセージ通知を開く"),
    ("K", "キーワード通知の追加・届け先の変更・削除"),
    ("s", "自分のステータスを設定 / 消す"),
    ("U", "ユーザーの詳細 (投稿者 / DM の相手 / 自分)"),
    ("A", "在席（離席中 / アクティブ）と通知の一時停止・再開"),
    ("N", "通知レベルを変更 (すべて / メンション / ミュート)"),
    ("Y", "カスタム絵文字を同期"),
    ("/", "チャンネル・スレッドを検索"),
    ("S / Ctrl+F", "メッセージ・ファイルを全文検索"),
    ("u", "選択中のスレッドを再開"),
    ("c / m", "チャンネル / DM を作る (Tab で暗号化)"),
    ("V", "暗号化チャンネルの配布先の詳細"),
    ("R", "送れなかった本文を入力欄に戻す"),
    ("E", "暗号化（初回設定・解錠）"),
    ("D", "端末と検証（失効・再検証・絵文字の検証）"),
];

const OMIKUJI_HELP: (&str, &str) = ("O", "元旦のおみくじを見る");
const HELP_END: &[(&str, &str)] = &[("q / Ctrl+C", "終了")];

fn draw_help(frame: &mut Frame, scroll: usize, show_omikuji: bool) -> usize {
    // 折り返した後の行で移動し、端末の高さが変わった時も末尾を越えないようにする。
    let width = usize::from(frame.area().width.min(POPUP_WIDTH).saturating_sub(2)).max(1);
    let room = usize::from(frame.area().height.saturating_sub(2)).max(1);
    let lines: Vec<_> = HELP
        .iter()
        .chain(show_omikuji.then_some(&OMIKUJI_HELP))
        .chain(HELP_END.iter())
        .flat_map(|(key, action)| {
            let line = Line::from(vec![
                Span::styled(format!("{key:<16}"), Style::new().fg(ACCENT)),
                Span::raw(*action),
            ]);
            timeline::wrap(line, width)
        })
        .collect();
    let scroll = scroll.min(lines.len().saturating_sub(room));
    let title = if lines.len() > room {
        "キー操作  j/k で移動  g/G で先頭/末尾"
    } else {
        "キー操作"
    };
    draw_popup(
        frame,
        title,
        lines.into_iter().skip(scroll).take(room).collect(),
    );
    scroll
}

/// 暗号化の画面（#360）。
fn draw_encryption(frame: &mut Frame, app: &mut App) {
    let encryption = &app.encryption;
    let key = |text: &str| Span::styled(text.to_owned(), Style::new().fg(ACCENT));
    let warn = |text: String| Line::styled(text, Style::new().fg(Color::Yellow));
    let error = |text: String| Line::styled(text, Style::new().fg(Color::Red));
    let mut lines: Vec<Line<'static>> = Vec::new();
    match &encryption.screen {
        Screen::Loading => lines.push(Line::from("状態を読んでいます…")),
        Screen::Unavailable(message) => {
            lines.push(error(message.clone()));
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                key("Enter"),
                Span::raw(": 読み直す / "),
                key("Esc"),
                Span::raw(": 閉じる"),
            ]));
        }
        Screen::NotSetUp => {
            lines.push(Line::from(
                "暗号化チャンネルを使うには、最初に鍵を作ります。",
            ));
            lines.push(Line::from(
                "リカバリーキーを表示するので、控えてください。新しい端末の解錠に使います。",
            ));
            lines.push(Line::from(
                "保存の直前に、ブラウザーでログインし直します（再認証）。",
            ));
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                key("Enter"),
                Span::raw(": 初回設定を始める / "),
                key("Esc"),
                Span::raw(": 閉じる"),
            ]));
        }
        Screen::RecoveryKey(recovery_key) => {
            lines.push(Line::from(
                "リカバリーキー（紙やパスワードマネージャーに控えてください）:",
            ));
            lines.push(Line::from(""));
            lines.push(Line::styled(
                format!("  {}", recovery_key.as_str()),
                Style::new().fg(Color::Green).add_modifier(Modifier::BOLD),
            ));
            lines.push(Line::from(""));
            lines.push(Line::from(
                "このキーをなくし、ほかに解錠できる端末もないと、暗号化したメッセージを読めなくなります。",
            ));
            lines.push(Line::from(
                "この画面を閉じると、このキーは二度と表示しません。",
            ));
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                key("y"),
                Span::raw(": 控えたので保存する / "),
                key("Esc"),
                Span::raw(": やめる"),
            ]));
        }
        Screen::Reauth { url, port } => {
            lines.push(Line::from(
                "ブラウザーでログインし直してください（再認証）。",
            ));
            match (url, port) {
                (Some(url), Some(port)) => {
                    if !encryption.over_ssh {
                        lines.push(Line::from(
                            "ブラウザーが開かないときは、次の URL を開いてください。",
                        ));
                    }
                    lines.push(Line::from(""));
                    lines.push(Line::styled(url.clone(), Style::new().fg(ACCENT)));
                    lines.push(Line::from(""));
                    if encryption.over_ssh {
                        for line in reauth::ssh_guidance(*port) {
                            lines.push(warn(line));
                        }
                        lines.push(Line::from(""));
                    }
                    lines.push(Line::styled(
                        format!(
                            "戻り先: http://127.0.0.1:{port}/callback（この端末で待っています）"
                        ),
                        DIM,
                    ));
                }
                _ => lines.push(Line::from("準備しています…")),
            }
            lines.push(Line::from(vec![
                key("Esc"),
                Span::raw(": 再認証をやめる（鍵はそのまま）"),
            ]));
        }
        Screen::Working(message) => lines.push(Line::from(*message)),
        Screen::Locked {
            reason,
            input,
            error: message,
        } => {
            lines.push(Line::from(match reason {
                LockReason::New => "この端末はまだ解錠していません。",
                LockReason::Resume => "初回設定が途中です。リカバリーキーで開け直して続けます。",
                LockReason::Mismatch => "鍵が変わりました。リカバリーキーで解錠し直してください。",
            }));
            lines.push(Line::from(
                "リカバリーキーを入力してください（空白は無視します）。",
            ));
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                Span::raw("> "),
                Span::raw(input.as_str().to_owned()),
                Span::styled("▏", Style::new().fg(ACCENT)),
            ]));
            if let Some(message) = message {
                lines.push(Line::from(""));
                lines.push(error(message.clone()));
            }
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                key("Enter"),
                Span::raw(": 解錠する / "),
                key("Ctrl+U"),
                Span::raw(": 消す / "),
                key("Esc"),
                Span::raw(": 閉じる"),
            ]));
        }
        Screen::NeedsReauth => {
            lines.push(Line::from(
                "解錠しました。初回設定の続きを保存するには、再認証が必要です。",
            ));
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                key("Enter"),
                Span::raw(": 再認証して保存する / "),
                key("Esc"),
                Span::raw(": 閉じる"),
            ]));
        }
        Screen::SaveFailed { message, retry } => {
            lines.push(error(message.clone()));
            lines.push(Line::from(""));
            if *retry {
                lines.push(Line::from(vec![
                    key("Enter"),
                    Span::raw(": 同じ鍵のまま、再認証して保存し直す / "),
                    key("Esc"),
                    Span::raw(": 閉じる"),
                ]));
            } else {
                lines.push(Line::from(vec![
                    key("Enter"),
                    Span::raw(": 読み直す / "),
                    key("Esc"),
                    Span::raw(": 閉じる"),
                ]));
            }
        }
        Screen::Stopped(message) => {
            lines.push(error(message.clone()));
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                key("Enter"),
                Span::raw(": 読み直す / "),
                key("Esc"),
                Span::raw(": 閉じる"),
            ]));
        }
        Screen::Unlocked => {
            lines.push(Line::from("この端末は解錠済みです。"));
            lines.push(Line::from(""));
            lines.push(Line::from(vec![
                key("Enter"),
                Span::raw(" / "),
                key("Esc"),
                Span::raw(": 閉じる"),
            ]));
        }
    }
    // リカバリーキーを全部表示できない（端末が小さい）ときは、キーを出さずに広げるよう求め、保存にも
    // 進めない（見えていないキーを控えたことにしない）。
    if matches!(app.encryption.screen, Screen::RecoveryKey(_)) {
        let width = ENCRYPTION_POPUP_WIDTH.min(frame.area().width);
        let fits = popup_rows(&lines, width) + 2 <= usize::from(frame.area().height);
        app.encryption.recovery_key_shown = fits;
        if !fits {
            lines = vec![
                error("端末が小さいため、リカバリーキーを全部表示できません。".into()),
                Line::from("端末を広げてください（広げるまで保存には進めません）。"),
                Line::from(vec![key("Esc"), Span::raw(": やめる")]),
            ];
        }
    }
    draw_popup_sized(frame, "暗号化", lines, ENCRYPTION_POPUP_WIDTH);
}

const ENCRYPTION_POPUP_WIDTH: u16 = 76;

/// 幅 `width` の枠に入れたときの行数（枠を除く）。単語の区切りで折り返すと 1 行増えうるので、
/// 折り返す行には 1 行足す。
fn popup_rows(lines: &[Line<'_>], width: u16) -> usize {
    let inner = usize::from(width.saturating_sub(2)).max(1);
    lines
        .iter()
        .map(|line| {
            let width = line.width();
            if width <= inner {
                1
            } else {
                width.div_ceil(inner) + 1
            }
        })
        .sum()
}

const POPUP_WIDTH: u16 = 56;

fn draw_popup(frame: &mut Frame, title: &str, lines: Vec<Line<'static>>) {
    draw_popup_sized(frame, title, lines, POPUP_WIDTH);
}

fn draw_popup_sized(frame: &mut Frame, title: &str, lines: Vec<Line<'static>>, width: u16) {
    let width = width.min(frame.area().width);
    // 折り返す行（再認証の URL など）も入る高さにする。
    let rows = popup_rows(&lines, width);
    let height = (rows as u16).saturating_add(2).min(frame.area().height);
    let area = Rect {
        x: frame.area().width.saturating_sub(width) / 2,
        y: frame.area().height.saturating_sub(height) / 2,
        width,
        height,
    };
    frame.render_widget(Clear, area);
    let block = pane(Line::from(format!(" {title} ")), true);
    frame.render_widget(
        Paragraph::new(lines)
            .wrap(Wrap { trim: false })
            .block(block),
        area,
    );
}

#[cfg(test)]
mod tests {
    use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
    use ratatui::{Terminal, backend::TestBackend};
    use serde_json::{Value, json};
    use tokio::sync::mpsc;
    use unicode_width::UnicodeWidthStr;

    use super::*;
    use crate::{
        api::{ApiClient, Me, ReadState, ThreadSummary, TypingUser},
        electric::{Batch, Change, LinkedEvent, ShapeEvent},
        http::Credentials,
        ui::{
            app::{AppEvent, REPLY_DRAFT_KEEPS_PLACE},
            encryption::EncryptionEvent,
        },
    };
    use zoo2_client_core::electric::LOAD_TIMEOUT;
    use zoo2_client_core::links::LinkState;

    fn batch(rows: Vec<(&str, Value)>) -> Batch {
        Batch {
            reset: false,
            changes: rows
                .into_iter()
                .map(|(key, row)| Change::Upsert {
                    key: key.into(),
                    row: row.as_object().unwrap().clone(),
                })
                .collect(),
            up_to_date: true,
        }
    }

    fn app() -> App {
        // 接続できない宛先なので、シェイプの購読は再試行を続けるだけで画面には影響しない。
        let base = "http://127.0.0.1:9".to_string();
        let http = reqwest::Client::new();
        let credentials = Credentials::Dev("u1".into());
        let api = ApiClient::new(http.clone(), &base, credentials.clone());
        let me = Me {
            is_admin: false,
            id: "u1".into(),
            user_name: "alice".into(),
            display_name: "Alice".into(),
        };
        let (shape_tx, _) = mpsc::unbounded_channel();
        let (app_tx, _) = mpsc::unbounded_channel();
        let mut app = App::new(api, http, base, credentials, me, shape_tx, app_tx);

        let feed =
            |app: &mut App, id: ShapeId, rows| app.on_shape(ShapeEvent::Batch(id, batch(rows)));
        feed(
            &mut app,
            ShapeId::Channels,
            vec![
                (
                    "c1",
                    json!({ "id": "c1", "channel_name": "general", "is_private": "f", "description": "雑談" }),
                ),
                (
                    "c2",
                    json!({ "id": "c2", "channel_name": "secret", "is_private": "t" }),
                ),
            ],
        );
        feed(
            &mut app,
            ShapeId::Users,
            vec![
                (
                    "u1",
                    json!({ "id": "u1", "user_name": "alice", "display_name": "Alice" }),
                ),
                (
                    "u2",
                    json!({ "id": "u2", "user_name": "bob", "display_name": "Bob", "is_bot": "t" }),
                ),
            ],
        );
        feed(
            &mut app,
            ShapeId::ChannelUsers,
            vec![("m", json!({ "user_id": "u1", "channel_id": "c1" }))],
        );
        feed(
            &mut app,
            ShapeId::Reactions("c1".into()),
            vec![
                (
                    "x1",
                    json!({ "id": "x1", "message_id": "m1", "user_id": "u1", "emoji": "👍",
                               "created_at": "2026-11-01 03:02:00" }),
                ),
                (
                    "x2",
                    json!({ "id": "x2", "message_id": "m1", "user_id": "u2", "emoji": "👍",
                               "created_at": "2026-11-01 03:03:00" }),
                ),
            ],
        );
        feed(
            &mut app,
            ShapeId::Messages("c1".into()),
            vec![
                (
                    "m1",
                    json!({ "id": "m1", "user_id": "u2", "channel_id": "c1",
                               "content": "**hello** @alice", "created_at": "2026-11-01 03:00:00" }),
                ),
                (
                    "r1",
                    json!({ "id": "r1", "user_id": "u1", "channel_id": "c1", "content": "返信です",
                               "created_at": "2026-11-01 03:01:00", "parent_id": "m1" }),
                ),
            ],
        );
        app
    }

    #[tokio::test]
    async fn keyword_dialog_and_inbox_open_the_matching_post_without_showing_the_saved_term() {
        let mut app = app();
        press(&mut app, KeyCode::Char('K'));
        app.on_app_event(AppEvent::KeywordResult(Some(vec![
            crate::api::NotificationKeyword {
                word: "内部用語".to_owned(),
                in_app_only: true,
            },
        ])));
        let screen = render(&mut app);
        assert!(screen.contains("キーワード通知 (1/10)"), "{screen}");
        assert!(screen.contains("端末通知 オフ  内部用語"), "{screen}");
        assert_eq!(screen.matches("内部用語").count(), 1);
        press(&mut app, KeyCode::Char('a'));
        app.on_terminal_event(Event::Paste("勉強会".into()));
        assert!(render(&mut app).contains("端末通知 オン"));
        press(&mut app, KeyCode::Tab);
        assert!(render(&mut app).contains("端末通知 オフ"));
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Esc);
        app.on_shape(ShapeEvent::Batch(ShapeId::Notifications, batch(vec![("n1", json!({
            "id":"1","user_id":"u1","actor_id":"u2","channel_id":"c1","message_id":"m1",
            "notification_type":"keyword","in_app_only":"t","is_read":"f","created_at":"2026-11-01 03:04:00",
        }))])));
        press(&mut app, KeyCode::Char('n'));
        let screen = render(&mut app);
        assert!(screen.contains("キーワード（Zoo 内のみ）"), "{screen}");
        assert!(!screen.contains("内部用語"));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.current.as_deref(), Some("c1"));
        assert_eq!(app.selected.as_deref(), Some("m1"));
    }

    #[tokio::test]
    async fn unread_inbox_keeps_the_selected_reply_when_another_notification_arrives() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        let notice = |id: &str, user: &str, channel: &str, kind: &str, quiet: bool| {
            json!({"id":id,"user_id":user,"actor_id":"u2","channel_id":channel,
                "message_id":if quiet { "r1" } else { "m1" }, "notification_type":kind,
                "in_app_only":quiet,"is_read":"false","created_at":"2026-11-01 03:04:00",
                "display_data":{"content":"private preview"}})
        };
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Notifications,
            batch(vec![
                ("k1", notice("1", "u1", "c1", "mention", true)),
                ("k2", notice("2", "u1", "c2", "mention", true)),
                ("k3", notice("3", "u2", "c1", "mention", false)),
            ]),
        ));
        assert!(render(&mut app).contains("n: 未読 1"));
        press(&mut app, KeyCode::Char('n'));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Notifications,
            batch(vec![("k4", notice("4", "u1", "c1", "keyword", false))]),
        ));
        let screen = render(&mut app);
        assert!(screen.contains("未読の通知 (2)"), "{screen}");
        assert!(
            screen.contains("▶ メンション（Zoo 内のみ）  Bob  #general"),
            "{screen}"
        );
        assert!(screen.contains("キーワード  Bob  #general"), "{screen}");
        assert!(!screen.contains("private preview"));
        app.read_visible_notifications(Instant::now());
        assert!(app.notice_deadline().is_none());
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.focus, Focus::Thread);
        let thread = app.thread.as_ref().unwrap();
        assert_eq!(thread.root_id, "m1");
        assert_eq!(thread.selected.as_deref(), Some("r1"));
    }

    async fn expect_notice_read(server: &wiremock::MockServer, id: &str) -> wiremock::MockGuard {
        use wiremock::{
            Mock, ResponseTemplate,
            matchers::{body_json, method, path},
        };
        Mock::given(method("POST"))
            .and(path("/api/notifications/read"))
            .and(body_json(json!({"ids":[id]})))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"txid":"1"})))
            .expect(1)
            .mount_as_scoped(server)
            .await
    }

    #[tokio::test]
    async fn inbox_reads_a_visible_post_after_leaving_a_public_channel() {
        let server = wiremock::MockServer::start().await;
        let receipt = expect_notice_read(&server, "public").await;
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Notifications,
            batch(vec![(
                "n1",
                json!({"id":"public","user_id":"u1","actor_id":"u2","channel_id":"c1",
                    "message_id":"m1","notification_type":"mention","in_app_only":true,
                    "is_read":"false","created_at":"2026-11-01 03:04:00"}),
            )]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::ChannelUsers,
            Batch {
                changes: vec![Change::Delete { key: "m".into() }],
                ..batch(vec![])
            },
        ));
        assert!(!app.store.is_member("c1", "u1"));
        app.api = ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Dev("u1".into()),
        );
        press(&mut app, KeyCode::Char('n'));
        assert!(render(&mut app).contains("#general"));
        press(&mut app, KeyCode::Enter);
        assert!(render(&mut app).contains("hello"));
        let now = Instant::now();
        app.read_visible_notifications(now);
        let deadline = now + std::time::Duration::from_millis(400);
        assert_eq!(app.notice_deadline(), Some(deadline));
        app.read_visible_notifications(deadline);
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            receipt.wait_until_satisfied(),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn timed_reads_only_send_visible_bodies_after_focus_returns() {
        let server = wiremock::MockServer::start().await;
        let receipt = expect_notice_read(&server, "visible").await;
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        app.api = ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Dev("u1".into()),
        );
        let notice = |id: &str, message: &str| {
            json!({"id":id,"user_id":"u1","actor_id":"u2","channel_id":"c1","message_id":message,
            "notification_type":"reaction","is_read":"false","created_at":"2026-11-01 03:04:00"})
        };
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Notifications,
            batch(vec![
                ("n1", notice("visible", "m1")),
                ("n2", notice("child", "r1")),
            ]),
        ));
        render(&mut app);
        let now = Instant::now();
        app.read_visible_notifications(now);
        assert!(app.notice_deadline().is_some());
        app.on_terminal_event(Event::FocusLost);
        app.read_visible_notifications(now + std::time::Duration::from_secs(1));
        assert!(app.notice_deadline().is_none());
        app.on_terminal_event(Event::FocusGained);
        render(&mut app);
        app.read_visible_notifications(now + std::time::Duration::from_secs(2));
        let deadline = app.notice_deadline().unwrap();
        app.read_visible_notifications(deadline);
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            receipt.wait_until_satisfied(),
        )
        .await
        .unwrap();
    }

    #[test]
    fn far_from_latest_counts_messages_below_the_screen() {
        assert_eq!(RETURN_TO_LATEST_THRESHOLD, 100);
        assert!(!is_far_from_latest(900, 1000));
        assert!(is_far_from_latest(899, 1000));
        assert!(!is_far_from_latest(0, 0));
        assert!(!is_far_from_latest(5, 3));
    }

    #[tokio::test]
    async fn scrolling_far_from_latest_shows_the_jump_hint() {
        let mut app = app();
        let rows: Vec<(String, serde_json::Value)> = (0..300)
            .map(|i| {
                let id = format!("far-{i:03}");
                let row = json!({ "id": id, "user_id": "u2", "channel_id": "c1",
                    "content": format!("message {i}"),
                    "created_at": format!("2026-11-02 {:02}:{:02}:00", i / 60, i % 60) });
                (id, row)
            })
            .collect();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(
                rows.iter()
                    .map(|(id, row)| (id.as_str(), row.clone()))
                    .collect(),
            ),
        ));
        app.current = Some("c1".into());
        app.focus = Focus::Messages;
        // 最新を表示しているうちは出さない。
        assert!(!render(&mut app).contains("最新のメッセージへ"));
        // 下に 100 件未満しか隠れていなければ出さない。
        app.selected = Some("far-250".into());
        assert!(!render(&mut app).contains("最新のメッセージへ"));
        app.selected = Some("far-150".into());
        let screen = render(&mut app);
        assert!(screen.contains("G: 最新のメッセージへ"), "{screen}");
        // `G` がメッセージ欄に効かないあいだ（ほかの欄にフォーカスがある、入力中）は案内しない。
        app.focus = Focus::Sidebar;
        assert!(!render(&mut app).contains("最新のメッセージへ"));
        app.focus = Focus::Messages;
        app.mode = Mode::Insert;
        assert!(!render(&mut app).contains("最新のメッセージへ"));
        app.mode = Mode::Normal;
        assert!(render(&mut app).contains("G: 最新のメッセージへ"));
        // G で末尾へ移ると消える。
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('G'),
            KeyModifiers::NONE,
        )));
        assert!(!render(&mut app).contains("最新のメッセージへ"));

        // 検証のダイアログが開いている間は、G がダイアログに渡るので案内しない。
        app.selected = Some("far-150".into());
        assert!(render_sized(&mut app, 100, 40).contains("G: 最新のメッセージへ"));
        let (_tx, stores) = tokio::sync::watch::channel(None);
        app.attach_encryption(crate::ui::encryption::E2eeContext {
            oidc: None,
            stores,
            crypto_root: None,
            events: None,
        });
        app.on_app_event(AppEvent::Verification(
            crate::e2ee::verification::VerificationEvent::View(sas_view(
                zoo_crypto::SasPhase::Incoming,
            )),
        ));
        assert!(app.devices.has_open_verification());
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.focus, Focus::Messages);
        let screen = render_sized(&mut app, 100, 40);
        assert!(screen.contains("さんが検証を求めています"), "{screen}");
        assert!(!screen.contains("最新のメッセージへ"), "{screen}");
    }

    /// 画面を文字列にする。全角文字の後ろのセルは空白で埋まっているので読み飛ばす。
    fn render(app: &mut App) -> String {
        render_sized(app, 100, 20)
    }

    fn screen_text(buffer: &ratatui::buffer::Buffer) -> String {
        let mut screen = String::new();
        for y in 0..buffer.area.height {
            let mut x = 0;
            while x < buffer.area.width {
                let symbol = buffer[(x, y)].symbol();
                screen.push_str(symbol);
                x += symbol.width().max(1) as u16;
            }
            screen.push('\n');
        }
        screen
    }

    #[test]
    fn format_bar_wraps_on_a_narrow_terminal() {
        let lines = format_bar_lines(40, 3);
        assert!(lines.len() > 1);
        let text: String = lines.iter().map(|line| line.to_string()).collect();
        assert!(text.contains("[k]コードブロック") && text.contains("Esc"));
        assert!(lines.iter().all(|line| line.width() <= 40));
        assert_eq!(format_bar_lines(100, 3).len(), 1);
        // 縦に収まらないほど狭いときは、キーだけの表示にする（キーは全部見える）。
        let compact = format_bar_lines(12, 3);
        let text: String = compact.iter().map(|line| line.to_string()).collect();
        for key in ["[b]", "[i]", "[s]", "[l]", "[q]", "[c]", "[k]"] {
            assert!(text.contains(key));
        }
        assert!(compact.len() <= 3);
        // 縦に余裕があれば、狭くても書式名を残す。
        let roomy = format_bar_lines(32, 10);
        let text: String = roomy.iter().map(|line| line.to_string()).collect();
        assert!(text.contains("[c]") && text.contains("[k]コードブロック"));
        // 高さが 2 行しかなくても、キーの間の空白を詰めて全部見せる。
        let tight = format_bar_lines(12, 2);
        let text: String = tight.iter().map(|line| line.to_string()).collect();
        for key in ["[b]", "[i]", "[s]", "[l]", "[q]", "[c]", "[k]"] {
            assert!(text.contains(key));
        }
        assert!(tight.len() <= 2);
        // 1 行しかなくても、キーの文字は全部見える。
        let one = format_bar_lines(12, 1);
        assert_eq!(one.len(), 1);
        let text = one[0].to_string();
        for key in ["b", "i", "s", "l", "q", "c", "k"] {
            assert!(text.contains(key));
        }
    }

    /// 入力欄の中の、`text` が始まるセル。
    fn find_cell(buffer: &ratatui::buffer::Buffer, text: &str) -> (u16, u16) {
        for y in 0..buffer.area.height {
            let mut row = String::new();
            let mut x = 0;
            while x < buffer.area.width {
                let symbol = buffer[(x, y)].symbol();
                row.push_str(symbol);
                x += symbol.width().max(1) as u16;
            }
            if let Some(byte) = row.find(text) {
                let x = row[..byte]
                    .chars()
                    .map(|c| unicode_width::UnicodeWidthChar::width(c).unwrap_or(1))
                    .sum::<usize>();
                return (x as u16, y);
            }
        }
        panic!("{text} が画面にない");
    }

    #[tokio::test]
    async fn presence_asks_the_dms_on_screen_before_those_scrolled_out_of_the_sidebar() {
        let mut app = app();
        let n = 150;
        let channels: Vec<(String, Value)> = (0..n)
            .map(|i| {
                (
                    format!("d{i}"),
                    json!({ "id": format!("d{i}"), "channel_name": format!("dm:u1:p{i}"),
                            "is_private": "t", "is_dm": "t" }),
                )
            })
            .collect();
        let members: Vec<(String, Value)> = (0..n)
            .flat_map(|i| {
                [
                    (
                        format!("a{i}"),
                        json!({ "user_id": "u1", "channel_id": format!("d{i}") }),
                    ),
                    (
                        format!("b{i}"),
                        json!({ "user_id": format!("p{i}"), "channel_id": format!("d{i}") }),
                    ),
                ]
            })
            .collect();
        fn rows(list: &[(String, Value)]) -> Vec<(&str, Value)> {
            list.iter()
                .map(|(key, row)| (key.as_str(), row.clone()))
                .collect()
        }
        app.on_shape(ShapeEvent::Batch(ShapeId::Channels, batch(rows(&channels))));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::ChannelUsers,
            batch(rows(&members)),
        ));
        // サイドバーの末尾までスクロールする。
        app.sidebar_index = app.sidebar_items().len() - 1;
        let visible_peers = |app: &App| -> Vec<String> {
            app.sidebar_items()
                .iter()
                .filter_map(|item| match item {
                    SidebarItem::Channel(id) | SidebarItem::Pinned(id)
                        if app.sidebar_visible.contains(id) =>
                    {
                        app.store
                            .channel(id)
                            .and_then(|c| app.store.dm_peer(c, "u1"))
                            .map(str::to_owned)
                    }
                    _ => None,
                })
                .collect()
        };
        // 描く前は見えている範囲が分からず、サイドバーの順に先頭の 100 人。
        let before: Vec<String> = app
            .presence_targets()
            .into_iter()
            .map(|t| t.user_id)
            .collect();
        assert_eq!(before.len(), 100);
        render(&mut app);
        let shown = visible_peers(&app);
        assert!(shown.len() >= 5, "{shown:?}");
        // 末尾の行は、サイドバーの順では 100 人の外にある。
        assert!(shown.iter().any(|peer| !before.contains(peer)));
        let targets: Vec<String> = app
            .presence_targets()
            .into_iter()
            .map(|t| t.user_id)
            .collect();
        assert_eq!(targets.len(), 100);
        assert_eq!(targets[..shown.len()], shown[..]);
    }

    #[tokio::test]
    async fn composer_decorates_basic_formats_and_keeps_the_text() {
        let mut app = app();
        app.mode = Mode::Insert;
        app.composer
            .insert_str("a **太字** `c` ~~x~~ <i>y</i> [l](https://z)");
        app.composer.move_cursor(tui_textarea::CursorMove::Head);
        let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        // 記号は消さずに薄く残す。
        let (x, y) = find_cell(buffer, "**太字**");
        assert_eq!(buffer[(x, y)].symbol(), "*");
        assert_eq!(buffer[(x, y)].fg, Color::DarkGray);
        // 中身は太字。全角の幅（2 桁）で数えても、位置が合う。
        let bold = buffer[(x + 2, y)].style();
        assert!(bold.add_modifier.contains(Modifier::BOLD));
        assert_eq!(buffer[(x + 2, y)].symbol(), "太");
        assert!(
            buffer[(x + 4, y)]
                .style()
                .add_modifier
                .contains(Modifier::BOLD)
        );
        assert_eq!(buffer[(x + 6, y)].fg, Color::DarkGray);
        let (cx, cy) = find_cell(buffer, "c` ");
        assert_eq!(buffer[(cx, cy)].fg, Color::Yellow);
        let (sx, sy) = find_cell(buffer, "x~~");
        assert!(
            buffer[(sx, sy)]
                .style()
                .add_modifier
                .contains(Modifier::CROSSED_OUT)
        );
        let (ix, iy) = find_cell(buffer, "y</i>");
        assert!(
            buffer[(ix, iy)]
                .style()
                .add_modifier
                .contains(Modifier::ITALIC)
        );
        let (lx, ly) = find_cell(buffer, "l](");
        assert!(
            buffer[(lx, ly)]
                .style()
                .add_modifier
                .contains(Modifier::UNDERLINED)
        );
        // 閉じていない記号は装飾しない。
        app.composer = tui_textarea::TextArea::default();
        app.composer.insert_str("**x");
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let (x, y) = find_cell(buffer, "**x");
        assert_eq!(buffer[(x + 2, y)].fg, Color::Reset);
        assert!(
            !buffer[(x + 2, y)]
                .style()
                .add_modifier
                .contains(Modifier::BOLD)
        );
        // 送る文字列は変わらない。
        assert_eq!(app.composer.lines().join("\n"), "**x");
    }

    #[tokio::test]
    async fn composer_expands_tabs_and_counts_emoji_clusters_as_one_glyph() {
        let mut tab_app = app();
        tab_app.mode = Mode::Insert;
        tab_app.composer.insert_str("A\tB");
        let mut terminal = Terminal::new(TestBackend::new(40, 12)).unwrap();
        terminal.draw(|frame| draw(frame, &mut tab_app)).unwrap();
        let buffer = terminal.backend().buffer();
        // `A` の次の桁（4 桁の区切り）に `B` が来る。タブは詰まらない。
        let (x, y) = find_cell(buffer, "A");
        assert_eq!(buffer[(x + 4, y)].symbol(), "B");
        // 20 桁の入力欄に、2 桁の絵文字 5 個と行末のキャレットは収まる（送らない）。
        let mut emoji_app = app();
        emoji_app.mode = Mode::Insert;
        emoji_app.composer.insert_str("👩\u{200d}💻".repeat(5));
        let mut terminal = Terminal::new(TestBackend::new(22, 12)).unwrap();
        terminal.draw(|frame| draw(frame, &mut emoji_app)).unwrap();
        assert_eq!(emoji_app.composer_scroll.1, 0);
    }

    #[tokio::test]
    async fn composer_draws_the_caret_and_scrolls_with_wide_characters() {
        let mut app = app();
        app.mode = Mode::Insert;
        let text = "あ".repeat(80);
        app.composer.insert_str(&text);
        let mut terminal = Terminal::new(TestBackend::new(40, 12)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        // 行末のキャレットが見える（反転した空白）。
        let caret_cells = (0..buffer.area.width)
            .flat_map(|x| (0..buffer.area.height).map(move |y| (x, y)))
            .filter(|&(x, y)| {
                buffer[(x, y)]
                    .style()
                    .add_modifier
                    .contains(Modifier::REVERSED)
                    && buffer[(x, y)].symbol() == " "
            })
            .count();
        assert_eq!(caret_cells, 1);
        assert!(app.composer_scroll.1 > 0);
        // 全角の文字が枠からはみ出さない。
        let (_, y) = find_cell(buffer, "あ");
        assert_eq!(buffer[(39, y)].symbol(), "│");
    }

    #[tokio::test]
    async fn composer_shows_the_format_bar_while_it_is_open() {
        let mut app = app();
        app.mode = Mode::Insert;
        app.composer.insert_str("see docs");
        let closed = render(&mut app);
        assert!(closed.contains("Ctrl+T: 書式"));
        assert!(!closed.contains("[b]太字"));
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('t'),
            KeyModifiers::CONTROL,
        )));
        let open = render(&mut app);
        assert!(open.contains("[b]太字"));
        assert!(open.contains("[k]コードブロック"));
        assert!(open.contains("see docs"));
    }

    #[tokio::test]
    async fn slash_shows_the_command_menu_above_the_composer() {
        use zoo2_client_core::api::AppCommand;
        let mut app = app();
        app.mode = Mode::Insert;
        app.composer.insert_str("/re");
        let command = |app_name: &str, name: &str| AppCommand {
            app_id: app_name.into(),
            app_name: app_name.into(),
            name: name.into(),
        };
        app.current = Some("c1".into());
        app.command_menu = Some(CommandMenu::loaded(
            "c1",
            "re",
            vec![
                command("Zoo Bot", "remind"),
                command("Zoo Bot", "zoobot"),
                command("Alpha", "report"),
            ],
        ));
        let screen = render(&mut app);
        assert!(screen.contains("App のコマンド"), "{screen}");
        // 選択中の候補は、App 名を次の行に出す。
        assert!(screen.contains("▶ /remind"), "{screen}");
        assert!(screen.contains("    Zoo Bot"), "{screen}");
        assert!(screen.contains("/report  Alpha"), "{screen}");
        assert!(!screen.contains("/zoobot"), "前方一致しないものは出さない");
        // 閉じたら出さない。
        app.command_menu.as_mut().unwrap().dismissed = true;
        assert!(!render(&mut app).contains("App のコマンド"));
    }

    #[tokio::test]
    async fn narrow_screens_keep_the_selected_command_in_view() {
        use zoo2_client_core::api::AppCommand;
        let mut app = app();
        app.mode = Mode::Insert;
        app.composer.insert_str("/c");
        app.current = Some("c1".into());
        let commands = (1..=6)
            .map(|i| AppCommand {
                app_id: format!("a{i}"),
                app_name: "とても長い名前の App".repeat(3),
                name: format!("c{i}"),
            })
            .collect();
        app.command_menu = Some(CommandMenu::loaded("c1", "c", commands));
        for index in 0..6 {
            app.command_menu.as_mut().unwrap().index = index;
            for (width, height) in [(30, 10), (40, 12), (100, 20)] {
                let screen = render_sized(&mut app, width, height);
                if screen.contains("App のコマンド") {
                    assert!(
                        screen.contains(&format!("▶ /c{}", index + 1)),
                        "{width}x{height} で {index} が見えない:\n{screen}"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn selected_command_shows_the_whole_app_name() {
        use zoo2_client_core::api::AppCommand;
        let mut app = app();
        app.mode = Mode::Insert;
        let name = "x".repeat(48);
        app.composer.insert_str(format!("/{name}"));
        app.current = Some("c1".into());
        let commands = ["Reminder Team A", "Reminder Team B"]
            .into_iter()
            .map(|app_name| AppCommand {
                app_id: app_name.into(),
                app_name: app_name.into(),
                name: name.clone(),
            })
            .collect();
        app.command_menu = Some(CommandMenu::loaded("c1", &name, commands));
        for index in 0..2 {
            app.command_menu.as_mut().unwrap().index = index;
            let screen = render_sized(&mut app, 100, 20);
            let expected = ["Reminder Team A", "Reminder Team B"][index];
            assert!(
                screen.contains(expected),
                "{expected} が見えない:\n{screen}"
            );
        }
    }

    #[tokio::test]
    async fn same_named_apps_show_their_ids() {
        use zoo2_client_core::api::{AppCommand, MessageShortcut};
        let ids = [
            "0190a5f0-0000-7000-8000-00000000aaaa",
            "0190a5f0-0000-7000-8000-00000000bbbb",
        ];
        let mut app = app();
        app.mode = Mode::Insert;
        app.composer.insert_str("/remind");
        app.current = Some("c1".into());
        let commands = ids
            .iter()
            .map(|id| AppCommand {
                app_id: (*id).into(),
                app_name: "Reminder".into(),
                name: "remind".into(),
            })
            .collect();
        app.command_menu = Some(CommandMenu::loaded("c1", "remind", commands));
        for (index, id) in ids.iter().enumerate() {
            app.command_menu.as_mut().unwrap().index = index;
            for (width, height) in [(30, 10), (100, 20)] {
                let screen = render_sized(&mut app, width, height);
                assert!(
                    screen.contains(&id[id.len() - 4..]),
                    "{width}x{height} で {id} が見えない:\n{screen}"
                );
            }
        }
        // 表示名が違えば ID は出さない。
        app.command_menu = Some(CommandMenu::loaded(
            "c1",
            "remind",
            vec![AppCommand {
                app_id: ids[0].into(),
                app_name: "Reminder".into(),
                name: "remind".into(),
            }],
        ));
        assert!(!render(&mut app).contains("ID:"));
        // メッセージのショートカットも同じ。
        let shortcuts: Vec<_> = ids
            .iter()
            .map(|id| MessageShortcut {
                app_id: (*id).into(),
                app_name: "Reminder".into(),
                name: "保存".into(),
            })
            .collect();
        for (index, id) in ids.iter().enumerate() {
            app.mode = Mode::Shortcuts(ShortcutPicker::loaded(shortcuts.clone(), index));
            for (width, height) in [(30, 10), (40, 24)] {
                let screen = shown_before_running(&mut app, width, height);
                assert!(
                    screen.contains(&id[id.len() - 4..]),
                    "{width}x{height} で {id} が見えない:\n{screen}"
                );
            }
        }
    }

    /// ショートカットの `Enter` で実行する前に見える画面。一覧で選択中の項目を最後まで出せなければ、
    /// `Enter` で開く全文を確かめる画面。
    fn shown_before_running(app: &mut App, width: u16, height: u16) -> String {
        let screen = render_sized(app, width, height);
        let Mode::Shortcuts(picker) = &mut app.mode else {
            panic!("ショートカットの画面");
        };
        if picker.fully_shown == Some(picker.index) {
            return screen;
        }
        picker.confirming = Some(0);
        let screen = render_sized(app, width, height);
        if let Mode::Shortcuts(picker) = &mut app.mode {
            picker.confirming = None;
        }
        screen
    }

    /// 確かめてから実行する画面（[`confirm_page`]）を 1 回描いて、状態ごとの不変条件を確かめる。
    /// `state` は描画後の（スクロール位置, 確定できるか）。見えた本文の行を、文書の行番号に置く。
    fn check_confirm_frame(
        app: &mut App,
        width: u16,
        height: u16,
        title: &str,
        ends: &[&str],
        state: fn(&App) -> Option<(usize, bool)>,
        doc: &mut Vec<Option<String>>,
    ) -> (usize, bool) {
        let screen = render_sized(app, width, height);
        let (scroll, read) = state(app).unwrap_or_else(|| panic!("{width}x{height}: 閉じない"));
        // 枠の内側の行（題の行から下の枠まで）。
        let rows: Vec<String> = screen
            .lines()
            .skip_while(|row| !row.starts_with(&format!("╭ {title}")))
            .skip(1)
            .take_while(|row| !row.starts_with('╰'))
            .filter_map(|row| row.strip_prefix('│').and_then(|r| r.strip_suffix('│')))
            .map(|row| row.trim_end().to_owned())
            .collect();
        let hint = rows.iter().position(|row| row.starts_with("j:"));
        // 読めない: 枠の内側が 1 行もなければ、確定できない。
        if height <= 2 {
            assert!(!read, "{width}x{height}: 枠だけなら確定しない\n{screen}");
        }
        // 読んでいる: `j: 続き` を出しているときは、確定できない。
        if hint.is_some() {
            assert!(
                !read,
                "{width}x{height}: 続きがあるのに確定できる\n{screen}"
            );
        }
        // 確定できる: 文書の最後の行（確定のキーの案内の最後）が、枠の内側の最後に見えている。
        if read {
            let last = rows.iter().rev().find(|row| !row.trim().is_empty());
            assert!(
                last.is_some_and(|row| ends.iter().any(|end| row.replace(' ', "").ends_with(end))),
                "{width}x{height}: 末尾が見えていないのに確定できる\n{screen}"
            );
        }
        for (i, row) in rows[..hint.unwrap_or(rows.len())].iter().enumerate() {
            if doc.len() <= scroll + i {
                doc.resize(scroll + i + 1, None);
            }
            doc[scroll + i] = Some(row.clone());
        }
        (scroll, read)
    }

    /// 確かめてから実行する画面を、確定せずに読み進め、戻り、最後に確定する（全状態を通る）。
    /// 返すのは、読めた文書（空白を除いてつなげたもの）。
    fn walk_confirm(
        app: &mut App,
        width: u16,
        height: u16,
        title: &str,
        ends: &[&str],
        state: fn(&App) -> Option<(usize, bool)>,
    ) -> String {
        let mut doc = Vec::new();
        // 読んでいる → 確定できる: Enter は、確定できるまで 1 行ずつ送る（確定しない）。
        let mut last = (0, false);
        for _ in 0..200 {
            last = check_confirm_frame(app, width, height, title, ends, state, &mut doc);
            if last.1 {
                break;
            }
            press(app, KeyCode::Enter);
        }
        assert!(last.1, "{width}x{height}: 末尾まで送れる");
        // 確定できる → 読んでいる: 1 画面に入らず送ったときは、上に戻ると、Enter・y で確定しない。
        if last.0 > 0 {
            press(app, KeyCode::Char('k'));
            // 次の描画の前でも、送ったら確定しない。
            press(app, KeyCode::Char('y'));
            assert!(state(app).is_some(), "{width}x{height}");
            let (_, read) = check_confirm_frame(app, width, height, title, ends, state, &mut doc);
            assert!(!read, "{width}x{height}: 上に戻ったら確定できない");
            press(app, KeyCode::Char('y'));
            assert!(
                state(app).is_some(),
                "{width}x{height}: 上に戻ったら y で確定しない"
            );
            // `j` で末尾に戻ると、また確定できる。
            for _ in 0..200 {
                press(app, KeyCode::Char('j'));
                if check_confirm_frame(app, width, height, title, ends, state, &mut doc).1 {
                    break;
                }
            }
        }
        let (_, read) = check_confirm_frame(app, width, height, title, ends, state, &mut doc);
        assert!(read, "{width}x{height}");
        // 確定できる: Enter で確定して閉じる。
        press(app, KeyCode::Enter);
        assert!(state(app).is_none(), "{width}x{height}: 末尾で確定する");
        assert!(
            doc.iter().all(Option::is_some),
            "{width}x{height}: 飛ばした行がある {doc:?}"
        );
        doc.into_iter()
            .flatten()
            .collect::<String>()
            .replace(' ', "")
    }

    /// 枠だけの高さ（読めない）では、何を押しても確定しない。
    fn never_confirm_without_room(
        app: &mut App,
        title: &str,
        state: fn(&App) -> Option<(usize, bool)>,
    ) {
        let mut doc = Vec::new();
        for code in [
            KeyCode::Enter,
            KeyCode::Char('j'),
            KeyCode::Char('y'),
            KeyCode::Enter,
        ]
        .into_iter()
        .cycle()
        .take(40)
        {
            check_confirm_frame(app, 20, 2, title, &[], state, &mut doc);
            press(app, code);
            assert!(state(app).is_some(), "20x2: {code:?} で確定しない");
        }
    }

    /// 確かめる画面の大きさ。画面の幅いっぱいに出る大きさで、確定のキーの案内が折り返す幅（8・10）と、
    /// 1 行だけ出る高さ（3）、`j: 続き` を残す高さ（5 以上）を含める。
    const CONFIRM_SIZES: [(u16, u16); 12] = [
        (8, 4),
        (8, 7),
        (10, 3),
        (10, 5),
        (10, 7),
        (20, 3),
        (20, 4),
        (20, 5),
        (20, 7),
        (30, 10),
        (56, 24),
        (56, 40),
    ];

    #[tokio::test]
    async fn the_post_confirmation_follows_its_states_at_any_size() {
        use crate::ui::app::commands::{CommandPostConfirm, EncryptedCommandWarning};
        fn state(app: &App) -> Option<(usize, bool)> {
            match &app.mode {
                Mode::ConfirmCommandPost(confirm) => Some((confirm.scroll, confirm.read)),
                _ => None,
            }
        }
        let open = |app: &mut App| {
            app.mode = Mode::ConfirmCommandPost(CommandPostConfirm {
                warning: EncryptedCommandWarning::new("c1", "/remind 秘密の引数").unwrap(),
                scroll: 0,
                read: false,
            });
        };
        for (width, height) in CONFIRM_SIZES {
            let mut app = app();
            open(&mut app);
            let joined = walk_confirm(&mut app, width, height, "本文", &["投稿", "やめる"], state);
            assert!(matches!(app.mode, Mode::Insert), "{width}x{height}");
            // 送り先（チャンネルの参加者）、App に送らないこと、確定のキーを、すべて読める。
            for expected in [
                "App",
                "送りません",
                "引数を含む",
                "参加者に投稿します",
                "Enter:投稿",
            ] {
                assert!(
                    joined.contains(expected),
                    "{width}x{height}: {expected}\n{joined}"
                );
            }
        }
        let mut app = app();
        open(&mut app);
        never_confirm_without_room(&mut app, "本文", state);
    }

    #[tokio::test]
    async fn the_shortcut_confirmation_follows_its_states_at_any_size() {
        use zoo2_client_core::api::MessageShortcut;
        fn state(app: &App) -> Option<(usize, bool)> {
            match &app.mode {
                Mode::Shortcuts(picker) => picker
                    .confirming
                    .map(|scroll| (scroll, picker.confirm_read)),
                _ => None,
            }
        }
        let long = vec![MessageShortcut {
            app_id: "a1".into(),
            app_name: "Team".into(),
            name: format!("{}末尾", "長い操作名".repeat(10)),
        }];
        let open = |app: &mut App| {
            let mut picker = ShortcutPicker::loaded(long.clone(), 0);
            picker.confirming = Some(0);
            app.mode = Mode::Shortcuts(picker);
        };
        for (width, height) in CONFIRM_SIZES {
            let mut app = app();
            open(&mut app);
            let joined = walk_confirm(&mut app, width, height, "この", &["実行", "戻る"], state);
            for expected in ["末尾", "Team", "Enter:実行"] {
                assert!(
                    joined.contains(expected),
                    "{width}x{height}: {expected}\n{joined}"
                );
            }
        }
        let mut app = app();
        open(&mut app);
        never_confirm_without_room(&mut app, "この", state);
    }

    #[tokio::test]
    async fn the_encrypted_command_notice_counts_only_when_fully_shown() {
        use crate::ui::app::commands::ENCRYPTED_COMMANDS;
        let mut app = app();
        app.mode = Mode::Insert;
        app.current = Some("c1".into());
        app.composer.insert_str("/re");
        let mut menu = CommandMenu::loaded("c1", "re", vec![]);
        menu.listing = Listing::Unavailable(ENCRYPTED_COMMANDS);
        menu.began_plain = false;
        app.command_menu = Some(menu);
        // 暗号化チャンネルで `/` から書き始めた下書き。
        app.encrypted_command.typed = Some("c1".into());
        // 案内を最後まで出せたら、本文として暗号化して送ることを見せたとみなす。
        render_sized(&mut app, 100, 20);
        assert_eq!(
            app.encrypted_command.confirmed,
            crate::ui::app::commands::EncryptedCommandWarning::new("c1", "/re")
        );
        // 入力欄の上に案内が入らなければ、見せたとみなさない（最初の送信を止める）。
        app.encrypted_command.confirmed = None;
        let screen = render_sized(&mut app, 30, 8);
        assert!(
            !screen
                .replace([' ', '│'], "")
                .contains("本文として暗号化して送ります"),
            "{screen}"
        );
        assert!(app.encrypted_command.confirmed.is_none(), "{screen}");
        // 平文のときに開いた補完なら、案内を出せても最初の送信は止める。
        app.command_menu.as_mut().unwrap().began_plain = true;
        render_sized(&mut app, 100, 20);
        assert!(app.encrypted_command.confirmed.is_none());
    }

    #[tokio::test]
    async fn shortcut_app_names_are_shown_in_full_before_running() {
        use zoo2_client_core::api::MessageShortcut;
        let mut app = app();
        // 末尾だけが違う App 名（表示名が違うので ID は出さない）。
        let shortcuts: Vec<_> = ["A", "B"]
            .into_iter()
            .map(|tail| MessageShortcut {
                app_id: format!("id-{tail}"),
                app_name: format!("abcdefghijklmnopqrstuvwx{tail}"),
                name: "保存".into(),
            })
            .collect();
        for (index, tail) in ["A", "B"].into_iter().enumerate() {
            app.mode = Mode::Shortcuts(ShortcutPicker::loaded(shortcuts.clone(), index));
            for (width, height) in [(30, 24), (30, 10), (20, 8)] {
                let screen = shown_before_running(&mut app, width, height);
                let joined: String = screen.lines().collect::<String>().replace([' ', '│'], "");
                assert!(
                    joined.contains(&format!("vwx{tail}")),
                    "{width}x{height}:\n{screen}"
                );
            }
            // 高さに余裕があれば、一覧のまま App 名を折り返して最後まで出す。
            render_sized(&mut app, 30, 24);
            assert!(matches!(&app.mode, Mode::Shortcuts(p) if p.fully_shown == Some(index)));
        }
    }

    #[tokio::test]
    async fn selected_shortcut_names_are_shown_in_full_before_running() {
        use zoo2_client_core::api::MessageShortcut;
        let mut app = app();
        // 末尾だけが違う操作。
        let shortcuts: Vec<_> = ["共有", "転送"]
            .into_iter()
            .map(|tail| MessageShortcut {
                app_id: "a1".into(),
                app_name: "Team".into(),
                name: format!("選択したメッセージをチームに{tail}"),
            })
            .collect();
        for (index, tail) in ["共有", "転送"].into_iter().enumerate() {
            app.mode = Mode::Shortcuts(ShortcutPicker::loaded(shortcuts.clone(), index));
            // 高さに余裕があれば、一覧のまま折り返して最後まで出す。
            let screen = render_sized(&mut app, 30, 24);
            let joined: String = screen.lines().collect::<String>().replace([' ', '│'], "");
            assert!(joined.contains(&format!("チームに{tail}")), "{screen}");
            assert!(
                matches!(&app.mode, Mode::Shortcuts(p) if p.fully_shown == Some(index)),
                "{screen}"
            );
            // 狭くて入らなければ、Enter で全文を確かめてから実行する。
            for (width, height) in [(30, 10), (20, 8)] {
                let screen = shown_before_running(&mut app, width, height);
                let joined: String = screen.lines().collect::<String>().replace([' ', '│'], "");
                assert!(
                    joined.contains(&format!("チームに{tail}")),
                    "{width}x{height}:\n{screen}"
                );
            }
        }
        // とても長い操作名は、全文を確かめる画面で j k で送って読める。
        let long = vec![MessageShortcut {
            app_id: "a1".into(),
            app_name: "Team".into(),
            name: format!("{}末尾", "長い操作名".repeat(30)),
        }];
        app.mode = Mode::Shortcuts(ShortcutPicker::loaded(long, 0));
        let screen = shown_before_running(&mut app, 30, 10);
        assert!(!screen.contains("末尾"), "{screen}");
        // 末尾を見るまでは、Enter で実行しない（続きを出す）。
        assert!(screen.contains("j: 続き"), "{screen}");
        assert!(!screen.contains("Enter: 実行"), "{screen}");
        if let Mode::Shortcuts(picker) = &mut app.mode {
            picker.confirming = Some(0);
        }
        render_sized(&mut app, 30, 10);
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Enter,
            KeyModifiers::NONE,
        )));
        assert!(
            matches!(&app.mode, Mode::Shortcuts(p) if p.confirming == Some(1) && !p.confirm_read),
            "{:?}",
            app.mode
        );
        if let Mode::Shortcuts(picker) = &mut app.mode {
            picker.confirming = Some(usize::MAX);
        }
        let screen = render_sized(&mut app, 30, 10);
        assert!(screen.contains("末尾"), "{screen}");
        assert!(screen.contains("Enter: 実行"), "{screen}");
        // 描画で、送り過ぎたスクロール位置を詰め、末尾まで読んだと記録する。
        assert!(matches!(&app.mode, Mode::Shortcuts(p)
            if p.confirming < Some(usize::MAX) && p.confirm_read));
    }

    #[tokio::test]
    async fn long_notices_wrap_in_the_status_line() {
        // タイムアウトのあと、次の本文を書いていたので下書きを保存した（実際の通知を組み立てる）。
        // コマンド名は 48 文字まである（長い名前でも、戻し方の案内を押し出さない）。
        let long = "x".repeat(48);
        for (name, (width, height)) in ["remind", long.as_str()]
            .into_iter()
            .flat_map(|name| [(80, 24), (40, 24), (30, 10)].map(|size| (name, size)))
        {
            let mut app = app();
            app.current = Some("c1".into());
            app.mode = Mode::Insert;
            app.composer.insert_str("次の本文");
            app.on_app_event(AppEvent::RestoreDraft {
                channel_id: "c1".into(),
                target: crate::ui::app::Target::Channel,
                content: format!("/{name} 明日"),
                edit_base: None,
                command: None,
                reason: Some(crate::ui::app::commands::uncertain_reason(name)),
            });
            let screen = render_sized(&mut app, width, height);
            // 行の境目に残る空白（全角の折り返し）を除いて読む。
            let joined: String = screen.lines().collect::<String>().replace(' ', "");
            for expected in ["実行されたかもしれません", "Rで入力欄に戻せます"]
            {
                assert!(joined.contains(expected), "{width}x{height}:\n{screen}");
            }
        }
    }

    #[tokio::test]
    async fn narrow_screens_show_the_end_of_the_selected_app_name() {
        use zoo2_client_core::api::AppCommand;
        let mut app = app();
        app.mode = Mode::Insert;
        let name = "x".repeat(48);
        app.composer.insert_str(format!("/{name}"));
        app.current = Some("c1".into());
        let common = "あいうえおかきくけこ".repeat(3);
        let commands = ["A", "B"]
            .into_iter()
            .map(|suffix| AppCommand {
                app_id: suffix.into(),
                app_name: format!("{common}{suffix}"),
                name: name.clone(),
            })
            .collect();
        app.command_menu = Some(CommandMenu::loaded("c1", &name, commands));
        for index in 0..2 {
            app.command_menu.as_mut().unwrap().index = index;
            let suffix = ["A", "B"][index];
            for (width, height) in [(30, 10), (40, 24), (100, 20)] {
                let screen = render_sized(&mut app, width, height);
                // 収まれば App 名の末尾を、省いたら App の ID を出す。
                let expected = if screen.contains("ID:") {
                    format!("ID: {suffix})")
                } else {
                    format!("けこ{suffix}")
                };
                assert!(
                    screen.contains(&expected),
                    "{width}x{height} で {expected} が見えない:\n{screen}"
                );
            }
        }
    }

    #[tokio::test]
    async fn narrow_screens_keep_the_selected_shortcut_in_view() {
        use zoo2_client_core::api::MessageShortcut;
        let mut app = app();
        let shortcuts: Vec<_> = (1..=8)
            .map(|i| MessageShortcut {
                app_id: format!("a{i}"),
                app_name: format!("App{i}"),
                name: format!("s{i}_{}", "長い名前".repeat(10)),
            })
            .collect();
        for index in 0..shortcuts.len() {
            app.mode = Mode::Shortcuts(ShortcutPicker::loaded(shortcuts.clone(), index));
            for (width, height) in [(30, 12), (40, 16)] {
                let screen = render_sized(&mut app, width, height);
                assert!(
                    screen.contains(&format!("▶ s{}_", index + 1)),
                    "{width}x{height} で {index} が見えない:\n{screen}"
                );
            }
        }
        // 狭い端末でも、選択中の項目と、App に渡すもの・操作の案内を最後まで出す。
        for index in [0, shortcuts.len() - 1] {
            app.mode = Mode::Shortcuts(ShortcutPicker::loaded(shortcuts.clone(), index));
            for (width, height) in [(30, 10), (40, 24)] {
                let screen = render_sized(&mut app, width, height);
                // 最後の行（操作の案内）が見えれば、その前の App に渡すものの案内も最後まで出ている。
                // 選択中の項目は操作名から出す。
                let selected = format!("▶ s{}_", index + 1);
                for expected in [selected, "本文は渡しません".into(), "Esc: 閉じる".into()]
                {
                    assert!(
                        screen.contains(&expected),
                        "{width}x{height} で {expected} が見えない:\n{screen}"
                    );
                }
            }
        }
        // 長い App 名でも、選択中の操作名は別の行に出す。
        let long: Vec<_> = ["保存", "削除"]
            .into_iter()
            .map(|name| MessageShortcut {
                app_id: "a".into(),
                app_name: "とても長い名前のアプリですよ本当に".into(),
                name: name.into(),
            })
            .collect();
        for (index, expected) in ["保存", "削除"].into_iter().enumerate() {
            app.mode = Mode::Shortcuts(ShortcutPicker::loaded(long.clone(), index));
            for (width, height) in [(32, 24), (30, 10)] {
                let screen = render_sized(&mut app, width, height);
                assert!(
                    screen.contains(&format!("    {expected}"))
                        || screen.contains(&format!("▶ {expected}")),
                    "{width}x{height} で {expected} が見えない:\n{screen}"
                );
            }
        }
        // App に渡すものを案内する。
        app.mode = Mode::Shortcuts(ShortcutPicker::loaded(shortcuts, 0));
        let screen = render(&mut app);
        assert!(screen.contains("本文は渡しません"), "{screen}");
    }

    #[tokio::test]
    async fn format_bar_shows_every_key_on_a_small_screen() {
        let mut app = app();
        app.mode = Mode::Insert;
        app.composer.insert_str("x");
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('t'),
            KeyModifiers::CONTROL,
        )));
        for height in [9, 6] {
            let mut terminal = Terminal::new(TestBackend::new(14, height)).unwrap();
            terminal.draw(|frame| draw(frame, &mut app)).unwrap();
            let buffer = terminal.backend().buffer();
            let mut screen = String::new();
            for y in 0..buffer.area.height {
                for x in 0..buffer.area.width {
                    screen.push_str(buffer[(x, y)].symbol());
                }
                screen.push('\n');
            }
            if height == 9 {
                for key in ["[b]", "[i]", "[s]", "[l]", "[q]", "[c]", "[k]"] {
                    assert!(screen.contains(key), "{key} が見えない:\n{screen}");
                }
            } else {
                assert!(screen.contains("bislqck"), "{screen}");
            }
        }
    }

    fn press(app: &mut App, code: KeyCode) {
        app.on_terminal_event(Event::Key(KeyEvent::new(code, KeyModifiers::NONE)));
    }

    /// c1 を開き、`content` のメッセージ `l1` を足して選ぶ。接続先は [`app`] の `http://127.0.0.1:9`。
    fn app_with_link(content: &str) -> App {
        let mut app = app();
        app.open_channel("c1".into());
        // 開き直しで消えた行を入れ直す。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![
                (
                    "m1",
                    json!({ "id": "m1", "user_id": "u2", "channel_id": "c1",
                            "content": "親の本文", "created_at": "2026-11-01 03:00:00" }),
                ),
                (
                    "r1",
                    json!({ "id": "r1", "user_id": "u1", "channel_id": "c1", "content": "返信です",
                            "created_at": "2026-11-01 03:01:00", "parent_id": "m1" }),
                ),
                (
                    "l1",
                    json!({ "id": "l1", "user_id": "u1", "channel_id": "c1", "content": content,
                            "created_at": "2026-11-01 03:05:00" }),
                ),
            ]),
        ));
        app.focus = Focus::Messages;
        app.selected = Some("l1".into());
        app
    }

    #[tokio::test]
    async fn forwarding_sends_one_post_and_keeps_the_draft() {
        use wiremock::{
            Mock, MockServer, ResponseTemplate,
            matchers::{method, path},
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/messages"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"txid":"1"})))
            .expect(1)
            .mount(&server)
            .await;
        let mut app = app_with_link("転送元の本文");
        app.api = ApiClient::new(
            reqwest::Client::new(),
            &server.uri(),
            Credentials::Dev("u1".into()),
        );
        app.composer.insert_str("下書き");
        press(&mut app, KeyCode::Char('f'));
        assert!(render(&mut app).contains("転送先を検索"));
        assert!(matches!(&app.mode, Mode::Forward(form) if form.results().len() == 1));
        app.on_terminal_event(Event::Paste("gene".into()));
        press(&mut app, KeyCode::Enter);
        assert!(render(&mut app).contains("コメント（任意）"));
        app.on_terminal_event(Event::Paste("  確認 @@bob @alice".into()));
        for modifier in [KeyModifiers::ALT, KeyModifiers::SHIFT] {
            app.on_terminal_event(Event::Key(KeyEvent::new(KeyCode::Enter, modifier)));
            assert!(matches!(&app.mode, Mode::Forward(form) if !form.sending));
        }
        app.on_terminal_event(Event::Paste("お願いします ".into()));
        let Mode::Forward(form) = &app.mode else {
            panic!("転送画面")
        };
        let id = form.request_id.clone();
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Enter);
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while server.received_requests().await.unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let requests = server.received_requests().await.unwrap();
        assert_eq!(
            requests[0].body_json::<Value>().unwrap(),
            json!({
                "id":id,"channel_id":"c1","content":"http://127.0.0.1:9/channels/c1?message=l1\n確認 @@bob @alice\n\nお願いします"
            })
        );
        app.on_app_event(AppEvent::ForwardSent(id, true));
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.composer.lines(), ["下書き"]);
    }

    #[tokio::test]
    async fn forwarding_reuses_dm_candidates_until_members_or_access_change() {
        let mut app = app_with_link("");
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![(
                "dm",
                json!({
                    "id":"dm", "channel_name":"dm:u1:u2", "is_dm":"t", "is_private":"t"
                }),
            )]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::ChannelUsers,
            batch(vec![
                ("me", json!({"user_id":"u1", "channel_id":"dm"})),
                ("peer", json!({"user_id":"u2", "channel_id":"dm"})),
            ]),
        ));
        press(&mut app, KeyCode::Char('f'));
        let Mode::Forward(initial) = app.mode.clone() else {
            panic!("転送画面")
        };
        let bob = initial.results().find(|d| d.id == "dm").unwrap();
        assert_eq!(bob.label, "@Bob");
        app.on_terminal_event(Event::Paste("bo".into()));
        assert!(render(&mut app).contains("▶ @Bob"));
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('x'));
        let Mode::Forward(editing) = &app.mode else {
            panic!("コメント入力")
        };
        assert!(std::ptr::eq(editing.selected().unwrap(), bob));
        assert_eq!(editing.comment, "x");

        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            batch(vec![(
                "u2",
                json!({"id":"u2","user_name":"bob","display_name":"Bobby"}),
            )]),
        ));
        assert!(render(&mut app).contains("@Bobby"));
        app.on_app_event(AppEvent::Linked(
            0,
            LinkedEvent::Ciphertext {
                channel_id: "dm".into(),
            },
        ));
        assert!(render(&mut app).contains("転送できません"));
        press(&mut app, KeyCode::Enter);
        assert!(matches!(&app.mode, Mode::Forward(form) if !form.sending));
        press(&mut app, KeyCode::Esc);
        assert!(render(&mut app).contains("転送先がありません"));
    }

    #[tokio::test]
    async fn forwarding_a_reply_preserves_its_thread_and_checks_the_destination_again() {
        let mut app = app_with_link("");
        let reply = app.store.message("c1", "r1").unwrap();
        let form = crate::ui::forwards::Form::new(reply, vec![]);
        assert_eq!(
            form.content("https://zoo.test/").unwrap(),
            "https://zoo.test/channels/c1?thread=m1&message=r1"
        );
        press(&mut app, KeyCode::Char('f'));
        press(&mut app, KeyCode::Enter);
        app.on_shape(ShapeEvent::Batch(ShapeId::Channels,batch(vec![("c1",json!({"id":"c1","channel_name":"general","is_private":"f","posting_policy":"managers","created_user_id":"u2"}))])));
        assert!(matches!(&app.mode, Mode::Forward(form) if form.results().len() == 0));
        assert!(render(&mut app).contains("転送できません"));
        press(&mut app, KeyCode::Enter);
        assert!(matches!(&app.mode,Mode::Forward(form) if !form.sending));
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
    }

    #[tokio::test]
    async fn legacy_forwards_share_link_cards_and_ignore_late_results_after_focus_loss() {
        use crate::ui::forwards::Source;
        let mut app = app_with_link("");
        let id = "12345678-1234-1234-1234-123456789abc";
        let missing = "12345678-1234-1234-1234-123456789def";
        app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()),batch(vec![
            ("l1",json!({"id":"l1","user_id":"u1","channel_id":"c1","created_at":"2026-11-01 03:05:00","forwarded_message_ids":[id,missing]}))
        ])));
        assert!(render(&mut app).contains("リンク先を読み込み中"));
        assert_eq!(app.forwards.visible.len(), 2);
        let found = || {
            Source::decode(
                &json!({"id":id,"status":"ok","user_id":"u2","channel_id":"c2","created_at":"2026-11-01 02:00:00","content":"**転送された本文**"}),
            )
        };
        app.on_app_event(AppEvent::Forwards(
            0,
            vec![
                (id.into(), found()),
                (
                    missing.into(),
                    Source::decode(&json!({"status":"unavailable"})),
                ),
            ],
        ));
        let screen = render(&mut app);
        assert!(
            screen.contains("┃ #secret") && screen.contains("┃ 転送された本文"),
            "{screen}"
        );
        assert!(screen.contains("メッセージが見つかりません"), "{screen}");
        assert!(app.links.visible.is_empty());
        app.on_terminal_event(Event::FocusLost);
        render(&mut app);
        app.on_app_event(AppEvent::Forwards(0, vec![(id.into(), found())]));
        assert!(!render(&mut app).contains("転送された本文"));
        app.on_terminal_event(Event::FocusGained);
        app.on_app_event(AppEvent::Forwards(1, vec![(id.into(), found())]));
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.selected.as_deref(), Some(id));
    }

    fn linked_row(app: &mut App, content: &str, extra: Value) {
        let mut row = json!({ "id": "s1", "user_id": "u2", "channel_id": "c2", "content": content,
                              "created_at": "2026-11-01 02:00:00" });
        row.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        deliver(
            app,
            LinkedEvent::Rows {
                channel_id: "c2".into(),
                rows: vec![("s1".into(), Some(row.as_object().unwrap().clone()))],
            },
        );
    }

    /// リンク先の取得の結果を、そのチャンネルの購読から届ける。購読がなければ始める。
    fn deliver(app: &mut App, event: LinkedEvent) {
        let channel_id = event.channel_id().to_owned();
        if app.links.generation(&channel_id).is_none() {
            app.links.visible = vec![(channel_id.clone(), "start".into())];
            app.sync_links();
        }
        let generation = app.links.generation(&channel_id).expect("購読を始める");
        app.on_app_event(AppEvent::Linked(generation, event));
    }

    const SECRET_LINK: &str = "http://127.0.0.1:9/channels/c2?message=s1";

    #[tokio::test]
    async fn links_to_other_channels_are_fetched_shortened_and_embedded() {
        let mut app = app_with_link(&format!("見て {SECRET_LINK}"));
        let screen = render(&mut app);
        assert!(screen.contains("┃ リンク先を読み込み中…"), "{screen}");
        assert!(screen.contains(SECRET_LINK), "{screen}");
        // 画面に出ているリンク先だけを取得する。
        assert_eq!(app.links.visible, [("c2".to_owned(), "s1".to_owned())]);
        app.sync_links();

        linked_row(&mut app, "**秘密**の話", json!({}));
        let screen = render(&mut app);
        assert!(screen.contains("見て 💬 Bobさん: #secret"), "{screen}");
        assert!(!screen.contains(SECRET_LINK), "{screen}");
        assert!(screen.contains("┃ #secret"), "{screen}");
        assert!(screen.contains("┃ 秘密の話"), "{screen}");

        // 開くと、そのチャンネルのメッセージを選ぶ。
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.current.as_deref(), Some("c2"));
        assert_eq!(app.selected.as_deref(), Some("s1"));
        assert!(app.thread.is_none());
    }

    #[tokio::test]
    async fn a_link_after_a_plain_block_is_shortened() {
        let plain = "http://127.0.0.1:9/channels/c2?message=literal";
        let mut app = app_with_link(&format!("<plain>\n```\n{plain}\n</plain>\n{SECRET_LINK}"));
        linked_row(&mut app, "秘密の話", json!({}));
        let screen = render(&mut app);
        assert!(screen.contains("💬 Bobさん: #secret"), "{screen}");
        assert!(!screen.contains(SECRET_LINK), "{screen}");
        // `<plain>` の中は文字のまま出し、リンクにしない。
        assert!(screen.contains(plain), "{screen}");
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.mode, Mode::Normal, "開けるリンクは 1 つ");
        assert_eq!(app.selected.as_deref(), Some("s1"));
    }

    #[tokio::test]
    async fn encrypted_and_app_messages_do_not_show_content() {
        let mut app = app_with_link(SECRET_LINK);
        linked_row(&mut app, "平文の差し込み", json!({ "ciphertext": "{}" }));
        let screen = render(&mut app);
        assert!(
            screen.contains("このメッセージは暗号化されています"),
            "{screen}"
        );
        assert!(!screen.contains("平文の差し込み"), "{screen}");

        let mut app = app_with_link(SECRET_LINK);
        linked_row(
            &mut app,
            "通知の本文",
            json!({ "card": r#"{"title":"通知"}"# }),
        );
        let screen = render(&mut app);
        assert!(screen.contains("┃ Appのメッセージ"), "{screen}");
        assert!(!screen.contains("通知の本文"), "{screen}");
    }

    #[tokio::test]
    async fn unlisted_destinations_are_not_revealed_or_opened() {
        let link = "http://127.0.0.1:9/channels/hidden?message=s1";
        let mut app = app_with_link(link);
        let screen = render(&mut app);
        assert!(screen.contains("┃ メッセージが見つかりません"), "{screen}");
        assert!(screen.contains(link), "{screen}");
        assert!(app.links.visible.is_empty());
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.current.as_deref(), Some("c1"));
        assert!(screen.contains(link));
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.as_str()),
            Some("メッセージが見つかりません")
        );
    }

    #[tokio::test]
    async fn links_in_the_open_channel_use_its_rows_and_open_threads() {
        let reply = "http://127.0.0.1:9/channels/c1?thread=m1&message=r1";
        let mut app = app_with_link(reply);
        let screen = render(&mut app);
        assert!(screen.contains("💬 Aliceさん: #general"), "{screen}");
        assert!(screen.contains("┃ #general 内のスレッド"), "{screen}");
        assert!(app.links.visible.is_empty(), "同期済みの行は取り直さない");
        press(&mut app, KeyCode::Char('o'));
        let thread = app.thread.as_ref().expect("スレッドを開く");
        assert_eq!(thread.root_id, "m1");
        assert_eq!(thread.selected.as_deref(), Some("r1"));
        assert_eq!(app.focus, Focus::Thread);
    }

    #[tokio::test]
    async fn a_message_with_several_links_asks_which_to_open() {
        let mut app = app_with_link(&format!(
            "http://127.0.0.1:9/channels/c1?message=m1 [秘密](http://127.0.0.1:9/channels/c2) と {SECRET_LINK}"
        ));
        press(&mut app, KeyCode::Char('o'));
        let screen = render(&mut app);
        assert!(screen.contains("リンクを開く"), "{screen}");
        assert!(screen.contains("2. #secret"), "{screen}");
        press(&mut app, KeyCode::Char('j'));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.current.as_deref(), Some("c2"));
    }

    #[tokio::test]
    async fn missing_messages_are_not_opened() {
        let mut app = app_with_link(SECRET_LINK);
        deliver(
            &mut app,
            LinkedEvent::Rows {
                channel_id: "c2".into(),
                rows: vec![("s1".into(), None)],
            },
        );
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.current.as_deref(), Some("c1"));
        assert_eq!(app.selected.as_deref(), Some("l1"));
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.as_str()),
            Some("メッセージが見つかりません")
        );
    }

    #[tokio::test]
    async fn a_pending_link_does_not_replace_where_the_user_went_next() {
        let rows = || {
            batch(vec![
                (
                    "m2",
                    json!({ "id": "m2", "user_id": "u2", "channel_id": "c2", "content": "親",
                            "created_at": "2026-11-01 01:00:00" }),
                ),
                (
                    "s1",
                    json!({ "id": "s1", "user_id": "u2", "channel_id": "c2", "content": "返信",
                            "created_at": "2026-11-01 02:00:00", "parent_id": "m2" }),
                ),
            ])
        };
        let arrive =
            |app: &mut App| app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c2".into()), rows()));
        // 返信と分からないうちに開くと、行が届いた時点でスレッドを開く。
        let mut app = app_with_link(SECRET_LINK);
        press(&mut app, KeyCode::Char('o'));
        arrive(&mut app);
        assert_eq!(app.thread.as_ref().unwrap().root_id, "m2");

        // その前に自分でスレッドを開いて閉じたら、移動しない。
        let mut app = app_with_link(SECRET_LINK);
        press(&mut app, KeyCode::Char('o'));
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Esc);
        arrive(&mut app);
        assert!(app.thread.is_none());
    }

    #[tokio::test]
    async fn the_link_chooser_scrolls_to_the_selection() {
        let content: String = (1..=24)
            .map(|n| format!("http://127.0.0.1:9/channels/c2?message=n{n} "))
            .collect();
        let mut app = app_with_link(&content);
        press(&mut app, KeyCode::Char('o'));
        assert!(render(&mut app).contains("▶ 1. "));
        for _ in 0..22 {
            press(&mut app, KeyCode::Char('j'));
        }
        let screen = render(&mut app);
        assert!(screen.contains("▶ 23. "), "{screen}");
        assert!(screen.contains("Esc: 閉じる"), "{screen}");
    }

    #[tokio::test]
    async fn the_chooser_fetches_links_beyond_the_per_message_limit() {
        let content: String = (1..=5)
            .map(|n| format!("http://127.0.0.1:9/channels/c2?message=n{n} "))
            .collect();
        let mut app = app_with_link(&content);
        render(&mut app);
        assert_eq!(app.links.visible.len(), 3);
        press(&mut app, KeyCode::Char('o'));
        render(&mut app);
        assert_eq!(app.links.visible.len(), 3 + 5);
        deliver(
            &mut app,
            LinkedEvent::Rows {
                channel_id: "c2".into(),
                rows: vec![("n5".into(), None)],
            },
        );
        for _ in 0..4 {
            press(&mut app, KeyCode::Char('j'));
        }
        assert!(render(&mut app).contains("5. メッセージが見つかりません"));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.current.as_deref(), Some("c1"));
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.as_str()),
            Some("メッセージが見つかりません")
        );
    }

    #[tokio::test]
    async fn the_chooser_fetches_every_row_it_shows() {
        let content: String = (1..=30)
            .map(|n| format!("http://127.0.0.1:9/channels/c2?message=n{n} "))
            .collect();
        let mut app = app_with_link(&content);
        press(&mut app, KeyCode::Char('o'));
        let screen = render_sized(&mut app, 100, 50);
        assert!(screen.contains("30. "), "{screen}");
        assert_eq!(app.links.visible.len(), 3 + 30);
    }

    #[tokio::test]
    async fn a_missing_reply_is_reported_in_the_thread() {
        let mut app = app_with_link("http://127.0.0.1:9/channels/c2?thread=m2&message=gone");
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(
            app.thread.as_ref().unwrap().selected.as_deref(),
            Some("gone")
        );
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c2".into()),
            batch(vec![(
                "m2",
                json!({ "id": "m2", "user_id": "u2", "channel_id": "c2", "content": "親",
                        "created_at": "2026-11-01 01:00:00" }),
            )]),
        ));
        assert_eq!(app.thread.as_ref().unwrap().selected, None);
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.as_str()),
            Some("メッセージが見つかりません")
        );
    }

    #[tokio::test]
    async fn a_reply_opens_its_real_thread_once_known() {
        // `?thread=` が実際の親と違っていても、行が届いたら実際の親のスレッドを開く。
        let mut app = app_with_link("http://127.0.0.1:9/channels/c2?thread=other&message=s1");
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.thread.as_ref().unwrap().root_id, "other");
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c2".into()),
            batch(vec![
                (
                    "m2",
                    json!({ "id": "m2", "user_id": "u2", "channel_id": "c2", "content": "親",
                            "created_at": "2026-11-01 01:00:00" }),
                ),
                (
                    "s1",
                    json!({ "id": "s1", "user_id": "u2", "channel_id": "c2", "content": "返信",
                            "created_at": "2026-11-01 02:00:00", "parent_id": "m2" }),
                ),
            ]),
        ));
        let thread = app.thread.as_ref().unwrap();
        assert_eq!(thread.root_id, "m2");
        assert_eq!(thread.selected.as_deref(), Some("s1"));
    }

    /// c2 の `s1`（`m2` への返信）と、ルート投稿の `m2`・`other` を届ける。
    fn arrive_in_c2(app: &mut App) {
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c2".into()),
            batch(vec![
                (
                    "m2",
                    json!({ "id": "m2", "user_id": "u2", "channel_id": "c2", "content": "親",
                            "created_at": "2026-11-01 01:00:00" }),
                ),
                (
                    "other",
                    json!({ "id": "other", "user_id": "u2", "channel_id": "c2", "content": "別の親",
                            "created_at": "2026-11-01 01:30:00" }),
                ),
                (
                    "s1",
                    json!({ "id": "s1", "user_id": "u2", "channel_id": "c2", "content": "返信",
                            "created_at": "2026-11-01 02:00:00", "parent_id": "m2" }),
                ),
            ]),
        ));
    }

    const WRONG_THREAD_LINK: &str = "http://127.0.0.1:9/channels/c2?thread=other&message=s1";

    fn notice(app: &App) -> Option<&str> {
        app.notice.as_ref().map(|(text, _)| text.as_str())
    }

    #[tokio::test]
    async fn replies_wait_until_the_linked_thread_is_confirmed() {
        let mut app = app_with_link(WRONG_THREAD_LINK);
        press(&mut app, KeyCode::Char('o'));
        // 実際の親が分かるまでは、返信を書き始めない。
        press(&mut app, KeyCode::Char('i'));
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(
            notice(&app),
            Some("リンク先を確認しています。少し待ってから返信してください")
        );
        arrive_in_c2(&mut app);
        press(&mut app, KeyCode::Char('i'));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.target, Target::Reply("m2".into()));
    }

    #[tokio::test]
    async fn a_reply_being_written_keeps_its_thread() {
        let mut app = app_with_link(WRONG_THREAD_LINK);
        press(&mut app, KeyCode::Char('o'));
        // 書きかけの返信（送れずに戻したものなど）の送り先は、あとから分かった行き先に切り替えない。
        app.target = Target::Reply("other".into());
        app.mode = Mode::Insert;
        arrive_in_c2(&mut app);
        assert_eq!(app.thread.as_ref().unwrap().root_id, "other");
        assert_eq!(app.target, Target::Reply("other".into()));
        assert_eq!(
            notice(&app),
            Some("入力中の本文があるため、リンク先へは切り替えていません")
        );
    }

    #[tokio::test]
    async fn a_root_message_link_ignores_the_thread_parameter() {
        let link = "http://127.0.0.1:9/channels/c2?thread=other&message=m2";
        // 行が分かる前は `?thread=` のスレッドを開き、ルート投稿と分かったらタイムラインで選ぶ。
        let mut app = app_with_link(link);
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.thread.as_ref().unwrap().root_id, "other");
        arrive_in_c2(&mut app);
        assert!(app.thread.is_none());
        assert_eq!(app.selected.as_deref(), Some("m2"));
        assert_eq!(app.focus, Focus::Messages);
        // 行が分かっていれば、はじめからタイムラインで選ぶ。
        let mut app = app_with_link(link);
        deliver(
            &mut app,
            LinkedEvent::Rows {
                channel_id: "c2".into(),
                rows: vec![(
                    "m2".into(),
                    json!({ "id": "m2", "user_id": "u2", "channel_id": "c2", "content": "親",
                            "created_at": "2026-11-01 01:00:00" })
                    .as_object()
                    .cloned(),
                )],
            },
        );
        press(&mut app, KeyCode::Char('o'));
        assert!(app.thread.is_none());
        assert_eq!(app.selected.as_deref(), Some("m2"));
    }

    #[tokio::test]
    async fn a_remembered_row_is_checked_again_after_opening() {
        let mut app = app_with_link(SECRET_LINK);
        linked_row(&mut app, "覚えている本文", json!({}));
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.selected.as_deref(), Some("s1"));
        // 覚えている間に削除されていたら、行がそろった時点で知らせる。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c2".into()),
            batch(Vec::new()),
        ));
        assert_eq!(app.selected, None);
        assert_eq!(notice(&app), Some("メッセージが見つかりません"));
    }

    #[tokio::test]
    async fn a_link_is_checked_again_when_the_channel_is_resubscribed() {
        let mut app = app_with_link("http://127.0.0.1:9/channels/c1?message=m1");
        // c1 の購読が止まっていて、開くと取り直す。
        let stopped = tokio::spawn(async {});
        while !stopped.is_finished() {
            tokio::task::yield_now().await;
        }
        app.subscriptions
            .insert(ShapeId::Messages("c1".into()), stopped);
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.selected.as_deref(), Some("m1"));
        // 取り直したら、削除されていた。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(Vec::new()),
        ));
        assert_eq!(app.selected, None);
        assert_eq!(notice(&app), Some("メッセージが見つかりません"));
    }

    #[tokio::test]
    async fn the_omikuji_popup_does_not_mark_the_timeline_as_read() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        app.omikuji_year = Some(2027);
        app.mode = Mode::Omikuji;
        app.newest_shown = None;
        render(&mut app);
        assert_eq!(app.newest_shown, None, "the popup covers the timeline");
        app.mode = Mode::Normal;
        render(&mut app);
        assert!(app.newest_shown.is_some());
    }

    #[tokio::test]
    async fn the_link_chooser_does_not_mark_the_timeline_as_read() {
        let mut app = app_with_link(&format!(
            "http://127.0.0.1:9/channels/c1?message=m1 {SECRET_LINK}"
        ));
        press(&mut app, KeyCode::Char('o'));
        assert!(matches!(app.mode, Mode::Links { .. }));
        app.newest_shown = None;
        render(&mut app);
        assert_eq!(app.newest_shown, None, "the popup covers the timeline");
        press(&mut app, KeyCode::Esc);
        render(&mut app);
        assert!(app.newest_shown.is_some());
    }

    #[tokio::test]
    async fn a_link_that_turns_out_to_be_missing_is_reported() {
        let mut app = app_with_link(SECRET_LINK);
        // 取得の前に開き、行がそろってから、ないと分かる。
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.selected.as_deref(), Some("s1"));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c2".into()),
            batch(Vec::new()),
        ));
        assert_eq!(app.selected, None);
        assert_eq!(
            app.notice.as_ref().map(|(text, _)| text.as_str()),
            Some("メッセージが見つかりません")
        );
    }

    #[tokio::test]
    async fn an_unconfirmed_thread_is_not_written_to_wherever_the_cursor_is() {
        let mut app = app_with_link(WRONG_THREAD_LINK);
        press(&mut app, KeyCode::Char('o'));
        // 行が届く前にカーソルを動かすと、選択はなくなる。
        press(&mut app, KeyCode::Char('j'));
        assert_eq!(app.thread.as_ref().unwrap().selected, None);
        press(&mut app, KeyCode::Char('i'));
        assert_eq!(app.mode, Mode::Normal);
        // 参加・退出・再開も、仮の親には要求しない。
        for key in ['J', 'L', 'u'] {
            app.notice = None;
            press(&mut app, KeyCode::Char(key));
            assert_eq!(
                notice(&app),
                Some("リンク先を確認しています。少し待ってから操作してください"),
                "{key}"
            );
        }
        // 同じチャンネルをサイドバーから選び直しても、確かめるまでは書き込まない。
        app.sidebar_index = app
            .sidebar_items()
            .iter()
            .position(|item| *item == SidebarItem::Channel("c2".into()))
            .unwrap();
        app.focus = Focus::Sidebar;
        press(&mut app, KeyCode::Enter);
        app.focus = Focus::Thread;
        press(&mut app, KeyCode::Char('i'));
        assert_eq!(app.mode, Mode::Normal);
        // 戻した下書きも、仮のスレッドには送らない。
        app.target = Target::Reply("other".into());
        app.mode = Mode::Insert;
        press(&mut app, KeyCode::Char('x'));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.composer.lines(), ["x"]);
        press(&mut app, KeyCode::Esc);
        app.composer = Default::default();
        // 実際の親が分かれば、そのスレッドに切り替えて返信できる。
        arrive_in_c2(&mut app);
        let thread = app.thread.as_ref().unwrap();
        assert_eq!(thread.root_id, "m2");
        assert_eq!(thread.selected.as_deref(), Some("s1"));
        press(&mut app, KeyCode::Char('i'));
        assert_eq!(app.target, Target::Reply("m2".into()));
        assert_eq!(app.mode, Mode::Insert);
    }

    #[tokio::test]
    async fn a_reply_draft_is_not_moved_by_following_a_link() {
        let links = [
            "http://127.0.0.1:9/channels/c1?message=m1",
            "http://127.0.0.1:9/channels/c1?thread=l1",
            "http://127.0.0.1:9/channels/c1",
            "http://127.0.0.1:9/channels/c2",
            SECRET_LINK,
        ];
        for link in links {
            let mut app = app_with_link(link);
            // `m1` のスレッドで返信を書きかけて、リンクを開く。
            app.selected = Some("m1".into());
            press(&mut app, KeyCode::Enter);
            press(&mut app, KeyCode::Char('i'));
            press(&mut app, KeyCode::Char('x'));
            press(&mut app, KeyCode::Esc);
            app.focus = Focus::Messages;
            app.selected = Some("l1".into());
            press(&mut app, KeyCode::Char('o'));
            assert_eq!(app.current.as_deref(), Some("c1"), "{link}");
            assert_eq!(app.thread.as_ref().unwrap().root_id, "m1", "{link}");
            assert_eq!(app.target, Target::Reply("m1".into()), "{link}");
            assert_eq!(notice(&app), Some(REPLY_DRAFT_KEEPS_PLACE), "{link}");
            assert_eq!(app.focus, Focus::Messages, "{link}");
        }
        // 同じスレッドの返信へは移れる。
        let mut app = app_with_link("http://127.0.0.1:9/channels/c1?thread=m1&message=r1");
        app.selected = Some("m1".into());
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('i'));
        press(&mut app, KeyCode::Char('x'));
        press(&mut app, KeyCode::Esc);
        app.focus = Focus::Messages;
        app.selected = Some("l1".into());
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.thread.as_ref().unwrap().selected.as_deref(), Some("r1"));
        assert_eq!(app.target, Target::Reply("m1".into()));
    }

    #[tokio::test]
    async fn a_stopped_sync_releases_the_unconfirmed_thread() {
        let mut app = app_with_link(WRONG_THREAD_LINK);
        press(&mut app, KeyCode::Char('o'));
        app.on_shape(ShapeEvent::Failed(
            ShapeId::Messages("c2".into()),
            "403".into(),
        ));
        assert!(app.thread.is_none());
        assert_eq!(app.focus, Focus::Messages);
        assert!(
            notice(&app).is_some_and(|text| text.ends_with("開き直してください")),
            "{:?}",
            notice(&app)
        );
    }

    #[tokio::test]
    async fn a_thread_that_does_not_exist_is_closed_even_while_writing() {
        let mut app = app_with_link("http://127.0.0.1:9/channels/c2?thread=nothing&message=s1");
        press(&mut app, KeyCode::Char('o'));
        // チャンネルへの投稿を書いている間に、行がそろう。
        app.focus = Focus::Messages;
        press(&mut app, KeyCode::Char('i'));
        arrive_in_c2(&mut app);
        assert!(app.thread.is_none());
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.target, Target::Channel);
    }

    #[tokio::test]
    async fn closing_a_bogus_thread_does_not_move_another_reply() {
        let mut app = app_with_link("http://127.0.0.1:9/channels/c2?thread=nothing&message=s1");
        press(&mut app, KeyCode::Char('o'));
        // 別のスレッドへの返信の書きかけがあれば、閉じて送り先を変えない。
        app.target = Target::Reply("other".into());
        app.composer.insert_str("書きかけ");
        arrive_in_c2(&mut app);
        assert_eq!(app.thread.as_ref().unwrap().root_id, "nothing");
        assert_eq!(app.target, Target::Reply("other".into()));
    }

    #[tokio::test]
    async fn links_waiting_for_the_main_sync_time_out_and_stop() {
        let mut app = app();
        app.open_channel("c2".into());
        let shape = ShapeId::Messages("c2".into());
        let rows = |up_to_date: bool, reset: bool| {
            let mut rows = batch(vec![(
                "m2",
                json!({ "id": "m2", "user_id": "u2", "channel_id": "c2",
                        "content": "http://127.0.0.1:9/channels/c2?message=later",
                        "created_at": "2026-11-01 01:00:00" }),
            )]);
            rows.up_to_date = up_to_date;
            rows.reset = reset;
            rows
        };
        let target = LinkTarget {
            channel_id: "c2".into(),
            message_id: Some("later".into()),
            thread_id: None,
        };
        let state = |app: &App, after: std::time::Duration| match app.link_state(
            &target,
            std::time::Instant::now() + after,
            &DrawCache::default(),
        ) {
            LinkState::Loading => "loading",
            LinkState::Failed => "failed",
            LinkState::Unavailable { .. } => "unavailable",
            _ => "shown",
        };
        let now = std::time::Duration::ZERO;
        // リンク元の投稿だけが届いて、同期がそろわない。
        app.on_shape(ShapeEvent::Batch(shape.clone(), rows(false, false)));
        assert_eq!(state(&app, now), "loading");
        assert_eq!(state(&app, LOAD_TIMEOUT), "failed");
        assert!(app.links.visible.is_empty(), "追加の取得はしない");
        // そろったあとの取り直しは、そこから待ち直す。
        app.on_shape(ShapeEvent::Batch(shape.clone(), rows(true, false)));
        assert_eq!(state(&app, now), "unavailable");
        let gap = std::time::Duration::from_millis(200);
        std::thread::sleep(gap);
        app.on_shape(ShapeEvent::Batch(shape.clone(), rows(false, true)));
        assert_eq!(state(&app, LOAD_TIMEOUT - gap / 2), "loading");
        assert_eq!(state(&app, LOAD_TIMEOUT), "failed");
        // 同期が停止したら、すぐに読み込めなかったものとする。
        app.on_shape(ShapeEvent::Failed(shape, "403".into()));
        assert_eq!(state(&app, now), "failed");
    }

    #[tokio::test]
    async fn a_stopped_main_sync_hides_the_rows_it_delivered() {
        let mut app = app_with_link("http://127.0.0.1:9/channels/c1?message=m1");
        assert!(render(&mut app).contains("┃ 親の本文"));
        let shape = ShapeId::Messages("c1".into());
        app.on_shape(ShapeEvent::Failed(shape.clone(), "403".into()));
        let screen = render(&mut app);
        assert!(
            screen.contains("┃ リンク先を読み込めませんでした"),
            "{screen}"
        );
        assert!(!screen.contains("┃ 親の本文"), "{screen}");
        assert!(!screen.contains("💬 Bobさん"), "{screen}");
        // 届いていない行も、見られないとは決めない。
        let missing = LinkTarget {
            channel_id: "c1".into(),
            message_id: Some("none".into()),
            thread_id: None,
        };
        assert_eq!(
            app.link_state(&missing, std::time::Instant::now(), &DrawCache::default()),
            LinkState::Failed
        );
        // 開き直した購読の行が届けば、また出す。
        app.on_shape(ShapeEvent::Batch(shape, batch(Vec::new())));
        assert!(render(&mut app).contains("┃ 親の本文"));
    }

    #[tokio::test]
    async fn ciphertext_seen_by_a_link_subscription_hides_and_blocks_plaintext() {
        let mut app = app_with_link(SECRET_LINK);
        linked_row(&mut app, "平文の差し込み", json!({}));
        assert!(render(&mut app).contains("┃ 平文の差し込み"));
        // 同じチャンネルの、ほかの行に暗号文が届いた。
        deliver(
            &mut app,
            LinkedEvent::Ciphertext {
                channel_id: "c2".into(),
            },
        );
        let screen = render(&mut app);
        assert!(!screen.contains("平文の差し込み"), "{screen}");
        assert!(
            screen.contains("このメッセージは暗号化されています"),
            "{screen}"
        );
        // 開いて、本同期に暗号文が届く前でも、平文では送らない。
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.current.as_deref(), Some("c2"));
        arrive_in_c2(&mut app);
        assert_eq!(app.channel_encryption("c2"), ChannelEncryption::Downgraded);
        press(&mut app, KeyCode::Char('i'));
        press(&mut app, KeyCode::Char('x'));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.composer.lines(), ["x"]);
        assert_eq!(notice(&app), Some(e2ee_chat::DOWNGRADED));
    }

    #[tokio::test]
    async fn opening_a_channel_hands_its_links_over_to_the_main_sync() {
        let mut app = app_with_link(SECRET_LINK);
        linked_row(&mut app, "覚えている本文", json!({}));
        press(&mut app, KeyCode::Char('o'));
        assert_eq!(app.links.generation("c2"), None, "購読を閉じる");
        arrive_in_c2(&mut app);
        // 本同期がそろったら覚えた結果は使わず、離れたあとは取り直す。
        app.open_channel("c1".into());
        assert_eq!(
            app.links
                .fetch(&("c2".into(), "s1".into()), std::time::Instant::now()),
            zoo2_client_core::links::LinkedFetch::Loading { stalled: false }
        );
    }

    fn sas_view(phase: zoo_crypto::SasPhase) -> crate::e2ee::verification::SasView {
        crate::e2ee::verification::SasView {
            transaction_id: "txn-1".into(),
            their_user_id: "u2".into(),
            their_device_id: Some("D2".into()),
            we_requested: false,
            started_at_ms: 0,
            phase,
            emoji: None,
            cancellation: None,
            method: None,
            qr_code: None,
            can_start_sas: false,
        }
    }

    #[tokio::test]
    async fn an_incoming_verification_comes_to_the_front_without_stealing_typing() {
        use crate::e2ee::verification::VerificationEvent;
        let mut app = app();
        let (_tx, stores) = tokio::sync::watch::channel(None);
        app.attach_encryption(crate::ui::encryption::E2eeContext {
            oidc: None,
            stores,
            crypto_root: None,
            events: None,
        });
        // 入力の途中では、キー操作を奪わずに知らせる。
        app.mode = Mode::Insert;
        app.on_app_event(AppEvent::Verification(VerificationEvent::View(sas_view(
            zoo_crypto::SasPhase::Incoming,
        ))));
        assert!(!app.devices.has_open_verification());
        assert!(render(&mut app).contains("検証の要求が届いています（D で開く）"));
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
        // `D` で開くと、前面に出す。
        press(&mut app, KeyCode::Char('D'));
        assert_eq!(app.mode, Mode::Devices);
        assert!(app.devices.has_open_verification());
        let screen = render_sized(&mut app, 100, 30);
        assert!(screen.contains("さんが検証を求めています"), "{screen}");
        assert!(screen.contains("受け入れる"), "{screen}");

        // 通常の画面では、届いたらすぐに前面に出す。
        let mut app = self::app();
        let (_tx, stores) = tokio::sync::watch::channel(None);
        app.attach_encryption(crate::ui::encryption::E2eeContext {
            oidc: None,
            stores,
            crypto_root: None,
            events: None,
        });
        app.on_app_event(AppEvent::Verification(VerificationEvent::View(sas_view(
            zoo_crypto::SasPhase::Cancelled,
        ))));
        assert!(
            !app.devices.has_open_verification(),
            "終わった検証は出さない"
        );
        let mut view = sas_view(zoo_crypto::SasPhase::Incoming);
        view.transaction_id = "txn-2".into();
        app.on_app_event(AppEvent::Verification(VerificationEvent::View(view)));
        assert!(app.devices.has_open_verification());
        assert!(render_sized(&mut app, 100, 30).contains("さんが検証を求めています"));
    }

    #[tokio::test]
    async fn the_devices_screen_opens_with_d_and_closes_with_esc() {
        let mut app = app();
        press(&mut app, KeyCode::Char('D'));
        assert_eq!(app.mode, Mode::Devices);
        assert!(render_sized(&mut app, 100, 30).contains("端末と検証"));
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
    }

    #[tokio::test]
    async fn control_characters_from_the_server_never_reach_the_screen() {
        let mut app = app();
        app.current = Some("c1".into());
        let esc = "\u{1b}]52;c;QUFB\u{7}\u{1b}c\u{1b}[2J\u{9b}31m";
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![(
                "c1",
                json!({ "id": "c1", "channel_name": format!("gen{esc}eral"), "is_private": "f",
                           "description": format!("desc{esc}") }),
            )]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            batch(vec![(
                "u2",
                json!({ "id": "u2", "user_name": "bob", "display_name": format!("Bob{esc}") }),
            )]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "m1",
                json!({ "id": "m1", "user_id": "u2", "channel_id": "c1",
                           "content": format!("```\n{esc}\n```\n本文{esc}\ttab"),
                           "created_at": "2026-11-01 03:00:00" }),
            )]),
        ));
        let screen = render(&mut app);
        assert!(screen.contains("本文"));
        assert!(
            !screen.chars().any(|c| c.is_control() && c != '\n'),
            "control character in screen: {screen:?}"
        );
    }

    #[tokio::test]
    async fn tabs_and_crlf_in_server_strings_do_not_break_the_layout() {
        let mut app = app();
        app.current = Some("c1".into());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![(
                "c1",
                json!({ "id": "c1", "channel_name": "1234567890ab\t", "is_private": "f",
                           "description": "a\r\nb\tc" }),
            )]),
        ));
        let screen = render(&mut app);
        assert!(!screen.chars().any(|c| c.is_control() && c != '\n'));
        // サイドバー (幅 25) の右の枠線が、タブで広がったセルに消されない。
        let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let sidebar_width = (100u16 / 4).clamp(18, 32);
        assert_eq!(buffer[(sidebar_width - 1, 0)].symbol(), "╮");
        assert_eq!(buffer[(sidebar_width - 1, 1)].symbol(), "│");
    }

    #[test]
    fn scrub_buffer_replaces_control_characters_in_cells() {
        let mut buffer = ratatui::buffer::Buffer::empty(Rect::new(0, 0, 4, 1));
        buffer[(0, 0)].set_symbol("\u{1b}");
        buffer[(1, 0)].set_symbol("a");
        buffer[(2, 0)].set_symbol("\u{7}");
        scrub_buffer(&mut buffer);
        let symbols: Vec<_> = (0..4)
            .map(|x| buffer[(x, 0)].symbol().to_string())
            .collect();
        assert_eq!(symbols, ["\u{FFFD}", "a", "\u{FFFD}", " "]);
    }

    #[tokio::test]
    async fn archives_open_from_replies_without_appearing_in_the_tree() {
        let mut app = app();
        app.archived_threads.push(ThreadSummary {
            id: "r1".into(),
            channel_id: "c1".into(),
            content: "Nested history".into(),
            thread_archive_at: Some("2026-11-10T00:00:00".into()),
            reply_count: 1,
        });
        let items = app.sidebar_items();
        press(&mut app, KeyCode::Char('a'));
        assert_eq!(app.sidebar_items(), items);
        app.current = Some("c1".into());
        app.focus = Focus::Messages;
        app.selected = Some("r1".into());
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.thread.as_ref().unwrap().root_id, "r1");
        assert!(render(&mut app).contains("u:再Open / J:参加"));
        assert!(render(&mut app).contains("返信です"));
        let selected = SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "r1".into(),
            pinned: false,
        };
        assert!(!app.sidebar_items().contains(&selected));
        press(&mut app, KeyCode::Esc);
        assert!(app.thread.is_none());
        assert!(!app.sidebar_items().contains(&selected));
        assert!(app.archived_threads[0].thread_archive_at.is_some());
    }

    #[tokio::test]
    async fn reply_free_posts_do_not_become_temporary_threads() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "empty",
                json!({"id":"empty","user_id":"u2","channel_id":"c1",
                "content":"No replies","created_at":"2026-11-02 00:00:00"}),
            )]),
        ));
        app.current = Some("c1".into());
        app.focus = Focus::Messages;
        app.selected = Some("empty".into());
        press(&mut app, KeyCode::Enter);
        let row = SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "empty".into(),
            pinned: false,
        };
        assert!(app.thread.is_some());
        assert!(!app.sidebar_items().contains(&row));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "empty",
                json!({"id":"empty","user_id":"u2","channel_id":"c1",
                "content":"No replies","created_at":"2026-11-02 00:00:00",
                "thread_archive_at":"2026-11-10 00:00:00"}),
            )]),
        ));
        assert!(!app.sidebar_items().contains(&row));
    }

    #[tokio::test]
    async fn enter_on_a_reply_without_children_does_not_open_a_nested_thread() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "r1",
                json!({"id":"r1","user_id":"u1","channel_id":"c1",
                "content":"Nested root","parent_id":"m1","created_at":"2026-11-01 03:01:00",
                "thread_archive_at":"2026-11-10 00:00:00"}),
            )]),
        ));
        let row = SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "r1".into(),
            pinned: false,
        };
        assert!(!app.sidebar_items().contains(&row));
        app.current = Some("c1".into());
        app.focus = Focus::Messages;
        app.selected = Some("m1".into());
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Down);
        assert_eq!(app.thread.as_ref().unwrap().selected.as_deref(), Some("r1"));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.thread.as_ref().unwrap().root_id, "m1");
        assert!(!app.sidebar_items().contains(&row));
        let screen = render(&mut app);
        assert!(screen.contains("Nested root"), "{screen}");
        assert!(!screen.contains("u:再Open / J:参加"), "{screen}");
        assert!(!screen.contains("Nested reply"), "{screen}");
        press(&mut app, KeyCode::Esc);
        assert!(!app.sidebar_items().contains(&row));
        assert!(app.thread_is_archived("c1", "r1"));
    }

    #[tokio::test]
    async fn enter_on_a_legacy_reply_with_children_opens_it_read_only_for_migration() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![
                (
                    "r1",
                    json!({"id":"r1","user_id":"u1","channel_id":"c1",
                "content":"Nested root","parent_id":"m1","created_at":"2026-11-01 03:01:00",
                "thread_archive_at":"2026-11-10 00:00:00"}),
                ),
                (
                    "r2",
                    json!({"id":"r2","user_id":"u2","channel_id":"c1",
                "content":"Nested reply","parent_id":"r1","created_at":"2026-11-01 03:02:00"}),
                ),
            ]),
        ));
        let row = SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "r1".into(),
            pinned: false,
        };
        assert!(!app.sidebar_items().contains(&row));
        app.current = Some("c1".into());
        app.focus = Focus::Messages;
        app.selected = Some("m1".into());
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Down);
        assert_eq!(app.thread.as_ref().unwrap().selected.as_deref(), Some("r1"));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.thread.as_ref().unwrap().root_id, "r1");
        assert!(!app.sidebar_items().contains(&row));
        let screen = render(&mut app);
        assert!(screen.contains("Nested root"), "{screen}");
        assert!(screen.contains("Nested reply"), "{screen}");
        assert!(screen.contains("u:再Open / J:参加"), "{screen}");
        press(&mut app, KeyCode::Esc);
        assert!(!app.sidebar_items().contains(&row));
        assert!(app.thread_is_archived("c1", "r1"));
    }

    #[tokio::test]
    async fn reply_normalized_to_the_root_moves_the_open_thread() {
        let mut app = app();
        app.current = Some("c1".into());
        app.focus = Focus::Thread;
        app.thread = Some(crate::ui::app::ThreadView {
            root_id: "child".into(),
            selected: Some("x".into()),
            scroll: 3,
            inner_scroll: 1,
        });
        app.target = Target::Reply("child".into());
        app.on_app_event(AppEvent::ThreadRedirected {
            from: "other".into(),
            to: "root".into(),
        });
        assert_eq!(app.thread.as_ref().unwrap().root_id, "child");
        app.on_app_event(AppEvent::ThreadRedirected {
            from: "child".into(),
            to: "root".into(),
        });
        let thread = app.thread.as_ref().unwrap();
        assert_eq!(thread.root_id, "root");
        assert_eq!(thread.selected, None);
        assert_eq!(app.target, Target::Reply("root".into()));
    }

    #[tokio::test]
    async fn pinned_channels_render_first_with_a_star() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::UserPinnedChannels,
            batch(vec![
                (
                    "p1",
                    json!({
                        "user_id": "u1", "channel_id": "c2", "position": "0",
                        "created_at": "2026-11-11 00:00:00",
                        "updated_at": "2026-11-11 00:00:00"
                    }),
                ),
                (
                    "p2",
                    json!({
                        "user_id": "u1", "channel_id": "c1", "position": "1",
                        "created_at": "2026-11-11 00:00:00",
                        "updated_at": "2026-11-11 00:00:00"
                    }),
                ),
            ]),
        ));
        let items = app.sidebar_items();
        assert_eq!(items[0], SidebarItem::Pinned("c2".into()));
        assert_eq!(items[1], SidebarItem::Pinned("c1".into()));
        assert_eq!(items[2], SidebarItem::Channel("c1".into()));
        assert!(render(&mut app).contains("★"));
    }

    fn pin_c1(app: &mut App) {
        app.on_shape(ShapeEvent::Batch(
            ShapeId::UserPinnedChannels,
            batch(vec![(
                "p1",
                json!({
                    "user_id": "u1", "channel_id": "c1", "position": "0",
                    "created_at": "2026-11-11 00:00:00",
                    "updated_at": "2026-11-11 00:00:00"
                }),
            )]),
        ));
        app.active_threads.push(ThreadSummary {
            id: "m1".into(),
            channel_id: "c1".into(),
            content: "hello".into(),
            thread_archive_at: None,
            reply_count: 1,
        });
    }

    #[tokio::test]
    async fn pinned_channels_show_their_threads_like_the_channel_list() {
        let mut app = app();
        pin_c1(&mut app);
        let thread = |pinned| SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "m1".into(),
            pinned,
        };
        let items = app.sidebar_items();
        // ピン留めの行の下にも、通常の一覧と同じスレッドを出す。通常の一覧のスレッドも残る。
        assert_eq!(items[0], SidebarItem::Pinned("c1".into()));
        assert_eq!(items[1], thread(true));
        assert_eq!(items[2], SidebarItem::Channel("c1".into()));
        assert_eq!(items[3], thread(false));
        // 閲覧中のスレッドは、どちらの行の下にも残る。
        app.current = Some("c1".into());
        app.thread = Some(crate::ui::app::ThreadView {
            root_id: "m1".into(),
            selected: None,
            scroll: 0,
            inner_scroll: 0,
        });
        let items = app.sidebar_items();
        assert_eq!(
            items.iter().filter(|item| **item == thread(true)).count(),
            1
        );
        assert_eq!(
            items.iter().filter(|item| **item == thread(false)).count(),
            1
        );
        assert_eq!(render(&mut app).matches("hello (1)").count(), 2);
    }

    #[tokio::test]
    async fn opening_a_pinned_thread_keeps_the_cursor_on_the_pinned_row() {
        for pinned in [true, false] {
            let mut app = app();
            pin_c1(&mut app);
            let row = SidebarItem::Thread {
                channel_id: "c1".into(),
                id: "m1".into(),
                pinned,
            };
            app.focus = Focus::Sidebar;
            app.sidebar_index = app
                .sidebar_items()
                .iter()
                .position(|item| *item == row)
                .unwrap();
            press(&mut app, KeyCode::Enter);
            assert_eq!(app.focus, Focus::Thread);
            assert_eq!(
                app.thread.as_ref().map(|thread| thread.root_id.as_str()),
                Some("m1")
            );
            // 開いたあとも、カーソルは押した行（ピン留めの下か通常の一覧か）にある。
            assert_eq!(app.sidebar_items()[app.sidebar_index], row, "{pinned}");
        }
    }

    /// 別チャンネル (c2) の、一覧にないスレッド (r1) の一時の行。ピン留めの下にも、通常の一覧の下にも出る。
    fn temporary_row(pinned: bool) -> SidebarItem {
        SidebarItem::Thread {
            channel_id: "c2".into(),
            id: "r1".into(),
            pinned,
        }
    }

    /// c2（参加済み）に、返信のあるスレッド r1 がある。一覧 (`active_threads`) には載せない。
    /// `viewing` なら c2 を開いて r1 を閲覧中にして、c2 の下に一時の行を出す。
    fn app_with_unlisted_c2_thread(pin_c2: bool, viewing: bool) -> App {
        let mut app = app();
        let feed =
            |app: &mut App, id: ShapeId, rows| app.on_shape(ShapeEvent::Batch(id, batch(rows)));
        feed(
            &mut app,
            ShapeId::ChannelUsers,
            vec![("m2", json!({ "user_id": "u1", "channel_id": "c2" }))],
        );
        feed(
            &mut app,
            ShapeId::Messages("c2".into()),
            vec![
                (
                    "r1",
                    json!({ "id": "r1", "user_id": "u2", "channel_id": "c2",
                               "content": "root", "created_at": "2026-11-01 03:00:00" }),
                ),
                (
                    "r2",
                    json!({ "id": "r2", "user_id": "u1", "channel_id": "c2", "content": "reply",
                               "created_at": "2026-11-01 03:01:00", "parent_id": "r1" }),
                ),
            ],
        );
        if pin_c2 {
            feed(
                &mut app,
                ShapeId::UserPinnedChannels,
                vec![(
                    "p2",
                    json!({
                        "user_id": "u1", "channel_id": "c2", "position": "0",
                        "created_at": "2026-11-11 00:00:00",
                        "updated_at": "2026-11-11 00:00:00"
                    }),
                )],
            );
        }
        app.current = Some("c2".into());
        if viewing {
            app.thread = Some(crate::ui::app::ThreadView {
                root_id: "r1".into(),
                selected: None,
                scroll: 0,
                inner_scroll: 0,
            });
        }
        app
    }

    fn put_cursor_on(app: &mut App, row: &SidebarItem) {
        app.sidebar_index = app
            .sidebar_items()
            .iter()
            .position(|item| item == row)
            .unwrap();
    }

    fn cursor_row(app: &App) -> SidebarItem {
        app.sidebar_items()[app.sidebar_index].clone()
    }

    // 一時のスレッドの行が増減しても、カーソルは同じ行に残る。
    // ピン留めの下の行は c1 より前にあるので、増減すると、c1 の添字がずれる。

    #[tokio::test]
    async fn opening_a_channel_keeps_the_cursor_when_a_temporary_thread_row_disappears() {
        for pin_c2 in [true, false] {
            let mut app = app_with_unlisted_c2_thread(pin_c2, true);
            let before = app.sidebar_items();
            assert!(before.contains(&temporary_row(false)), "{pin_c2}");
            assert_eq!(before.contains(&temporary_row(true)), pin_c2, "{pin_c2}");

            let target = SidebarItem::Channel("c1".into());
            app.focus = Focus::Sidebar;
            put_cursor_on(&mut app, &target);
            press(&mut app, KeyCode::Enter);

            assert_eq!(app.current.as_deref(), Some("c1"));
            assert!(app.thread.is_none());
            assert_eq!(app.focus, Focus::Messages);
            let after = app.sidebar_items();
            assert!(
                !after.contains(&temporary_row(false)) && !after.contains(&temporary_row(true))
            );
            assert_eq!(cursor_row(&app), target, "{pin_c2}");
        }
    }

    #[tokio::test]
    async fn closing_a_thread_keeps_the_cursor_when_a_temporary_thread_row_disappears() {
        for pin_c2 in [true, false] {
            let mut app = app_with_unlisted_c2_thread(pin_c2, true);
            // c1 の行にカーソルを置いたまま、スレッドへ戻って Esc で閉じる。
            let target = SidebarItem::Channel("c1".into());
            put_cursor_on(&mut app, &target);
            app.focus = Focus::Thread;
            press(&mut app, KeyCode::Esc);

            assert!(app.thread.is_none());
            assert_eq!(app.focus, Focus::Messages);
            assert!(!app.sidebar_items().contains(&temporary_row(true)));
            assert_eq!(cursor_row(&app), target, "{pin_c2}");
        }
    }

    #[tokio::test]
    async fn opening_a_thread_keeps_the_cursor_when_a_temporary_thread_row_appears() {
        for pin_c2 in [true, false] {
            let mut app = app_with_unlisted_c2_thread(pin_c2, false);
            assert!(!app.sidebar_items().contains(&temporary_row(true)));
            let target = SidebarItem::Channel("c1".into());
            put_cursor_on(&mut app, &target);
            // メッセージ欄で、返信のあるメッセージを選んで Enter でスレッドを開く。
            app.focus = Focus::Messages;
            app.selected = Some("r1".into());
            press(&mut app, KeyCode::Enter);

            assert_eq!(app.focus, Focus::Thread);
            assert_eq!(
                app.thread.as_ref().map(|thread| thread.root_id.as_str()),
                Some("r1")
            );
            assert_eq!(
                app.sidebar_items().contains(&temporary_row(true)),
                pin_c2,
                "{pin_c2}"
            );
            assert_eq!(cursor_row(&app), target, "{pin_c2}");
        }
    }

    #[tokio::test]
    async fn restoring_a_failed_draft_keeps_the_cursor_when_a_temporary_thread_row_disappears() {
        let mut app = app_with_unlisted_c2_thread(true, true);
        let target = SidebarItem::Channel("c1".into());
        put_cursor_on(&mut app, &target);
        app.focus = Focus::Sidebar;
        // 別のチャンネル (c1) の送れなかった本文を戻すと、c1 を開き、c2 のスレッドは閉じる。
        app.on_app_event(AppEvent::RestoreDraft {
            channel_id: "c1".into(),
            target: Target::Channel,
            content: "戻す本文".into(),
            edit_base: None,
            command: None,
            reason: None,
        });
        press(&mut app, KeyCode::Char('R'));

        assert_eq!(app.current.as_deref(), Some("c1"));
        assert_eq!(app.composer.lines(), ["戻す本文"]);
        assert!(!app.sidebar_items().contains(&temporary_row(true)));
        assert_eq!(cursor_row(&app), target);
    }

    #[tokio::test]
    async fn leaving_a_thread_keeps_the_cursor_when_thread_rows_disappear() {
        for pinned in [true, false] {
            let mut app = app();
            if pinned {
                pin_c1(&mut app);
            } else {
                app.active_threads.push(ThreadSummary {
                    id: "m1".into(),
                    channel_id: "c1".into(),
                    content: "hello".into(),
                    thread_archive_at: None,
                    reply_count: 1,
                });
            }
            let target = SidebarItem::Channel("c1".into());
            put_cursor_on(&mut app, &target);
            let before = app.sidebar_items().len();
            // 退出の応答を待つあいだに動かしたカーソルは、スレッドの行が消えても、同じ行に残る。
            // ピン留めの下の行は c1 より前にあるので、消えると c1 の添字がずれる。
            app.on_app_event(AppEvent::ThreadLeft("m1".into()));

            assert!(app.sidebar_items().len() < before, "{pinned}");
            assert!(
                app.sidebar_items()
                    .iter()
                    .all(|item| !matches!(item, SidebarItem::Thread { .. }))
            );
            assert_eq!(cursor_row(&app), target, "{pinned}");
        }
    }

    #[tokio::test]
    async fn reopening_a_thread_keeps_the_cursor_when_a_thread_row_appears() {
        for pinned in [true, false] {
            let mut app = app();
            if pinned {
                pin_c1(&mut app);
            } else {
                app.active_threads.push(ThreadSummary {
                    id: "m1".into(),
                    channel_id: "c1".into(),
                    content: "hello".into(),
                    thread_archive_at: None,
                    reply_count: 1,
                });
            }
            // m1 はアーカイブ済みで、一覧には出ていない。
            let mut archived = app.active_threads.remove(0);
            archived.thread_archive_at = Some("2026-11-10T00:00:00".into());
            app.archived_threads.push(archived);
            assert!(
                app.sidebar_items()
                    .iter()
                    .all(|item| !matches!(item, SidebarItem::Thread { .. }))
            );
            let target = SidebarItem::Channel("c2".into());
            put_cursor_on(&mut app, &target);

            // 再Openすると、c1 の下に行が増える。c2 の添字がずれても、カーソルは c2 に残る。
            app.on_app_event(AppEvent::ThreadsChanged {
                reopened: Some("m1".into()),
            });

            assert!(
                app.sidebar_items()
                    .iter()
                    .any(|item| matches!(item, SidebarItem::Thread { .. })),
                "{pinned}"
            );
            assert_eq!(cursor_row(&app), target, "{pinned}");
        }
    }

    #[tokio::test]
    async fn redirecting_a_thread_keeps_the_cursor_when_a_temporary_thread_row_disappears() {
        for pin_c2 in [true, false] {
            let mut app = app_with_unlisted_c2_thread(pin_c2, true);
            // 返信先は、一覧にあるスレッド r0。閲覧中の r1 は一覧になく、一時の行が出ている。
            app.active_threads.push(ThreadSummary {
                id: "r0".into(),
                channel_id: "c2".into(),
                content: "listed".into(),
                thread_archive_at: None,
                reply_count: 1,
            });
            let temporary = |pinned| SidebarItem::Thread {
                channel_id: "c2".into(),
                id: "r1".into(),
                pinned,
            };
            assert!(app.sidebar_items().contains(&temporary(false)), "{pin_c2}");
            let target = SidebarItem::Channel("c1".into());
            put_cursor_on(&mut app, &target);

            // 返信すると、バックエンドは返信先を親 r0 に正規化する。r1 の行は消え、r0 の行が代わりになる。
            app.on_app_event(AppEvent::ThreadRedirected {
                from: "r1".into(),
                to: "r0".into(),
            });

            assert_eq!(
                app.thread.as_ref().map(|thread| thread.root_id.as_str()),
                Some("r0")
            );
            let after = app.sidebar_items();
            assert!(!after.contains(&temporary(false)) && !after.contains(&temporary(true)));
            assert_eq!(cursor_row(&app), target, "{pin_c2}");
        }
    }

    #[tokio::test]
    async fn pinned_dms_and_archived_threads_have_no_thread_rows() {
        let mut app = app();
        pin_c1(&mut app);
        app.archived_threads.push(ThreadSummary {
            id: "m1".into(),
            channel_id: "c1".into(),
            content: "hello".into(),
            thread_archive_at: Some("2026-11-10T00:00:00".into()),
            reply_count: 1,
        });
        // アーカイブ済みは、ピン留めの下にも出さない。
        app.active_threads.clear();
        assert!(
            app.sidebar_items()
                .iter()
                .all(|item| !matches!(item, SidebarItem::Thread { .. }))
        );
        // 参加していないチャンネルは、ピン留めしても、スレッドを出さない（通常の一覧と同じ）。
        app.active_threads.push(ThreadSummary {
            id: "m2".into(),
            channel_id: "c2".into(),
            content: "secret".into(),
            thread_archive_at: None,
            reply_count: 1,
        });
        app.on_shape(ShapeEvent::Batch(
            ShapeId::UserPinnedChannels,
            batch(vec![(
                "p2",
                json!({
                    "user_id": "u1", "channel_id": "c2", "position": "1",
                    "created_at": "2026-11-11 00:00:00",
                    "updated_at": "2026-11-11 00:00:00"
                }),
            )]),
        ));
        assert!(
            app.sidebar_items()
                .iter()
                .all(|item| !matches!(item, SidebarItem::Thread { .. }))
        );

        // 参加済みの DM をピン留めして、その DM で、返信のあるスレッドを閲覧中にしても、ピン留めの下にスレッドの行を
        // 出さない。DM の除外は、未参加による除外とは別の条件なので、参加済みの DM で確かめる
        // （通常の一覧の DM の下には、閲覧中のスレッドが出る。ピン留めの下には出さない）
        let feed =
            |app: &mut App, id: ShapeId, rows| app.on_shape(ShapeEvent::Batch(id, batch(rows)));
        feed(
            &mut app,
            ShapeId::Channels,
            vec![(
                "d1",
                json!({ "id": "d1", "channel_name": "dm:u1:u2", "is_private": "t", "is_dm": "t" }),
            )],
        );
        feed(
            &mut app,
            ShapeId::ChannelUsers,
            vec![("dm-m", json!({ "user_id": "u1", "channel_id": "d1" }))],
        );
        feed(
            &mut app,
            ShapeId::Messages("d1".into()),
            vec![
                (
                    "dr1",
                    json!({ "id": "dr1", "user_id": "u2", "channel_id": "d1",
                               "content": "dm root", "created_at": "2026-11-01 03:00:00" }),
                ),
                (
                    "dr2",
                    json!({ "id": "dr2", "user_id": "u1", "channel_id": "d1", "content": "dm reply",
                               "created_at": "2026-11-01 03:01:00", "parent_id": "dr1" }),
                ),
            ],
        );
        app.on_shape(ShapeEvent::Batch(
            ShapeId::UserPinnedChannels,
            batch(vec![(
                "p3",
                json!({
                    "user_id": "u1", "channel_id": "d1", "position": "2",
                    "created_at": "2026-11-11 00:00:00",
                    "updated_at": "2026-11-11 00:00:00"
                }),
            )]),
        ));
        app.active_threads.push(ThreadSummary {
            id: "dr1".into(),
            channel_id: "d1".into(),
            content: "dm root".into(),
            thread_archive_at: None,
            reply_count: 1,
        });
        app.current = Some("d1".into());
        app.thread = Some(crate::ui::app::ThreadView {
            root_id: "dr1".into(),
            selected: None,
            scroll: 0,
            inner_scroll: 0,
        });
        let items = app.sidebar_items();
        assert!(items.contains(&SidebarItem::Pinned("d1".into())));
        // 設定が、閲覧中のスレッドの行を出す経路に届いていることの確認（通常の一覧の DM の下には出る）
        assert!(items.contains(&SidebarItem::Thread {
            channel_id: "d1".into(),
            id: "dr1".into(),
            pinned: false,
        }));
        assert!(
            !items.iter().any(|item| matches!(
                item,
                SidebarItem::Thread { channel_id, pinned: true, .. } if channel_id == "d1"
            )),
            "{items:?}"
        );
    }

    #[tokio::test]
    async fn archived_pins_are_hidden_until_unarchived() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![(
                "c1",
                json!({
                    "id": "c1", "channel_name": "general", "is_private": "f",
                    "archive_at": "2026-11-10 00:00:00"
                }),
            )]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::UserPinnedChannels,
            batch(vec![(
                "p1",
                json!({
                    "user_id": "u1", "channel_id": "c1", "position": "0",
                    "created_at": "2026-11-11 00:00:00",
                    "updated_at": "2026-11-11 00:00:00"
                }),
            )]),
        ));
        assert!(
            !app.sidebar_items()
                .iter()
                .any(|item| matches!(item, SidebarItem::Pinned(_)))
        );
    }

    #[tokio::test]
    async fn unlisted_selected_archive_is_not_searchable_in_the_tree() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), batch(vec![("m1",json!({"id":"m1","user_id":"u2","channel_id":"c1","content":"Old conversation","created_at":"2026-11-01 03:00:00","thread_archive_at":"2026-11-10 00:00:00"}))])));
        app.current = Some("c1".into());
        app.focus = Focus::Messages;
        app.selected = Some("m1".into());
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.thread.as_ref().unwrap().root_id, "m1");
        assert!(app.thread_is_archived("c1", "m1"));
        assert!(app.search_matches("Old conversation").is_empty());
        assert_eq!(
            app.sidebar_items(),
            vec![
                SidebarItem::Channel("c1".into()),
                SidebarItem::Channel("c2".into()),
                SidebarItem::SelfDm
            ]
        );
        assert!(render(&mut app).contains("Old conversation"));
    }

    #[tokio::test]
    async fn unlisted_archive_renders_loaded_reply_count() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "m1",
                json!({"id":"m1","user_id":"u2","channel_id":"c1",
                    "content":"Old","created_at":"2026-11-01 03:00:00",
                    "thread_archive_at":"2026-11-10 00:00:00"}),
            )]),
        ));
        assert!(app.active_threads.is_empty());
        assert!(app.archived_threads.is_empty());
        assert_eq!(app.store.reply_counts("c1").get("m1"), Some(&1));
        app.current = Some("c1".into());
        app.focus = Focus::Messages;
        app.selected = Some("m1".into());
        press(&mut app, KeyCode::Enter);
        let screen = render(&mut app);
        assert!(!screen.contains("Old (1)"), "{screen}");
        assert!(screen.contains("返信 1 件"), "{screen}");
    }

    #[tokio::test]
    async fn archived_shape_state_survives_subscription_reset() {
        let mut app = app();
        app.open_channel("c1".into());
        let active = ThreadSummary {
            id: "m1".into(),
            channel_id: "c1".into(),
            content: "Old conversation".into(),
            thread_archive_at: None,
            reply_count: 1,
        };
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            threads: vec![active.clone()],
            next_cursor: None,
            requested_at: std::time::Instant::now(),
        });
        let stale_request = std::time::Instant::now();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "m1",
                json!({"id":"m1","user_id":"u2","channel_id":"c1","content":"Old conversation",
                "created_at":"2026-11-01 03:00:00","thread_archive_at":"2026-11-10 00:00:00"}),
            )]),
        ));
        app.open_channel("c2".into());
        assert!(app.store.message("c1", "m1").is_none());
        let row = SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "m1".into(),
            pinned: false,
        };
        assert!(!app.sidebar_items().contains(&row));
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: true,
            threads: vec![active.clone()],
            next_cursor: None,
            requested_at: stale_request,
        });
        assert!(!app.sidebar_items().contains(&row));
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            threads: vec![active],
            next_cursor: None,
            requested_at: std::time::Instant::now(),
        });
        assert!(app.sidebar_items().contains(&row));
    }

    #[tokio::test]
    async fn resync_reconciles_rows_added_by_an_index_response_during_the_snapshot() {
        for append in [false, true] {
            for replies in [0, 1] {
                let mut app = app();
                // 再同期開始時に親・返信・一覧のどれも存在しない状態にする。
                app.store.apply(
                    &ShapeId::Messages("c1".into()),
                    Batch {
                        reset: true,
                        ..Default::default()
                    },
                );
                app.open_channel("c1".into());
                app.on_shape(ShapeEvent::Batch(
                    ShapeId::Messages("c1".into()),
                    Batch {
                        reset: true,
                        ..Default::default()
                    },
                ));
                assert!(app.active_threads.is_empty());
                assert!(app.store.message("c1", "m1").is_none());
                app.on_app_event(AppEvent::Threads {
                    archived: false,
                    append,
                    requested_at: std::time::Instant::now(),
                    next_cursor: None,
                    threads: vec![ThreadSummary {
                        id: "m1".into(),
                        channel_id: "c1".into(),
                        content: "Late index row".into(),
                        thread_archive_at: None,
                        reply_count: 1,
                    }],
                });
                let row = SidebarItem::Thread {
                    channel_id: "c1".into(),
                    id: "m1".into(),
                    pinned: false,
                };
                assert!(app.sidebar_items().contains(&row));
                let mut snapshot = batch(vec![(
                    "m1",
                    json!({"id":"m1","user_id":"u2","channel_id":"c1",
                    "content":"Late index row","created_at":"2026-11-01 03:00:00"}),
                )]);
                snapshot.up_to_date = false;
                app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), snapshot));
                assert!(app.sidebar_items().contains(&row));
                if replies > 0 {
                    let mut reply = batch(vec![(
                        "r1",
                        json!({"id":"r1","user_id":"u1","channel_id":"c1",
                        "content":"Still exists","parent_id":"m1","created_at":"2026-11-01 03:01:00"}),
                    )]);
                    reply.up_to_date = false;
                    app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), reply));
                }
                let stale_request = std::time::Instant::now();
                app.on_shape(ShapeEvent::Batch(
                    ShapeId::Messages("c1".into()),
                    Batch {
                        up_to_date: true,
                        ..Default::default()
                    },
                ));
                assert_eq!(app.store.replies("c1", "m1").len(), replies);
                assert_eq!(app.sidebar_items().contains(&row), replies > 0);
                app.on_app_event(AppEvent::ThreadsFailed {
                    archived: false,
                    append: false,
                    requested_at: std::time::Instant::now(),
                    message: "unavailable".into(),
                });
                app.on_app_event(AppEvent::Threads {
                    archived: false,
                    append,
                    requested_at: stale_request,
                    next_cursor: None,
                    threads: vec![ThreadSummary {
                        id: "m1".into(),
                        channel_id: "c1".into(),
                        content: "Late index row".into(),
                        thread_archive_at: None,
                        reply_count: 1,
                    }],
                });
                assert_eq!(app.sidebar_items().contains(&row), replies > 0);
            }
        }
    }

    #[tokio::test]
    async fn resync_keeps_rows_until_the_complete_snapshot_reconciles_reply_counts() {
        for count in [0, 1, 2] {
            let mut app = app();
            app.open_channel("c1".into());
            let summary = ThreadSummary {
                id: "m1".into(),
                channel_id: "c1".into(),
                content: "Resync conversation".into(),
                thread_archive_at: None,
                reply_count: 1,
            };
            app.on_app_event(AppEvent::Threads {
                archived: false,
                append: false,
                requested_at: std::time::Instant::now(),
                next_cursor: None,
                threads: vec![summary.clone()],
            });
            let row = SidebarItem::Thread {
                channel_id: "c1".into(),
                id: "m1".into(),
                pinned: false,
            };
            app.focus = Focus::Messages;
            app.selected = Some("m1".into());
            press(&mut app, KeyCode::Enter);
            for _ in 0..2 {
                app.on_shape(ShapeEvent::Batch(
                    ShapeId::Messages("c1".into()),
                    Batch {
                        reset: true,
                        ..Default::default()
                    },
                ));
                assert!(app.sidebar_items().contains(&row));
                assert_eq!(app.active_threads[0].reply_count, 1);
                assert_eq!(app.thread.as_ref().unwrap().root_id, "m1");
                assert!(render(&mut app).contains("読み込み中"));
            }
            let mut root = batch(vec![(
                "m1",
                json!({"id":"m1","user_id":"u2","channel_id":"c1",
                "content":"Resync conversation","created_at":"2026-11-01 03:00:00"}),
            )]);
            root.up_to_date = false;
            app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), root));
            assert!(app.sidebar_items().contains(&row));
            assert_eq!(app.active_threads[0].reply_count, 1);
            for i in 0..count {
                let id = format!("restored-{i}");
                let mut reply = batch(vec![(
                    &id,
                    json!({"id":id,"user_id":"u1","channel_id":"c1",
                    "content":"Restored reply","parent_id":"m1","created_at":"2026-11-01 03:01:00"}),
                )]);
                reply.up_to_date = false;
                app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), reply));
                assert_eq!(app.active_threads[0].reply_count, 1);
            }
            let stale_request = std::time::Instant::now();
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Messages("c1".into()),
                Batch {
                    up_to_date: true,
                    ..Default::default()
                },
            ));
            assert_eq!(app.store.replies("c1", "m1").len(), count);
            assert_eq!(app.sidebar_items().contains(&row), count > 0);
            if count > 0 {
                assert_eq!(app.active_threads[0].reply_count, count as u64);
            }
            app.on_app_event(AppEvent::Threads {
                archived: false,
                append: false,
                requested_at: stale_request,
                next_cursor: None,
                threads: vec![summary],
            });
            app.on_app_event(AppEvent::ThreadsFailed {
                archived: false,
                append: false,
                requested_at: std::time::Instant::now(),
                message: "unavailable".into(),
            });
            assert_eq!(app.sidebar_items().contains(&row), count > 0);
            if count > 0 {
                assert_eq!(app.active_threads[0].reply_count, count as u64);
            }
        }
    }

    #[tokio::test]
    async fn resubscribing_reconciles_known_rows_even_when_the_store_was_unloaded() {
        for root_exists in [false, true] {
            let mut app = app();
            app.open_channel("c1".into());
            app.on_app_event(AppEvent::Threads {
                archived: false,
                append: false,
                requested_at: std::time::Instant::now(),
                next_cursor: None,
                threads: vec![ThreadSummary {
                    id: "m1".into(),
                    channel_id: "c1".into(),
                    content: "Known thread".into(),
                    thread_archive_at: None,
                    reply_count: 1,
                }],
            });
            app.open_channel("c2".into());
            app.open_channel("c1".into());
            assert!(app.store.message("c1", "m1").is_none());
            let row = SidebarItem::Thread {
                channel_id: "c1".into(),
                id: "m1".into(),
                pinned: false,
            };
            assert!(app.sidebar_items().contains(&row));
            if root_exists {
                let mut snapshot = batch(vec![
                    (
                        "m1",
                        json!({"id":"m1","user_id":"u2","channel_id":"c1",
                        "content":"Known thread","created_at":"2026-11-01 03:00:00"}),
                    ),
                    (
                        "r1",
                        json!({"id":"r1","user_id":"u1","channel_id":"c1",
                        "content":"Reply","parent_id":"m1","created_at":"2026-11-01 03:01:00"}),
                    ),
                ]);
                snapshot.up_to_date = false;
                app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), snapshot));
            }
            assert!(app.sidebar_items().contains(&row));
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Messages("c1".into()),
                Batch {
                    up_to_date: true,
                    ..Default::default()
                },
            ));
            assert_eq!(app.sidebar_items().contains(&row), root_exists);
        }
    }

    #[tokio::test]
    async fn atomic_resync_keeps_a_pending_first_reply_and_reconciles_known_threads() {
        let mut app = app();
        app.open_channel("c1".into());
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            requested_at: std::time::Instant::now(),
            next_cursor: None,
            threads: vec![ThreadSummary {
                id: "m1".into(),
                channel_id: "c1".into(),
                content: "Known".into(),
                thread_archive_at: None,
                reply_count: 1,
            }],
        });
        let pending = json!({"id":"pending","user_id":"u2","channel_id":"c1",
            "content":"Pending first reply","created_at":"2026-11-01 03:00:00"});
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![("pending", pending.clone())]),
        ));
        app.focus = Focus::Messages;
        app.selected = Some("pending".into());
        press(&mut app, KeyCode::Enter);
        app.on_app_event(AppEvent::ThreadsChanged {
            reopened: Some("pending".into()),
        });
        let mut joined = app.active_threads.clone();
        joined.push(ThreadSummary {
            id: "pending".into(),
            channel_id: "c1".into(),
            content: "New thread".into(),
            thread_archive_at: None,
            reply_count: 0,
        });
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            requested_at: std::time::Instant::now(),
            next_cursor: None,
            threads: joined,
        });
        let mut snapshot = batch(vec![
            ("pending", pending),
            (
                "m1",
                json!({"id":"m1","user_id":"u2","channel_id":"c1",
                "content":"Known","created_at":"2026-11-01 03:00:00"}),
            ),
            (
                "a",
                json!({"id":"a","user_id":"u1","channel_id":"c1",
                "content":"A","parent_id":"m1","created_at":"2026-11-01 03:01:00"}),
            ),
            (
                "b",
                json!({"id":"b","user_id":"u1","channel_id":"c1",
                "content":"B","parent_id":"m1","created_at":"2026-11-01 03:02:00"}),
            ),
        ]);
        snapshot.reset = true;
        app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), snapshot));
        assert_eq!(
            app.active_threads
                .iter()
                .find(|row| row.id == "m1")
                .unwrap()
                .reply_count,
            2
        );
        assert_eq!(
            app.active_threads
                .iter()
                .find(|row| row.id == "pending")
                .unwrap()
                .reply_count,
            0
        );
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "first",
                json!({"id":"first","user_id":"u1","channel_id":"c1","content":"First",
                "parent_id":"pending","created_at":"2026-11-01 03:03:00"}),
            )]),
        ));
        assert_eq!(
            app.active_threads
                .iter()
                .find(|row| row.id == "pending")
                .unwrap()
                .reply_count,
            1
        );
        assert_eq!(app.thread.as_ref().unwrap().root_id, "pending");
    }

    #[tokio::test]
    async fn deleting_the_last_reply_removes_the_active_row_even_when_refresh_fails() {
        for (physical_delete, archived) in
            [(false, false), (true, false), (false, true), (true, true)]
        {
            let mut app = app();
            app.open_channel("c1".into());
            // fixtureの初期行が同期済みになってから、liveの削除を受信する。
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Messages("c1".into()),
                Batch {
                    up_to_date: true,
                    ..Default::default()
                },
            ));
            let thread = ThreadSummary {
                id: "m1".into(),
                channel_id: "c1".into(),
                content: "Conversation".into(),
                thread_archive_at: None,
                reply_count: 1,
            };
            app.on_app_event(AppEvent::Threads {
                archived: false,
                append: false,
                requested_at: std::time::Instant::now(),
                next_cursor: None,
                threads: vec![thread.clone()],
            });
            let row = SidebarItem::Thread {
                channel_id: "c1".into(),
                id: "m1".into(),
                pinned: false,
            };
            assert!(app.sidebar_items().contains(&row));
            if archived {
                app.on_shape(ShapeEvent::Batch(
                    ShapeId::Messages("c1".into()),
                    batch(vec![(
                        "m1",
                        json!({"id":"m1","user_id":"u2","channel_id":"c1",
                        "content":"Conversation","created_at":"2026-11-01 03:00:00",
                        "thread_archive_at":"2026-11-10 00:00:00"}),
                    )]),
                ));
                app.focus = Focus::Messages;
                app.selected = Some("m1".into());
                press(&mut app, KeyCode::Enter);
            }
            let stale_request = std::time::Instant::now();
            let deletion = if physical_delete {
                Batch {
                    changes: vec![Change::Delete { key: "r1".into() }],
                    ..Default::default()
                }
            } else {
                batch(vec![(
                    "r1",
                    json!({"id":"r1","user_id":"u1","channel_id":"c1",
                    "content":"返信です","parent_id":"m1","created_at":"2026-11-01 03:01:00",
                    "deleted_at":"2026-11-11 00:00:00"}),
                )])
            };
            app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), deletion));
            assert_eq!(app.store.reply_counts("c1").get("m1"), None);
            assert!(!app.active_threads.iter().any(|thread| thread.id == "m1"));
            app.on_app_event(AppEvent::Threads {
                archived: false,
                append: false,
                requested_at: stale_request,
                next_cursor: None,
                threads: vec![thread],
            });
            app.on_app_event(AppEvent::ThreadsFailed {
                archived: false,
                append: false,
                requested_at: std::time::Instant::now(),
                message: "unavailable".into(),
            });
            assert!(!app.sidebar_items().contains(&row));
            if archived {
                assert!(app.thread_is_archived("c1", "m1"));
                press(&mut app, KeyCode::Esc);
                assert!(!app.sidebar_items().contains(&row));
            }
            assert!(!render(&mut app).contains("Conversation (0)"));
        }
    }

    #[tokio::test]
    async fn first_reply_shape_updates_the_locally_created_thread_count() {
        let mut app = app();
        app.open_channel("c1".into());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "new-root",
                json!({"id":"new-root","user_id":"u2","channel_id":"c1",
                "content":"New thread","created_at":"2026-11-01 03:00:00"}),
            )]),
        ));
        app.focus = Focus::Messages;
        app.selected = Some("new-root".into());
        press(&mut app, KeyCode::Enter);
        app.on_app_event(AppEvent::ThreadsChanged {
            reopened: Some("new-root".into()),
        });
        let mut joined = app.active_threads.clone();
        joined.push(ThreadSummary {
            id: "new-root".into(),
            channel_id: "c1".into(),
            content: "New thread".into(),
            thread_archive_at: None,
            reply_count: 0,
        });
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            requested_at: std::time::Instant::now(),
            next_cursor: None,
            threads: joined,
        });
        assert_eq!(app.active_threads[0].reply_count, 0);
        let stale_request = std::time::Instant::now();
        app.on_app_event(AppEvent::ThreadsFailed {
            archived: false,
            append: false,
            requested_at: stale_request,
            message: "unavailable".into(),
        });
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "first",
                json!({"id":"first","user_id":"u1","channel_id":"c1",
                "content":"First reply","parent_id":"new-root","created_at":"2026-11-01 03:01:00"}),
            )]),
        ));
        assert_eq!(app.store.reply_counts("c1").get("new-root"), Some(&1));
        assert_eq!(app.active_threads[0].reply_count, 1);
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            requested_at: stale_request,
            next_cursor: None,
            threads: vec![ThreadSummary {
                id: "new-root".into(),
                channel_id: "c1".into(),
                content: "New thread".into(),
                thread_archive_at: None,
                reply_count: 0,
            }],
        });
        press(&mut app, KeyCode::Esc);
        assert!(render(&mut app).contains("New thread (1)"));
    }

    #[tokio::test]
    async fn shape_reopen_does_not_join_a_viewer_even_after_a_failed_refresh() {
        let mut app = app();
        app.open_channel("c1".into());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "m1",
                json!({"id":"m1","user_id":"u2","channel_id":"c1",
                "content":"Reopened remotely","created_at":"2026-11-01 03:00:00",
                "thread_archive_at":"2026-11-10 00:00:00"}),
            )]),
        ));
        app.focus = Focus::Messages;
        app.selected = Some("m1".into());
        press(&mut app, KeyCode::Enter);
        assert!(app.active_threads.is_empty());
        assert!(app.archived_threads.is_empty());
        let stale_request = std::time::Instant::now();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "m1",
                json!({"id":"m1","user_id":"u2","channel_id":"c1",
                "content":"Reopened remotely","created_at":"2026-11-01 03:00:00",
                "thread_archive_at":null}),
            )]),
        ));
        press(&mut app, KeyCode::Esc);
        let row = SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "m1".into(),
            pinned: false,
        };
        assert!(app.thread.is_none());
        assert!(!app.sidebar_items().contains(&row));
        assert!(!app.thread_is_archived("c1", "m1"));
        assert!(render(&mut app).contains("Reopened remotely"));
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            threads: vec![],
            next_cursor: None,
            requested_at: stale_request,
        });
        assert!(!app.sidebar_items().contains(&row));
        app.on_app_event(AppEvent::ThreadsFailed {
            archived: false,
            append: false,
            requested_at: std::time::Instant::now(),
            message: "unavailable".into(),
        });
        assert!(!app.sidebar_items().contains(&row));
        app.open_channel("c2".into());
        assert!(app.store.message("c1", "m1").is_none());
        assert!(!app.sidebar_items().contains(&row));
    }

    #[tokio::test]
    async fn unlisted_reopen_does_not_join_the_operator() {
        let mut app = app();
        app.open_channel("c1".into());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![(
                "m1",
                json!({"id":"m1","user_id":"u2","channel_id":"c1","content":"Old conversation",
                "created_at":"2026-11-01 03:00:00","thread_archive_at":"2026-11-10 00:00:00"}),
            )]),
        ));
        app.focus = Focus::Messages;
        app.selected = Some("m1".into());
        press(&mut app, KeyCode::Enter);
        assert!(app.active_threads.is_empty());
        assert!(app.archived_threads.is_empty());
        app.on_app_event(AppEvent::ThreadsChanged {
            reopened: Some("m1".into()),
        });
        press(&mut app, KeyCode::Esc);
        assert!(app.thread.is_none());
        let row = SidebarItem::Thread {
            channel_id: "c1".into(),
            id: "m1".into(),
            pinned: false,
        };
        assert!(!app.sidebar_items().contains(&row));
        assert!(!app.thread_is_archived("c1", "m1"));
        app.on_app_event(AppEvent::ThreadsFailed {
            archived: false,
            append: false,
            requested_at: std::time::Instant::now(),
            message: "unavailable".into(),
        });
        assert!(!app.sidebar_items().contains(&row));
    }

    #[tokio::test]
    async fn refreshing_lists_keeps_archives_in_history_only() {
        let mut app = app();
        let active = ThreadSummary {
            id: "m1".into(),
            channel_id: "c1".into(),
            content: "Active".into(),
            thread_archive_at: None,
            reply_count: 1,
        };
        let archived = ThreadSummary {
            id: "r1".into(),
            thread_archive_at: Some("2026-11-10".into()),
            ..active.clone()
        };
        for (archived_scope, append, threads, expected) in [
            (false, false, vec![active.clone()], vec!["m1"]),
            (true, false, vec![archived.clone()], vec!["m1"]),
            (false, false, vec![active.clone()], vec!["m1"]),
            (true, false, vec![archived], vec!["m1"]),
            (
                false,
                true,
                vec![ThreadSummary {
                    id: "older".into(),
                    ..active
                }],
                vec!["m1", "older"],
            ),
        ] {
            app.on_app_event(AppEvent::Threads {
                archived: archived_scope,
                append,
                threads,
                next_cursor: None,
                requested_at: std::time::Instant::now(),
            });
            let ids: Vec<_> = app
                .sidebar_items()
                .into_iter()
                .filter_map(|item| match item {
                    SidebarItem::Thread { id, .. } => Some(id),
                    _ => None,
                })
                .collect();
            assert_eq!(ids, expected);
        }
    }

    #[test]
    fn truncate_spans_keeps_the_heading_on_one_line() {
        use unicode_width::UnicodeWidthStr;
        let spans = vec![
            Span::raw("▶ "),
            Span::raw("#とても長いチャンネル名"),
            Span::raw("  投稿者"),
        ];
        let out = truncate_spans(spans, 16);
        let text: String = out.iter().map(|s| s.content.as_ref()).collect();
        assert!(text.width() <= 16, "{text}");
        assert!(text.ends_with('…'), "{text}");
        assert_eq!(truncate_width("👩‍💻abcdef", 5), "👩‍💻ab…");
        let short = truncate_spans(vec![Span::raw("ab"), Span::raw("cd")], 16);
        assert_eq!(short.len(), 2);
        // 前の span が幅を使い切ったら、`…` も足さずに止める。
        let full = truncate_spans(vec![Span::raw("ab"), Span::raw("c")], 2);
        let text: String = full.iter().map(|s| s.content.as_ref()).collect();
        assert_eq!(text, "ab");
    }

    #[tokio::test]
    async fn thread_scrolls_the_parent_out_of_view_with_the_replies() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Home);
        press(&mut app, KeyCode::Enter);
        // チャンネル側にも同じ親があるため、スレッドだけを描く。
        let mut terminal = Terminal::new(TestBackend::new(40, 5)).unwrap();
        let mut thread_text = |app: &mut App| {
            terminal
                .draw(|frame| draw_thread(frame, app, frame.area()))
                .unwrap();
            screen_text(terminal.backend().buffer())
        };
        press(&mut app, KeyCode::Home);
        assert!(thread_text(&mut app).contains("hello @alice"));
        press(&mut app, KeyCode::End);
        let bottom = thread_text(&mut app);
        assert!(bottom.contains("返信です"));
        assert!(!bottom.contains("hello @alice"));
        press(&mut app, KeyCode::Home);
        assert!(thread_text(&mut app).contains("hello @alice"));
    }

    #[tokio::test]
    async fn thread_with_deleted_root_still_shows_its_replies() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c1".into()),
            batch(vec![
                (
                    "r2",
                    json!({ "id": "r2", "user_id": "u1", "channel_id": "c1", "content": "親なしの返信",
                               "created_at": "2026-11-01 03:05:00", "parent_id": "gone" }),
                ),
                (
                    "r3",
                    json!({ "id": "r3", "user_id": "u1", "channel_id": "c1", "content": "次の返信",
                               "created_at": "2026-11-01 03:06:00", "parent_id": "gone" }),
                ),
            ]),
        ));
        app.open_channel("c1".into());
        app.focus = Focus::Thread;
        app.thread = Some(crate::ui::app::ThreadView {
            root_id: "gone".into(),
            selected: Some("r2".into()),
            scroll: 0,
            inner_scroll: 0,
        });
        let screen = render(&mut app);
        assert!(
            screen.contains("元のメッセージは削除されました"),
            "{screen}"
        );
        assert!(screen.contains("親なしの返信"), "{screen}");
        // 描かれていない親は選べない。先頭は最初の返信。
        press(&mut app, KeyCode::Char('k'));
        assert_eq!(app.thread.as_ref().unwrap().selected.as_deref(), Some("r2"));
        press(&mut app, KeyCode::Char('j'));
        press(&mut app, KeyCode::Char('g'));
        assert_eq!(app.thread.as_ref().unwrap().selected.as_deref(), Some("r2"));
    }

    #[test]
    fn tail_width_keeps_the_end_of_a_long_query() {
        use unicode_width::UnicodeWidthStr;
        let text = tail_width(&"a".repeat(1000), 20);
        assert_eq!(text.width(), 20);
        assert!(text.starts_with('…') && text.ends_with('a'));
        assert_eq!(tail_width("会議", 20), "会議");
        assert_eq!(tail_width("あいうえお", 5), "…えお");
    }

    #[test]
    fn compact_search_dates_only_omit_the_year_for_this_year() {
        for (width, year, same_year) in [
            (15, " 2025/11/21", " 11/21"),
            (16, " 2025/11/21", " 11/21 09:00"),
        ] {
            for (stamp, expected) in [("2025/11/21 09:00", year), ("11/21 09:00", same_year)] {
                assert_eq!(
                    search_result_metadata(stamp, false, width, 2, "#a")
                        .unwrap()
                        .content,
                    expected
                );
            }
        }
    }

    #[tokio::test]
    async fn global_search_keeps_the_help_line_on_a_small_terminal() {
        let mut app = app();
        press(&mut app, KeyCode::Char('S'));
        app.global_search.searched = Some(("会議".into(), SearchKind::All));
        // 長い検索語を貼り付けても、入力欄は 1 行で、末尾の案内は残る。
        app.global_search.query = "x".repeat(1000);
        app.global_search.items = (0..6)
            .map(|i| {
                serde_json::from_value(json!({
                    "id": format!("m{i}"), "channel_id": "c1", "channel_name": "general",
                    "author": {"display_name": "Long author name 👩‍💻"}, "snippet": "会議の資料", "created_at": "2001-11-21T00:00:00.000"
                }))
                .unwrap()
            })
            .collect();
        let screen = render_sized(&mut app, 40, 24);
        let timestamp =
            global_search::result_time(&app.global_search.items[0].created_at, &jiff::Zoned::now());
        let selected = screen
            .lines()
            .find(|line| line.contains("▶ #general"))
            .unwrap();
        assert!(
            selected.contains("Long") && selected.contains(&timestamp),
            "{screen}"
        );
        app.global_search.items[0].parent_id = Some("parent".into());
        let reply_screen = render_sized(&mut app, 40, 36);
        let reply = reply_screen
            .lines()
            .find(|line| line.contains("▶ #"))
            .unwrap();
        assert!(
            reply.contains("#general") && reply.contains(&timestamp) && reply.contains("返信"),
            "{reply_screen}"
        );
        let narrow = render_sized(&mut app, 20, 40);
        let selected = narrow.lines().find(|line| line.contains("▶ #g")).unwrap();
        assert!(
            selected.contains(&timestamp[..10]) && !selected.contains("返信"),
            "{narrow}"
        );
        app.global_search.items[0].channel_name = "a".into();
        app.global_search.items[0].author = None;
        let date_only = render_sized(&mut app, 20, 40);
        assert!(
            date_only.contains(&format!("▶ #a {}", &timestamp[..10])),
            "{date_only}"
        );
        let label_only = render_sized(&mut app, 16, 40);
        assert!(label_only.contains("▶ #a 返信"), "{label_only}");
        let dated_reply = render_sized(&mut app, 22, 40);
        assert!(
            dated_reply.contains(&format!("▶ #a {} 返信", &timestamp[..10])),
            "{dated_reply}"
        );
        app.global_search.items[0].parent_id = None;
        let exact = render_sized(&mut app, 23, 40);
        assert!(exact.contains(&format!("▶ #a {timestamp}")), "{exact}");
        app.global_search.items[0].channel_name = "開発".into();
        let wide_name = render_sized(&mut app, 24, 40);
        let heading = wide_name.lines().find(|line| line.contains("▶ #")).unwrap();
        assert!(
            heading.contains("#開") && heading.contains(&timestamp[..10]),
            "{wide_name}"
        );
        assert!(screen.contains("Esc"), "{screen}");
    }

    #[tokio::test]
    async fn global_search_shows_the_searched_month_after_the_last_page() {
        let mut app = app();
        press(&mut app, KeyCode::Char('S'));
        app.global_search.searched = Some(("会議".into(), SearchKind::All));
        app.global_search.searched_until = Some("2025-12".into());
        app.global_search.next_cursor = None;
        assert!(render(&mut app).contains("2025-12 まで検索しました。見つかりませんでした。"));
    }

    #[tokio::test]
    async fn global_search_takes_pastes_and_does_not_mark_the_timeline_read() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('S'));
        assert_eq!(app.mode, Mode::GlobalSearch);
        app.on_terminal_event(Event::Paste("会議\n資料".into()));
        assert_eq!(app.global_search.query, "会議資料");
        assert!(app.composer.is_empty());
        app.newest_shown = None;
        render(&mut app);
        assert_eq!(app.newest_shown, None, "the popup covers the timeline");
        press(&mut app, KeyCode::Esc);
        render(&mut app);
        assert!(app.newest_shown.is_some());
    }

    #[tokio::test]
    async fn status_popups_do_not_mark_the_timeline_read() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        for open in ['s', 'U', 'A'] {
            press(&mut app, KeyCode::Char(open));
            assert_ne!(app.mode, Mode::Normal);
            app.newest_shown = None;
            render(&mut app);
            assert_eq!(app.newest_shown, None, "the popup covers the timeline");
            press(&mut app, KeyCode::Esc);
        }
        render(&mut app);
        assert!(app.newest_shown.is_some());
    }

    #[tokio::test]
    async fn the_own_menu_keeps_the_chosen_action_and_error_on_a_small_terminal() {
        let mut app = app();
        app.own.dnd_until = Some(jiff::Timestamp::now() + jiff::SignedDuration::from_hours(1));
        press(&mut app, KeyCode::Char('A'));
        for _ in 0..4 {
            press(&mut app, KeyCode::Char('j'));
        }
        app.own.menu.error = Some("保存失敗".into());
        let screen = render_sized(&mut app, 40, 8);
        assert!(screen.contains("▶ 通知を再開"), "{screen}");
        assert!(screen.contains("保存失敗"), "{screen}");
        assert!(screen.contains("Esc"), "{screen}");
        // Back at the top, the first action shows again.
        press(&mut app, KeyCode::Char('j'));
        let screen = render_sized(&mut app, 40, 8);
        assert!(screen.contains("▶ ログイン状態を離席中に変更"), "{screen}");
    }

    #[tokio::test]
    async fn the_status_editor_keeps_the_expiry_and_error_on_a_small_terminal() {
        let mut app = app();
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::StatusEditor);
        app.on_terminal_event(Event::Paste("あ".repeat(100)));
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Right);
        app.status_editor.error = Some("保存失敗".into());
        let screen = render_sized(&mut app, 30, 10);
        assert!(screen.contains("30分後"), "{screen}");
        assert!(screen.contains("保存失敗"), "{screen}");
    }

    #[tokio::test]
    async fn a_long_conflict_is_readable_and_scrollable_on_a_narrow_terminal() {
        let mut app = app();
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = format!("{}◇", "あ".repeat(60));
        press(&mut app, KeyCode::Tab);
        let saved = format!("{}◆", "い".repeat(90));
        app.status_editor.conflict = Some(crate::ui::app::status::OwnStatus::for_test(
            "🚃",
            &saved,
            Some(jiff::civil::date(2099, 1, 1).at(0, 0, 0, 0)),
        ));
        let screen = render_sized(&mut app, 40, 12);
        // 今の値は全文と期限、写す操作の案内まで見える。
        assert!(screen.contains("◆"), "{screen}");
        assert!(screen.contains("期限:"), "{screen}");
        assert!(screen.contains("Ctrl+R"), "{screen}");
        // 下書きは残っていて、PgUp で戻って読める。
        assert!(!screen.contains("◇"), "{screen}");
        for _ in 0..3 {
            press(&mut app, KeyCode::PageUp);
            render_sized(&mut app, 40, 12);
        }
        let screen = render_sized(&mut app, 40, 12);
        assert!(screen.contains("◇"), "{screen}");
        assert!(app.status_editor.text.ends_with("◇"));
        // PgDn で今の値に戻れる（行き過ぎない）。
        for _ in 0..10 {
            press(&mut app, KeyCode::PageDown);
            render_sized(&mut app, 40, 12);
        }
        let screen = render_sized(&mut app, 40, 12);
        assert!(screen.contains("Ctrl+R"), "{screen}");
    }

    #[tokio::test]
    async fn a_conflict_taller_than_the_screen_keeps_the_scroll_hint_and_reaches_the_expiry() {
        let mut app = app();
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "会議中".into();
        let saved = format!("{}◆", "い".repeat(99));
        app.status_editor.conflict = Some(crate::ui::app::status::OwnStatus::for_test(
            "",
            &saved,
            Some(jiff::civil::date(2099, 1, 1).at(0, 0, 0, 0)),
        ));
        let screen = render_sized(&mut app, 30, 10);
        // 今の値の先頭から見せ、続きがあることとスクロールの操作を最後の行で示す。
        assert!(screen.contains("保存されている今のステータス"), "{screen}");
        assert!(screen.contains("PgUp・PgDn: スクロール ▲▼"), "{screen}");
        assert!(!screen.contains("期限: 2099"), "{screen}");
        // PgDn で本文の末尾、期限、写す操作の案内まで読める。案内は残る。
        let mut seen = String::new();
        for _ in 0..4 {
            press(&mut app, KeyCode::PageDown);
            let screen = render_sized(&mut app, 30, 10);
            assert!(screen.contains("PgUp・PgDn: スクロール"), "{screen}");
            seen.push_str(&screen);
        }
        assert!(seen.contains("◆"), "{seen}");
        assert!(seen.contains("期限: 2099"), "{seen}");
        assert!(seen.contains("Ctrl+R"), "{seen}");
        assert_eq!(app.status_editor.text, "会議中");
    }

    #[tokio::test]
    async fn the_status_editor_shows_the_status_saved_elsewhere_after_a_conflict() {
        let mut app = app();
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "会議中".into();
        app.status_editor.conflict = Some(crate::ui::app::status::OwnStatus::for_test(
            "🚃",
            "移動中",
            None,
        ));
        let screen = render_sized(&mut app, 80, 24);
        assert!(screen.contains("会議中"), "{screen}");
        assert!(screen.contains("保存されている今のステータス:"), "{screen}");
        assert!(screen.contains("🚃 移動中"), "{screen}");
        assert!(screen.contains("期限: 自動で解除しない"), "{screen}");
        assert!(screen.contains("Ctrl+R"), "{screen}");
    }

    #[tokio::test]
    async fn archived_thread_changes_require_reopening_but_replies_remain_available() {
        let mut app = app();
        app.open_channel("c1".into());
        app.focus = Focus::Thread;
        app.thread = Some(crate::ui::app::ThreadView {
            root_id: "m1".into(),
            selected: Some("r1".into()),
            scroll: 0,
            inner_scroll: 0,
        });
        let archived = ThreadSummary {
            id: "m1".into(),
            channel_id: "c1".into(),
            content: "Archived".into(),
            thread_archive_at: Some("2026-11-10".into()),
            reply_count: 1,
        };
        app.on_app_event(AppEvent::Threads {
            archived: true,
            append: false,
            next_cursor: None,
            requested_at: std::time::Instant::now(),
            threads: vec![archived.clone()],
        });
        for key in ['r', 'e', 'd'] {
            press(&mut app, KeyCode::Char(key));
            assert_eq!(app.mode, Mode::Normal);
        }
        assert!(app.composer.is_empty());
        press(&mut app, KeyCode::Char('i'));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.target, crate::ui::app::Target::Reply("m1".into()));
        press(&mut app, KeyCode::Esc);
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            next_cursor: None,
            requested_at: std::time::Instant::now(),
            threads: vec![ThreadSummary {
                thread_archive_at: None,
                ..archived
            }],
        });
        press(&mut app, KeyCode::Char('r'));
        assert!(matches!(app.mode, Mode::React { .. }));
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Char('d'));
        assert!(matches!(app.mode, Mode::ConfirmDelete { .. }));
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Char('e'));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.target, crate::ui::app::Target::Edit("r1".into()));
    }

    #[tokio::test]
    async fn an_open_thread_shows_archive_state_without_loading_history() {
        let mut app = app();
        app.open_channel("c1".into());
        app.thread = Some(crate::ui::app::ThreadView {
            root_id: "m1".into(),
            selected: None,
            scroll: 0,
            inner_scroll: 0,
        });
        app.on_shape(ShapeEvent::Batch(ShapeId::Messages("c1".into()), batch(vec![(
            "m1", serde_json::json!({"id":"m1", "user_id":"u1", "channel_id":"c1", "content":"Archived root", "created_at":"2026-11-01T00:00:00", "thread_archive_at":"2026-11-10T00:00:00"})
        )])));
        assert!(render(&mut app).contains("u:再Open / J:参加"));
    }

    #[tokio::test]
    async fn sidebar_keeps_selection_when_threads_are_inserted_before_it() {
        let mut app = app();
        app.sidebar_index = 1;
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            next_cursor: None,
            requested_at: std::time::Instant::now(),
            threads: vec![ThreadSummary {
                id: "m1".into(),
                channel_id: "c1".into(),
                content: "Thread".into(),
                thread_archive_at: None,
                reply_count: 1,
            }],
        });
        assert_eq!(app.sidebar_index, 2);
        assert_eq!(app.sidebar_items()[2], SidebarItem::Channel("c2".into()));
    }

    #[tokio::test]
    async fn loading_another_thread_page_selects_the_first_added_thread() {
        let mut app = app();
        let first = ThreadSummary {
            id: "m1".into(),
            channel_id: "c1".into(),
            content: "First page".into(),
            thread_archive_at: None,
            reply_count: 1,
        };
        app.on_app_event(AppEvent::Threads {
            requested_at: std::time::Instant::now(),
            threads: vec![first.clone()],
            archived: false,
            append: false,
            next_cursor: Some("next".into()),
        });
        app.sidebar_index = app
            .sidebar_items()
            .iter()
            .position(|item| matches!(item, SidebarItem::MoreThreads { archived: false }))
            .unwrap();
        app.on_app_event(AppEvent::Threads {
            requested_at: std::time::Instant::now(),
            threads: vec![ThreadSummary {
                id: "older".into(),
                content: "Older thread".into(),
                ..first
            }],
            archived: false,
            append: true,
            next_cursor: None,
        });
        assert_eq!(
            app.sidebar_items()[app.sidebar_index],
            SidebarItem::Thread {
                channel_id: "c1".into(),
                id: "older".into(),
                pinned: false,
            }
        );
        assert!(render(&mut app).contains("Older thread"));
    }

    #[tokio::test]
    async fn late_thread_refresh_does_not_restore_an_archived_state() {
        let mut app = app();
        let requested_at = std::time::Instant::now();
        let active = ThreadSummary {
            id: "m1".into(),
            channel_id: "c1".into(),
            content: "Thread".into(),
            thread_archive_at: None,
            reply_count: 1,
        };
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            next_cursor: None,
            requested_at,
            threads: vec![active.clone()],
        });
        app.on_app_event(AppEvent::Threads {
            archived: false,
            append: false,
            next_cursor: None,
            requested_at: requested_at - std::time::Duration::from_secs(1),
            threads: vec![ThreadSummary {
                thread_archive_at: Some("2026-11-10T00:00:00".into()),
                ..active
            }],
        });
        assert!(app.active_threads[0].thread_archive_at.is_none());
    }

    #[tokio::test]
    async fn presence_marks_names_and_the_status_line_shows_paused_notifications() {
        use crate::api::{PresenceRow, PresenceTarget};
        use crate::ui::app::presence::Presence;
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            batch(vec![
                (
                    "u1",
                    json!({ "id": "u1", "user_name": "alice", "display_name": "Alice" }),
                ),
                (
                    "u2",
                    json!({ "id": "u2", "user_name": "bob", "display_name": "Bob" }),
                ),
                (
                    "u3",
                    json!({ "id": "u3", "user_name": "carol", "display_name": "Carol" }),
                ),
            ]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![
                (
                    "d1",
                    json!({ "id": "d1", "channel_name": "dm:u1:u2", "is_private": "t", "is_dm": "t" }),
                ),
                (
                    "d2",
                    json!({ "id": "d2", "channel_name": "dm:u1:u3", "is_private": "t", "is_dm": "t" }),
                ),
            ]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::ChannelUsers,
            batch(vec![
                ("a", json!({ "user_id": "u1", "channel_id": "d1" })),
                ("b", json!({ "user_id": "u2", "channel_id": "d1" })),
                ("c", json!({ "user_id": "u1", "channel_id": "d2" })),
                ("d", json!({ "user_id": "u3", "channel_id": "d2" })),
            ]),
        ));
        // 不明のあいだは記号を出さない。
        let screen = render(&mut app);
        assert!(screen.contains("@Bob"), "{screen}");
        assert!(!screen.contains("@Bob ●"), "{screen}");
        assert!(!screen.contains("通知オフ"), "{screen}");

        let now = std::time::Instant::now();
        let target = |id: &str| PresenceTarget {
            user_id: id.into(),
            channel_id: None,
        };
        let (seq, _) = app
            .own
            .presences
            .start(now, vec![target("u2"), target("u3")])
            .unwrap();
        app.own.presences.finish(
            now,
            seq,
            Ok(vec![PresenceRow {
                user_id: "u2".into(),
                presence: "active".into(),
            }]),
        );
        app.own.presence = Some(Presence::Away);
        let until: jiff::Timestamp = "2099-01-01T03:04:00Z".parse().unwrap();
        app.own.dnd_until = Some(until);
        let screen = render(&mut app);
        assert!(screen.contains("@Bob ●"), "{screen}");
        assert!(
            !screen.contains("@Carol ●") && !screen.contains("@Carol ○"),
            "{screen}"
        );
        assert!(screen.contains("Alice (@alice) ○ 離席中"), "{screen}");
        assert!(
            screen.contains(&format!("通知オフ（{} まで）", clock_label(until))),
            "{screen}"
        );

        app.mode = Mode::UserDetail {
            user_id: "u2".into(),
        };
        let screen = render(&mut app);
        assert!(screen.contains("在席: ● アクティブ"), "{screen}");
        app.mode = Mode::UserDetail {
            user_id: "u3".into(),
        };
        assert!(!render(&mut app).contains("在席:"));

        app.mode = Mode::OwnMenu;
        app.own.manual_away = Some(true);
        let screen = render(&mut app);
        assert!(screen.contains("在席と通知"), "{screen}");
        assert!(screen.contains("▶ アクティブに変更"), "{screen}");
        assert!(screen.contains("通知を再開"), "{screen}");
        assert!(HELP.iter().any(|(key, _)| *key == "A"));
        // 本人の設定を読むまでは、通知をオンと示さない。
        app.own.dnd_until = None;
        let screen = render(&mut app);
        assert!(screen.contains("通知: 確認中…"), "{screen}");
        assert!(!screen.contains("通知: オン"), "{screen}");
        app.own.profile = Some(serde_json::from_value(json!({"id":"u1"})).unwrap());
        assert!(render(&mut app).contains("通知: オン"));
    }

    #[tokio::test]
    async fn the_own_detail_says_automatic_without_naming_a_device() {
        let mut app = app();
        let me = app.me.id.clone();
        app.own.zone.zone = Some(crate::ui::app::zone::OwnZone {
            name: Some("Europe/Paris".into()),
            automatic: true,
        });
        app.mode = Mode::UserDetail { user_id: me };
        let screen = render(&mut app);
        assert!(screen.contains("タイムゾーン: 自動"), "{screen}");
        // The saved zone may be another device's, so this device's OS is not named.
        assert!(!screen.contains("OS の設定"), "{screen}");
    }

    #[tokio::test]
    async fn the_user_detail_of_someone_outside_the_roster_shows_loading_not_unset() {
        use crate::ui::app::status::OwnStatus;
        let mut app = app();
        app.mode = Mode::UserDetail {
            user_id: "u9".into(),
        };
        app.outside.current = Some(("u9".into(), OutsideState::Loading));
        let screen = render(&mut app);
        assert!(screen.contains("ステータス: 読み込み中…"), "{screen}");
        assert!(!screen.contains("未設定"), "{screen}");
        app.outside.current = Some(("u9".into(), OutsideState::Failed));
        let screen = render(&mut app);
        assert!(screen.contains("r: 再試行"), "{screen}");
        assert!(!screen.contains("未設定"), "{screen}");
        app.outside.current = Some((
            "u9".into(),
            OutsideState::Loaded {
                name: Some("Dave".into()),
                status: OwnStatus::for_test(
                    "🚄",
                    "出張中",
                    Some(jiff::civil::date(2099, 1, 1).at(0, 0, 0, 0)),
                ),
            },
        ));
        let screen = render(&mut app);
        assert!(screen.contains("Dave"), "{screen}");
        assert!(screen.contains("ステータス: 🚄 出張中"), "{screen}");
        assert!(screen.contains("期限: 2099"), "{screen}");
        app.outside.current = Some((
            "u9".into(),
            OutsideState::Loaded {
                name: None,
                status: OwnStatus::for_test("", "", None),
            },
        ));
        assert!(render(&mut app).contains("ステータス: 未設定"));
    }

    #[tokio::test]
    async fn the_user_detail_scrolls_to_a_long_status_and_its_expiry_on_a_small_terminal() {
        let mut app = app();
        let text = format!("{}◆", "あ".repeat(99));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            batch(vec![(
                "u2",
                json!({ "id": "u2", "user_name": "bob", "display_name": "Bob",
                    "status_emoji": "🚃", "status_text": text,
                    "status_expires_at": "2099-01-01 00:00:00+00" }),
            )]),
        ));
        app.mode = Mode::UserDetail {
            user_id: "u2".into(),
        };
        let screen = render_sized(&mut app, 30, 10);
        // 名前から見せ、続きがあることとスクロールの操作を最後の行で示す。
        assert!(screen.contains("Bob (@bob)"), "{screen}");
        assert!(screen.contains("PgUp・PgDn: スクロール ▼"), "{screen}");
        assert!(!screen.contains("期限: 2099"), "{screen}");
        // PgDn で本文の末尾と期限まで読める（行き過ぎない）。
        let mut seen = String::new();
        for _ in 0..10 {
            press(&mut app, KeyCode::PageDown);
            let screen = render_sized(&mut app, 30, 10);
            assert!(screen.contains("PgUp・PgDn: スクロール"), "{screen}");
            seen.push_str(&screen);
        }
        assert!(seen.contains("◆"), "{seen}");
        assert!(seen.contains("期限: 2099"), "{seen}");
        let screen = render_sized(&mut app, 30, 10);
        assert!(screen.contains("Esc: 閉じる"), "{screen}");
        assert!(screen.contains("PgUp・PgDn: スクロール ▲"), "{screen}");
        // PgUp で先頭に戻れる。開き直すと先頭から。
        for _ in 0..10 {
            press(&mut app, KeyCode::PageUp);
            render_sized(&mut app, 30, 10);
        }
        assert!(render_sized(&mut app, 30, 10).contains("Bob (@bob)"));
        press(&mut app, KeyCode::PageDown);
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
        press(&mut app, KeyCode::Char('U'));
        assert_eq!(app.user_detail.offset, 0);
    }

    #[tokio::test]
    async fn status_emoji_follows_names_and_detail_shows_text_and_expiry() {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            batch(vec![
                (
                    "u1",
                    json!({ "id": "u1", "user_name": "alice", "display_name": "Alice",
                        "status_emoji": "🍵", "status_text": "休憩中", "status_expires_at": null }),
                ),
                (
                    "u2",
                    json!({ "id": "u2", "user_name": "bob", "display_name": "Bob", "is_bot": "t",
                        "status_emoji": ":tada:", "status_text": "休暇中\u{1b}[2J",
                        "status_expires_at": "2099-01-01 00:00:00+00" }),
                ),
                (
                    "u3",
                    json!({ "id": "u3", "user_name": "carol", "display_name": "Carol",
                        "status_emoji": "🌙", "status_text": "古い",
                        "status_expires_at": "2000-01-01 00:00:00+00" }),
                ),
            ]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![
                (
                    "d1",
                    json!({ "id": "d1", "channel_name": "dm:u1:u2", "is_private": "t", "is_dm": "t" }),
                ),
                (
                    "d2",
                    json!({ "id": "d2", "channel_name": "dm:u1:u3", "is_private": "t", "is_dm": "t" }),
                ),
            ]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::ChannelUsers,
            batch(vec![
                ("a", json!({ "user_id": "u1", "channel_id": "d1" })),
                ("b", json!({ "user_id": "u2", "channel_id": "d1" })),
                ("c", json!({ "user_id": "u1", "channel_id": "d2" })),
                ("d", json!({ "user_id": "u3", "channel_id": "d2" })),
            ]),
        ));
        press(&mut app, KeyCode::Enter);
        let screen = render(&mut app);
        // 一覧では絵文字だけ。文は詳細で見る。期限切れ（Carol）は出さない。
        assert!(screen.contains("Bob 🎉 [bot]"), "{screen}");
        assert!(screen.contains("@Bob 🎉"), "{screen}");
        assert!(screen.contains("@Carol"), "{screen}");
        assert!(!screen.contains("🌙"), "{screen}");
        assert!(!screen.contains("休暇中"), "{screen}");
        assert!(screen.contains("Alice (@alice) 🍵 休憩中"), "{screen}");

        press(&mut app, KeyCode::Char('k'));
        press(&mut app, KeyCode::Char('U'));
        assert_eq!(
            app.mode,
            Mode::UserDetail {
                user_id: "u2".into()
            }
        );
        let screen = render(&mut app);
        assert!(screen.contains("ユーザーの詳細"), "{screen}");
        assert!(screen.contains("Bob (@bob) [bot]"), "{screen}");
        assert!(
            screen.contains("ステータス: 🎉 休暇中\u{FFFD}[2J"),
            "{screen}"
        );
        assert!(screen.contains("期限: 2099/01/01"), "{screen}");
        assert!(screen.contains(" まで"), "{screen}");
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);

        app.mode = Mode::UserDetail {
            user_id: "u3".into(),
        };
        let screen = render(&mut app);
        assert!(screen.contains("ステータス: 未設定"), "{screen}");
        assert!(!screen.contains("古い"), "{screen}");
        press(&mut app, KeyCode::Esc);

        press(&mut app, KeyCode::Char('s'));
        let screen = render(&mut app);
        assert!(screen.contains("絵文字: 🍵"), "{screen}");
        assert!(screen.contains("ステータス: 休憩中"), "{screen}");
        assert!(
            screen.contains("◀ 自動で解除しない ▶ (期限なし)"),
            "{screen}"
        );
        assert!(HELP.iter().any(|(key, _)| *key == "U"));
        assert!(HELP.iter().any(|(key, _)| *key == "s"));
    }

    #[tokio::test]
    async fn opens_channel_and_thread_with_keys() {
        let mut app = app();
        let screen = render(&mut app);
        assert!(screen.contains("#general"));
        assert!(screen.contains("#secret"));
        assert!(screen.contains("Enter で開きます"));

        press(&mut app, KeyCode::Enter);
        let screen = render(&mut app);
        assert!(screen.contains("— 雑談"));
        assert!(screen.contains("Bob [bot]"));
        assert!(screen.contains("hello @alice"));
        assert!(screen.contains("返信 1 件"));
        assert!(screen.contains("👍 2"));
        assert!(!screen.contains("返信です"), "返信はタイムラインに出さない");

        press(&mut app, KeyCode::Char('k'));
        press(&mut app, KeyCode::Enter);
        let screen = render(&mut app);
        assert!(screen.contains("スレッド"));
        assert!(screen.contains("返信です"));

        press(&mut app, KeyCode::Char('i'));
        assert!(render(&mut app).contains("スレッドに返信"));
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Esc);
        assert!(app.thread.is_none());
        assert!(render(&mut app).contains("#general へ送信"));
    }

    #[tokio::test]
    async fn shows_unread_typing_and_reaction_prompt() {
        let mut app = app();
        app.on_app_event(AppEvent::ReadStates(vec![ReadState {
            channel_id: "c2".into(),
            has_unread: true,
            last_read_at: None,
            unread_count: 1,
            unread_count_truncated: false,
            first_unread_at: None,
        }]));
        assert!(render(&mut app).contains("● #secret"));

        press(&mut app, KeyCode::Enter);
        app.on_app_event(AppEvent::Typing {
            channel_id: "c1".into(),
            parent_id: None,
            users: vec![TypingUser {
                id: "u2".into(),
                display_name: "Bob".into(),
            }],
        });
        assert!(render(&mut app).contains("Bob が入力中…"));

        press(&mut app, KeyCode::Char('k'));
        press(&mut app, KeyCode::Char('r'));
        for ch in "tada".chars() {
            press(&mut app, KeyCode::Char(ch));
        }
        assert!(render(&mut app).contains("リアクション: tada"));
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
    }

    #[tokio::test]
    async fn marks_read_only_after_showing_the_latest_message() {
        let mut app = app();
        app.on_app_event(AppEvent::ReadStates(vec![ReadState {
            channel_id: "c1".into(),
            has_unread: true,
            last_read_at: None,
            unread_count: 1,
            unread_count_truncated: false,
            first_unread_at: None,
        }]));
        press(&mut app, KeyCode::Enter);
        // まだ描画していないので、最新を見たとは言えない。
        app.on_tick();
        assert!(app.unread.contains("c1"));

        render(&mut app);
        app.on_tick();
        assert!(!app.unread.contains("c1"));

        // 古いメッセージだけが見えているときは、新着が届いても既読にしない。
        app.newest_shown = Some(("c1".into(), "m0".into()));
        app.on_app_event(AppEvent::ReadStates(vec![ReadState {
            channel_id: "c1".into(),
            has_unread: true,
            last_read_at: None,
            unread_count: 1,
            unread_count_truncated: false,
            first_unread_at: None,
        }]));
        assert!(app.unread.contains("c1"));
    }

    #[tokio::test]
    async fn shows_available_update_in_status_line() {
        let mut app = app();
        assert!(!render(&mut app).contains("新しい版"));
        app.on_app_event(AppEvent::UpdateAvailable("0.2.0".into()));
        assert!(render(&mut app).contains("新しい版 v0.2.0 があります"));
    }

    #[tokio::test]
    async fn pastes_newlines_into_composer_without_sending() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        app.on_terminal_event(Event::Paste("無視".into()));
        assert!(app.composer.is_empty());

        press(&mut app, KeyCode::Char('i'));
        app.on_terminal_event(Event::Paste("1行目\r\n2行目\r3行目".into()));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.composer.lines(), ["1行目", "2行目", "3行目"]);
    }

    #[tokio::test]
    async fn resubscribing_drops_rows_of_the_stopped_shape() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.store.reaction_groups("c1", "m1", "u1").len(), 1);
        let id = ShapeId::Messages("c1".into());
        assert!(
            !app.subscriptions
                .contains_key(&ShapeId::Reactions("c1".into()))
        );
        // 購読が 404 などで止まった状態にする。
        app.subscriptions[&id].abort();
        while !app.subscriptions[&id].is_finished() {
            tokio::task::yield_now().await;
        }
        app.on_shape(ShapeEvent::Failed(id.clone(), "404".into()));
        app.open_channel("c1".into());
        assert!(app.store.reaction_groups("c1", "m1", "u1").is_empty());
        // 同梱リアクションも本文の再同期と一緒に破棄する。
        assert!(app.store.root_messages("c1").is_empty());
        assert!(!app.store.is_synced(&id));
    }

    #[tokio::test]
    async fn channel_switch_releases_the_previous_subscription_and_focus_pauses_polling() {
        let mut app = app();
        app.open_channel("c1".into());
        app.open_channel("c2".into());
        assert!(
            !app.subscriptions
                .contains_key(&ShapeId::Messages("c1".into()))
        );
        assert!(
            app.subscriptions
                .contains_key(&ShapeId::Messages("c2".into()))
        );
        // Channels / Users / ChannelUsers / ChannelNotificationSettings / UserPinnedChannels /
        // Notifications / 開いているチャンネルの Messages。
        assert!(app.subscriptions.contains_key(&ShapeId::Notifications));
        assert_eq!(app.subscriptions.len(), 7);
        app.on_terminal_event(Event::FocusLost);
        assert!(app.typing.is_empty());
        app.on_tick();
        app.on_terminal_event(Event::FocusGained);
    }

    #[tokio::test]
    async fn restores_failed_edit_with_its_target() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        let failed = |channel_id: &str| AppEvent::RestoreDraft {
            channel_id: channel_id.into(),
            target: Target::Edit("r1".into()),
            content: "直した返信".into(),
            edit_base: None,
            command: None,
            reason: None,
        };

        // 別のチャンネルの失敗は入力欄に入れず、保存しておく。
        app.on_app_event(failed("c2"));
        assert!(app.composer.is_empty());
        assert_eq!(app.failed_drafts.len(), 1);
        assert!(render(&mut app).contains("送れなかった本文を保存しました"));
        app.failed_drafts.clear();

        app.on_app_event(failed("c1"));
        press(&mut app, KeyCode::Char('i'));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.target, Target::Edit("r1".into()));
        assert_eq!(app.composer.lines(), ["直した返信"]);
        assert!(render(&mut app).contains("メッセージを編集"));
    }

    #[tokio::test]
    async fn keeps_failed_draft_while_writing_the_next_one() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('i'));
        app.composer.insert_str("次の本文");

        app.on_app_event(AppEvent::RestoreDraft {
            channel_id: "c1".into(),
            target: Target::Channel,
            content: "先の本文".into(),
            edit_base: None,
            command: None,
            reason: None,
        });
        assert_eq!(app.composer.lines(), ["次の本文"]);
        assert_eq!(app.failed_drafts.len(), 1);

        // 書きかけがある間は戻さない。
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Char('R'));
        assert_eq!(app.composer.lines(), ["次の本文"]);
        assert!(render(&mut app).contains("書きかけの下書きがあります"));

        app.composer = tui_textarea::TextArea::default();
        press(&mut app, KeyCode::Char('R'));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.target, Target::Channel);
        assert_eq!(app.composer.lines(), ["先の本文"]);
        assert!(app.failed_drafts.is_empty());
    }

    #[tokio::test]
    async fn guards_edit_of_others_and_shows_help_and_search() {
        let mut app = app();
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('k'));
        press(&mut app, KeyCode::Char('e'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(render(&mut app).contains("自分のメッセージだけを編集できます"));

        // 自分の返信を選び、下書きがあるときは編集を始めない。
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('G'));
        app.composer.insert_str("下書き");
        press(&mut app, KeyCode::Char('e'));
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.composer.lines(), ["下書き"]);
        assert!(render(&mut app).contains("書きかけの下書きがあります"));
        app.composer = tui_textarea::TextArea::default();
        press(&mut app, KeyCode::Char('e'));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.composer.lines(), ["返信です"]);
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Esc);

        press(&mut app, KeyCode::Char('?'));
        assert!(render(&mut app).contains("キー操作"));
        press(&mut app, KeyCode::Char('x'));

        press(&mut app, KeyCode::Char('/'));
        for ch in "sec".chars() {
            press(&mut app, KeyCode::Char(ch));
        }
        assert!(render(&mut app).contains("検索: sec"));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.current.as_deref(), Some("c2"));
    }

    #[tokio::test]
    async fn help_shows_the_omikuji_shortcut_only_on_new_years_day() {
        let mut app = app();
        press(&mut app, KeyCode::Char('?'));
        press(&mut app, KeyCode::End);
        assert!(!render_sized(&mut app, 100, 40).contains("元旦のおみくじを見る"));
        press(&mut app, KeyCode::Esc);

        app.omikuji_year = Some(2027);
        press(&mut app, KeyCode::Char('?'));
        press(&mut app, KeyCode::End);
        assert!(render_sized(&mut app, 100, 40).contains("元旦のおみくじを見る"));
    }

    #[tokio::test]
    async fn help_reaches_the_last_shortcut_on_small_screens() {
        let mut app = app();
        for (width, height) in [(90, 33), (38, 10)] {
            press(&mut app, KeyCode::Char('?'));
            assert!(render_sized(&mut app, width, height).contains("Tab / Shift+Tab"));
            press(&mut app, KeyCode::End);
            assert!(render_sized(&mut app, width, height).contains("q / Ctrl+C"));
            press(&mut app, KeyCode::Home);
            assert!(render_sized(&mut app, width, height).contains("Tab / Shift+Tab"));
            press(&mut app, KeyCode::Char('j'));
            assert!(!render_sized(&mut app, width, height).contains("Tab / Shift+Tab"));
            press(&mut app, KeyCode::Up);
            assert!(render_sized(&mut app, width, height).contains("Tab / Shift+Tab"));
            press(&mut app, KeyCode::Esc);
            assert_eq!(app.mode, Mode::Normal);
        }
    }

    fn render_sized(app: &mut App, width: u16, height: u16) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        terminal.draw(|frame| draw(frame, app)).unwrap();
        screen_text(terminal.backend().buffer())
    }

    fn encryption_event(app: &mut App, event: impl FnOnce(u64) -> EncryptionEvent) {
        let generation = app.encryption.generation();
        app.on_app_event(AppEvent::Encryption(event(generation)));
    }

    #[tokio::test]
    async fn encryption_screen_walks_through_first_setup() {
        let mut app = app();
        app.me.id = "00000000-0000-4000-8000-00000000000b".into();
        // テストでブラウザーを開かない。
        app.encryption.over_ssh = true;
        press(&mut app, KeyCode::Char('E'));
        assert_eq!(app.mode, Mode::Encryption);
        // 端末の登録が済むまでは、暗号ストアがない。
        assert!(render_sized(&mut app, 100, 30).contains("端末を登録しています"));

        encryption_event(&mut app, |generation| EncryptionEvent::Status {
            generation,
            result: Ok(E2eeStatus::NotSetUp),
        });
        assert!(render_sized(&mut app, 100, 30).contains("初回設定を始める"));
        press(&mut app, KeyCode::Enter);
        let screen = render_sized(&mut app, 100, 30);
        assert!(screen.contains("リカバリーキー"), "{screen}");
        let Screen::RecoveryKey(key) = &app.encryption.screen else {
            panic!("リカバリーキーを表示していない");
        };
        assert!(screen.contains(key.as_str()), "{screen}");

        // 再認証の待ち受け。SSH の先では、ポートの転送か、Web か Android での初回設定を案内する。
        encryption_event(&mut app, |generation| EncryptionEvent::ReauthWaiting {
            generation,
            url: "https://account.example/authorize?max_age=0".into(),
            port: 41234,
        });
        let screen = render_sized(&mut app, 100, 30);
        assert!(screen.contains("ssh -L 41234:127.0.0.1:41234"), "{screen}");
        assert!(screen.contains("Web か Android"), "{screen}");
        assert!(screen.contains("max_age=0"), "{screen}");

        // 再認証をやめても、鍵は捨てずに、もう一度再認証できる。
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Encryption);
        assert!(render_sized(&mut app, 100, 30).contains("同じ鍵のまま"));

        // 保存が 403 になったら、同じ鍵のまま再認証してやり直せる。
        encryption_event(&mut app, |generation| EncryptionEvent::Failed {
            generation,
            failure: crate::ui::encryption::Failure::Reauth("再認証が必要です".into()),
        });
        assert!(render_sized(&mut app, 100, 30).contains("再認証して保存し直す"));
        encryption_event(&mut app, |generation| EncryptionEvent::Saved { generation });
        assert!(render_sized(&mut app, 100, 30).contains("解錠済み"));
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
    }

    #[tokio::test]
    async fn encryption_screen_takes_a_recovery_key_and_shows_the_status() {
        let mut app = app();
        app.encryption.over_ssh = true;
        press(&mut app, KeyCode::Char('E'));
        encryption_event(&mut app, |generation| EncryptionEvent::Status {
            generation,
            result: Ok(E2eeStatus::Locked(LockReason::Resume)),
        });
        let screen = render_sized(&mut app, 100, 30);
        assert!(screen.contains("初回設定が途中です"), "{screen}");
        app.on_terminal_event(Event::Paste("EsTc 1234".into()));
        press(&mut app, KeyCode::Backspace);
        assert!(render_sized(&mut app, 100, 30).contains("> EsTc 123"));
        // 打ち間違いは、入力欄を空にして知らせる。
        encryption_event(&mut app, |generation| EncryptionEvent::Failed {
            generation,
            failure: crate::ui::encryption::Failure::WrongKey(
                "リカバリーキーの形式が違います".into(),
            ),
        });
        assert!(render_sized(&mut app, 100, 30).contains("リカバリーキーの形式が違います"));
        // 古い世代の結果は捨てる。
        app.on_app_event(AppEvent::Encryption(EncryptionEvent::Saved {
            generation: 0,
        }));
        assert!(!render_sized(&mut app, 100, 30).contains("解錠済み"));
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
        // 閉じても、解錠が要ることをステータス行に出す。
        assert!(render_sized(&mut app, 100, 30).contains("暗号化: 解錠が必要 (E)"));
    }

    #[tokio::test]
    async fn a_recovery_key_that_does_not_fit_cannot_be_confirmed() {
        let mut app = app();
        app.me.id = "00000000-0000-4000-8000-00000000000b".into();
        app.encryption.over_ssh = true;
        press(&mut app, KeyCode::Char('E'));
        encryption_event(&mut app, |generation| EncryptionEvent::Status {
            generation,
            result: Ok(E2eeStatus::NotSetUp),
        });
        press(&mut app, KeyCode::Enter);
        let Screen::RecoveryKey(key) = &app.encryption.screen else {
            panic!("リカバリーキーを表示していない");
        };
        let key = key.as_str().to_owned();
        // いったんキー全体を表示してから、表示中に端末を縮める。キーを出さずに広げるよう求め、y では
        // 保存に進まない（画面は、キー操作の前に必ず描き直す）。
        assert!(render_sized(&mut app, 100, 30).contains(&key));
        assert!(app.encryption.recovery_key_shown);
        let screen = render_sized(&mut app, 100, 8);
        assert!(screen.contains("端末を広げてください"), "{screen}");
        assert!(!screen.contains(&key));
        assert!(!app.encryption.recovery_key_shown);
        press(&mut app, KeyCode::Char('y'));
        assert!(matches!(app.encryption.screen, Screen::RecoveryKey(_)));
        // 広げてキー全体が見えたら、保存に進める。
        assert!(render_sized(&mut app, 100, 30).contains(&key));
        press(&mut app, KeyCode::Char('y'));
        assert!(!matches!(app.encryption.screen, Screen::RecoveryKey(_)));
    }

    #[tokio::test]
    async fn a_backup_conflict_while_running_asks_to_unlock_again() {
        let user = "00000000-0000-4000-8000-00000000000b";
        let dir = tempfile::tempdir().unwrap();
        let root = crate::e2ee::store::crypto_root(dir.path());
        let mut store = crate::e2ee::store::CryptoStore::open(&root, user)
            .unwrap()
            .store;
        let (session, _) = zoo_crypto::SetupSession::begin(user).unwrap();
        store.save_own_keys(session.secrets(), Some(1)).unwrap();
        let store = std::sync::Arc::new(tokio::sync::Mutex::new(store));
        let (tx, stores) = tokio::sync::watch::channel(Some((user.to_owned(), store.clone())));
        let mut app = app();
        app.me.id = user.into();
        app.attach_encryption(crate::ui::encryption::E2eeContext {
            oidc: None,
            stores,
            crypto_root: None,
            events: None,
        });
        press(&mut app, KeyCode::Char('E'));
        encryption_event(&mut app, |generation| EncryptionEvent::Status {
            generation,
            result: Ok(E2eeStatus::Unlocked),
        });
        app.on_tick();
        assert!(render_sized(&mut app, 100, 30).contains("解錠済み"));
        // 端末の管理のタスクが、鍵バックアップの送信で 409 E2EE_SSSS_CONFLICT を受けた。
        store.lock().await.forget_secrets_revision().unwrap();
        app.on_tick();
        let screen = render_sized(&mut app, 100, 30);
        assert!(
            screen.contains("リカバリーキーで解錠し直してください"),
            "{screen}"
        );
        assert!(screen.contains("暗号化: 解錠が必要 (E)"), "{screen}");
        drop(tx);
    }

    /// 暗号化チャンネル `c3`（メンバーは自分と Bob）と、その行を入れる。
    fn encrypted_app(name: &str, encrypted: bool) -> App {
        let mut app = app();
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![(
                "c3",
                json!({ "id": "c3", "channel_name": name, "is_private": "t",
                        "encrypted": if encrypted { "t" } else { "f" }, "membership_epoch": "1" }),
            )]),
        ));
        app.on_shape(ShapeEvent::Batch(
            ShapeId::ChannelUsers,
            batch(vec![
                ("m31", json!({ "user_id": "u1", "channel_id": "c3" })),
                ("m32", json!({ "user_id": "u2", "channel_id": "c3" })),
            ]),
        ));
        app.focus = Focus::Messages;
        app.open_channel("c3".into());
        app
    }

    fn encrypted_row(id: &str, at: &str, ciphertext: bool, epoch: Option<u64>) -> (String, Value) {
        let mut row = json!({ "id": id, "user_id": "u2", "channel_id": "c3", "content": "",
                              "created_at": at, "revision": "0" });
        if ciphertext {
            row["ciphertext"] = json!(
                r#"{"algorithm":"m.megolm.v1.aes-sha2","sender_key":"k","device_id":"d","session_id":"s","ciphertext":"x"}"#
            );
        }
        if let Some(epoch) = epoch {
            row["epoch"] = json!(epoch.to_string());
        }
        (id.to_owned(), row)
    }

    #[tokio::test]
    async fn shows_decrypted_and_undecryptable_messages_in_encrypted_channels() {
        use crate::e2ee::store::{Decrypted, Decryption, SenderTrust, UndecryptableReason};
        let mut app = encrypted_app("secret-e2ee", true);
        let rows = [
            encrypted_row("e1", "2026-11-01 04:00:00", true, Some(1)),
            encrypted_row("e2", "2026-11-01 04:01:00", true, Some(1)),
            encrypted_row("e3", "2026-11-01 04:02:00", true, Some(1)),
            encrypted_row("e4", "2026-11-01 04:03:00", false, Some(1)),
            {
                let (id, mut row) = encrypted_row("e5", "2026-11-01 03:59:00", false, None);
                row["content"] = json!("切り替える前の本文");
                (id, row)
            },
            {
                // 暗号化したメッセージより後ろの、切り替える前の形の行（正しいサーバーは作れない）。
                let (id, mut row) = encrypted_row("e6", "2026-11-01 04:04:00", false, None);
                row["content"] = json!("紛れ込んだ平文");
                (id, row)
            },
        ];
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c3".into()),
            batch(
                rows.iter()
                    .map(|(id, row)| (id.as_str(), row.clone()))
                    .collect(),
            ),
        ));
        let key = |id: &str| {
            crate::ui::e2ee_chat::RowKey::of(app.store.message("c3", id).expect("行がある"))
        };
        let results = vec![
            (
                "e1".into(),
                key("e1"),
                Decryption::Decrypted(Decrypted {
                    body: "復号した本文".into(),
                    kind: "message".into(),
                    mentions: Default::default(),
                    sender: SenderTrust::Unverified,
                    revision: zoo_crypto::RevisionStatus::Latest,
                    attachments: vec![zoo_crypto::AttachmentInfo {
                        attachment_id: uuid::Uuid::new_v4().to_string(),
                        name: "plan.pdf".into(),
                        mimetype: "application/pdf".into(),
                        size: 3,
                        width: None,
                        height: None,
                        sensitive: false,
                        file: zoo_crypto::encrypt_attachment(b"pdf").file,
                    }],
                }),
            ),
            (
                "e2".into(),
                key("e2"),
                Decryption::Undecryptable(UndecryptableReason::KeyMissing),
            ),
        ];
        app.on_app_event(AppEvent::Decrypted {
            channel_id: "c3".into(),
            results,
            generation: Some(1),
        });
        let screen = render_sized(&mut app, 140, 40);
        assert!(screen.contains("🔒 暗号化"), "{screen}");
        assert!(screen.contains("復号した本文"), "{screen}");
        assert!(screen.contains("[未検証の送信者]"), "{screen}");
        assert!(screen.contains("plan.pdf"), "{screen}");
        assert!(screen.contains("鍵がまだ届いていません"), "{screen}");
        // まだ結果のない行は、本文（空）を出さずに待つ。
        assert!(screen.contains("準備ができると"), "{screen}");
        assert!(
            screen.contains("暗号化されていないため表示しません"),
            "{screen}"
        );
        assert!(screen.contains("切り替える前の本文"), "{screen}");
        // 切り替える前のメッセージには印を付けず、区切りを 1 つ出し、後ろに紛れ込んだ行だけに警告を付ける。
        assert!(!screen.contains("[暗号化前]"), "{screen}");
        assert_eq!(
            screen.matches("ここから暗号化されています").count(),
            1,
            "{screen}"
        );
        assert_eq!(
            screen.matches("[暗号化されていません]").count(),
            1,
            "{screen}"
        );
        let warned = screen
            .lines()
            .position(|line| line.contains("[暗号化されていません]"))
            .expect("警告の行がある");
        assert!(
            screen
                .lines()
                .nth(warned + 1)
                .is_some_and(|line| line.contains("紛れ込んだ平文")),
            "{screen}"
        );
        // 解錠していない端末には、送る前に解錠を案内する。
        assert!(screen.contains("暗号化を解錠してください"), "{screen}");

        // 配布先を判定したら、入力欄の上に数と、増えた人、配れない人を出す。
        app.on_app_event(AppEvent::Recipients {
            channel_id: "c3".into(),
            summary: crate::e2ee::store::RecipientSummary {
                epoch: 1,
                user_count: 1,
                device_count: 2,
                user_ids: vec!["u1".into(), "u2".into()],
                added_user_ids: vec!["u2".into()],
                undeliverable: vec![(
                    "u2".into(),
                    crate::e2ee::store::UndeliverableReason::NotSetUp,
                )],
                new_pins: Vec::new(),
            },
        });
        let screen = render_sized(&mut app, 140, 40);
        // 配布先の数は出さず、増えた人と配れない人だけを出す。
        assert!(
            !screen.contains("台の端末あてに暗号化しています"),
            "{screen}"
        );
        assert!(
            screen.contains("前回の送信から増えた配布先：Bob"),
            "{screen}"
        );
        // 狭い端末でも、配れない相手の理由を折り返して末尾まで出す。
        let narrow: String = render_sized(&mut app, 50, 40)
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '│')
            .collect();
        assert!(
            narrow.contains("Bobさんは暗号化を設定していません"),
            "{narrow}"
        );
        assert!(
            screen.contains("Bob さんは暗号化を設定していません"),
            "{screen}"
        );

        // 暗号化前のメッセージと、復号できていないメッセージは編集できない（自分のメッセージにして試す）。
        let mut mine = rows[4].1.clone();
        mine["user_id"] = json!("u1");
        let mut missing = rows[1].1.clone();
        missing["user_id"] = json!("u1");
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Messages("c3".into()),
            batch(vec![("e5", mine), ("e2", missing)]),
        ));
        app.selected = Some("e5".into());
        press(&mut app, KeyCode::Char('e'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(render_sized(&mut app, 140, 40).contains("暗号化前のメッセージは編集できません"));
        app.selected = Some("e2".into());
        press(&mut app, KeyCode::Char('e'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(
            render_sized(&mut app, 140, 40).contains("復号できていないメッセージは編集できません")
        );
    }

    #[tokio::test]
    async fn edits_are_not_sent_when_another_device_edited_after_starting() {
        use crate::e2ee::store::{Decrypted, Decryption, SenderTrust};
        let mut app = encrypted_app("secret-e2ee", true);
        let feed = |app: &mut App, revision: u64, body: &str| {
            let (id, mut row) = encrypted_row("e1", "2026-11-01 04:00:00", true, Some(1));
            row["user_id"] = json!("u1");
            row["revision"] = json!(revision.to_string());
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Messages("c3".into()),
                batch(vec![(id.as_str(), row)]),
            ));
            let key =
                crate::ui::e2ee_chat::RowKey::of(app.store.message("c3", "e1").expect("行がある"));
            app.on_app_event(AppEvent::Decrypted {
                channel_id: "c3".into(),
                results: vec![(
                    "e1".into(),
                    key,
                    Decryption::Decrypted(Decrypted {
                        body: body.into(),
                        kind: "message".into(),
                        mentions: Default::default(),
                        sender: SenderTrust::Verified,
                        revision: zoo_crypto::RevisionStatus::Latest,
                        attachments: Vec::new(),
                    }),
                )],
                generation: Some(1),
            });
        };
        feed(&mut app, 0, "元の本文");
        app.selected = Some("e1".into());
        press(&mut app, KeyCode::Char('e'));
        assert_eq!(app.mode, Mode::Insert);
        assert_eq!(app.composer.lines(), ["元の本文"]);
        app.composer.insert_str("（直した）");
        // 編集しているあいだに、別の端末の編集（版 1）が届いた。
        feed(&mut app, 1, "別の端末で直した本文");
        press(&mut app, KeyCode::Enter);
        // 版 1 を基準に送り直さず、下書きを残して知らせる。
        assert_eq!(app.composer.lines(), ["元の本文（直した）"]);
        assert_eq!(app.target, Target::Edit("e1".into()));
        assert!(
            render_sized(&mut app, 140, 40).contains("ほかの場所で編集されました"),
            "競合を知らせる"
        );
    }

    #[tokio::test]
    async fn a_restored_edit_draft_keeps_the_revision_it_started_from() {
        use crate::e2ee::store::{Decrypted, Decryption, SenderTrust};
        let mut app = encrypted_app("secret-e2ee", true);
        let feed = |app: &mut App, revision: u64, body: &str| {
            let (id, mut row) = encrypted_row("e1", "2026-11-01 04:00:00", true, Some(1));
            row["user_id"] = json!("u1");
            row["revision"] = json!(revision.to_string());
            app.on_shape(ShapeEvent::Batch(
                ShapeId::Messages("c3".into()),
                batch(vec![(id.as_str(), row)]),
            ));
            let key =
                crate::ui::e2ee_chat::RowKey::of(app.store.message("c3", "e1").expect("行がある"));
            app.on_app_event(AppEvent::Decrypted {
                channel_id: "c3".into(),
                results: vec![(
                    "e1".into(),
                    key,
                    Decryption::Decrypted(Decrypted {
                        body: body.into(),
                        kind: "message".into(),
                        mentions: Default::default(),
                        sender: SenderTrust::Verified,
                        revision: zoo_crypto::RevisionStatus::Latest,
                        attachments: Vec::new(),
                    }),
                )],
                generation: Some(1),
            });
        };
        feed(&mut app, 0, "元の本文");
        // 版 0 から始めた編集が送れずに、失敗した下書きとして残った。
        app.composer.insert_str("書きかけ");
        app.on_app_event(AppEvent::RestoreDraft {
            channel_id: "c3".into(),
            target: Target::Edit("e1".into()),
            content: "版 0 から直した本文".into(),
            edit_base: Some(0),
            command: None,
            reason: None,
        });
        assert_eq!(app.failed_drafts.len(), 1);
        app.composer = tui_textarea::TextArea::default();
        // 別の端末の版 1 が届き、版 1 から編集を始めてからやめる。
        feed(&mut app, 1, "別の端末で直した本文");
        app.selected = Some("e1".into());
        press(&mut app, KeyCode::Char('e'));
        assert_eq!(app.mode, Mode::Insert);
        press(&mut app, KeyCode::Esc);
        app.composer = tui_textarea::TextArea::default();
        app.target = Target::Channel;
        // 版 0 の下書きを戻して送ると、版 1 を上書きせずに知らせる。
        press(&mut app, KeyCode::Char('R'));
        assert_eq!(app.composer.lines(), ["版 0 から直した本文"]);
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.composer.lines(), ["版 0 から直した本文"]);
        assert!(
            render_sized(&mut app, 140, 40).contains("ほかの場所で編集されました"),
            "競合を知らせる"
        );
    }

    #[tokio::test]
    async fn encrypted_channels_are_recorded_right_away() {
        let mut app = app();
        let me = "00000000-0000-4000-8000-0000000000b0";
        app.me.id = me.into();
        let dir = tempfile::tempdir().unwrap();
        let (_tx, stores) = tokio::sync::watch::channel(None);
        app.attach_encryption(crate::ui::encryption::E2eeContext {
            oidc: None,
            stores,
            crypto_root: Some(dir.path().to_owned()),
            events: None,
        });
        // 暗号ストアがまだ開いていなくても、`encrypted = true` を見たらその場で記録する。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Channels,
            batch(vec![(
                "c3",
                json!({ "id": "c3", "channel_name": "secret-e2ee", "is_private": "t", "encrypted": "t" }),
            )]),
        ));
        assert_eq!(
            crate::e2ee::store::read_encrypted_channels(dir.path(), me).unwrap(),
            vec!["c3".to_owned()]
        );
    }

    #[tokio::test]
    async fn plaintext_is_held_back_while_the_records_are_unreadable() {
        let mut app = app();
        let me = "00000000-0000-4000-8000-0000000000b0";
        app.me.id = me.into();
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(me)).unwrap();
        std::fs::write(dir.path().join(me).join("state.json"), b"{broken").unwrap();
        let (_tx, stores) = tokio::sync::watch::channel(None);
        app.attach_encryption(crate::ui::encryption::E2eeContext {
            oidc: None,
            stores,
            crypto_root: Some(dir.path().to_owned()),
            events: None,
        });
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('i'));
        app.composer.insert_str("平文");
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.composer.lines(), ["平文"]);
        assert!(render_sized(&mut app, 140, 30).contains("記録を読めないため"));
    }

    #[tokio::test]
    async fn long_recipient_lists_fall_back_to_counts_and_a_details_screen() {
        use crate::e2ee::store::{RecipientSummary, UndeliverableReason};
        let summary = |added: usize, undeliverable: usize| RecipientSummary {
            epoch: 1,
            user_count: 2,
            device_count: 3,
            user_ids: Vec::new(),
            added_user_ids: (0..added).map(|i| format!("added-user-{i:05}")).collect(),
            undeliverable: (0..undeliverable)
                .map(|i| {
                    (
                        format!("missing-user-{i:03}"),
                        UndeliverableReason::NotSetUp,
                    )
                })
                .collect(),
            new_pins: Vec::new(),
        };
        let squash = |screen: String| -> String {
            screen
                .chars()
                .filter(|c| !c.is_whitespace() && *c != '│')
                .collect()
        };

        // 増えた人も配れない人もいなければ、入力欄の上には何も出さない（配布先の数も出さない）。
        let mut app = encrypted_app("secret-e2ee", true);
        app.on_app_event(AppEvent::Recipients {
            channel_id: "c3".into(),
            summary: summary(0, 0),
        });
        let screen = squash(render_sized(&mut app, 50, 40));
        assert!(!screen.contains("配布先"), "{screen}");
        assert!(!screen.contains("台の端末"), "{screen}");

        // 4 人ずつなら、幅 50 でも折り返して全員を出す。
        app.on_app_event(AppEvent::Recipients {
            channel_id: "c3".into(),
            summary: summary(4, 4),
        });
        let screen = squash(render_sized(&mut app, 50, 40));
        assert!(screen.contains("added-user-00003"), "{screen}");
        assert!(
            screen.contains("missing-user-003さんは暗号化を設定していません"),
            "{screen}"
        );

        // 収まらなければ人数だけを出し、増えた人と配れない人の両方を必ず出す。
        app.on_app_event(AppEvent::Recipients {
            channel_id: "c3".into(),
            summary: summary(30, 5),
        });
        let screen = squash(render_sized(&mut app, 50, 20));
        assert!(
            screen.contains("前回の送信から増えた配布先：30人（Vで一覧）"),
            "{screen}"
        );
        assert!(
            screen.contains("次の人は新しいメッセージを読めません：5人（Vで一覧）"),
            "{screen}"
        );

        // とても小さな端末でも、両方の人数と詳細の案内を出す。
        for height in [8, 12] {
            let screen = squash(render_sized(&mut app, 40, height));
            assert!(
                screen.contains("読めない人5・増えた人30・Vで詳細"),
                "{height}: {screen}"
            );
        }

        // `V` の詳細の画面では、スクロールして全員を確かめられる。
        app.focus = Focus::Messages;
        press(&mut app, KeyCode::Char('V'));
        assert!(matches!(app.mode, Mode::Recipients { .. }));
        let screen = squash(render_sized(&mut app, 50, 20));
        assert!(screen.contains("配布先の詳細"), "{screen}");
        assert!(screen.contains("added-user-00000"), "{screen}");
        assert!(!screen.contains("missing-user-004"), "{screen}");
        press(&mut app, KeyCode::Char('G'));
        let screen = squash(render_sized(&mut app, 50, 20));
        assert!(
            screen.contains("missing-user-004さんは暗号化を設定していません"),
            "{screen}"
        );
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
    }

    #[tokio::test]
    async fn downgraded_channels_warn_and_keep_the_draft() {
        let mut app = encrypted_app("edm:u1:u2", false);
        let screen = render_sized(&mut app, 140, 30);
        assert!(screen.contains("暗号化の状態が変わりました"), "{screen}");
        assert!(screen.contains("平文では送信しません"), "{screen}");
        press(&mut app, KeyCode::Char('i'));
        app.composer.insert_str("送らない本文");
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.composer.lines(), ["送らない本文"]);
    }

    #[tokio::test]
    async fn creates_encrypted_channels_and_dms_from_the_dialog() {
        let mut app = app();
        press(&mut app, KeyCode::Char('c'));
        for ch in "proj".chars() {
            press(&mut app, KeyCode::Char(ch));
        }
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Tab);
        let screen = render_sized(&mut app, 120, 30);
        assert!(screen.contains("新しいチャンネル"), "{screen}");
        assert!(screen.contains("名前: proj"), "{screen}");
        assert!(
            screen.contains("非公開・エンドツーエンドで暗号化する"),
            "{screen}"
        );
        assert!(screen.contains("あとから解除できません"), "{screen}");
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);

        // DM は、知らないユーザー名なら作らない。
        press(&mut app, KeyCode::Char('m'));
        for ch in "@nobody".chars() {
            press(&mut app, KeyCode::Char(ch));
        }
        press(&mut app, KeyCode::Tab);
        assert!(render_sized(&mut app, 120, 30).contains("エンドツーエンドで暗号化する"));
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.mode, Mode::Normal);
        assert!(render_sized(&mut app, 120, 30).contains("ユーザーが見つかりません: @nobody"));

        // 暗号化を求めたのに平文のチャンネルが返ったら、送らない。
        app.on_app_event(AppEvent::Created {
            seq: app.create_seq,
            channel_id: "c2".into(),
            channel_name: "secret".into(),
            requested_encryption: true,
            encrypted: false,
            encrypt_dm_gen: 0,
        });
        assert_eq!(app.current.as_deref(), Some("c2"));
        assert_eq!(
            app.channel_encryption("c2"),
            crate::ui::e2ee_chat::ChannelEncryption::Downgraded
        );

        // 既存の平文 DM を暗号化へ切り替える確認画面。
        app.mode = Mode::ConfirmEncryptDm(crate::ui::app::EncryptDmConfirm {
            target_id: "u2".into(),
            self_dm: false,
            label: "@bob".into(),
            plain_channel_id: Some("d1".into()),
            plain_channel_name: "dm:u1:u2".into(),
            scroll: 0,
            read: false,
        });
        let confirm: String = render_sized(&mut app, 120, 30)
            .chars()
            .filter(|&c| c != '\n' && c != '│' && !c.is_whitespace())
            .collect();
        assert!(confirm.contains("このDMを暗号化しますか？"), "{confirm}");
        assert!(confirm.contains("元に戻せません"), "{confirm}");
        assert!(confirm.contains("ここから暗号化されています"), "{confirm}");
        assert!(confirm.contains("@bob"), "{confirm}");
        assert!(matches!(
            app.mode,
            Mode::ConfirmEncryptDm(ref state) if state.read
        ));

        // 40x8 の小さい端末では全文が収まらず、末尾までスクロールするまで y を受け付けない。
        app.mode = Mode::ConfirmEncryptDm(crate::ui::app::EncryptDmConfirm {
            target_id: "u2".into(),
            self_dm: false,
            label: "@bob".into(),
            plain_channel_id: None,
            plain_channel_name: "dm:u1:u2".into(),
            scroll: 0,
            read: false,
        });
        let small = render_sized(&mut app, 40, 8);
        assert!(small.contains("j: 続き"), "{small}");
        assert!(matches!(
            app.mode,
            Mode::ConfirmEncryptDm(ref state) if !state.read
        ));
        // 末尾まで読んでいない状態で y を押しても確認画面のまま残る。
        press(&mut app, KeyCode::Char('y'));
        assert!(matches!(app.mode, Mode::ConfirmEncryptDm(_)));
        for _ in 0..40 {
            if matches!(app.mode, Mode::ConfirmEncryptDm(ref state) if state.read) {
                break;
            }
            press(&mut app, KeyCode::Char('j'));
            let _ = render_sized(&mut app, 40, 8);
        }
        assert!(matches!(
            app.mode,
            Mode::ConfirmEncryptDm(ref state) if state.read
        ));
    }

    #[tokio::test]
    async fn global_search_lists_results_and_opens_a_thread_reply() {
        let mut app = app();
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('S'),
            KeyModifiers::SHIFT,
        )));
        assert_eq!(app.mode, Mode::GlobalSearch);
        for ch in "会議".chars() {
            press(&mut app, KeyCode::Char(ch));
        }
        // 取得はつながらない宛先へ出るが、結果は直接入れる。
        let (generation, ..) = app.global_search.start(false).unwrap();
        let page: crate::api::SearchPage = serde_json::from_value(json!({
            "items": [
                {"id":"m1","channel_id":"c1","channel_name":"general","parent_id":null,
                 "author":{"display_name":"Bob"},"snippet":"…ああああああああああああああああああああああああああああああああああああああああ明日の会議の資料","created_at":"2026-11-20T09:00:00.000"},
                {"id":"m2","channel_id":"c2","channel_name":"random","parent_id":"root",
                 "author":{"display_name":"Carol"},"snippet":"会議は中止","created_at":"2026-11-19T09:00:00.000"}
            ],
            "next_cursor":"{\"m\":24322}","searched_until":"2025-12"
        }))
        .unwrap();
        app.on_app_event(AppEvent::SearchResults {
            generation,
            append: false,
            page,
        });
        let screen = render_sized(&mut app, 100, 30);
        assert!(screen.contains("全文検索"), "{screen}");
        assert!(
            screen.contains("#general") && screen.contains("Bob"),
            "{screen}"
        );
        // 一致箇所の前に全角 40 文字があっても、検索語は欄の中に見える。
        assert!(screen.contains("明日の会議の資料"), "{screen}");
        assert!(screen.contains("スレッドの返信"), "{screen}");
        // 検索語の「会議」だけを強調する。
        let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
        terminal.draw(|frame| draw(frame, &mut app)).unwrap();
        let buffer = terminal.backend().buffer();
        let highlighted: String = (0..buffer.area.height)
            .flat_map(|y| (0..buffer.area.width).map(move |x| (x, y)))
            .filter(|&p| buffer[p].bg == Color::Yellow)
            .map(|p| buffer[p].symbol().to_string())
            .collect();
        assert_eq!(highlighted, "会議会議", "{screen}");
        assert!(screen.contains("2025-12 まで検索しました"), "{screen}");
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(app.current.as_deref(), Some("c2"));
        let thread = app.thread.as_ref().expect("thread opens");
        assert_eq!(
            (thread.root_id.as_str(), thread.selected.as_deref()),
            ("root", Some("m2"))
        );
        // 長いメッセージを読み進めた後でも、トップレベルの結果は先頭から表示する。
        app.inner_scroll = 7;
        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('S'),
            KeyModifiers::SHIFT,
        )));
        press(&mut app, KeyCode::Up);
        press(&mut app, KeyCode::Enter);
        assert_eq!(app.selected.as_deref(), Some("m1"));
        assert_eq!(app.inner_scroll, 0);
    }
}
