//! 自分のステータスの編集と、ユーザーの詳細（docs/user-status.md）。
//!
//! 保存は `PATCH /api/users/me/profile` の 1 回だけで、文・絵文字・期限を必ず一緒に送る。
//! 表示は users Shape の行から作り、保存後の反映も Shape で受け取る。Shape に反映されるまでは、
//! 保存の応答を次の編集の初期値にする（Web の LiveUserStatus と同じ）。

use jiff::{Timestamp, ToSpan, Zoned, civil::DateTime, tz::TimeZone};
use zoo2_client_core::mfm::resolve_emoji;

use super::{App, AppEvent, Focus, KeyCode, KeyEvent, KeyModifiers, Mode};
use crate::api::MyProfile;
use crate::electric::ShapeId;
use crate::ui::app::SidebarItem;

/// 保存の応答を待つ上限。過ぎたら失敗として入力を残し、もう一度保存できるようにする（Web と同じ）。
/// 待つのをやめた要求は捨てるので、遅れて届いた応答が古い値を戻すことはない。
const SAVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// 文と絵文字の上限（Unicode のスカラー値の数。サーバーと同じ）。
pub(in crate::ui) const STATUS_MAX_CHARS: usize = 100;

/// 期限の選択肢。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::ui) enum Expiry {
    /// 今の期限（UTC）を維持する。
    Keep(DateTime),
    HalfHour,
    Hour,
    /// 端末のタイムゾーンでの次の 0 時。
    EndOfToday,
    Never,
}

