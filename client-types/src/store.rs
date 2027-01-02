//! シェイプから届いた行を保持し、画面に出す形 (チャンネル一覧、タイムライン、スレッド、
//! リアクションの集計) を作る。frontend の `lib/electric/messageFeed.ts` や `threads.ts` と
//! 同じく、結合と絞り込みはクライアントで行う。

pub use crate::accounts::AccountProfiles;
use std::collections::{HashMap, HashSet};

use crate::{
    api::NotificationLevel,
    rows::{
        Attachment, CallInvite, Channel, ChannelNotificationSettingRow, ChannelUser, FromRow,
        Message, Notification, Reaction, User, UserPinnedChannel,
    },
    shape::{Batch, Change, ShapeId},
};

#[derive(Debug, Default)]
pub struct Store {
    /// AuthZ directory; never filled from the application's users Shape.
    pub account_profiles: crate::accounts::AccountProfiles,
    channels: HashMap<String, Channel>,
    users: HashMap<String, User>,
    /// 行はシェイプのキーで持つので、id から引くための索引を別に持つ。
    channel_keys: HashMap<String, String>,
    user_keys: HashMap<String, String>,
    /// 文末の句点と区別するため、末尾がピリオドの名前だけを索引にする。
    dotted_user_names: HashSet<String>,
    channel_users: HashMap<String, ChannelUser>,
    /// チャンネルごとに参加者の user_id から Shape のキーを引く。DM 名もその参加者だけで組み立てる。
    channel_user_keys: HashMap<String, HashMap<String, String>>,
    /// 自分の通知設定だけを配る Shape。他人の設定は届かない。
    notification_settings: HashMap<String, ChannelNotificationSettingRow>,
    /// (channel_id, user_id) から Shape のキーへの索引。
    notification_setting_keys: HashMap<(String, String), String>,
    messages: HashMap<String, HashMap<String, Message>>,
    /// チャンネルごとの、メッセージの ID からシェイプのキーを引く索引。
    message_keys: HashMap<String, HashMap<String, String>>,
    reactions: HashMap<String, HashMap<String, Reaction>>,
    attachments: HashMap<String, HashMap<String, Attachment>>,
    notifications: HashMap<String, Notification>,
    notification_keys: HashMap<String, String>,
    unread_by_message: HashMap<String, HashMap<String, HashSet<String>>>,
    call_invites: HashMap<String, CallInvite>,
    user_pinned_channels: HashMap<String, UserPinnedChannel>,
    synced: HashSet<ShapeId>,
    /// 型に変換できなかった行の数。スキーマのずれに気づけるよう画面に出す。
    pub invalid_rows: usize,
}

/// 同じ絵文字のリアクションをまとめたもの。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReactionGroup {
    pub emoji: String,
    pub count: usize,
    pub mine: bool,
}

impl Store {
    pub fn apply(&mut self, id: &ShapeId, batch: Batch) {
        if batch.reset
            && let ShapeId::Messages(channel) = id
        {
            self.reactions.remove(channel);
            self.attachments.remove(channel);
        }
        let mut invalid = 0;
        match id {
            ShapeId::Channels => {
                apply_rows(&mut self.channels, batch.reset, batch.changes, &mut invalid)
            }
            ShapeId::Users => apply_rows(&mut self.users, batch.reset, batch.changes, &mut invalid),
            ShapeId::ChannelUsers => apply_rows(
                &mut self.channel_users,
                batch.reset,
                batch.changes,
                &mut invalid,
            ),
            ShapeId::ChannelNotificationSettings => apply_rows(
                &mut self.notification_settings,
                batch.reset,
                batch.changes,
                &mut invalid,
            ),
            ShapeId::Messages(channel_id) => {
                let keys = self.message_keys.entry(channel_id.clone()).or_default();
                if batch.reset {
                    keys.clear();
                }
                // 消した行の索引は残っても、行がないので引けない。
                for change in &batch.changes {
                    if let Change::Upsert { key, row } = change
                        && let Some(id) = row.get("id").and_then(|id| id.as_str())
                    {
                        keys.insert(id.to_owned(), key.clone());
                    }
                }
                apply_rows(
                    self.messages.entry(channel_id.clone()).or_default(),
                    batch.reset,
                    batch.changes,
                    &mut invalid,
                )
            }
            ShapeId::Reactions(channel_id) => apply_rows(
                self.reactions.entry(channel_id.clone()).or_default(),
                batch.reset,
                batch.changes,
                &mut invalid,
            ),
            ShapeId::Attachments(channel_id) => apply_rows(
                self.attachments.entry(channel_id.clone()).or_default(),
                batch.reset,
                batch.changes,
                &mut invalid,
            ),
            ShapeId::Notifications => {
                if batch.reset {
                    self.notifications.clear();
                    self.notification_keys.clear();
                    self.unread_by_message.clear();
                }
                for change in batch.changes {
                    let (key, next) = match change {
                        Change::Upsert { key, row } => match Notification::from_row(&row) {
                            Ok(row) => (key, Some(row)),
                            Err(_) => {
                                invalid += 1;
                                continue;
                            }
                        },
                        Change::Delete { key } => (key, None),
                    };
                    if let Some(old) = self.notifications.remove(&key) {
                        self.notification_keys.remove(&old.id);
                        if let Some(message) = old.message_id
                            && let Some(messages) = self.unread_by_message.get_mut(&old.channel_id)
                            && let Some(ids) = messages.get_mut(&message)
                        {
                            ids.remove(&old.id);
                            if ids.is_empty() {
                                messages.remove(&message);
                            }
                            if messages.is_empty() {
                                self.unread_by_message.remove(&old.channel_id);
                            }
                        }
                    }
                    if let Some(row) = next {
                        if !row.is_read
                            && let Some(message) = &row.message_id
                        {
                            self.unread_by_message
                                .entry(row.channel_id.clone())
                                .or_default()
                                .entry(message.clone())
                                .or_default()
                                .insert(row.id.clone());
                        }
                        self.notification_keys.insert(row.id.clone(), key.clone());
                        self.notifications.insert(key, row);
                    }
                }
            }
            ShapeId::CallInvites => apply_rows(
                &mut self.call_invites,
                batch.reset,
                batch.changes,
                &mut invalid,
            ),
            ShapeId::UserPinnedChannels => apply_rows(
                &mut self.user_pinned_channels,
                batch.reset,
                batch.changes,
                &mut invalid,
            ),
        }
        self.invalid_rows += invalid;
        match id {
            ShapeId::Channels => self.channel_keys = index(&self.channels, |c| &c.id),
            ShapeId::Users => {
                self.user_keys = index(&self.users, |u| &u.id);
                self.dotted_user_names = self
                    .users
                    .values()
                    .filter(|u| u.user_name.ends_with('.'))
                    .map(|u| u.user_name.clone())
                    .collect();
            }
            ShapeId::ChannelUsers => {
                self.channel_user_keys.clear();
                for (key, row) in &self.channel_users {
                    self.channel_user_keys
                        .entry(row.channel_id.clone())
                        .or_default()
                        .insert(row.user_id.clone(), key.clone());
                }
            }
            ShapeId::ChannelNotificationSettings => {
                self.notification_setting_keys = self
                    .notification_settings
                    .iter()
                    .map(|(key, row)| ((row.channel_id.clone(), row.user_id.clone()), key.clone()))
                    .collect();
            }
            _ => {}
        }
        if batch.reset {
            self.synced.remove(id);
        }
        if batch.up_to_date {
            self.synced.insert(id.clone());
        }
    }

