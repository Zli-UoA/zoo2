//! 自分のステータスの編集と、ユーザーの詳細（docs/user-status.md）。
//!
//! 保存は `PATCH /api/users/me/profile` の 1 回だけで、文・絵文字・期限を必ず一緒に送る。
//! 表示は users Shape の行から作り、保存後の反映も Shape で受け取る。

use jiff::{Timestamp, ToSpan, Zoned, civil::DateTime, tz::TimeZone};
use zoo2_client_core::mfm::resolve_emoji;

use super::{App, AppEvent, Focus, KeyCode, KeyEvent, KeyModifiers, Mode};
use crate::ui::app::SidebarItem;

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

#[derive(Debug, Default)]
pub(in crate::ui) struct Editor {
    pub(in crate::ui) emoji: String,
    pub(in crate::ui) text: String,
    pub(in crate::ui) field: Field,
    pub(in crate::ui) choices: Vec<Expiry>,
    pub(in crate::ui) choice: usize,
    pub(in crate::ui) busy: bool,
    /// 保存の失敗。入力は残す。
    pub(in crate::ui) error: Option<String>,
    /// 保存の番号。閉じたあとや、やり直したあとの古い応答を捨てる。
    seq: u64,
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
    fn open(&mut self, emoji: &str, text: &str, expires_at: Option<DateTime>) {
        let seq = self.seq;
        *self = Editor {
            emoji: clean(emoji),
            text: clean(text),
            seq,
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
    /// 自分のステータスの編集を開く（Shape にある今の値から始める）。
    pub(super) fn open_status_editor(&mut self) {
        let status = self
            .store
            .user(&self.me.id)
            .filter(|user| user.status_at(now_utc()).is_some())
            .map(|user| {
                (
                    user.status_emoji.clone(),
                    user.status_text.clone(),
                    user.status_expires_at,
                )
            });
        let (emoji, text, expires_at) = status.unwrap_or_default();
        self.status_editor.open(&emoji, &text, expires_at);
        self.mode = Mode::StatusEditor;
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
            // 保存中に閉じたら、応答は捨てる（失敗だけは通知に出す）。
            editor.seq += 1;
            editor.busy = false;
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
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            let result = api
                .update_status(&text, &emoji, expires_at)
                .await
                .map(|_| clear)
                .map_err(|err| err.to_string());
            let _ = tx.send(AppEvent::StatusSaved { seq, result });
        });
    }

    pub(super) fn finish_status(&mut self, seq: u64, result: Result<bool, String>) {
        let editor = &mut self.status_editor;
        let current = seq == editor.seq && self.mode == Mode::StatusEditor;
        if !current {
            if let Err(err) = result {
                self.notify(format!("ステータスを保存できませんでした: {err}"));
            }
            return;
        }
        editor.busy = false;
        match result {
            Ok(cleared) => {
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