impl Expiry {
    pub(in crate::ui) fn label(self) -> &'static str {
        match self {
            Expiry::Keep(_) => "現在の期限を維持",
            Expiry::HalfHour => "30分後",
            Expiry::Hour => "1時間後",
            Expiry::EndOfToday => "今日の終わり",
            Expiry::Never => "自動で解除しない",
        }
    }

    /// `now` の時点での期限（UTC）。期限なしは None。
    pub(in crate::ui) fn at(self, now: Timestamp) -> Option<Timestamp> {
        match self {
            Expiry::Keep(at) => at.to_zoned(TimeZone::UTC).ok().map(|at| at.timestamp()),
            Expiry::HalfHour => Some(now + 30.minutes()),
            Expiry::Hour => Some(now + 1.hour()),
            Expiry::EndOfToday => {
                let local = now.to_zoned(TimeZone::system());
                let tomorrow = local.date().tomorrow().ok()?;
                tomorrow
                    .to_zoned(TimeZone::system())
                    .ok()
                    .map(|at| at.timestamp())
            }
            Expiry::Never => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(in crate::ui) enum Field {
    #[default]
    Emoji,
    Text,
    Expiry,
}

/// 自分のステータス（保存した形のまま。期限は UTC）。編集の初期値と、保存前後の比較に使う。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OwnStatus {
    emoji: String,
    text: String,
    expires_at: Option<DateTime>,
}

impl OwnStatus {
    fn from_user(user: &zoo2_client_core::electric::rows::User) -> Self {
        OwnStatus {
            emoji: user.status_emoji.clone(),
            text: user.status_text.clone(),
            expires_at: user.status_expires_at,
        }
    }

    /// `GET`・`PATCH /api/users/me/profile` の応答。読めない期限は、Shape の行と同じく出さない。
    fn from_profile(profile: &MyProfile) -> Self {
        let raw = profile
            .status_expires_at
            .as_deref()
            .filter(|value| !value.is_empty());
        let expires_at = raw.and_then(zoo2_client_core::notify::parse_timestamptz);
        if raw.is_some() && expires_at.is_none() {
            return OwnStatus::default();
        }
        OwnStatus {
            emoji: profile.status_emoji.clone().unwrap_or_default(),
            text: profile.status_text.clone().unwrap_or_default(),
            expires_at,
        }
    }

    /// `now`（UTC）の時点で見えるもの。期限切れなら空にする。
    fn live(self, now: DateTime) -> Self {
        if self.expires_at.is_some_and(|at| at <= now) {
            OwnStatus::default()
        } else {
            self
        }
    }
}

/// まだ Shape に反映されていない保存の応答（保存の番号の順）と、その前の自分の行。
#[derive(Debug)]
struct Saved {
    before: OwnStatus,
    pending: Vec<(u64, OwnStatus)>,
}

impl Saved {
    fn latest(&self) -> Option<&OwnStatus> {
        self.pending.last().map(|(_, profile)| profile)
    }

    fn record(&mut self, seq: u64, profile: OwnStatus) {
        let at = self.pending.partition_point(|(other, _)| *other < seq);
        self.pending.insert(at, (seq, profile));
    }

    /// Shape の自分の行に合わせる。自分の保存が届いたら、それまでの応答を捨てて後の保存を残す
    /// （A→B→C と続けて保存して B が先に届いても、C を残す）。保存前の行とも、どの応答とも違えば
    /// 別の端末か期限切れの掃除による変更なので、すべて捨てる。残りがあれば true。
    fn settle(&mut self, own: &OwnStatus) -> bool {
        if let Some(index) = self.pending.iter().rposition(|(_, saved)| saved == own) {
            self.pending.drain(..=index);
            self.before = own.clone();
        } else if *own != self.before {
            self.pending.clear();
        }
        !self.pending.is_empty()
    }
}

#[derive(Debug, Default)]
pub(in crate::ui) struct Editor {
    pub(in crate::ui) emoji: String,
    pub(in crate::ui) text: String,
    pub(in crate::ui) field: Field,
    pub(in crate::ui) choices: Vec<Expiry>,
    pub(in crate::ui) choice: usize,
    /// 保存の応答を待っている。編集を閉じても残し、応答までは次の保存を始めない（あとから
    /// 送った保存が先に確定して、前の保存に上書きされないように）。
    pub(in crate::ui) busy: bool,
    /// 保存の応答を待つ間に開こうとした。応答が届いたら開く。
    reopen: bool,
    /// 保存の失敗。入力は残す。
    pub(in crate::ui) error: Option<String>,
    /// 保存の番号。閉じたあとや、やり直したあとの古い応答を捨てる。
    seq: u64,
    /// 閉じたあとに届いた応答も、次の編集に使う。
    saved: Option<Saved>,
    /// Shape に自分の行がなく、本人のプロフィールの取得（在席と共有）を待っているか。
    fetching: bool,
    /// テストで短くする保存の上限。None なら [`SAVE_TIMEOUT`]。
    save_timeout: Option<std::time::Duration>,
}

/// 入力から端末の制御文字を除く（改行・タブは空白にする）。
fn clean(input: &str) -> String {
    input
        .chars()
        .filter_map(|c| match c {
            '\n' | '\r' | '\t' => Some(' '),
            c if c.is_control() => None,
            c => Some(c),
        })
        .collect()
}

impl Editor {
    fn open(&mut self, status: OwnStatus) {
        let OwnStatus {
            emoji,
            text,
            expires_at,
        } = status;
        *self = Editor {
            emoji: clean(&emoji),
            text: clean(&text),
            seq: self.seq,
            saved: self.saved.take(),
            // 開いたら、それより前に始めた取得の応答は使わない（待つのをやめる）。
            fetching: false,
            save_timeout: self.save_timeout,
            ..Editor::default()
        };
        if let Some(at) = expires_at {
            self.choices.push(Expiry::Keep(at));
        }
        self.choices.extend([
            Expiry::HalfHour,
            Expiry::Hour,
            Expiry::EndOfToday,
            Expiry::Never,
        ]);
        // 期限があれば維持し、なければ自動で解除しない（Web と同じ）。
        self.choice = if expires_at.is_some() {
            0
        } else {
            self.choices.len() - 1
        };
    }

    pub(in crate::ui) fn expiry(&self) -> Expiry {
        self.choices
            .get(self.choice)
            .copied()
            .unwrap_or(Expiry::Never)
    }

    fn has_status(&self) -> bool {
        !self.emoji.trim().is_empty() || !self.text.trim().is_empty()
    }

    /// 保存できない理由。
    pub(in crate::ui) fn issue(&self, now: Timestamp) -> Option<&'static str> {
        if self.text.trim().chars().count() > STATUS_MAX_CHARS {
            return Some("ステータスは100文字までです。");
        }
        let emoji = self.emoji.trim();
        if emoji.chars().count() > STATUS_MAX_CHARS {
            return Some("絵文字は100文字までです。");
        }
        // Web などで選んだ Emoji Kitchen は、2つの実在する絵文字の組なら、そのまま残して保存できる。
        let kitchen = emoji.starts_with("kitchen:");
        if kitchen && zoo2_client_core::electric::rows::kitchen_label(emoji).is_none() {
            return Some("Emoji Kitchen の絵文字を読み取れません。");
        }
        if !emoji.is_empty() && !kitchen && resolve_emoji(emoji).is_none() {
            return Some("絵文字を読み取れません（例: 🎉、tada、:name:）。");
        }
        if self.has_status() && self.expiry().at(now).is_some_and(|at| at <= now) {
            return Some("期限が過ぎています。期限を選び直してください。");
        }
        None
    }

    fn push(&mut self, input: &str) {
        let input = clean(input);
        match self.field {
            Field::Emoji => self.emoji.push_str(&input),
            Field::Text => self.text.push_str(&input),
            Field::Expiry => return,
        }
        self.error = None;
    }

    fn step_choice(&mut self, delta: isize) {
        let len = self.choices.len().max(1) as isize;
        self.choice = (self.choice as isize + delta).rem_euclid(len) as usize;
        self.error = None;
    }

    fn step_field(&mut self, forward: bool) {
        self.field = match (self.field, forward) {
            (Field::Emoji, true) | (Field::Expiry, false) => Field::Text,
            (Field::Text, true) | (Field::Emoji, false) => Field::Expiry,
            (Field::Expiry, true) | (Field::Text, false) => Field::Emoji,
        };
    }
}