    /// 指定したシェイプのキー以外のチャンネル行を削る（再同期スナップショットの照合用）。
    /// 1 件以上削ったら `true` を返す。
    pub fn retain_channel_keys(&mut self, keep: &HashSet<String>) -> bool {
        let before = self.channels.len();
        self.channels.retain(|key, _| keep.contains(key));
        if self.channels.len() == before {
            return false;
        }
        self.channel_keys = index(&self.channels, |c| &c.id);
        true
    }

    /// 初回同期が終わったか。終わるまでは「読み込み中」と表示する。
    pub fn is_synced(&self, id: &ShapeId) -> bool {
        self.synced.contains(id)
    }

    /// 購読をやめたチャンネルの行を捨てる。チャンネルを切り替えるときに使う。
    pub fn forget(&mut self, id: &ShapeId) {
        match id {
            ShapeId::Messages(channel_id) => {
                self.messages.remove(channel_id);
                self.message_keys.remove(channel_id);
            }
            ShapeId::Reactions(channel_id) => {
                self.reactions.remove(channel_id);
            }
            ShapeId::Attachments(channel_id) => {
                self.attachments.remove(channel_id);
            }
            // チャンネル一覧などは購読をやめないので、捨てない。
            _ => return,
        }
        self.synced.remove(id);
    }

    /// 呼び出し中の通話の招待（自分が呼んだものと、呼ばれたもの）。id の順。
    pub fn call_invites(&self) -> Vec<&CallInvite> {
        let mut invites: Vec<&CallInvite> = self.call_invites.values().collect();
        invites.sort_by(|a, b| a.id.cmp(&b.id));
        invites
    }

    /// ピン留めしたチャンネルを、位置順に返す。並びはユーザーごとに独立している。
    pub fn pinned_channels(&self) -> Vec<&UserPinnedChannel> {
        let mut pins: Vec<&UserPinnedChannel> = self.user_pinned_channels.values().collect();
        pins.sort_by(|a, b| {
            (a.position, a.channel_id.as_str()).cmp(&(b.position, b.channel_id.as_str()))
        });
        pins
    }

    /// チャンネルがピン留めされているか。
    pub fn is_pinned(&self, channel_id: &str) -> bool {
        self.user_pinned_channels
            .values()
            .any(|pin| pin.channel_id == channel_id)
    }

    pub fn notification_by_key(&self, key: &str) -> Option<&Notification> {
        self.notifications.get(key)
    }

    pub fn unread_for_message(
        &self,
        channel: &str,
        message: &str,
    ) -> impl Iterator<Item = &Notification> {
        self.unread_by_message
            .get(channel)
            .and_then(|messages| messages.get(message))
            .into_iter()
            .flatten()
            .filter_map(|id| self.notification(id))
    }

    /// 通知を新しい順に返す。
    pub fn notifications(&self) -> Vec<&Notification> {
        let mut notifications: Vec<&Notification> = self.notifications.values().collect();
        notifications.sort_by(|a, b| (b.created_at, &b.id).cmp(&(a.created_at, &a.id)));
        notifications
    }

    /// 通知を id で引く。通知の行のキーは id と同じではないため、索引を通す。
    pub fn notification(&self, notification_id: &str) -> Option<&Notification> {
        self.notifications
            .get(self.notification_keys.get(notification_id)?)
    }

