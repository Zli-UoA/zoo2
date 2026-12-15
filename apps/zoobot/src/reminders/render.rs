//! 利用者に見せる文と部品（純粋な関数）。日時は必ず年・月・日・曜日を出す。

use jiff::tz::TimeZone;
use jiff::{Timestamp, Zoned};
use uuid::Uuid;
use zoo_app_sdk::components::{ActionRow, Button, Component, TextDisplay, button_style};
use zoo_app_sdk::{Document, plain};

use super::model::{TargetKind, describe_rule, format_full, format_short, in_zone, summary};
use super::store::Reminder;
use crate::schedule::{Ambiguity, ScheduleError, Unsupported};

/// 予定より遅れて投稿するとき、予定の時刻を添える境目（秒）。
pub const LATE_NOTICE_SECONDS: i64 = 600;

pub const HELP: &str = "\
**/remind の使い方**
日時は本文の後ろ（末尾）に書きます。
- `/remind me 資料を送る 明日 9時` … 自分に（Bot との DM に届きます。`me` は省けます）
- `/remind here 水やり 毎日 9時` … このチャンネルに（結果はこのチャンネルの、あなただけに見えるメッセージで返します）
- `/remind #general 朝会 平日 9時` … `#チャンネル` に（zoobot が参加していて、あなたもメンバーのチャンネル、または今いるチャンネル。本文の `@alice` などはそのまま本文になります）
- `/remind @alice 日報を出す 金曜 17時` … このチャンネルのメンバーに（相手は止められます。zoobot がチャンネルのメンバーを確かめられるときだけ作れます。いまの標準の設定では作れないことがあります）
- `/remind list` … 一覧（番号付き。長いときは `/remind list 2` で続き）
- `/remind done 3` / `/remind delete 3` … 完了・削除
- `/remind snooze 3 30分後` … その日時にもう一度知らせる（元の予定はそのまま。完了済みなら 1 回だけ戻す）
- `/remind tz Asia/Tokyo` … タイムゾーンを決める（`/remind tz reset` で端末に合わせる）
- `/remind block @alice` / `/remind unblock @alice` … その人からのリマインダーを止める・戻す
日時の書き方: 「20分後」「明日 9時」「12/25 15:00」「毎日 18時」「平日 9時」「毎月末」「in 2 hours」「every monday at 10am」";

pub fn target_label(kind: TargetKind, target_name: Option<&str>) -> String {
    match kind {
        TargetKind::SelfDm => "自分".into(),
        TargetKind::Channel => match target_name {
            Some(name) => format!("#{}", plain(name)),
            None => "このチャンネル".into(),
        },
        TargetKind::User => match target_name {
            Some(name) => format!("@{name}"),
            None => "メンバー".into(),
        },
    }
}

/// 作成の確認。
pub fn created(
    channel: bool,
    number: i32,
    label: &str,
    content: &str,
    schedule_lines: &[String],
    tz_name: &str,
    notes: &[String],
) -> String {
    let first = schedule_lines
        .first()
        .and_then(|line| line.strip_prefix("日時: "));
    let mut lines = match first {
        // チャンネル宛ては、Slack の `/remind #channel …` と同じ 1 文で知らせる（実行したチャンネルの一時メッセージ
        // と、Bot DM に同じ内容を出す）。
        Some(when) if channel => vec![
            format!(
                "👍 {when} に {label} でこれをリマインドします : “{}”",
                plain(&summary(content, 200))
            ),
            format!("リマインダー #{number}"),
        ],
        _ => vec![
            format!("⏰ リマインダー #{number} を作りました（宛先: {label}）"),
            format!("内容: {}", plain(&summary(content, 200))),
        ],
    };
    lines.extend(
        schedule_lines
            .iter()
            .skip(usize::from(channel && first.is_some()))
            .cloned(),
    );
    lines.push(format!("タイムゾーン: {tz_name}"));
    lines.extend(notes.iter().cloned());
    lines.push(format!(
        "`/remind list` で一覧、`/remind delete {number}` で削除できます。"
    ));
    lines.join("\n")
}

/// Zoo の 1 つの文字の部品（一時メッセージ・ボタンを置き換える行）の上限（文字数）。
pub const MAX_TEXT_CHARS: usize = 4000;

/// 通知（`reminder_notices.content`）の上限（文字数）。
pub const MAX_NOTICE_CHARS: usize = 1000;

/// App の再承認待ちで返事を送れなかった操作の、承認の後の知らせの先頭（操作は済んでいる）。
pub const DEFERRED_RESULT: &str = "ℹ️ zoobot が管理者の承認を待っていたため、操作の結果をすぐに返せませんでした。結果は次のとおりです（もう一度操作する必要はありません）。";