/// 一覧に添える絵文字。長いカスタム絵文字の名前は先頭だけにする。
pub(in crate::ui) fn short_emoji(label: &str) -> String {
    const MAX: usize = 16;
    if label.chars().count() <= MAX {
        label.to_owned()
    } else {
        let head: String = label.chars().take(MAX - 1).collect();
        format!("{head}…")
    }
}

/// 端末の時計で、今の UTC の時刻（ステータスの期限との比較に使う）。
pub(in crate::ui) fn now_utc() -> DateTime {
    Timestamp::now().to_zoned(TimeZone::UTC).datetime()
}

impl App {
    /// 自分のステータスの編集を開く。保存した値が Shape に反映される前なら保存の応答から、
    /// それ以外は Shape の自分の行から始める。Shape の同期前は開かない（空の値から始めると、
    /// 本文だけを直して保存したときに、サーバーの絵文字と期限まで消してしまう）。
    pub(super) fn open_status_editor(&mut self) {
        if self.status_editor.busy {
            self.status_editor.reopen = true;
            self.notify("前の保存を待っています。終わったら開きます");
            return;
        }
        // 自分の行が先に届いていても、同期が終わるまでは古い値かもしれない。
        if !self.store.is_synced(&ShapeId::Users) {
            self.notify("ユーザー一覧を読み込み中です。読み込み後に開いてください");
            return;
        }
        self.settle_saved_status();
        let now = now_utc();
        let saved = self
            .status_editor
            .saved
            .as_ref()
            .and_then(Saved::latest)
            .cloned();
        let own = self.store.user(&self.me.id).map(OwnStatus::from_user);
        let status = match (saved, own) {
            (Some(saved), Some(_)) => saved,
            (None, Some(own)) => own,
            // ゲストや、チャンネルに参加していないユーザーは共有の Shape にいない。この端末で
            // 保存した値、なければ在席の処理が読んだ本人のプロフィール（起動時と前面への復帰時に
            // 読む）から始める。どちらもなければ、その取得を 1 つだけ待つ。
            (Some(saved), None) => saved,
            (None, None) => match &self.own.profile {
                Some(profile) => OwnStatus::from_profile(profile),
                None => return self.fetch_own_status(),
            },
        };
        self.status_editor.open(status.live(now));
        self.mode = Mode::StatusEditor;
    }

    /// Shape にない自分のステータスを、在席の処理と共有する `GET /api/users/me/profile` の
    /// 取得で読み、編集を開く。取得中ならその完了を待ち、別の要求は出さない。
    fn fetch_own_status(&mut self) {
        self.status_editor.fetching = true;
        self.load_own_profile();
    }