    /// 削除されていないチャンネルを、通常のチャンネル (名前順)、DM の順に並べる。
    pub fn channels(&self) -> Vec<&Channel> {
        let mut channels: Vec<&Channel> = self
            .channels
            .values()
            .filter(|channel| channel.deleted_at.is_none())
            .collect();
        channels.sort_by(|a, b| {
            (a.is_dm, &a.channel_name, &a.id).cmp(&(b.is_dm, &b.channel_name, &b.id))
        });
        channels
    }

    pub fn channel(&self, channel_id: &str) -> Option<&Channel> {
        self.channels.get(self.channel_keys.get(channel_id)?)
    }

    /// 同期したユーザー（順は決まっていない）。
    pub fn users(&self) -> impl Iterator<Item = &User> {
        self.users.values()
    }

    /// 本文の宛先は AuthZ の表示名と分け、送信時と同じ users Shape で照合する。
    pub fn dotted_user_names(&self) -> Option<&HashSet<String>> {
        (!self.users.is_empty()).then_some(&self.dotted_user_names)
    }

    pub fn user(&self, user_id: &str) -> Option<&User> {
        self.users.get(self.user_keys.get(user_id)?)
    }

    /// 表示名。`display_name`、`user_name`、id の順に使う (frontend の `messageFormat.ts` と同じ)。
    pub fn display_name(&self, user_id: &str) -> String {
        match self.user(user_id) {
            Some(user) if !user.display_name.is_empty() => {
                crate::text::sanitize_display(&user.display_name).into_owned()
            }
            Some(user) => crate::text::sanitize_display(&user.user_name).into_owned(),
            None => crate::text::sanitize_display(user_id).into_owned(),
        }
    }

    pub fn is_member(&self, channel_id: &str, user_id: &str) -> bool {
        self.channel_user(channel_id, user_id).is_some()
    }

    /// あるユーザーのチャンネル参加行。
    pub fn channel_user(&self, channel_id: &str, user_id: &str) -> Option<&ChannelUser> {
        self.channel_users
            .get(self.channel_user_keys.get(channel_id)?.get(user_id)?)
    }

    fn member_ids(&self, channel_id: &str) -> impl Iterator<Item = &String> {
        self.channel_user_keys
            .get(channel_id)
            .into_iter()
            .flat_map(HashMap::keys)
    }

    /// 通知設定の行。メンバー一覧には設定列を配らないので、ここだけから設定を読む。
    pub fn notification_setting(
        &self,
        channel_id: &str,
        user_id: &str,
    ) -> Option<&ChannelNotificationSettingRow> {
        self.notification_settings.get(
            self.notification_setting_keys
                .get(&(channel_id.into(), user_id.into()))?,
        )
    }

    /// 通知レベル。設定行がまだ届いていない・古いスキーマなら `mentions`。
    pub fn notification_level(&self, channel_id: &str, user_id: &str) -> NotificationLevel {
        self.notification_setting(channel_id, user_id)
            .and_then(|row| NotificationLevel::parse(&row.notification_level))
            .unwrap_or_default()
    }

    /// チャンネルに参加しているユーザー一覧。
    pub fn channel_members(&self, channel_id: &str) -> Vec<&User> {
        self.member_ids(channel_id)
            .filter_map(|id| self.user(id))
            .collect()
    }

    /// チャンネル内の全添付ファイルを返す。
    pub fn channel_attachments(&self, channel_id: &str) -> Vec<&Attachment> {
        let mut result: Vec<&Attachment> = self
            .attachments
            .get(channel_id)
            .into_iter()
            .flat_map(|map| map.values())
            .filter(|attachment| {
                !attachment.message_id.as_ref().is_some_and(|id| {
                    self.message(channel_id, id)
                        .is_some_and(|message| message.display_attachments.is_some())
                })
            })
            .collect();
        if let Some(messages) = self.messages.get(channel_id) {
            for message in messages.values() {
                if message.deleted_at.is_none() {
                    result.extend(message.display_attachments.iter().flatten());
                }
            }
        }
        result
    }

    /// メッセージに紐づく添付ファイル一覧。
    pub fn attachments_for_message(&self, channel_id: &str, message_id: &str) -> Vec<&Attachment> {
        let mut result: Vec<_> = self
            .channel_attachments(channel_id)
            .into_iter()
            .filter(|att| att.message_id.as_deref() == Some(message_id))
            .collect();
        result.sort_by_key(|att| att.created_at);
        result
    }

    /// 同梱メタデータを優先し、旧データだけをShapeから補完する。
    pub fn attachments_by_message(&self, channel_id: &str) -> HashMap<String, Vec<Attachment>> {
        let mut by_message: HashMap<String, Vec<Attachment>> = HashMap::new();
        for att in self.channel_attachments(channel_id) {
            if let Some(msg_id) = &att.message_id {
                by_message
                    .entry(msg_id.clone())
                    .or_default()
                    .push(att.clone());
            }
        }
        for list in by_message.values_mut() {
            list.sort_by_key(|att| att.created_at);
        }
        by_message
    }

    pub fn attachment(&self, channel_id: &str, attachment_id: &str) -> Option<&Attachment> {
        self.channel_attachments(channel_id)
            .into_iter()
            .find(|att| att.id == attachment_id)
    }

