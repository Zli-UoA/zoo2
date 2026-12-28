//! キーワードの設定は今のアカウントだけに保持し、読み書きは一度に一件とする。

use super::{App, AppEvent, KeyCode, KeyEvent, KeyModifiers, Mode, step};
use crate::api::{KeywordChange, NotificationKeyword};

#[derive(Default)]
pub(in crate::ui) struct Editor {
    pub(in crate::ui) entries: Vec<NotificationKeyword>,
    pub(in crate::ui) index: usize,
    pub(in crate::ui) draft: Option<NotificationKeyword>,
    pub(in crate::ui) busy: bool,
    pub(in crate::ui) failed: bool,
    adding: bool,
    refresh_pending: bool,
    invalid_input: bool,
}

impl Editor {
    pub(super) fn append(&mut self, input: &str) {
        if let Some(draft) = &mut self.draft
            && !self.busy
            && !self.failed
        {
            // 長い貼り付けの先頭だけを別の語として登録しない。
            self.invalid_input =
                draft.word.len() + input.len() > 1024 || input.chars().any(char::is_control);
            if !self.invalid_input {
                draft.word.push_str(input);
            }
        }
    }

    pub(in crate::ui) fn issue(&self) -> Option<&'static str> {
        let word = self.draft.as_ref()?.word.trim();
        if self.entries.len() >= 10 {
            Some("登録できるキーワードは10件までです。")
        } else if self.invalid_input || word.chars().count() > 64 {
            Some("キーワードを1行、1〜64文字で入力してください。")
        } else if self.entries.iter().any(|entry| entry.word == word) {
            Some("このキーワードは登録済みです。")
        } else {
            None
        }
    }

    fn close(&mut self) {
        self.draft = None;
        self.entries.clear();
        self.refresh_pending = false;
        self.index = 0;
        self.invalid_input = false;
    }
}

impl App {
    pub(super) fn request_keywords(&mut self, change: Option<KeywordChange>) {
        if !self.terminal_active {
            return;
        }
        if self.keywords.busy {
            self.keywords.refresh_pending |= change.is_none();
            return;
        }
        self.keywords.busy = true;
        self.keywords.failed = false;
        self.keywords.adding = matches!(change, Some(KeywordChange::Add(_)));
        let api = self.api.clone();
        let tx = self.app_tx.clone();
        tokio::spawn(async move {
            let result = api.notification_keywords(change).await.ok();
            let _ = tx.send(AppEvent::KeywordResult(result));
        });
    }

    pub(super) fn finish_keywords(&mut self, result: Option<Vec<NotificationKeyword>>) {
        let editor = &mut self.keywords;
        editor.busy = false;
        if self.mode != Mode::Keywords {
            editor.close();
            return;
        }
        // 再表示や前面への復帰が重なったら、保存を繰り返さずに一度だけ読み直す。
        if std::mem::take(&mut editor.refresh_pending) && self.terminal_active {
            if editor.adding && result.is_some() {
                editor.draft = None;
            }
            self.request_keywords(None);
            return;
        }
        let Some(entries) = result else {
            editor.failed = true;
            return;
        };
        // 別端末での追加・削除によって選択が別の語に移らないようにする。
        let selected = if editor.adding {
            editor
                .draft
                .take()
                .map(|draft| draft.word.trim().to_string())
        } else {
            editor
                .entries
                .get(editor.index)
                .map(|value| value.word.clone())
        };
        editor.index = entries
            .iter()
            .position(|entry| Some(&entry.word) == selected.as_ref())
            .unwrap_or_else(|| editor.index.min(entries.len().saturating_sub(1)));
        editor.entries = entries;
    }