    /// 本人のプロフィールの取得が終わったとき（`finish_own_profile` から）。
    pub(super) fn finish_own_status(&mut self, result: Result<MyProfile, String>) {
        let editor = &mut self.status_editor;
        // 取得中に Shape から開いていたら、この応答は古いかもしれないので捨てる（編集中の値と、
        // 進行中の保存を残す）。
        if !editor.fetching {
            return;
        }
        editor.fetching = false;
        if editor.busy {
            return;
        }
        // 待つ間に別の画面へ移っていたら開かない。
        let waiting = match &self.mode {
            Mode::Normal => true,
            Mode::UserDetail { user_id } => *user_id == self.me.id,
            _ => false,
        };
        match result {
            Ok(profile) if waiting => {
                editor.open(OwnStatus::from_profile(&profile).live(now_utc()));
                self.mode = Mode::StatusEditor;
            }
            Ok(_) => {}
            Err(err) => self.notify(format!(
                "ステータスを読み込めないため、編集を開けません: {err}"
            )),
        }
    }

    /// Shape に自分の行がないとき、保存の後に読んだ本人のプロフィールが届いたら、保存の応答は
    /// 使わない（別の端末での後の変更を、古い応答で隠さない）。
    pub(super) fn drop_saved_status_without_row(&mut self) {
        if self.store.user(&self.me.id).is_none() {
            self.status_editor.saved = None;
        }
    }

    /// Shape の自分の行に合わせて、反映済み・上書き済みの保存の応答を捨てる（[`Saved::settle`]）。
    pub(super) fn settle_saved_status(&mut self) {
        let Some(own) = self.store.user(&self.me.id).map(OwnStatus::from_user) else {
            return;
        };
        let editor = &mut self.status_editor;
        if editor
            .saved
            .as_mut()
            .is_some_and(|saved| !saved.settle(&own))
        {
            editor.saved = None;
        }
    }

    /// 詳細を開くユーザー。選択中のメッセージの投稿者、1 対 1 DM の相手、自分の順に選ぶ。
    pub(super) fn open_user_detail(&mut self) {
        let author = self.focused_message().and_then(|(channel_id, message_id)| {
            self.store
                .message(&channel_id, &message_id)
                .map(|message| message.user_id.clone())
        });
        let channel_id = match self.focus {
            Focus::Sidebar => match self.sidebar_items().get(self.sidebar_index) {
                Some(SidebarItem::Channel(id) | SidebarItem::Pinned(id)) => Some(id.clone()),
                _ => None,
            },
            _ => self.current.clone(),
        };
        let peer = channel_id
            .and_then(|id| self.store.channel(&id))
            .and_then(|channel| self.store.dm_peer(channel, &self.me.id))
            .map(str::to_owned);
        let user_id = author.or(peer).unwrap_or_else(|| self.me.id.clone());
        self.mode = Mode::UserDetail { user_id };
    }

    pub(super) fn on_user_detail_key(&mut self, key: KeyEvent, user_id: String) {
        match key.code {
            KeyCode::Char('s') if user_id == self.me.id => self.open_status_editor(),
            KeyCode::Char('A') if user_id == self.me.id => self.open_own_menu(),
            KeyCode::Esc | KeyCode::Char('q' | 'U') | KeyCode::Enter => self.mode = Mode::Normal,
            _ => {}
        }
    }

    pub(super) fn on_status_paste(&mut self, text: &str) {
        if !self.status_editor.busy {
            self.status_editor.push(text);
        }
    }