    /// 1 対 1 の DM の相手。自分自身との DM、グループ DM、DM 以外は None。
    pub fn dm_peer<'a>(&'a self, channel: &Channel, me: &str) -> Option<&'a str> {
        if !channel.is_dm || is_self_dm_name(&channel.channel_name, me) {
            return None;
        }
        let mut others = self.member_ids(&channel.id).filter(|id| *id != me);
        let peer = others.next()?;
        others.next().is_none().then_some(peer.as_str())
    }

    /// `now`（UTC）の時点で見せるユーザーのステータス（期限切れは None）。
    pub fn user_status(
        &self,
        user_id: &str,
        now: jiff::civil::DateTime,
    ) -> Option<crate::rows::UserStatus> {
        self.user(user_id)?.status_at(now)
    }

    /// 一覧に出す名前。DM は `dm:<id>:<id>` という内部名なので、自分以外の参加者の名前にする。
    pub fn channel_label(&self, channel: &Channel, me: &str) -> String {
        if !channel.is_dm {
            return format!("#{}", crate::text::sanitize_display(&channel.channel_name));
        }
        // 自分自身との DM（`dm:<自分>:<自分>`）は、自分の名前に「（自分）」を付ける。
        if is_self_dm_name(&channel.channel_name, me) {
            return format!("@{}（自分）", self.display_name(me));
        }
        let mut names: Vec<String> = self
            .member_ids(&channel.id)
            .filter(|id| *id != me)
            .map(|id| self.display_name(id))
            .collect();
        names.sort();
        if names.is_empty() {
            "@(自分)".to_string()
        } else {
            format!("@{}", names.join(", "))
        }
    }

    pub fn visible_messages(&self, channel_id: &str) -> impl Iterator<Item = &Message> {
        self.messages
            .get(channel_id)
            .into_iter()
            .flat_map(|rows| rows.values())
            .filter(|message| message.deleted_at.is_none())
    }

    /// チャンネル内の全メッセージ (ルートおよび全スレッド返信を含む) を古い順に返す。
    pub fn channel_messages(&self, channel_id: &str) -> Vec<&Message> {
        let mut messages: Vec<&Message> = self.visible_messages(channel_id).collect();
        sort_messages(&mut messages);
        messages
    }

    /// チャンネルのタイムライン (スレッド返信を除く) を古い順に返す。
    pub fn root_messages(&self, channel_id: &str) -> Vec<&Message> {
        let mut messages: Vec<&Message> = self
            .visible_messages(channel_id)
            .filter(|message| message.parent_id.is_none())
            .collect();
        sort_messages(&mut messages);
        messages
    }

    /// スレッドの返信を古い順に返す。
    pub fn replies(&self, channel_id: &str, root_id: &str) -> Vec<&Message> {
        let mut messages: Vec<&Message> = self
            .visible_messages(channel_id)
            .filter(|message| message.parent_id.as_deref() == Some(root_id))
            .collect();
        sort_messages(&mut messages);
        messages
    }

    /// ルートメッセージごとの返信数。
    pub fn reply_counts(&self, channel_id: &str) -> HashMap<String, usize> {
        let mut counts = HashMap::new();
        for message in self.visible_messages(channel_id) {
            if let Some(parent_id) = &message.parent_id {
                *counts.entry(parent_id.clone()).or_insert(0) += 1;
            }
        }
        counts
    }

    pub fn message(&self, channel_id: &str, message_id: &str) -> Option<&Message> {
        let key = self.message_keys.get(channel_id)?.get(message_id)?;
        self.messages
            .get(channel_id)?
            .get(key)
            .filter(|message| message.id == message_id && message.deleted_at.is_none())
    }

    /// 既読位置に使う、最新のルートメッセージ。
    pub fn latest_root(&self, channel_id: &str) -> Option<&Message> {
        self.root_messages(channel_id).into_iter().last()
    }

    /// メッセージのリアクションを絵文字ごとにまとめ、最初に付いた順に並べる。
    pub fn reaction_groups(
        &self,
        channel_id: &str,
        message_id: &str,
        me: &str,
    ) -> Vec<ReactionGroup> {
        let reactions = self.message_reactions(channel_id, message_id);
        group_reactions(reactions, me)
    }

    /// チャンネル内の全メッセージのリアクションを、メッセージ ID ごとに1回でまとめる。
    /// 描画のたびにメッセージごとに全リアクションを走査しないためのもの。
    pub fn reaction_groups_by_message(
        &self,
        channel_id: &str,
        me: &str,
    ) -> HashMap<String, Vec<ReactionGroup>> {
        let mut by_message: HashMap<&str, Vec<&Reaction>> = HashMap::new();
        for row in self
            .reactions
            .get(channel_id)
            .into_iter()
            .flat_map(|rows| rows.values())
        {
            by_message.entry(&row.message_id).or_default().push(row);
        }
        for message in self.visible_messages(channel_id) {
            if let Some(rows) = &message.display_reactions {
                by_message.insert(&message.id, rows.iter().collect());
            }
        }
        by_message
            .into_iter()
            .filter(|(_, rows)| !rows.is_empty())
            .map(|(id, rows)| (id.to_string(), group_reactions(rows, me)))
            .collect()
    }

    fn message_reactions(&self, channel_id: &str, message_id: &str) -> Vec<&Reaction> {
        if let Some(rows) = self
            .message(channel_id, message_id)
            .and_then(|message| message.display_reactions.as_ref())
        {
            return rows.iter().collect();
        }
        self.reactions
            .get(channel_id)
            .into_iter()
            .flat_map(|rows| rows.values())
            .filter(|reaction| reaction.message_id == message_id)
            .collect()
    }
}

