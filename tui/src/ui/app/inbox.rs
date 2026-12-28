//! 未読の通知だけを購読する既存の Shape から、メッセージへの入口を作る。

use super::{App, KeyCode, KeyEvent, LinkTarget, Mode, ShapeId, step};

impl App {
    pub(in crate::ui) fn inbox_ready(&self) -> bool {
        [
            ShapeId::Notifications,
            ShapeId::Channels,
            ShapeId::ChannelUsers,
            ShapeId::Users,
        ]
        .iter()
        .all(|id| self.store.is_synced(id))
    }

    /// 一般ユーザーは退出した公開チャンネルの通知も開いて既読にできる。
    pub(super) fn can_read_channel_notice(&self, id: &str) -> bool {
        let Some(channel) = self.store.channel(id) else {
            return false;
        };
        if channel.deleted_at.is_some() {
            return false;
        }
        if channel.is_private || channel.is_dm {
            return self.store.is_member(id, &self.me.id);
        }
        self.store
            .user(&self.me.id)
            .is_some_and(|user| !user.is_guest)
            || self.store.is_member(id, &self.me.id)
    }

    /// 描画のたびに通知を並べ直さない。新着が先頭に入っても選択中の通知を保つ。
    pub(super) fn refresh_inbox(&mut self) {
        if !self.inbox_ready() {
            self.unread_messages.clear();
            return;
        }
        let ids: Vec<_> = self
            .store
            .notifications()
            .into_iter()
            .filter(|row| row.user_id == self.me.id && !row.is_read && row.message_id.is_some())
            .filter(|row| self.can_read_channel_notice(&row.channel_id))
            .map(|row| row.id.clone())
            .collect();
        if let Mode::Inbox { index } = &mut self.mode {
            *index = self
                .unread_messages
                .get(*index)
                .and_then(|id| ids.iter().position(|current| current == id))
                .unwrap_or_else(|| (*index).min(ids.len().saturating_sub(1)));
        }
        self.unread_messages = ids;
    }

    pub(super) fn on_inbox_key(&mut self, key: KeyEvent, index: usize) {
        let delta = match key.code {
            KeyCode::Char('q') | KeyCode::Esc => {
                self.mode = Mode::Normal;
                return;
            }
            KeyCode::Enter => {
                let Some(row) = self
                    .unread_messages
                    .get(index)
                    .and_then(|id| self.store.notification(id))
                else {
                    return;
                };
                let target = LinkTarget {
                    channel_id: row.channel_id.clone(),
                    message_id: row.message_id.clone(),
                    thread_id: None,
                };
                self.mode = Mode::Normal;
                // 返信先の解決、下書きの保護、メッセージ表示後の既読判定は通常のリンクと共通。
                self.follow_link(target);
                return;
            }
            KeyCode::Char('j') | KeyCode::Down => 1,
            KeyCode::Char('k') | KeyCode::Up => -1,
            KeyCode::Char('g') | KeyCode::Home => isize::MIN,
            KeyCode::Char('G') | KeyCode::End => isize::MAX,
            _ => return,
        };
        if let Some(index) = step(Some(index), delta, self.unread_messages.len()) {
            self.mode = Mode::Inbox { index };
        }
    }
}