    pub(super) fn on_status_key(&mut self, key: KeyEvent) {
        let editor = &mut self.status_editor;
        if key.code == KeyCode::Esc {
            // 保存中に閉じても、保存は待ち続ける（結果は通知に出す）。
            self.mode = Mode::Normal;
            return;
        }
        if editor.busy {
            return;
        }
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Char('d') if ctrl => self.save_status(true),
            KeyCode::Enter => self.save_status(false),
            KeyCode::Tab | KeyCode::Down => editor.step_field(true),
            KeyCode::BackTab | KeyCode::Up => editor.step_field(false),
            KeyCode::Left if editor.field == Field::Expiry => editor.step_choice(-1),
            KeyCode::Right | KeyCode::Char(' ') if editor.field == Field::Expiry => {
                editor.step_choice(1)
            }
            KeyCode::Backspace => {
                match editor.field {
                    Field::Emoji => editor.emoji.pop(),
                    Field::Text => editor.text.pop(),
                    Field::Expiry => None,
                };
                editor.error = None;
            }
            KeyCode::Char(c)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                editor.push(c.encode_utf8(&mut [0; 4]));
            }
            _ => {}
        }
    }

    /// 保存する。`clear` なら文・絵文字・期限をすべて消す。
    fn save_status(&mut self, clear: bool) {
        let editor = &mut self.status_editor;
        let now = Timestamp::now();
        let (text, emoji, expires_at) = if clear {
            (String::new(), String::new(), None)
        } else {
            if let Some(issue) = editor.issue(now) {
                editor.error = Some(issue.into());
                return;
            }
            let emoji = editor.emoji.trim();
            let emoji = if emoji.is_empty() {
                String::new()
            } else {
                resolve_emoji(emoji).unwrap_or_else(|| emoji.to_owned())
            };
            let text = editor.text.trim().to_owned();
            // 文も絵文字もなければ、期限も残さない。
            let expires_at = (!text.is_empty() || !emoji.is_empty())
                .then(|| editor.expiry().at(now))
                .flatten()
                .map(|at| at.to_string());
            (text, emoji, expires_at)
        };
        editor.busy = true;
        editor.error = None;
        editor.seq += 1;
        let seq = editor.seq;
        let before = self
            .store
            .user(&self.me.id)
            .map(OwnStatus::from_user)
            .unwrap_or_default();
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        let limit = editor.save_timeout.unwrap_or(SAVE_TIMEOUT);
        tokio::spawn(async move {
            let result =
                match tokio::time::timeout(limit, api.update_status(&text, &emoji, expires_at))
                    .await
                {
                    Ok(saved) => saved
                        .map(|profile| (clear, OwnStatus::from_profile(&profile)))
                        .map_err(|err| err.to_string()),
                    Err(_) => Err("応答がありません。もう一度保存してください".into()),
                };
            let _ = tx.send(AppEvent::StatusSaved {
                seq,
                before,
                result,
            });
        });
    }

    pub(super) fn finish_status(
        &mut self,
        seq: u64,
        before: OwnStatus,
        result: Result<(bool, OwnStatus), String>,
    ) {
        if result.is_ok() {
            self.note_status_saved();
        }
        let editor = &mut self.status_editor;
        if let Ok((_, profile)) = &result {
            editor
                .saved
                .get_or_insert_with(|| Saved {
                    before,
                    pending: Vec::new(),
                })
                .record(seq, profile.clone());
            self.settle_saved_status();
        }
        let editor = &mut self.status_editor;
        if seq != editor.seq {
            return;
        }
        editor.busy = false;
        if self.mode != Mode::StatusEditor {
            match result {
                Ok(_) => self.notify("ステータスを保存しました"),
                Err(err) => self.notify(format!("ステータスを保存できませんでした: {err}")),
            }
            let waiting = match &self.mode {
                Mode::Normal => true,
                Mode::UserDetail { user_id } => *user_id == self.me.id,
                _ => false,
            };
            if std::mem::take(&mut self.status_editor.reopen) && waiting {
                self.open_status_editor();
            }
            return;
        }
        match result {
            Ok((cleared, _)) => {
                self.mode = Mode::Normal;
                self.notify(if cleared {
                    "ステータスを消しました"
                } else {
                    "ステータスを保存しました"
                });
            }
            Err(err) => editor.error = Some(format!("保存できませんでした: {err}")),
        }
    }
}