/// 絵文字ごとにまとめ、最初に付いた順に並べる。
fn group_reactions<'a>(
    reactions: impl IntoIterator<Item = &'a Reaction>,
    me: &str,
) -> Vec<ReactionGroup> {
    let mut reactions: Vec<&Reaction> = reactions.into_iter().collect();
    reactions.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));

    let mut groups: Vec<ReactionGroup> = Vec::new();
    for reaction in reactions {
        let group = match groups
            .iter_mut()
            .find(|group| group.emoji == reaction.emoji)
        {
            Some(group) => group,
            None => {
                groups.push(ReactionGroup {
                    emoji: reaction.emoji.clone(),
                    count: 0,
                    mine: false,
                });
                groups.last_mut().expect("直前に追加した")
            }
        };
        group.count += 1;
        group.mine |= reaction.user_id == me;
    }
    groups
}

/// 行の id からシェイプのキーへの索引。
fn index<T>(rows: &HashMap<String, T>, id: impl Fn(&T) -> &String) -> HashMap<String, String> {
    rows.iter()
        .map(|(key, row)| (id(row).clone(), key.clone()))
        .collect()
}

fn apply_rows<T: FromRow>(
    rows: &mut HashMap<String, T>,
    reset: bool,
    changes: Vec<Change>,
    invalid: &mut usize,
) {
    if reset {
        rows.clear();
    }
    for change in changes {
        match change {
            Change::Upsert { key, row } => match T::from_row(&row) {
                Ok(value) => {
                    rows.insert(key, value);
                }
                Err(_) => *invalid += 1,
            },
            Change::Delete { key } => {
                rows.remove(&key);
            }
        }
    }
}

fn sort_messages(messages: &mut [&Message]) {
    messages.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
}