    pub(super) fn on_keyword_key(&mut self, key: KeyEvent) {
        let editor = &mut self.keywords;
        if key.code == KeyCode::Esc {
            if editor.draft.take().is_none() || editor.busy {
                editor.close();
                self.mode = Mode::Normal;
            }
            return;
        }
        if editor.busy || !self.terminal_active {
            return;
        }
        if editor.failed {
            if key.code == KeyCode::Char('r') {
                self.request_keywords(None);
            }
            return;
        }
        let valid = editor.issue().is_none();
        if let Some(draft) = &mut editor.draft {
            match key.code {
                KeyCode::Tab => draft.in_app_only = !draft.in_app_only,
                KeyCode::Backspace => {
                    editor.invalid_input = false;
                    draft.word.pop();
                }
                KeyCode::Char(c)
                    if !key
                        .modifiers
                        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
                {
                    editor.append(c.encode_utf8(&mut [0; 4]));
                }
                KeyCode::Enter if valid && !draft.word.trim().is_empty() => {
                    let entry = NotificationKeyword {
                        word: draft.word.trim().into(),
                        in_app_only: draft.in_app_only,
                    };
                    self.request_keywords(Some(KeywordChange::Add(entry)));
                }
                _ => {}
            }
            return;
        }
        let selected = editor.entries.get(editor.index).cloned();
        match key.code {
            KeyCode::Char('a') => {
                editor.invalid_input = false;
                editor.draft = Some(NotificationKeyword {
                    word: String::new(),
                    in_app_only: false,
                });
            }
            KeyCode::Char('j' | 'k') | KeyCode::Up | KeyCode::Down => {
                let delta = if matches!(key.code, KeyCode::Char('j') | KeyCode::Down) {
                    1
                } else {
                    -1
                };
                editor.index = step(Some(editor.index), delta, editor.entries.len()).unwrap_or(0);
            }
            KeyCode::Char('r') => self.request_keywords(None),
            KeyCode::Char(' ') | KeyCode::Enter => {
                if let Some(mut entry) = selected {
                    entry.in_app_only = !entry.in_app_only;
                    self.request_keywords(Some(KeywordChange::SetDelivery(entry)));
                }
            }
            KeyCode::Delete | KeyCode::Char('d') => {
                if let Some(entry) = selected {
                    self.request_keywords(Some(KeywordChange::Remove(entry.word)));
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::Event;
    use tokio::{
        sync::mpsc::UnboundedReceiver,
        time::{Duration, timeout},
    };
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{body_bytes, header, method, path},
    };

    fn press(app: &mut App, code: KeyCode) {
        app.on_terminal_event(Event::Key(KeyEvent::new(code, KeyModifiers::NONE)));
    }

    async fn complete(app: &mut App, events: &mut UnboundedReceiver<AppEvent>) {
        timeout(Duration::from_secs(5), async {
            while app.keywords.busy {
                app.on_app_event(events.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
    }

    async fn expect_rpc(server: &MockServer, body: &[u8], response: &[u8]) {
        let method_name = if body.is_empty() {
            "GetNotificationKeywords"
        } else {
            "UpdateNotificationKeyword"
        };
        Mock::given(method("POST"))
            .and(path(format!(
                "/api/rpc/zoo.keywords.v1.KeywordService/{method_name}"
            )))
            .and(header("content-type", "application/proto"))
            .and(header("x-dev-user", "u1"))
            .and(body_bytes(body.to_vec()))
            .respond_with(
                ResponseTemplate::new(200).set_body_raw(response.to_vec(), "application/proto"),
            )
            .expect(1)
            .mount(server)
            .await;
    }

    #[tokio::test]
    async fn keywords_use_exactly_one_account_rpc_per_edit_and_refresh_on_focus() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        let quiet = b"\x0a\x07\x0a\x03Zoo\x10\x01";
        let device = b"\x0a\x05\x0a\x03Zoo";
        expect_rpc(&server, b"", b"").await;
        expect_rpc(&server, quiet, quiet).await;
        expect_rpc(&server, b"\x1a\x05\x0a\x03Zoo", device).await;
        expect_rpc(&server, b"\x12\x03Zoo", b"").await;
        press(&mut app, KeyCode::Char('K'));
        press(&mut app, KeyCode::Char('r'));
        complete(&mut app, &mut events).await;
        assert!(!app.keywords.failed);
        press(&mut app, KeyCode::Char('a'));
        app.on_terminal_event(Event::Paste(" Zoo ".into()));
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Enter);
        complete(&mut app, &mut events).await;
        assert_eq!(app.keywords.entries[0].word, "Zoo");
        assert!(app.keywords.entries[0].in_app_only);
        press(&mut app, KeyCode::Char('a'));
        app.on_terminal_event(Event::Paste("Zoo".into()));
        press(&mut app, KeyCode::Enter);
        assert!(app.keywords.issue().is_some() && !app.keywords.busy);
        press(&mut app, KeyCode::Esc);
        press(&mut app, KeyCode::Char(' '));
        complete(&mut app, &mut events).await;
        assert!(!app.keywords.entries[0].in_app_only);
        press(&mut app, KeyCode::Char('d'));
        complete(&mut app, &mut events).await;
        assert!(app.keywords.entries.is_empty());
        server.verify().await;
        server.reset().await;
        expect_rpc(&server, b"", quiet).await;
        app.on_terminal_event(Event::FocusLost);
        app.on_terminal_event(Event::FocusGained);
        complete(&mut app, &mut events).await;
        assert!(app.keywords.entries[0].in_app_only);
        press(&mut app, KeyCode::Esc);
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.keywords.entries.is_empty());
        assert!(app.composer.lines().join("").is_empty());
    }

    #[tokio::test]
    async fn keywords_coalesce_foreground_requests_during_a_save() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        let quiet = b"\x0a\x07\x0a\x03Zoo\x10\x01";
        expect_rpc(&server, b"", b"").await;
        press(&mut app, KeyCode::Char('K'));
        complete(&mut app, &mut events).await;
        server.verify().await;
        server.reset().await;
        expect_rpc(&server, quiet, quiet).await;
        expect_rpc(&server, b"", b"\x0a\x05\x0a\x03Web").await;
        press(&mut app, KeyCode::Char('a'));
        app.on_terminal_event(Event::Paste("Zoo".into()));
        press(&mut app, KeyCode::Tab);
        press(&mut app, KeyCode::Enter);
        for _ in 0..2 {
            app.on_terminal_event(Event::FocusLost);
            app.on_terminal_event(Event::FocusGained);
        }
        complete(&mut app, &mut events).await;
        assert_eq!(app.keywords.entries[0].word, "Web");
        assert!(app.keywords.draft.is_none());
    }

    #[tokio::test]
    async fn keywords_never_display_a_late_response_after_the_dialog_closes() {
        let server = MockServer::start().await;
        let (mut app, mut events) = super::super::tests::api_test_app(&server.uri());
        expect_rpc(&server, b"", b"\x0a\x05\x0a\x03Zoo").await;
        press(&mut app, KeyCode::Char('K'));
        press(&mut app, KeyCode::Esc);
        complete(&mut app, &mut events).await;
        assert_eq!(app.mode, Mode::Normal);
        assert!(app.keywords.entries.is_empty());
    }
}