/// ステータスの期限を端末のタイムゾーンで「HH:MM まで」にする（今日でなければ日付も付ける）。
pub(in crate::ui) fn expiry_label(at: DateTime) -> String {
    let Some(local) = super::super::timeline::local(at) else {
        return String::new();
    };
    let today = Zoned::now().date();
    format!(
        "{} まで",
        zoo2_client_core::timestamps::message_timestamp(local.datetime(), today)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::electric::{Batch, Change, ShapeEvent, ShapeId};
    use crossterm::event::Event;
    use serde_json::{Value, json};
    use tokio::time::{Duration, timeout};
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{method, path},
    };

    /// 起動時の取得（絵文字など）を除いた、ステータスの保存の要求。
    async fn patches(server: &MockServer) -> Vec<Value> {
        server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|request| {
                request.method.as_str() == "PATCH" && request.url.path() == "/api/users/me/profile"
            })
            .map(|request| request.body_json().unwrap())
            .collect()
    }

    fn press(app: &mut App, code: KeyCode) {
        app.on_terminal_event(Event::Key(KeyEvent::new(code, KeyModifiers::NONE)));
    }

    fn feed_me(app: &mut App, row: Value) {
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u1".into(),
                    row: row.as_object().unwrap().clone(),
                }],
                up_to_date: true,
            },
        ));
    }

    async fn settle(app: &mut App, events: &mut tokio::sync::mpsc::UnboundedReceiver<AppEvent>) {
        timeout(Duration::from_secs(5), async {
            while app.status_editor.busy {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn status_editor_saves_all_three_fields_and_keeps_input_on_failure() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(400).set_body_json(json!({"error":"bad"})))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"会議中","status_emoji":"📅","status_expires_at":null
            })))
            .mount(&server)
            .await;

        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::StatusEditor);
        app.on_terminal_event(Event::Paste("📅".into()));
        press(&mut app, KeyCode::Tab);
        app.on_terminal_event(Event::Paste("会議中".into()));
        press(&mut app, KeyCode::Tab);
        // 自動で解除しない → 30分後
        press(&mut app, KeyCode::Right);
        assert_eq!(app.status_editor.expiry(), Expiry::HalfHour);
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::StatusEditor);
        assert!(app.status_editor.error.is_some());
        assert_eq!(app.status_editor.text, "会議中");

        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);

        let requests = patches(&server).await;
        assert_eq!(requests.len(), 2);
        let body = &requests[1];
        let object = body.as_object().unwrap();
        assert_eq!(object.len(), 3, "{body}");
        assert_eq!(body["status_text"], "会議中");
        assert_eq!(body["status_emoji"], "📅");
        let at: Timestamp = body["status_expires_at"].as_str().unwrap().parse().unwrap();
        let minutes = (at - Timestamp::now()).total(jiff::Unit::Minute).unwrap();
        assert!((29.0..=30.0).contains(&minutes), "{minutes}");
    }

    #[tokio::test]
    async fn status_editor_clears_and_rejects_long_or_unknown_input() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"休暇中","status_emoji":"🌴",
                "status_expires_at":"2099-01-01 00:00:00+00"}),
        );
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"u1"})))
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "休暇中");
        assert!(matches!(app.status_editor.expiry(), Expiry::Keep(_)));
        assert_eq!(app.status_editor.expiry().label(), "現在の期限を維持");

        press(&mut app, KeyCode::Tab);
        app.on_terminal_event(Event::Paste("あ".repeat(STATUS_MAX_CHARS)));
        press(&mut app, KeyCode::Enter);
        assert!(!app.status_editor.busy);
        assert_eq!(
            app.status_editor.error.as_deref(),
            Some("ステータスは100文字までです。")
        );
        app.status_editor.text.clear();
        press(&mut app, KeyCode::BackTab);
        app.status_editor.emoji = "not an emoji".into();
        press(&mut app, KeyCode::Enter);
        assert!(
            app.status_editor
                .error
                .as_deref()
                .unwrap()
                .contains("絵文字")
        );
        assert!(patches(&server).await.is_empty());

        app.on_terminal_event(Event::Key(KeyEvent::new(
            KeyCode::Char('d'),
            KeyModifiers::CONTROL,
        )));
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);
        assert_eq!(
            patches(&server).await[0],
            json!({"status_text":"","status_emoji":"","status_expires_at":null})
        );
    }

    #[tokio::test]
    async fn status_editor_waits_for_the_roster_and_reads_the_profile_without_an_own_row() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"休暇中","status_emoji":"🌴",
                "status_expires_at":"2099-01-01T00:00:00Z"
            })))
            .expect(1)
            .mount(&server)
            .await;
        // 同期前は、空の値から編集を始めない。
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.notice.as_ref().unwrap().0.contains("読み込み中"));

        // 同期後も自分の行がない（ゲストなど）なら、自分のプロフィールを読んでから開く。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![],
                up_to_date: true,
            },
        ));
        press(&mut app, KeyCode::Char('s'));
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        timeout(Duration::from_secs(5), async {
            while app.mode != Mode::StatusEditor {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        assert_eq!(app.status_editor.emoji, "🌴");
        assert_eq!(app.status_editor.text, "休暇中");
        assert!(matches!(app.status_editor.expiry(), Expiry::Keep(_)));
    }

    #[tokio::test]
    async fn status_editor_shares_the_own_profile_read_of_the_presence_code() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"休暇中","status_emoji":"🌴","presence_override":"auto"
            })))
            .expect(1)
            .mount(&server)
            .await;
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![],
                up_to_date: true,
            },
        ));
        // 起動時の在席の処理が本人のプロフィールを読んでいる間に、編集を開こうとする。
        app.load_own_profile();
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        timeout(Duration::from_secs(5), async {
            while app.mode != Mode::StatusEditor {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        assert_eq!(app.status_editor.text, "休暇中");
        assert_eq!(app.own.manual_away, Some(false));
        // 閉じて開き直しても、読んだ値を使い、取り直さない。
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::StatusEditor);
        assert_eq!(app.status_editor.emoji, "🌴");
        let reads = server
            .received_requests()
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.method.as_str() == "GET" && r.url.path() == "/api/users/me/profile")
            .count();
        assert_eq!(reads, 1);
    }

    #[tokio::test]
    async fn reediting_before_the_shape_catches_up_starts_from_the_saved_value() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A","status_emoji":"📅"}),
        );
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"B","status_emoji":"📅","status_expires_at":null
            })))
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('s'));
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Backspace);
        app.on_terminal_event(Event::Paste("B".into()));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);

        // Shape はまだ A。開き直したら保存した B から始める（A で上書きしない）。
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "B");
        press(&mut app, KeyCode::Esc);

        // 反映後に別の端末が C にしたら、Shape の C から始める。
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"B","status_emoji":"📅"}),
        );
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"C","status_emoji":"📅"}),
        );
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "C");
    }

    #[tokio::test]
    async fn without_an_own_row_a_profile_read_after_saving_replaces_the_saved_value() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![],
                up_to_date: true,
            },
        ));
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"A","status_emoji":"","presence_override":"auto"
            })))
            .up_to_n_times(1)
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"B","status_emoji":"","status_expires_at":null
            })))
            .mount(&server)
            .await;
        // 起動時の読み込みが、保存より前に始まり保存の後に届く。
        app.load_own_profile();
        press(&mut app, KeyCode::Char('s'));
        timeout(Duration::from_secs(5), async {
            while app.mode != Mode::StatusEditor {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Backspace);
        app.on_terminal_event(Event::Paste("B".into()));
        press(&mut app, KeyCode::Enter);
        settle(&mut app, &mut events).await;
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "B");
        press(&mut app, KeyCode::Esc);

        // 別の端末が C にした後、前面への復帰で読み直したら、保存の応答ではなく C から始める。
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "id":"u1","status_text":"C","status_emoji":"","presence_override":"auto"
            })))
            .mount(&server)
            .await;
        app.load_own_profile();
        timeout(Duration::from_secs(5), async {
            while app
                .own
                .profile
                .as_ref()
                .and_then(|p| p.status_text.as_deref())
                != Some("C")
            {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "C");
    }

    #[tokio::test]
    async fn status_editor_does_not_open_when_the_own_row_arrives_before_the_sync_ends() {
        let server = MockServer::start().await;
        let (mut app, _events) = super::super::tests::api_test_app(&server.uri());
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![Change::Upsert {
                    key: "u1".into(),
                    row: json!({"id":"u1","user_name":"alice","status_text":"古いかも"})
                        .as_object()
                        .unwrap()
                        .clone(),
                }],
                up_to_date: false,
            },
        ));
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.notice.as_ref().unwrap().0.contains("読み込み中"));
    }

    #[tokio::test]
    async fn consecutive_saves_keep_the_latest_until_the_shape_reaches_it() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        let row = |text: &str| json!({"id":"u1","user_name":"alice","status_text":text});
        feed_me(&mut app, row("A"));
        for text in ["B", "C"] {
            Mock::given(method("PATCH"))
                .and(path("/api/users/me/profile"))
                .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                    "id":"u1","status_text":text,"status_emoji":"","status_expires_at":null
                })))
                .up_to_n_times(1)
                .mount(&server)
                .await;
            press(&mut app, KeyCode::Char('s'));
            press(&mut app, KeyCode::Tab);
            app.status_editor.text = text.into();
            press(&mut app, KeyCode::Enter);
            settle(&mut app, &mut events).await;
            assert_eq!(app.mode, Mode::Normal);
        }
        let reopen = |app: &mut App| {
            press(app, KeyCode::Char('s'));
            let text = app.status_editor.text.clone();
            press(app, KeyCode::Esc);
            text
        };
        // 1回目の保存の B が先に届いても、後から保存した C から始める。
        feed_me(&mut app, row("B"));
        assert_eq!(reopen(&mut app), "C");
        feed_me(&mut app, row("C"));
        assert_eq!(reopen(&mut app), "C");
        // C の反映後は Shape に従う（別の端末での D）。
        feed_me(&mut app, row("D"));
        assert_eq!(reopen(&mut app), "D");
    }

    #[tokio::test]
    async fn closing_while_saving_waits_for_the_answer_before_the_next_save() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A","status_emoji":"📅"}),
        );
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({
                        "id":"u1","status_text":"B","status_emoji":"📅","status_expires_at":null
                    }))
                    .set_delay(Duration::from_millis(300)),
            )
            .mount(&server)
            .await;
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "B".into();
        press(&mut app, KeyCode::Enter);
        assert!(app.status_editor.busy);
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
        // 応答までは開き直さない（次の保存を送れない）。
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.notice.as_ref().unwrap().0.contains("待って"));
        settle(&mut app, &mut events).await;
        // 応答が届いたら、保存した値から開く。
        assert_eq!(app.mode, Mode::StatusEditor);
        assert_eq!(app.status_editor.text, "B");
        assert_eq!(patches(&server).await.len(), 1);
    }

    #[tokio::test]
    async fn a_profile_read_started_before_opening_from_the_shape_is_ignored() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        Mock::given(method("GET"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id":"u1","status_text":"A","status_emoji":""}))
                    .set_delay(Duration::from_millis(200)),
            )
            .mount(&server)
            .await;
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id":"u1","status_text":"B","status_emoji":""}))
                    .set_delay(Duration::from_millis(600)),
            )
            .mount(&server)
            .await;
        // 同期済みで自分の行がないので、プロフィールを読み始める。
        app.on_shape(ShapeEvent::Batch(
            ShapeId::Users,
            Batch {
                reset: false,
                changes: vec![],
                up_to_date: true,
            },
        ));
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::Normal);
        // 読み終わる前に自分の行が届き、そこから開いて B を保存し、保存中に閉じる。
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"A"}),
        );
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.mode, Mode::StatusEditor);
        app.status_editor.text = "B".into();
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Esc);
        timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap();
                let read = matches!(event, AppEvent::OwnProfileLoaded { .. });
                app.on_app_event(event);
                if read {
                    break;
                }
            }
        })
        .await
        .unwrap();
        // 古い読み取りで開き直したり、保存中の状態を消したりしない。
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.status_editor.busy);
        settle(&mut app, &mut events).await;
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "B");
    }

    #[tokio::test]
    async fn a_stalled_save_gives_up_and_keeps_the_input() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        feed_me(&mut app, json!({"id":"u1","user_name":"alice"}));
        Mock::given(method("PATCH"))
            .and(path("/api/users/me/profile"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"id":"u1","status_text":"会議中"}))
                    .set_delay(Duration::from_secs(5)),
            )
            .mount(&server)
            .await;
        app.status_editor.save_timeout = Some(Duration::from_millis(100));
        press(&mut app, KeyCode::Char('s'));
        app.status_editor.text = "会議中".into();
        press(&mut app, KeyCode::Enter);
        assert!(app.status_editor.busy);
        settle(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::StatusEditor);
        assert_eq!(app.status_editor.text, "会議中");
        assert!(
            app.status_editor
                .error
                .as_deref()
                .unwrap()
                .contains("応答がありません")
        );
    }

    #[tokio::test]
    async fn custom_emoji_codes_are_sent_as_text_and_expired_status_is_not_prefilled() {
        let server = MockServer::start().await;
        let (mut app, _events) = super::super::tests::api_test_app(&server.uri());
        feed_me(
            &mut app,
            json!({"id":"u1","user_name":"alice","status_text":"古い","status_emoji":"🌴",
                "status_expires_at":"2000-01-01 00:00:00+00"}),
        );
        press(&mut app, KeyCode::Char('s'));
        assert_eq!(app.status_editor.text, "");
        assert_eq!(app.status_editor.expiry(), Expiry::Never);
        app.status_editor.emoji = ":@bob:".into();
        assert_eq!(app.status_editor.issue(Timestamp::now()), None);
        // Web で選んだ Emoji Kitchen を残したまま、本文や期限を変えられる。
        app.status_editor.emoji = "kitchen:1f431_1f600".into();
        assert_eq!(app.status_editor.issue(Timestamp::now()), None);
        app.status_editor.emoji = "kitchen:".into();
        assert!(app.status_editor.issue(Timestamp::now()).is_some());
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
    }
}