/// App の再承認待ちで続けられなかった操作の、承認の後の知らせ（何もしていない）。
pub const DEFERRED_RETRY: &str = "⚠️ zoobot が管理者の承認を待っていたため、さきほどの操作（`/remind`・ショートカット・ボタン）を処理できませんでした。リマインダーは作成・変更されていません。お手数ですが、もう一度操作してください。";

/// 一覧の 1 ページの文字数の目安（見出しと続きの案内を足しても `MAX_TEXT_CHARS` に収める）。
const LIST_PAGE_CHARS: usize = 3600;

/// `max` 文字に収める（超えるなら切って「…」を付ける）。
pub fn fit(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// 一覧の `page` ページ目（1 から）。1 ページは `MAX_TEXT_CHARS` 文字に収め（DM に送れず一時メッセージで
/// 返すときも、上限で断られない）、続きがあれば `/remind list <次のページ>` を案内する。
pub fn list(reminders: &[Reminder], tz: &TimeZone, now: Timestamp, page: u32) -> String {
    if reminders.is_empty() {
        return "有効なリマインダーはありません。".into();
    }
    let now = in_zone(now, tz);
    let lines: Vec<String> = reminders.iter().map(|r| list_line(r, tz, &now)).collect();
    // 行を順に詰めてページに分ける（1 行は本文を 60 文字に切るので、1 ページに必ず 1 行以上入る）。
    let mut pages: Vec<Vec<&str>> = vec![Vec::new()];
    let mut used = 0;
    for line in &lines {
        let n = line.chars().count() + 1;
        if used + n > LIST_PAGE_CHARS && !pages.last().is_some_and(Vec::is_empty) {
            pages.push(Vec::new());
            used = 0;
        }
        used += n;
        pages.last_mut().expect("a page").push(line);
    }
    let total = pages.len();
    let index = (page.max(1) as usize).min(total) - 1;
    let mut out = if total == 1 {
        vec![format!("有効なリマインダー（{} 件）", reminders.len())]
    } else {
        vec![format!(
            "有効なリマインダー（{} 件、{}/{} ページ）",
            reminders.len(),
            index + 1,
            total
        )]
    };
    out.extend(pages[index].iter().map(|l| (*l).to_owned()));
    if index + 1 < total {
        out.push(format!("続き: `/remind list {}`", index + 2));
    }
    fit(&out.join("\n"), MAX_TEXT_CHARS)
}

fn list_line(r: &Reminder, tz: &TimeZone, now: &Zoned) -> String {
    let when = r
        .due_at
        .map(|t| format_short(&in_zone(t, tz), now))
        .unwrap_or_else(|| "—".into());
    // 規則どおりの次回があるときだけ繰り返しと出す（完了済みを 1 回だけスヌーズで戻したものは
    // `next_fire_at` が NULL で、あと 1 回だけ）。
    let repeat = r
        .rule
        .as_ref()
        .filter(|_| r.next_fire_at.is_some())
        .and_then(|s| s.to_recurrence())
        .map(|rec| format!(" [{}]", describe_rule(&rec)))
        .unwrap_or_default();
    let snoozed = if r.snoozed_until.is_some() {
        "（スヌーズ中）"
    } else {
        ""
    };
    let label = match r.kind {
        TargetKind::SelfDm => "自分",
        TargetKind::Channel => "チャンネル",
        TargetKind::User => "メンバー",
    };
    format!(
        "#{} {when}{snoozed}{repeat} → {label}: {}",
        r.number,
        plain(&summary(&r.content, 60))
    )
}

/// 発火の本文（確定時に決めて保存する）。
pub fn fire_content(r: &Reminder, fire_at: Timestamp, now: Timestamp) -> String {
    let mut text = match r.kind {
        TargetKind::SelfDm => r.content.clone(),
        TargetKind::User => format!(
            "{} さんからのリマインダー: {}",
            r.creator_name
                .as_deref()
                .map(|n| format!("@{n}"))
                .unwrap_or_else(|| "メンバー".into()),
            r.content
        ),
        // チャンネル宛ての @channel・@here はメンバー全員への通知になる（参加していない人でも作れる）ので、
        // 効かないようにする。
        TargetKind::Channel => quiet_broadcasts(&r.content),
    };
    if now.as_second() - fire_at.as_second() > LATE_NOTICE_SECONDS {
        let tz = TimeZone::get(&r.time_zone).unwrap_or(TimeZone::UTC);
        text.push_str(&format!(
            "\n（{} の予定でした）",
            format_full(&in_zone(fire_at, &tz))
        ));
    }
    text
}

/// `@` の直前がメンションの始まりとして読まれる文字か。Zoo の `backend/src/notifications.rs` の
/// `is_mention_boundary` と同じ規則（空白・開き括弧・引用符・`。`・`、`）。行頭も始まりとして読む。英数字・`/`・
/// `.` などの直後（メールアドレスや URL の途中）は、Zoo はメンションとして読まない。
fn is_mention_boundary(prev: char) -> bool {
    prev.is_whitespace()
        || matches!(
            prev,
            '(' | '[' | '{' | '<' | '（' | '「' | '『' | '"' | '\'' | '。' | '、'
        )
}

/// Zoo が一斉通知として読む `@channel`・`@here`（大文字小文字を問わない）だけ、`@` の後ろに WORD JOINER
/// （U+2060）を入れ、メンションとして読まれないようにする。見た目は変わらない。Zoo がメンションとして読まない
/// 位置（URL のパスの中など、`@` の直前が区切りでない）は書き換えない（リンク先を変えない）。
pub fn quiet_broadcasts(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev: Option<char> = None;
    for (i, c) in text.char_indices() {
        out.push(c);
        if c == '@' && prev.is_none_or(is_mention_boundary) {
            let word: String = text[i + 1..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
                .collect();
            // Zoo と同じく、末尾の句読点だけを外して比べる。名前に使える文字のうち句読点は `.` だけで、
            // `-`・`_` は外さない（`@here_`・`@channel-` は利用者へのメンション）。
            let word = word.trim_end_matches('.');
            if word.eq_ignore_ascii_case("channel") || word.eq_ignore_ascii_case("here") {
                out.push('\u{2060}');
            }
        }
        prev = Some(c);
    }
    out
}

/// Zoo が投稿・投稿許可を断った理由を、利用者に見せる日本語にする（エラーコードはログにだけ出す）。
pub fn zoo_refusal(status: Option<u16>, code: Option<&str>) -> &'static str {
    match (code, status) {
        (Some("UNJOINED_POSTS_DISABLED"), _) => {
            "管理者が、zoobot が参加していないチャンネルへの投稿を止めています"
        }
        (Some("E2EE_APPS_FORBIDDEN"), _) => "暗号化されたチャンネルには、App から投稿できません",
        (Some("UNJOINED_CHANNEL_UNSUPPORTED"), _) => {
            "zoobot が参加していない非公開チャンネル・DM には投稿できません"
        }
        (Some("APP_GRANT_REVOKED"), _) => {
            "チャンネルへの投稿の許可が取り消されたか、期限が切れました"
        }
        (Some("APP_CONTEXT_USER_FORBIDDEN"), _) => {
            "作成した人が、このチャンネルを見られなくなりました"
        }
        (Some("APP_CONTEXT_EXPIRED" | "APP_CONTEXT_INVALID"), _) => {
            "操作の有効期限が切れました。もう一度実行してください"
        }
        (Some("POSTING_RESTRICTED"), _) => "このチャンネルは投稿が制限されています",
        (Some("APP_GRANT_LIMIT"), _) => {
            "チャンネル宛ての数が、ワークスペース全体の上限に達しています"
        }
        (_, Some(404)) => {
            "投稿先のチャンネルが見つかりません（削除されたか、見られなくなりました）"
        }
        (_, Some(403)) => "zoobot に投稿する権限がありません",
        (_, Some(409)) => "同じメッセージが消されたため、投稿し直せません",
        (_, Some(400 | 410 | 422)) => REJECTED,
        _ => UNREACHED,
    }
}

/// スヌーズ（コマンド）の返事。スヌーズは予定をずらさず 1 回を足すので、規則どおりの次回（`original`）が
/// あれば、それもそのまま届くと書く。
pub fn snoozed(number: u32, at: &Zoned, original: Option<&Zoned>) -> String {
    match original {
        Some(original) => format!(
            "💤 #{number} を {} にもう一度知らせます。元の予定（{}）もそのまま届きます。",
            format_full(at),
            format_full(original)
        ),
        None => format!("💤 #{number} を {} にもう一度知らせます。", format_full(at)),
    }
}

/// [`zoo_refusal`] のうち、届かなかったと言い切る（理由の中身が無い）もの。
const REJECTED: &str = "Zoo が投稿を受け付けませんでした";
const UNREACHED: &str = "何度か試しましたが、Zoo に届きませんでした";

/// 投稿をあきらめたときの、作成者への通知。`unsure` は、前の試行の結果を記録できなかった（その試行で届いた
/// 可能性を消せない）とき。そのときは、届かなかったと言い切る語を全文に入れず、最後の投稿し直しで確かめられた
/// こと（Zoo の答え）だけを書く。番号と理由だけで、リマインダーの本文は入れない。
pub fn failure_notice(
    kind: TargetKind,
    number: i32,
    unsure: bool,
    status: Option<u16>,
    code: Option<&str>,
) -> Option<String> {
    let refusal = zoo_refusal(status, code);
    if !unsure {
        let what = match kind {
            TargetKind::SelfDm => return None,
            TargetKind::Channel => "チャンネルに投稿できなかったため、止めました",
            TargetKind::User => "相手に届けられませんでした",
        };
        return Some(format!(
            "⚠️ リマインダー #{number}: {what}。理由: {refusal}。`/remind list` で確かめてください。"
        ));
    }
    let (what, check) = match kind {
        TargetKind::SelfDm => return None,
        TargetKind::Channel => (
            "チャンネルに投稿できたか確かめられなかったため、止めました（投稿されている場合があります）",
            "チャンネルに投稿されているか",
        ),
        TargetKind::User => (
            "相手に届いたか確かめられませんでした（届いている場合があります）",
            "相手に届いているか",
        ),
    };
    let last = match status {
        // 通信の失敗・5xx・429（届いたかどうかの答えが無い）。
        None => "最後の投稿し直しで、Zoo から答えがありませんでした".to_owned(),
        Some(status) if !matches!(status, 400 | 403 | 404 | 409 | 410 | 422) => {
            format!("最後の投稿し直しで、Zoo が一時的なエラー（{status}）を返しました")
        }
        Some(status) if refusal == REJECTED || refusal == UNREACHED => {
            format!("最後の投稿し直しで、Zoo がエラー（{status}）を返しました")
        }
        Some(status) => {
            format!("最後の投稿し直しで、Zoo がエラー（{status}）を返しました: {refusal}")
        }
    };
    Some(format!(
        "⚠️ リマインダー #{number}: {what}。{last}。{check}を確かめてから、作り直してください（`/remind list`）。"
    ))
}

/// 発火の投稿に付けるボタン。custom_id にリマインダーの ID を入れる（Zoo は custom_id が投稿の部品に
/// あることを確かめるので、利用者が別の ID を送り込めない）。
pub fn fire_buttons(kind: TargetKind, id: Uuid) -> Document {
    let mut buttons = vec![
        button(&format!("rm:done:{id}"), "完了", button_style::SUCCESS),
        button(&format!("rm:s20:{id}"), "20分後", button_style::SECONDARY),
        button(&format!("rm:s1h:{id}"), "1時間後", button_style::SECONDARY),
        button(&format!("rm:stm:{id}"), "明日 9時", button_style::SECONDARY),
    ];
    if kind == TargetKind::User {
        buttons.push(button(
            &format!("rm:block:{id}"),
            "この人からのリマインダーを止める",
            button_style::DANGER,
        ));
    }
    Document::new(
        0,
        vec![Component::ActionRow(ActionRow {
            id: None,
            components: buttons,
        })],
    )
}

/// メッセージショートカットの選択肢。
pub const SHORTCUT_CHOICES: &[(&str, &str, &str)] = &[
    ("m20", "20分後", "20分後"),
    ("h1", "1時間後", "1時間後"),
    ("h3", "3時間後", "3時間後"),
    ("tm", "明日 9時", "明日 9時"),
    ("nw", "来週月曜 9時", "来週月曜 9時"),
];

/// `custom_id` の区切り（`:`）と衝突しないよう、ID の `:`（`urn:uuid:` の表記）を `!` にする。UUID の
/// 表記に `!` は現れないので、[`decode_id`] で元に戻せる。
pub fn encode_id(id: &str) -> String {
    id.replace(':', "!")
}

pub fn decode_id(id: &str) -> String {
    id.replace('!', ":")
}

/// ショートカットの選択肢。ID はイベントの表記のまま入れる（Zoo は表記を正規化しない）。
pub fn shortcut_buttons(message: &str, channel: &str) -> Document {
    let (message, channel) = (encode_id(message), encode_id(channel));
    let buttons = SHORTCUT_CHOICES
        .iter()
        .map(|(key, label, _)| {
            button(
                &format!("rs:{key}:{message}:{channel}"),
                label,
                button_style::PRIMARY,
            )
        })
        .collect();
    Document::new(
        0,
        vec![Component::ActionRow(ActionRow {
            id: None,
            components: buttons,
        })],
    )
}

/// 操作の結果で、ボタンを置き換える 1 行。
pub fn status(text: &str) -> Document {
    Document::new(
        0,
        vec![Component::TextDisplay(TextDisplay {
            id: None,
            content: text.to_owned(),
        })],
    )
}

fn button(custom_id: &str, label: &str, style: u8) -> Component {
    Component::Button(Button {
        style,
        label: Some(label.to_owned()),
        custom_id: Some(custom_id.to_owned()),
        ..Button::default()
    })
}

/// 作成の例（日時は末尾）。
pub const CREATE_EXAMPLES: &str = "例: `/remind me 資料を送る 明日 9時`、`/remind me MTG 21:00`、`/remind here 水やり 毎日 9時`、`/remind #general 朝会 平日 9時`、`/remind @alice 資料を送る 30分後`";

/// 作成で、本文と日時を読めなかったときの説明。
pub fn schedule_error(error: &ScheduleError, tz: &TimeZone) -> String {
    let reason = match error {
        // 末尾に日時が無い（先頭に日時を書いた旧い形も含む）。
        ScheduleError::Empty | ScheduleError::NotFound => {
            "日時を読み取れませんでした。日時は本文の後ろ（末尾）に書いてください。".to_owned()
        }
        ScheduleError::EmptyMessage => {
            "何を知らせるか（本文）を、日時の前に書いてください。".to_owned()
        }
        other => schedule_reason(other, tz),
    };
    format!(
        "⚠️ {reason}\n{CREATE_EXAMPLES}\n日時の書き方: 「20分後」「明日 9時」「12/25 15:00」「毎週月曜 10時」「平日 18時」「in 2 hours」\n`/remind help` で使い方を表示します。"
    )
}

/// スヌーズ（日時だけ）で、日時を読めなかったときの説明。
pub fn when_error(error: &ScheduleError, tz: &TimeZone) -> String {
    let reason = match error {
        ScheduleError::Empty | ScheduleError::NotFound | ScheduleError::EmptyMessage => {
            "日時を読み取れませんでした。日時だけを書いてください。".to_owned()
        }
        other => schedule_reason(other, tz),
    };
    format!(
        "⚠️ {reason}\n例: `/remind snooze 3 30分後`、`/remind snooze 3 明日 9時`\n`/remind help` で使い方を表示します。"
    )
}

/// 日時の誤りの理由。
fn schedule_reason(error: &ScheduleError, tz: &TimeZone) -> String {
    match error {
        ScheduleError::Empty | ScheduleError::NotFound => {
            "日時を読み取れませんでした。".to_owned()
        }
        ScheduleError::EmptyMessage => "本文がありません。".to_owned(),
        ScheduleError::InPast { at } => format!(
            "その日時（{}）は過ぎています。",
            format_full(&at.with_time_zone(tz.clone()))
        ),
        ScheduleError::NeedsTime { .. } => {
            "今日の既定の時刻（9:00）は過ぎています。時刻も書いてください。".to_owned()
        }
        ScheduleError::Ambiguous(Ambiguity::TwelveOClock) => {
            "「午前12時」「午後12時」はどちらとも読めます。「0時」「12時」「正午」と書いてください。"
                .to_owned()
        }
        ScheduleError::Ambiguous(Ambiguity::LateNightWithDate) => {
            "日付と深夜の時刻の組み合わせはどちらとも読めます。「12/15 1:00」のように書いてください。"
                .to_owned()
        }
        ScheduleError::Ambiguous(Ambiguity::NextWeekday { coming, next_week }) => format!(
            "「next」の曜日が {} か {} か決まりません。日付で書いてください。",
            coming, next_week
        ),
        ScheduleError::Ambiguous(Ambiguity::DaysOki { n }) => format!(
            "「{n}日おき」は {n} 日ごとか {} 日ごとか決まりません。「{n}日ごと」と書いてください。",
            n + 1
        ),
        ScheduleError::Unsupported(Unsupported::Yearly) => "毎年の繰り返しには対応していません。".into(),
        ScheduleError::Unsupported(Unsupported::NthWeekday) => {
            "第 N 曜日の繰り返しには対応していません。".into()
        }
        ScheduleError::Unsupported(Unsupported::RepeatRange) => {
            "開始・終了のある繰り返しには対応していません。".into()
        }
        ScheduleError::Unsupported(Unsupported::MultipleTimes) => {
            "1 つのリマインダーに時刻は 1 つだけです。時刻ごとに作ってください。".into()
        }
        other => format!("{other}。"),
    }
}

/// タイムゾーンを既定で補ったときの案内。
pub fn default_time_zone_notice(tz_name: &str) -> String {
    format!(
        "ℹ️ お使いのクライアントからタイムゾーンが届かなかったため、{tz_name} で解釈しました。`/remind tz Asia/Tokyo` のように決めておくと、次から使います。"
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn quiets_channel_wide_mentions_only() {
        assert_eq!(
            super::quiet_broadcasts("@channel と @HERE. と @alice、@here"),
            "@\u{2060}channel と @\u{2060}HERE. と @alice、@\u{2060}here"
        );
        assert_eq!(super::quiet_broadcasts("@channels @"), "@channels @");
        // `-`・`_` で終わる名前は利用者（Zoo は外さない）。末尾の `.` は句読点として外す。
        assert_eq!(
            super::quiet_broadcasts("@here_ @channel- @here__"),
            "@here_ @channel- @here__"
        );
        assert_eq!(super::quiet_broadcasts("@here."), "@\u{2060}here.");
    }

    /// Zoo がメンションとして読まない位置（`@` の直前が区切りでない）は書き換えない。URL のパス・
    /// メールアドレス・語の途中。読む位置（行頭・空白・括弧・引用符・句読点の後）では一斉通知を止める。
    #[test]
    fn quiets_only_where_zoo_reads_a_mention() {
        for kept in [
            "https://example.com/users/@here/profile",
            "https://example.com/@channel",
            "a@here",
            "mail: team@channel.example",
            "x_@here x-@here x.@here x@@here",
            "@alice@here",
            "…@here ・@here ！@here",
        ] {
            assert_eq!(super::quiet_broadcasts(kept), kept, "{kept}");
        }
        for (input, quieted) in [
            ("@here", "@\u{2060}here"),
            ("見て @channel", "見て @\u{2060}channel"),
            ("改行\n@here", "改行\n@\u{2060}here"),
            (
                "(@here) [@here] {@here} <@here>",
                "(@\u{2060}here) [@\u{2060}here] {@\u{2060}here} <@\u{2060}here>",
            ),
            (
                "（@here）「@here」『@here』",
                "（@\u{2060}here）「@\u{2060}here」『@\u{2060}here』",
            ),
            ("\"@here\" '@here'", "\"@\u{2060}here\" '@\u{2060}here'"),
            (
                "終わり。@here、@channel",
                "終わり。@\u{2060}here、@\u{2060}channel",
            ),
            (
                "https://example.com/@here を見て @here",
                "https://example.com/@here を見て @\u{2060}here",
            ),
        ] {
            assert_eq!(super::quiet_broadcasts(input), quieted, "{input}");
        }
    }

    /// 区切りの規則を Zoo（`backend/src/notifications.rs` の `is_mention_boundary`）と突き合わせる。Zoo の
    /// 規則が変わったら、このテストが落ちる（同じ規則に直す）。
    #[test]
    fn mention_boundaries_match_zoo() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../backend/src/notifications.rs"
        );
        let source = std::fs::read_to_string(path).expect("backend/src/notifications.rs");
        let start = source
            .find("pub fn is_mention_boundary(prev: char) -> bool {")
            .expect("is_mention_boundary");
        let body = &source[start..start + source[start..].find("\n}\n").unwrap()];
        assert!(body.contains("prev.is_whitespace()"), "{body}");
        // `'x'` の形の文字（`'\''` を含む）を取り出す。
        let mut zoo = Vec::new();
        let chars: Vec<char> = body.chars().collect();
        let mut i = 0;
        while i + 2 < chars.len() {
            if chars[i] == '\'' && chars[i + 1] == '\\' && chars.get(i + 3) == Some(&'\'') {
                zoo.push(chars[i + 2]);
                i += 4;
            } else if chars[i] == '\'' && chars[i + 2] == '\'' {
                zoo.push(chars[i + 1]);
                i += 3;
            } else {
                i += 1;
            }
        }
        assert!(zoo.len() >= 11, "{zoo:?}");
        let mut candidates: Vec<char> = (0x20u8..0x7f).map(char::from).collect();
        candidates.extend("\t\n\u{3000}（）「」『』【】。、！？・…＠／：".chars());
        candidates.extend(zoo.iter().copied());
        for c in candidates {
            assert_eq!(
                super::is_mention_boundary(c),
                c.is_whitespace() || zoo.contains(&c),
                "{c:?}"
            );
        }
    }

    /// 前の試行の結果を記録できなかった発火の通知は、どの答えでも、届かなかったと言い切る語を全文に含まない。
    /// 結果をすべて記録できたときは、これまでどおり言い切る。
    #[test]
    fn unsure_failure_notices_never_claim_the_fire_was_lost() {
        const LOST: [&str; 7] = [
            "届きませんでした",
            "届けられませんでした",
            "届かなかった",
            "届いていません",
            "投稿できなかった",
            "投稿できませんでした",
            "受け付けませんでした",
        ];
        let codes = [
            None,
            Some("UNJOINED_POSTS_DISABLED"),
            Some("E2EE_APPS_FORBIDDEN"),
            Some("UNJOINED_CHANNEL_UNSUPPORTED"),
            Some("APP_GRANT_REVOKED"),
            Some("APP_CONTEXT_USER_FORBIDDEN"),
            Some("APP_CONTEXT_EXPIRED"),
            Some("APP_CONTEXT_INVALID"),
            Some("POSTING_RESTRICTED"),
            Some("APP_GRANT_LIMIT"),
            Some("UNKNOWN_CODE"),
        ];
        let statuses = [
            None,
            Some(400),
            Some(403),
            Some(404),
            Some(409),
            Some(410),
            Some(422),
            Some(429),
            Some(500),
            Some(503),
        ];
        for kind in [TargetKind::User, TargetKind::Channel] {
            for status in statuses {
                for code in codes {
                    let text = super::failure_notice(kind, 3, true, status, code).unwrap();
                    for word in LOST {
                        assert!(!text.contains(word), "{status:?} {code:?}: {text}");
                    }
                    assert!(text.contains("#3"), "{text}");
                }
            }
        }
        let sure = super::failure_notice(TargetKind::User, 3, false, Some(503), None).unwrap();
        assert!(sure.contains("相手に届けられませんでした"), "{sure}");
        assert!(sure.contains("Zoo に届きませんでした"), "{sure}");
        let sure = super::failure_notice(TargetKind::Channel, 3, false, Some(403), None).unwrap();
        assert!(
            sure.contains("チャンネルに投稿できなかったため、止めました"),
            "{sure}"
        );
        for unsure in [false, true] {
            assert!(super::failure_notice(TargetKind::SelfDm, 3, unsure, None, None).is_none());
        }
    }

    /// スヌーズは予定をずらさず 1 回を足す（有効なものは規則どおりの次回も届く）。ヘルプと返事も、ずらすとは書かない。
    #[test]
    fn snooze_texts_say_the_original_schedule_stays() {
        assert!(!HELP.contains("ずらす"), "{HELP}");
        assert!(
            HELP.contains("もう一度知らせる（元の予定はそのまま"),
            "{HELP}"
        );
        let tz = TimeZone::get("Asia/Tokyo").unwrap();
        let at: Timestamp = "2026-12-14T01:20:00Z".parse().unwrap();
        let original: Timestamp = "2026-12-14T01:00:00Z".parse().unwrap();
        let text = super::snoozed(
            3,
            &at.to_zoned(tz.clone()),
            Some(&original.to_zoned(tz.clone())),
        );
        assert!(text.contains("もう一度知らせます"), "{text}");
        assert!(text.contains("元の予定"), "{text}");
        assert!(text.contains("10:00"), "{text}");
        let text = super::snoozed(3, &at.to_zoned(tz), None);
        assert!(!text.contains("元の予定"), "{text}");
    }

    #[test]
    fn explains_zoo_refusals_without_codes() {
        let text = super::zoo_refusal(Some(403), Some("E2EE_APPS_FORBIDDEN"));
        assert!(text.contains("暗号化"));
        assert!(!super::zoo_refusal(Some(403), Some("UNKNOWN_CODE")).contains("UNKNOWN"));
    }

    use super::*;

    fn reminder(kind: TargetKind) -> Reminder {
        Reminder {
            id: Uuid::from_u128(7),
            creator_id: "c".into(),
            number: 3,
            kind,
            target_user_id: Some("t".into()),
            target_channel_id: None,
            post_grant_id: None,
            creator_name: Some("alice".into()),
            content: "資料を送る".into(),
            source_channel_id: None,
            source_message_id: None,
            rule: None,
            time_zone: "Asia/Tokyo".into(),
            next_fire_at: Some("2026-12-14T00:00:00Z".parse().unwrap()),
            snoozed_until: None,
            due_at: Some("2026-12-14T00:00:00Z".parse().unwrap()),
            active: true,
        }
    }

    #[test]
    fn fire_content_names_the_sender_and_late_fires() {
        let at: Timestamp = "2026-12-14T00:00:00Z".parse().unwrap();
        let r = reminder(TargetKind::User);
        assert_eq!(
            fire_content(&r, at, at),
            "@alice さんからのリマインダー: 資料を送る"
        );
        let late = at.checked_add(jiff::SignedDuration::from_hours(2)).unwrap();
        assert!(
            fire_content(&reminder(TargetKind::SelfDm), at, late)
                .ends_with("（2026年12月14日(月) 09:00 の予定でした）")
        );
    }

    #[test]
    fn buttons_carry_the_reminder_id_and_validate() {
        let doc = fire_buttons(TargetKind::User, Uuid::from_u128(7));
        doc.validate(zoo_app_sdk::components::Context::AppMessage)
            .unwrap();
        let json = doc.to_json();
        assert!(json.contains("rm:block:00000000-0000-0000-0000-000000000007"));
        assert!(
            !fire_buttons(TargetKind::SelfDm, Uuid::from_u128(7))
                .to_json()
                .contains("rm:block")
        );
        // 最も長い表記（ハイフン付き 36 文字）でも、custom_id の上限に収まる。
        let shortcut = shortcut_buttons(
            "urn:uuid:aaaaaaaa-0000-0000-0000-000000000001",
            "urn:uuid:bbbbbbbb-0000-0000-0000-000000000002",
        );
        shortcut
            .validate(zoo_app_sdk::components::Context::AppMessage)
            .unwrap();
        let ids: Vec<_> = shortcut
            .walk()
            .into_iter()
            .filter_map(|c| c.custom_id())
            .collect();
        assert_eq!(ids.len(), SHORTCUT_CHOICES.len());
        assert!(ids.iter().all(|id| id.len() <= 100));
        // 区切りと衝突せず、元の表記に戻せる。
        for id in ids {
            let parts: Vec<&str> = id.split(':').collect();
            assert_eq!(parts.len(), 4, "{id}");
            assert_eq!(
                decode_id(parts[2]),
                "urn:uuid:aaaaaaaa-0000-0000-0000-000000000001"
            );
        }
    }

    #[test]
    fn lists_show_the_date_weekday_and_number() {
        let now: Timestamp = "2026-12-13T00:00:00Z".parse().unwrap();
        let tz = TimeZone::get("Asia/Tokyo").unwrap();
        let text = list(&[reminder(TargetKind::SelfDm)], &tz, now, 1);
        assert!(
            text.contains("#3 12/14(月) 09:00 → 自分: 資料を送る"),
            "{text}"
        );
        assert_eq!(list(&[], &tz, now, 1), "有効なリマインダーはありません。");
    }

    #[test]
    fn lists_show_the_rule_only_while_it_continues() {
        let now: Timestamp = "2026-12-13T00:00:00Z".parse().unwrap();
        let tz = TimeZone::get("Asia/Tokyo").unwrap();
        let parsed = crate::schedule::parse("薬 毎日 9時", now, &tz).unwrap();
        let crate::schedule::Schedule::Repeat(rec) = &parsed.schedule else {
            panic!()
        };
        let mut r = reminder(TargetKind::SelfDm);
        r.rule = Some(super::super::model::StoredRule::from_recurrence(rec));
        assert!(list(std::slice::from_ref(&r), &tz, now, 1).contains("[毎日"));
        // 完了済みを 1 回だけスヌーズで戻したもの: 規則どおりの次回は無く、あと 1 回だけ。
        r.next_fire_at = None;
        r.snoozed_until = r.due_at;
        let text = list(&[r], &tz, now, 1);
        assert!(!text.contains("毎日"), "{text}");
        assert!(text.contains("（スヌーズ中）"), "{text}");
    }

    /// 本文の長いものが多くても、1 ページは一時メッセージの上限に収まり、続きのページで全部を見られる。
    #[test]
    fn long_lists_are_paged_within_the_text_limit() {
        let now: Timestamp = "2026-12-13T00:00:00Z".parse().unwrap();
        let tz = TimeZone::get("Asia/Tokyo").unwrap();
        let rows: Vec<Reminder> = (1..=100)
            .map(|n| {
                let mut r = reminder(TargetKind::Channel);
                r.number = n;
                // `plain` でエスケープされる記号を含む 60 文字の本文。
                r.content = "*_`[".repeat(15);
                r
            })
            .collect();
        let first = list(&rows, &tz, now, 1);
        let total: usize = first
            .lines()
            .next()
            .and_then(|h| h.split('/').nth(1))
            .and_then(|t| t.split(' ').next())
            .and_then(|t| t.parse().ok())
            .unwrap();
        assert!(total > 1, "{first}");
        let mut seen = Vec::new();
        for page in 1..=total as u32 {
            let text = list(&rows, &tz, now, page);
            assert!(text.chars().count() <= MAX_TEXT_CHARS, "page {page}");
            assert!(!text.ends_with('…'), "page {page} was cut");
            assert_eq!(
                text.contains(&format!("`/remind list {}`", page + 1)),
                (page as usize) < total
            );
            seen.extend(
                text.lines()
                    .filter_map(|l| l.strip_prefix('#'))
                    .filter_map(|l| l.split(' ').next()?.parse::<i32>().ok()),
            );
        }
        assert_eq!(seen, (1..=100).collect::<Vec<_>>());
        // 範囲の外は最後のページ。
        assert_eq!(
            list(&rows, &tz, now, 99),
            list(&rows, &tz, now, total as u32)
        );
        assert_eq!(fit("あいう", 2), "あ…");
    }
}