/// 自分自身との DM（平文は `dm:<id>:<id>`、暗号化は `edm:<id>:<id>`）の名前か。
pub fn is_self_dm_name(channel_name: &str, me: &str) -> bool {
    channel_name == format!("dm:{me}:{me}") || channel_name == format!("edm:{me}:{me}")
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::shape::Row;

    fn upsert(key: &str, value: Value) -> Change {
        Change::Upsert {
            key: key.into(),
            row: value.as_object().unwrap().clone() as Row,
        }
    }

    fn batch(changes: Vec<Change>) -> Batch {
        Batch {
            reset: false,
            changes,
            up_to_date: true,
        }
    }

    fn message(id: &str, at: &str, parent: Option<&str>, deleted: bool) -> Change {
        upsert(
            id,
            json!({
                "id": id, "user_id": "u1", "channel_id": "c1", "content": id,
                "created_at": at, "parent_id": parent,
                "deleted_at": if deleted { Some("2026-11-01 00:00:00") } else { None },
            }),
        )
    }

    fn store_with_messages() -> Store {
        let mut store = Store::default();
        store.apply(
            &ShapeId::Messages("c1".into()),
            batch(vec![
                message("m2", "2026-11-01 00:00:02", None, false),
                message("m1", "2026-11-01 00:00:01", None, false),
                message("r1", "2026-11-01 00:00:03", Some("m1"), false),
                message("r2", "2026-11-01 00:00:04", Some("m1"), true),
                message("m3", "2026-11-01 00:00:05", None, true),
            ]),
        );
        store
    }

    #[test]
    fn joined_attachments_override_legacy_rows_and_empty_lists_remove_stale_files() {
        let mut store = Store::default();
        let attachment = json!({"id":"a", "message_id":"m", "uploader_id":"u", "channel_id":"c", "file_name":"pic.png", "file_size":100, "content_type":"image/png", "storage_key":"key", "created_at":"2026-11-01 03:00:00"});
        store.apply(
            &ShapeId::Attachments("c".into()),
            batch(vec![upsert("a", attachment.clone())]),
        );
        let mut row = json!({"id":"m", "user_id":"u", "channel_id":"c", "content":"", "created_at":"2026-11-01 03:00:00", "display_data": {"attachments":[attachment]}});
        store.apply(
            &ShapeId::Messages("c".into()),
            batch(vec![upsert("electric-message-key", row.clone())]),
        );
        assert_eq!(store.channel_attachments("c").len(), 1);
        row["display_data"] = json!({"attachments":[]});
        store.apply(
            &ShapeId::Messages("c".into()),
            batch(vec![upsert("electric-message-key", row)]),
        );
        assert!(store.channel_attachments("c").is_empty());
        assert!(store.attachments_by_message("c").is_empty());
        assert!(store.attachment("c", "a").is_none());
        assert_eq!(store.invalid_rows, 0);
    }

    #[test]
    fn dm_peer_status_hides_expired_rows_from_the_users_shape() {
        let mut store = Store::default();
        store.apply(
            &ShapeId::Users,
            batch(vec![
                upsert("u1", json!({"id":"u1","user_name":"alice"})),
                upsert(
                    "u2",
                    json!({"id":"u2","user_name":"bob","status_emoji":":tada:",
                    "status_text":"休暇中","status_expires_at":"2026-12-27 03:15:00+00"}),
                ),
            ]),
        );
        store.apply(
            &ShapeId::Channels,
            batch(vec![
                upsert(
                    "d",
                    json!({"id":"d","channel_name":"dm:u1:u2","is_private":"t","is_dm":"t"}),
                ),
                upsert(
                    "s",
                    json!({"id":"s","channel_name":"dm:u1:u1","is_private":"t","is_dm":"t"}),
                ),
            ]),
        );
        store.apply(
            &ShapeId::ChannelUsers,
            batch(vec![
                upsert("a", json!({"user_id":"u1","channel_id":"d"})),
                upsert("b", json!({"user_id":"u2","channel_id":"d"})),
                upsert("c", json!({"user_id":"u1","channel_id":"s"})),
            ]),
        );
        let dm = store.channel("d").unwrap().clone();
        assert_eq!(store.dm_peer(&dm, "u1"), Some("u2"));
        assert_eq!(
            store.dm_peer(&store.channel("s").unwrap().clone(), "u1"),
            None
        );
        let before: jiff::civil::DateTime = "2026-12-27T03:00:00".parse().unwrap();
        let after: jiff::civil::DateTime = "2026-12-27T03:15:01".parse().unwrap();
        let status = store.user_status("u2", before).unwrap();
        assert_eq!(status.text, "休暇中");
        assert!(!status.emoji.is_empty());
        assert_eq!(store.user_status("u2", after), None);
        assert_eq!(store.user_status("u1", before), None);
    }

    #[test]
    fn builds_timeline_threads_and_reply_counts() {
        let store = store_with_messages();
        let roots: Vec<&str> = store
            .root_messages("c1")
            .iter()
            .map(|m| m.id.as_str())
            .collect();
        assert_eq!(roots, ["m1", "m2"]);
        let replies: Vec<&str> = store
            .replies("c1", "m1")
            .iter()
            .map(|m| m.id.as_str())
            .collect();
        assert_eq!(replies, ["r1"]);
        assert_eq!(store.reply_counts("c1").get("m1"), Some(&1));
        assert_eq!(store.latest_root("c1").unwrap().id, "m2");
        assert!(store.is_synced(&ShapeId::Messages("c1".into())));
    }

    #[test]
    fn reset_and_delete_remove_rows() {
        let mut store = store_with_messages();
        let id = ShapeId::Messages("c1".into());
        store.apply(
            &id,
            Batch {
                changes: vec![Change::Delete { key: "m1".into() }],
                ..Default::default()
            },
        );
        assert_eq!(store.root_messages("c1").len(), 1);
        store.apply(
            &id,
            Batch {
                reset: true,
                ..Default::default()
            },
        );
        assert!(store.root_messages("c1").is_empty());
        assert!(!store.is_synced(&id));
    }

    #[test]
    fn looks_up_rows_by_id_not_shape_key() {
        let mut store = Store::default();
        let key = "\"public\".\"users\"/\"u1\"";
        store.apply(
            &ShapeId::Users,
            batch(vec![upsert(
                key,
                json!({ "id": "u1", "user_name": "alice", "display_name": "" }),
            )]),
        );
        assert_eq!(store.display_name("u1"), "alice");
        store.apply(
            &ShapeId::Users,
            batch(vec![Change::Delete { key: key.into() }]),
        );
        assert_eq!(store.display_name("u1"), "u1");
    }

    #[test]
    fn dotted_names_follow_users_even_without_an_authz_profile() {
        let mut store = Store::default();
        store.apply(
            &ShapeId::Users,
            batch(vec![
                upsert("a", json!({"id":"a", "user_name":"alice"})),
                upsert("b", json!({"id":"b", "user_name":"alice."})),
            ]),
        );
        let render = |store: &Store| {
            crate::mfm::parse_with_user_names(
                "@@alice.",
                Some("alice"),
                &store.account_profiles,
                store.dotted_user_names(),
            )[0]
            .spans[0]
                .style
        };
        assert_eq!(render(&store), crate::mfm::MENTION);
        store.apply(
            &ShapeId::Users,
            batch(vec![Change::Delete { key: "b".into() }]),
        );
        assert_eq!(render(&store), crate::mfm::MENTION.reversed());
    }

    #[test]
    fn member_index_is_scoped_to_the_channel_and_rebuilt_on_deletes_and_resets() {
        let mut store = Store::default();
        let rows = (0..200)
            .flat_map(|channel| {
                (0..50).map(move |user| {
                    upsert(
                        &format!("{channel}/{user}"),
                        json!({"channel_id": channel.to_string(), "user_id": user.to_string()}),
                    )
                })
            })
            .collect();
        store.apply(&ShapeId::ChannelUsers, batch(rows));
        assert_eq!(store.member_ids("42").count(), 50);
        store.apply(
            &ShapeId::ChannelUsers,
            batch(vec![Change::Delete { key: "42/1".into() }]),
        );
        assert_eq!(store.member_ids("42").count(), 49);
        assert!(!store.is_member("42", "1"));
        assert!(store.is_member("43", "1"));
        store.apply(
            &ShapeId::ChannelUsers,
            Batch {
                reset: true,
                ..batch(vec![])
            },
        );
        assert_eq!(store.member_ids("43").count(), 0);
        assert!(!store.is_member("43", "1"));
    }

    #[test]
    fn labels_self_dm_with_own_name() {
        let mut store = Store::default();
        store.apply(
            &ShapeId::Channels,
            batch(vec![
                upsert("c1", json!({ "id": "c1", "channel_name": "dm:u1:u1", "is_private": "t", "is_dm": "t" })),
                upsert("c2", json!({ "id": "c2", "channel_name": "edm:u1:u1", "is_private": "t", "is_dm": "t" })),
            ]),
        );
        store.apply(
            &ShapeId::Users,
            batch(vec![upsert(
                "u1",
                json!({ "id": "u1", "user_name": "alice", "display_name": "Alice" }),
            )]),
        );
        store.apply(
            &ShapeId::ChannelUsers,
            batch(vec![
                upsert("a", json!({ "user_id": "u1", "channel_id": "c1" })),
                upsert("b", json!({ "user_id": "u1", "channel_id": "c2" })),
            ]),
        );
        let channels = store.channels();
        let labels: Vec<String> = channels
            .iter()
            .map(|channel| store.channel_label(channel, "u1"))
            .collect();
        assert_eq!(labels, ["@Alice（自分）", "@Alice（自分）"]);
    }

    #[test]
    fn sorts_channels_and_labels_dms_by_other_members() {
        let mut store = Store::default();
        store.apply(
            &ShapeId::Channels,
            batch(vec![
                upsert("c3", json!({ "id": "c3", "channel_name": "dm:u1:u2", "is_private": "t", "is_dm": "t" })),
                upsert("c2", json!({ "id": "c2", "channel_name": "random", "is_private": "f" })),
                upsert("c1", json!({ "id": "c1", "channel_name": "general", "is_private": "f" })),
                upsert(
                    "c4",
                    json!({ "id": "c4", "channel_name": "old", "is_private": "f",
                            "deleted_at": "2026-11-01 00:00:00" }),
                ),
            ]),
        );
        store.apply(
            &ShapeId::Users,
            batch(vec![
                upsert(
                    "u1",
                    json!({ "id": "u1", "user_name": "alice", "display_name": "Alice" }),
                ),
                upsert(
                    "u2",
                    json!({ "id": "u2", "user_name": "bob", "display_name": "" }),
                ),
            ]),
        );
        store.apply(
            &ShapeId::ChannelUsers,
            batch(vec![
                upsert("a", json!({ "user_id": "u1", "channel_id": "c3" })),
                upsert("b", json!({ "user_id": "u2", "channel_id": "c3" })),
            ]),
        );

        let labels: Vec<String> = store
            .channels()
            .iter()
            .map(|channel| store.channel_label(channel, "u1"))
            .collect();
        assert_eq!(labels, ["#general", "#random", "@bob"]);
        assert!(store.is_member("c3", "u2"));
        assert!(!store.is_member("c1", "u2"));
        assert_eq!(store.display_name("u1"), "Alice");
        assert_eq!(store.display_name("u9"), "u9");

        let members = store.channel_members("c3");
        assert_eq!(members.len(), 2);

        store.apply(
            &ShapeId::Attachments("c1".into()),
            batch(vec![upsert(
                "att1",
                json!({
                    "id": "att1", "message_id": "m1", "uploader_id": "u1",
                    "channel_id": "c1", "file_name": "pic.png", "file_size": 100,
                    "content_type": "image/png", "storage_key": "k1",
                    "created_at": "2026-11-01 10:00:00"
                }),
            )]),
        );

        let atts = store.attachments_for_message("c1", "m1");
        assert_eq!(atts.len(), 1);
        assert_eq!(atts[0].file_name, "pic.png");
        assert_eq!(store.attachment("c1", "att1").unwrap().file_name, "pic.png");
        assert!(store.attachments_for_message("c1", "m2").is_empty());

        let by_msg = store.attachments_by_message("c1");
        assert_eq!(by_msg.get("m1").unwrap().len(), 1);
        assert_eq!(by_msg.get("m1").unwrap()[0].file_name, "pic.png");
        assert!(!by_msg.contains_key("m2"));
    }

    #[test]
    fn bundled_reactions_include_remote_actors_and_empty_updates_remove_them() {
        let mut store = Store::default();
        let mut row = json!({ "id":"m1", "user_id":"me", "channel_id":"c1", "created_at":"2026-11-01 00:00:00", "display_data": { "reactions":[
            {"id":"local", "message_id":"m1", "user_id":"me", "emoji":"👍", "created_at":"2026-11-01 00:00:01"},
            {"id":"remote", "message_id":"m1", "user_id":"https://remote/user", "emoji":"👍", "created_at":"2026-11-01 00:00:02"}
        ] }});
        let id = ShapeId::Messages("c1".into());
        store.apply(&id, batch(vec![upsert("m1", row.clone())]));
        assert_eq!(store.reaction_groups("c1", "m1", "me")[0].count, 2);
        assert!(store.reaction_groups_by_message("c1", "me")["m1"][0].mine);
        row["display_data"] = Value::String(json!({"reactions":[]}).to_string());
        store.apply(&id, batch(vec![upsert("m1", row)]));
        assert!(store.reaction_groups("c1", "m1", "me").is_empty());
        assert!(store.reaction_groups_by_message("c1", "me").is_empty());
        assert_eq!(store.invalid_rows, 0);
    }

    #[test]
    fn groups_reactions_and_counts_invalid_rows() {
        let mut store = Store::default();
        let reaction = |id: &str, user: &str, emoji: &str, at: &str| {
            upsert(
                id,
                json!({ "id": id, "message_id": "m1", "user_id": user, "emoji": emoji, "created_at": at }),
            )
        };
        store.apply(
            &ShapeId::Reactions("c1".into()),
            batch(vec![
                reaction("r2", "u2", "🎉", "2026-11-01 00:00:02"),
                reaction("r1", "u1", "👍", "2026-11-01 00:00:01"),
                reaction("r3", "u2", "👍", "2026-11-01 00:00:03"),
                upsert("bad", json!({ "id": "bad" })),
            ]),
        );
        assert_eq!(
            store.reaction_groups("c1", "m1", "u1"),
            vec![
                ReactionGroup {
                    emoji: "👍".into(),
                    count: 2,
                    mine: true
                },
                ReactionGroup {
                    emoji: "🎉".into(),
                    count: 1,
                    mine: false
                },
            ]
        );
        let by_message = store.reaction_groups_by_message("c1", "u1");
        assert_eq!(by_message.len(), 1);
        assert_eq!(by_message["m1"], store.reaction_groups("c1", "m1", "u1"));
        assert_eq!(store.invalid_rows, 1);
    }
    #[test]
    fn keeps_pinned_channels_in_position_order() {
        let mut store = Store::default();
        let pin = |key: &str, channel: &str, position: i64| {
            upsert(
                key,
                json!({
                    "user_id": "me",
                    "channel_id": channel,
                    "position": position,
                    "created_at": "2026-11-11 00:00:00",
                    "updated_at": "2026-11-11 00:00:00",
                }),
            )
        };
        store.apply(
            &ShapeId::UserPinnedChannels,
            batch(vec![pin("p1", "c2", 1), pin("p2", "c1", 0)]),
        );
        assert_eq!(
            store
                .pinned_channels()
                .iter()
                .map(|pin| pin.channel_id.as_str())
                .collect::<Vec<_>>(),
            vec!["c1", "c2"]
        );
        assert!(store.is_pinned("c1"));
        assert!(!store.is_pinned("c3"));

        store.apply(
            &ShapeId::UserPinnedChannels,
            batch(vec![Change::Delete { key: "p2".into() }]),
        );
        assert!(!store.is_pinned("c1"));
        assert_eq!(store.pinned_channels()[0].channel_id, "c2");
    }

    #[test]
    fn looks_up_notifications_by_id_through_the_index() {
        let notification = |id: &str| {
            upsert(
                &format!("\"public\".\"notification_events\"/\"{id}\""),
                json!({
                    "id": id, "user_id": "me", "actor_id": "alice", "channel_id": "c1",
                    "message_id": "m1", "notification_type": "mention", "is_read": "false",
                    "created_at": "2026-11-11 00:00:00",
                }),
            )
        };
        let mut store = Store::default();
        store.apply(
            &ShapeId::Notifications,
            batch(vec![notification("n1"), notification("n2")]),
        );
        assert_eq!(store.notification("n1").map(|n| n.id.as_str()), Some("n1"));

        store.apply(
            &ShapeId::Notifications,
            batch(vec![Change::Delete {
                key: "\"public\".\"notification_events\"/\"n1\"".into(),
            }]),
        );
        assert!(store.notification("n1").is_none());
        assert!(store.notification("n2").is_some());
        assert_eq!(store.unread_for_message("c1", "m1").count(), 1);
        let mut moved = notification("n2");
        if let Change::Upsert { row, .. } = &mut moved {
            row.insert("message_id".into(), json!("m2"));
        }
        store.apply(&ShapeId::Notifications, batch(vec![moved]));
        assert_eq!(store.unread_for_message("c1", "m1").count(), 0);
        assert_eq!(store.unread_for_message("c1", "m2").count(), 1);
        store.apply(
            &ShapeId::Notifications,
            Batch {
                reset: true,
                ..batch(vec![])
            },
        );
        assert_eq!(store.unread_for_message("c1", "m2").count(), 0);
    }

    #[test]
    fn reads_notification_level_from_the_own_settings_shape() {
        let mut store = Store::default();
        // メンバー一覧に設定列が混ざっても読まない。正本は本人だけの Shape の行。
        store.apply(
            &ShapeId::ChannelUsers,
            batch(vec![
                upsert(
                    "a",
                    json!({ "user_id": "me", "channel_id": "c1", "notification_level": "mute" }),
                ),
                upsert("b", json!({ "user_id": "other", "channel_id": "c1" })),
            ]),
        );
        store.apply(
            &ShapeId::ChannelNotificationSettings,
            batch(vec![
                upsert(
                    "s1",
                    json!({ "user_id": "me", "channel_id": "c1", "notification_level": "all" }),
                ),
                upsert("s2", json!({ "user_id": "me", "channel_id": "c2" })),
            ]),
        );
        assert_eq!(store.notification_level("c1", "me"), NotificationLevel::All);
        assert_eq!(
            store.notification_level("c2", "me"),
            NotificationLevel::Mentions
        );
        assert_eq!(
            store.notification_level("c3", "me"),
            NotificationLevel::Mentions
        );
        // 他人の設定は Shape が配らないので、メンバー行からも読まない。
        assert_eq!(
            store.notification_level("c1", "other"),
            NotificationLevel::Mentions
        );
        assert!(store.channel_user("c1", "me").is_some());
        assert!(store.channel_user("c9", "me").is_none());
        assert!(store.notification_setting("c1", "me").is_some());
        assert!(store.notification_setting("c1", "other").is_none());
    }
}
