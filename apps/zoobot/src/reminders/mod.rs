//! リマインダー（`/remind`、メッセージショートカット `remind_me`、ボタン、退会の掃除）。
//!
//! 仕様は `apps/zoobot/docs/reminders.md`。データは zoobot の DB（[`store`]）に置き、発火・通知・保守は
//! [`fire`] のループが行う。イベントの処理は冪等にする（Zoo は ACK しなかった配信を再送する）。
//!
//! - 作成は `source_event_id`（イベント ID）で一意にし、再送では作り直さない。
//! - 返事の投稿は、イベント ID・返事の種類・送るチャンネルから決めた ID（[`model::reply_message_id`]）で送る。

pub mod command;
pub mod directory;
pub mod fire;
pub mod model;
pub mod render;
pub mod store;

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use jiff::tz::TimeZone;
use jiff::{Timestamp, Zoned};
use serde_json::Value;
use tokio::sync::Notify;
use uuid::Uuid;
use zoo_app_sdk::{AppEvent, Document, Error as SdkError, PostMessage, ZooApp};

use crate::metrics::Metrics;
use crate::schedule::{self, Schedule, ScheduleError};
use crate::zoo_error::awaiting_approval;
use command::Command;
use directory::{ChannelLookup, Membership};
use model::{MAX_CONTENT_CHARS, StoredRule, Target, TargetKind, reply_message_id};
use store::{Created, Limits, NewReminder, ReminderStore, Snoozed};

/// コマンド名とショートカット名（manifest の `commands`・`message_shortcuts`）。
pub const COMMAND: &str = "remind";
pub const SHORTCUT: &str = "remind_me";

/// Zoo がイベントから投稿許可を取り直せる期間（イベントの初回の配信から。backend の `EVENT_CONTEXT_TTL` の 15 分）に、
/// 余裕を足した秒数。これを過ぎても作られていない許可は、再送でも取り直せないので取り消しに回す。
const EVENT_CONTEXT_SECONDS: u64 = 20 * 60;
/// メモリに覚える、作成に使えなかった許可の数の上限（DB の長い障害でメモリを使い切らない）。
const UNSAVED_GRANTS: usize = 10_000;

/// 1 人が 1 分に実行できる `/remind`・ボタンの回数（作成の上限とは別。DB と Zoo への要求を抑える）。
const COMMANDS_PER_MINUTE: usize = 10;
/// レートの記録を持つ利用者の数の上限（超えたら古い記録を捨てる）。
const RATE_ENTRIES: usize = 10_000;

/// 設定（`Config` から作る）。
#[derive(Debug, Clone)]
pub struct Settings {
    pub default_time_zone: String,
    /// Zoo の公開 URL（メッセージへのリンクを絶対 URL にする。無ければ相対パス）。
    pub public_url: Option<String>,
    pub limits: Limits,
}

/// [`Reminders::reopen_dm`] の結果。どちらでも、呼び出し側は 1 回だけ送り直す（送り直しの失敗は、
/// 最初の投稿の失敗と同じ規則で、恒久的な拒否か一時的な失敗かを分ける）。
#[derive(Debug, PartialEq, Eq)]
pub enum ReopenedDm {
    /// 同じ DM に Bot が戻った（App の無効化と再承認の後、Zoo は前の DM を返す）。同じチャンネルに、
    /// 同じメッセージ ID で送り直す。
    Restored,
    /// 別の DM になった。そのチャンネルに、チャンネルから決め直したメッセージ ID で送り直す。
    Moved(String),
}

/// イベントの処理の失敗。`Retry` は ACK せず、Zoo の再送で処理し直す。
#[derive(Debug, thiserror::Error)]
pub enum HandleError {
    #[error("database error")]
    Db(#[from] sqlx::Error),
    #[error("Zoo API error")]
    Zoo(#[from] SdkError),
}

pub struct Reminders {
    store: ReminderStore,
    settings: Settings,
    rates: Mutex<HashMap<String, VecDeque<Instant>>>,
    /// 作成・スヌーズで、発火のループを起こす。
    wake: Arc<Notify>,
    /// 通知のループを起こす。
    notice_wake: Arc<Notify>,
    /// 投稿許可を取った後に作成が DB の失敗で終わった許可（イベント ID → 許可・覚えた時刻）。
    unsaved_grants: Mutex<HashMap<String, (String, Instant)>>,
    metrics: Metrics,
    /// zoobot の Bot ユーザー（`GET /auth` の `bot_user_id`）。参加済みのチャンネルかを確かめるのに使う。
    bot_user: Mutex<Option<String>>,
    /// 最後に、`channels:read` の不足で資格情報を更新した時刻（更新のしすぎを防ぐ）。
    scope_refresh: Mutex<Option<Instant>>,
}

/// 利用者のタイムゾーンと、その出どころ。
struct Zone {
    tz: TimeZone,
    name: String,
    defaulted: bool,
}

impl Reminders {
    pub fn new(store: ReminderStore, settings: Settings, metrics: Metrics) -> Self {
        Self {
            store,
            settings,
            rates: Mutex::default(),
            wake: Arc::new(Notify::new()),
            notice_wake: Arc::new(Notify::new()),
            unsaved_grants: Mutex::default(),
            metrics,
            bot_user: Mutex::default(),
            scope_refresh: Mutex::default(),
        }
    }

    pub fn set_bot_user(&self, id: &str) {
        *self.bot_user.lock().unwrap_or_else(PoisonError::into_inner) = Some(id.to_owned());
    }

    fn bot_user(&self) -> Option<String> {
        self.bot_user
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    pub fn store(&self) -> &ReminderStore {
        &self.store
    }

    pub fn wake(&self) -> Arc<Notify> {
        self.wake.clone()
    }

    /// 通知のループを起こす（失敗の通知・再承認待ちの知らせを残したとき）。
    pub fn notice_wake(&self) -> Arc<Notify> {
        self.notice_wake.clone()
    }

    /// 投稿許可を取った後に、作成が zoobot の DB の失敗で終わった（許可がどこにも記録されていない）。
    /// Zoo の再送が [`EVENT_CONTEXT_SECONDS`] のうちに届けば、同じイベントから同じ許可を取り直して作るので、
    /// それを過ぎるまでメモリに覚え、保守（[`Self::settle_unsaved_grants`]）が、作られていなければ取り消しに回す。
    fn remember_unsaved_grant(&self, event: &str, grant: &str) {
        let mut grants = self
            .unsaved_grants
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if grants.len() < UNSAVED_GRANTS {
            grants
                .entry(event.to_owned())
                .or_insert_with(|| (grant.to_owned(), Instant::now()));
        }
    }

    /// 覚えた許可のうち、Zoo がそのイベントから許可を取り直せる期間（イベントの初回の配信から 15 分）を過ぎた
    /// ものを片付ける。そのイベントで作られていれば（再送で作れた）忘れ、作られていなければ取り消しに回す
    /// （`reminder_grant_revocations`）。DB が使えなければ、覚えたまま次の保守でやり直す。
    pub async fn settle_unsaved_grants(&self) {
        let due: Vec<(String, String)> = {
            let grants = self
                .unsaved_grants
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            grants
                .iter()
                .filter(|(_, (_, at))| at.elapsed() >= Duration::from_secs(EVENT_CONTEXT_SECONDS))
                .map(|(event, (grant, _))| (event.clone(), grant.clone()))
                .collect()
        };
        for (event, grant) in due {
            let settled = match self.store.created_number(&event).await {
                Ok(Some(_)) => true,
                Ok(None) => match self.store.queue_grant_revocations(&[grant]).await {
                    Ok(()) => true,
                    Err(error) => {
                        tracing::warn!(error = %error, "zoobot could not keep an unsaved post grant to revoke");
                        false
                    }
                },
                Err(error) => {
                    tracing::warn!(error = %error, "zoobot could not check an unsaved post grant");
                    false
                }
            };
            if settled {
                self.unsaved_grants
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .remove(&event);
            }
        }
    }

    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    pub fn metrics(&self) -> &Metrics {
        &self.metrics
    }

    /// 配信を処理する。リマインダーに関係しないイベントは何もしない。
    ///
    /// App の再承認待ち（403 `APP_PENDING_APPROVAL`）で続けられなかったときは、[`Self::defer`] で操作した人への
    /// 知らせを残して ACK する。再承認は未 ACK の配信を期限切れにする（Zoo は再送しない）ので、ACK せずに
    /// 再送を待つと、承認の後も操作が失われたまま、利用者に何も残らない。
    pub async fn handle(&self, app: &ZooApp, event: &AppEvent) -> Result<(), HandleError> {
        match self.dispatch(app, event).await {
            Err(HandleError::Zoo(error)) if awaiting_approval(&error) => self.defer(event).await,
            other => other,
        }
    }

    /// 再承認待ちで続けられなかった操作を、承認の後に操作した人の Bot DM へ知らせる（通知の表に残し、通知の
    /// ループが承認の後に送る。その間に送れなくても、試行の回数に数えない）。この間は Bot DM への投稿も
    /// 一時メッセージ（`response_path`。Zoo は承認済みの App にだけ答えさせる）も使えないので、今は送らない。
    ///
    /// - 操作の結果を記録していれば（状態を変える操作・作成。記録は状態の更新と同じトランザクション）、その
    ///   返事を送る（操作はやり直さない）。記録の前に止まっていたら「処理済み」と送る。
    /// - 結果の記録が無くても、そのイベントの作成の記録があれば（作成をコミットした後、返事を記録する前に
    ///   止まった）、作成済みの番号を送る。
    /// - どちらも無ければ（作る前の確認で止まった・読み取りだけの操作）、何もしていないので、承認の後に
    ///   もう一度操作するよう送る。
    /// - 操作した人の無いイベント（退会の掃除など）は、ログだけ残して ACK する。
    async fn defer(&self, event: &AppEvent) -> Result<(), HandleError> {
        let Some(actor) = event.actor_id.as_deref() else {
            tracing::info!(
                event_id = %event.id,
                event_type = %event.event_type,
                "zoobot is awaiting approval in Zoo; acknowledging an event without an actor"
            );
            return Ok(());
        };
        let content = match self.store.operation_reply(&event.id).await? {
            Some(Some(reply)) => format!(
                "{}

{reply}",
                render::DEFERRED_RESULT
            ),
            Some(None) => format!(
                "{}

{REPLAYED_TEXT}",
                render::DEFERRED_RESULT
            ),
            // 結果の記録が無くても、作成の記録があれば作成済み（作成をコミットした後、返事を記録する前に
            // 止まった）。作り直しを案内しない。
            None => match self.store.created_number(&event.id).await? {
                Some(number) => format!(
                    "{}

{}",
                    render::DEFERRED_RESULT,
                    created_replay_text(number)
                ),
                None => render::DEFERRED_RETRY.to_owned(),
            },
        };
        let content = render::fit(&content, render::MAX_NOTICE_CHARS);
        self.store
            .add_deferred_notice(&event.id, actor, &content)
            .await?;
        self.metrics.reminder_deferred.inc();
        tracing::warn!(
            event_id = %event.id,
            event_type = %event.event_type,
            "zoobot is awaiting approval in Zoo; it will tell the user after the approval"
        );
        self.notice_wake.notify_one();
        Ok(())
    }

    async fn dispatch(&self, app: &ZooApp, event: &AppEvent) -> Result<(), HandleError> {
        match event.event_type.as_str() {
            "command.invoked" if event.data_str("name") == Some(COMMAND) => {
                self.command(app, event).await
            }
            "shortcut.invoked" if event.data_str("name") == Some(SHORTCUT) => {
                self.shortcut(app, event).await
            }
            "action.invoked" => {
                let action = event.data_str("action_id").unwrap_or_default().to_owned();
                if action.starts_with("rm:") || action.starts_with("rs:") {
                    self.action(app, event, &action).await
                } else {
                    Ok(())
                }
            }
            "user.changed"
                if event.data_str("guest_kind") == Some("deactivated")
                    || event.data.get("is_deactivated") == Some(&Value::Bool(true)) =>
            {
                let Some(user) = event.data_str("id").or(event.subject_user_id.as_deref()) else {
                    return Ok(());
                };
                let grants = self.store.purge_user(user).await?;
                revoke_grants(app, &self.store, &grants).await;
                tracing::info!(
                    user_id = user,
                    "zoobot removed the reminders of a deactivated user"
                );
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// 1 人あたりの操作の回数を数える。超えていれば false。
    fn allow(&self, user: &str) -> bool {
        let now = Instant::now();
        let mut rates = self.rates.lock().unwrap_or_else(PoisonError::into_inner);
        if rates.len() >= RATE_ENTRIES && !rates.contains_key(user) {
            rates.retain(|_, times| {
                times
                    .back()
                    .is_some_and(|t| now.duration_since(*t) < Duration::from_secs(60))
            });
            if rates.len() >= RATE_ENTRIES {
                rates.clear();
            }
        }
        let times = rates.entry(user.to_owned()).or_default();
        while times
            .front()
            .is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(60))
        {
            times.pop_front();
        }
        if times.len() >= COMMANDS_PER_MINUTE {
            return false;
        }
        times.push_back(now);
        true
    }

    /// 利用者のタイムゾーン。`/remind tz` の設定、届いた `client_timezone`、前に届いた値、既定の順。
    async fn zone(&self, user: &str, client: Option<&str>) -> Result<Zone, HandleError> {
        let settings = self.store.user(user).await?;
        let client = client
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .filter(|s| TimeZone::get(s).is_ok());
        if let Some(client) = client
            && settings.client_time_zone.as_deref() != Some(client)
        {
            self.store.record_client_time_zone(user, client).await?;
        }
        for name in [
            settings.time_zone.as_deref(),
            client,
            settings.client_time_zone.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if let Ok(tz) = TimeZone::get(name) {
                return Ok(Zone {
                    tz,
                    name: name.to_owned(),
                    defaulted: false,
                });
            }
        }
        let name = self.settings.default_time_zone.clone();
        let tz = TimeZone::get(&name).unwrap_or(TimeZone::UTC);
        Ok(Zone {
            tz,
            name,
            defaulted: true,
        })
    }

    /// 利用者との Bot DM（無ければ開いて覚える）。
    pub async fn dm(&self, app: &ZooApp, user: &str) -> Result<String, HandleError> {
        if let Some(channel) = self.store.user(user).await?.dm_channel_id {
            return Ok(channel);
        }
        let created = app.open_dm(user).await?;
        self.store.set_dm_channel(user, &created.id).await?;
        Ok(created.id)
    }

    /// いまの Bot DM を Zoo で確かめる（保存した DM が古くなっていないか）。作成・ショートカットのように
    /// 利用者が操作したときだけ使う（`open_dm` は既存の DM を返すので 1 回の要求で済む）。保存値と違えば
    /// 保存し直す。開けない（4xx。権限・相手の状態）なら `None`。
    async fn dm_if_open(&self, app: &ZooApp, user: &str) -> Result<Option<String>, HandleError> {
        let opened = match app.open_dm(user).await {
            Ok(dm) => Ok(dm.id),
            Err(error) => Err(HandleError::from(error)),
        };
        match opened {
            Ok(dm) => {
                if self.store.user(user).await?.dm_channel_id.as_deref() != Some(dm.as_str()) {
                    self.store.set_dm_channel(user, &dm).await?;
                }
                Ok(Some(dm))
            }
            Err(HandleError::Zoo(error)) if is_permanent(&error) => {
                tracing::info!(
                    status = error.status().unwrap_or(0),
                    "zoobot could not open the bot DM"
                );
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    /// 保存した Bot DM（`stale`）に投稿できなかった（403・404。App の無効化と再承認で Bot が DM から外れた、
    /// DM が変わったなど）ときに、保存値を捨てて開き直す。どちらの結果でも、呼び出し側は 1 回だけ送り直す。
    pub async fn reopen_dm(
        &self,
        app: &ZooApp,
        user: &str,
        stale: &str,
    ) -> Result<ReopenedDm, HandleError> {
        self.store.forget_dm_channel(user, stale).await?;
        let created = app.open_dm(user).await?;
        self.store.set_dm_channel(user, &created.id).await?;
        Ok(if created.id == stale {
            ReopenedDm::Restored
        } else {
            ReopenedDm::Moved(created.id)
        })
    }

    /// 本人の Bot DM に、通知を出さずに返事をする（ID はイベントから決めるので、再送でも 1 回だけ）。
    /// コマンドを別のチャンネルで実行したときは、そのチャンネルの一時メッセージでも知らせる（任意）。
    async fn reply(
        &self,
        app: &ZooApp,
        event: &AppEvent,
        user: &str,
        part: &str,
        text: &str,
        components: Option<&Document>,
    ) -> Result<(), HandleError> {
        match self
            .post_reply(app, event, user, part, text, components, true)
            .await
        {
            // DM を開けない・送れない（App の権限・相手の状態）。再送しても直らないので、記録して終える
            // （ACK しないと Zoo が再送し、済んだ操作を繰り返す）。操作そのもの（作成など）は済んでいる。
            Err(HandleError::Zoo(error)) if is_permanent(&error) => {
                tracing::warn!(
                    status = error.status().unwrap_or(0),
                    code = error.api().and_then(|e| e.code()).unwrap_or(""),
                    "zoobot could not reply in the bot DM"
                );
                // DM に送れなくても、コマンドを実行したチャンネルに一時メッセージで結果を出す（任意）。
                if let Some(path) = event.data_str("response_path")
                    && let Err(error) = app
                        .respond(
                            path,
                            &render::status(&render::fit(text, render::MAX_TEXT_CHARS)),
                        )
                        .await
                {
                    tracing::debug!(
                        status = error.status().unwrap_or(0),
                        "zoobot could not send an ephemeral reply"
                    );
                }
                Ok(())
            }
            other => other,
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn post_reply(
        &self,
        app: &ZooApp,
        event: &AppEvent,
        user: &str,
        part: &str,
        text: &str,
        components: Option<&Document>,
        note: bool,
    ) -> Result<(), HandleError> {
        let mut dm = self.dm(app, user).await?;
        // ID は送るチャンネルからも決める（開き直した DM に送った後の再送は、最初から開き直した DM を選ぶので、
        // 同じ宛先には初回と同じ ID になる）。
        let mut id = reply_message_id(&event.id, part, &dm);
        let post = |dm: &str, id: Uuid| {
            app.post_message(PostMessage::new(dm, text).with_id(id.to_string()).silent())
        };
        let mut posted = post(&dm, id).await;
        if let Err(error) = &posted
            && dm_unusable(error)
        {
            if let ReopenedDm::Moved(reopened) = self.reopen_dm(app, user, &dm).await? {
                id = reply_message_id(&event.id, part, &reopened);
                dm = reopened;
            }
            // 同じ DM に Bot が戻ったときも、同じチャンネル・同じ ID で 1 回だけ送り直す。
            posted = post(&dm, id).await;
        }
        match posted {
            Ok(_) => {}
            // 同じ ID の投稿が既にある（再送）。
            Err(error) if error.status() == Some(409) => {}
            Err(error) => return Err(error.into()),
        }
        let id = id.to_string();
        if let Some(document) = components {
            app.set_components(&id, document).await?;
        }
        if note
            && event.channel_id.as_deref() != Some(dm.as_str())
            && let Some(path) = event.data_str("response_path")
        {
            let note = render::status("📩 結果を zoobot との DM に送りました。");
            if let Err(error) = app.respond(path, &note).await {
                tracing::debug!(
                    status = error.status().unwrap_or(0),
                    "zoobot could not send an ephemeral note"
                );
            }
        }
        Ok(())
    }

    async fn command(&self, app: &ZooApp, event: &AppEvent) -> Result<(), HandleError> {
        let Some(actor) = event.actor_id.as_deref() else {
            return Ok(());
        };
        let text = event
            .data
            .get("values")
            .and_then(|v| v.get("text"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let command = command::parse(&text);
        self.metrics
            .reminder_commands
            .with_label_values(&[command_label(&command)])
            .inc();
        // チャンネル宛ての作成（`here`・`#name`）の結果は、実行したチャンネルに、実行した本人だけに見える一時
        // メッセージで返す（Slack の `/remind #channel …` と同じ）。Bot DM で実行したときは、DM に返す。
        // 返信先の判定で開いた Bot DM（開けなかった結果も含む）は、作成でも使い回す（同じイベントで 2 回開かない）。
        let mut opened_dm: Option<Option<String>> = None;
        let to_channel = match &command {
            Command::Create {
                target: Target::Here | Target::Channel(_),
                ..
            } => {
                let stored = self.store.user(actor).await?.dm_channel_id;
                match (&event.channel_id, stored) {
                    (None, _) => false,
                    // 保存した Bot DM があれば、それと比べるだけ（毎回 DM を開き直さない）。
                    (Some(channel), Some(dm)) => *channel != dm,
                    // 保存した DM が無いとき（初めて DM で実行したとき）だけ、いまの Bot DM を開いて確かめる。
                    (Some(channel), None) => {
                        let dm = self.dm_if_open(app, actor).await?;
                        let other = dm.as_deref() != Some(channel.as_str());
                        opened_dm = Some(dm);
                        other
                    }
                }
            }
            _ => false,
        };
        // 返信先の判定で Bot DM を開けなかったときは、DM にコピーを送らない（返信でもう一度開こうとしない）。
        let dm_unavailable = matches!(opened_dm, Some(None));
        // 状態を変える操作（作成を含む）は、イベントごとに 1 回だけ行う（再送では状態を変えず、記録した返事を
        // 送り直す）。再送は操作の回数に数えない（済んだ結果を、待つようにという案内で隠さない）。
        let mutating = matches!(
            command,
            Command::Done(_)
                | Command::Delete(_)
                | Command::Snooze { .. }
                | Command::TimeZone(Some(_))
                | Command::Block(_)
                | Command::Unblock(_)
                | Command::Create { .. }
        );
        if mutating && let Some(previous) = self.store.operation_reply(&event.id).await? {
            let text = previous.unwrap_or_else(|| REPLAYED_TEXT.to_owned());
            return self
                .answer(app, event, actor, &text, to_channel, dm_unavailable)
                .await;
        }
        // 作成した後、返事を記録する前に止まった再送。投稿許可を取り直す前に作成の記録を見る（最初の配信から
        // 15 分を過ぎた再送では、イベントから許可を取れず、作成済みなのに失敗と案内してしまう）。
        if matches!(command, Command::Create { .. })
            && let Some(number) = self.store.created_number(&event.id).await?
        {
            let text = created_replay_text(number);
            return self
                .answer(app, event, actor, &text, to_channel, dm_unavailable)
                .await;
        }
        if !self.allow(actor) {
            return self
                .reply(
                    app,
                    event,
                    actor,
                    "rate",
                    "⚠️ 操作が続いています。1 分ほど待ってから、もう一度実行してください。",
                    None,
                )
                .await;
        }
        let store = &if mutating {
            self.store.for_event(&event.id)
        } else {
            self.store.clone()
        };
        let zone = self.zone(actor, event.data_str("client_timezone")).await?;
        let now = event_time(event);
        let reply = |text: String| async move {
            if mutating {
                store.set_operation_reply(&event.id, &text).await?;
            }
            self.reply(app, event, actor, "reply", &text, None).await
        };
        match command {
            Command::Help => reply(render::HELP.to_owned()).await,
            Command::List(page) => {
                let list = store.list_active(actor, self.settings.limits.active_per_creator).await?;
                let mut text = render::list(&list, &zone.tz, now, page);
                // 時刻を既定のタイムゾーンで出したなら、そう添える（スヌーズ・作成の確認と同じ）。
                if zone.defaulted && !list.is_empty() {
                    text.push('\n');
                    text.push_str(&render::default_time_zone_notice(&zone.name));
                }
                reply(text).await
            }
            Command::Done(n) => match store.by_number(actor, n as i32).await? {
                Some(r) if store.complete(r.id).await? => reply(format!("✅ #{n} を完了にしました。")).await,
                Some(_) => reply(format!("#{n} は完了済みです。")).await,
                None => reply(format!("⚠️ #{n} のリマインダーはありません。`/remind list` で番号を確かめてください。")).await,
            },
            Command::Delete(n) => match store.by_number(actor, n as i32).await? {
                Some(r) => {
                    if let Some(grant) = store.delete(r.id).await? {
                        revoke_grants(app, store, &[grant]).await;
                    }
                    reply(format!("🗑️ #{n} を削除しました。")).await
                }
                None => reply(format!("⚠️ #{n} のリマインダーはありません。")).await,
            },
            Command::Snooze { number, when } => {
                let Some(r) = store.by_number(actor, number as i32).await? else {
                    return reply(format!("⚠️ #{number} のリマインダーはありません。")).await;
                };
                match parse_when(&when, now, &zone.tz) {
                    Ok(at) => {
                        match store.snooze(r.id, at.timestamp(), &self.settings.limits).await? {
                            Snoozed::Snoozed { original } => {
                                self.wake.notify_one();
                                // 有効なものは、規則どおりの次回も変えずに届く（スヌーズは 1 回を足す）。更新の
                                // 結果の値を使う（読んだ時点の行は、完了済みなら消える次回を持っている）。
                                let original = original.map(|t| t.to_zoned(zone.tz.clone()));
                                let mut text = render::snoozed(number, &at, original.as_ref());
                                if zone.defaulted {
                                    text.push('\n');
                                    text.push_str(&render::default_time_zone_notice(&zone.name));
                                }
                                reply(text).await
                            }
                            refused => reply(snooze_refused(refused, &self.settings.limits)).await,
                        }
                    }
                    Err(error) => reply(render::when_error(&error, &zone.tz)).await,
                }
            }
            Command::TimeZone(None) => {
                let note = if zone.defaulted { "（既定）" } else { "" };
                reply(format!("🌐 いまのタイムゾーン: {}{note}\n`/remind tz Asia/Tokyo` で決め、`/remind tz reset` で端末の設定に戻します。", zone.name)).await
            }
            Command::TimeZone(Some(name)) if name.is_empty() => {
                store.set_time_zone(actor, None).await?;
                reply("🌐 タイムゾーンの設定を解除しました（端末の設定か既定を使います）。".into()).await
            }
            Command::TimeZone(Some(name)) => match TimeZone::get(&name) {
                Ok(_) if name.len() <= 64 => {
                    store.set_time_zone(actor, Some(&name)).await?;
                    reply(format!("🌐 タイムゾーンを {name} にしました。作成済みのリマインダーは、作成時のタイムゾーンのままです。")).await
                }
                _ => reply(format!("⚠️ タイムゾーン {} が見つかりません。`Asia/Tokyo` のような IANA の名前で書いてください。", zoo_app_sdk::plain(&name))).await,
            },
            Command::Block(name) => match directory::user_by_name(app, &name).await? {
                Some(user) if user.id != actor => {
                    if store.block(actor, &user.id, &self.settings.limits).await? {
                        reply(format!("🚫 @{} からのリマインダーを止めました。`/remind unblock @{}` で戻せます。", user.user_name, user.user_name)).await
                    } else {
                        reply(BLOCK_LIMIT_TEXT.into()).await
                    }
                }
                _ => reply(format!("⚠️ @{name} が見つかりません。")).await,
            },
            Command::Unblock(name) => match directory::user_by_name(app, &name).await? {
                Some(user) => {
                    store.unblock(actor, &user.id).await?;
                    reply(format!("↩️ @{} からのリマインダーを受け取るように戻しました。", user.user_name)).await
                }
                None => reply(format!("⚠️ @{name} が見つかりません。")).await,
            },
            Command::Create { target, rest } => {
                let text = self
                    .create(app, event, actor, target, &rest, &zone, now, opened_dm)
                    .await?;
                // 再送用に記録する返事には本文を入れない（作成の確認は本文の先頭を含む。削除・退会の後も
                // 記録は 31 日残る）。作れたなら番号だけの文面を、断ったなら理由（本文を含まない）を記録する。
                let record = match self.store.created_number(&event.id).await? {
                    Some(number) => created_replay_text(number),
                    None => text.clone(),
                };
                store.set_operation_reply(&event.id, &record).await?;
                self.answer(app, event, actor, &text, to_channel, dm_unavailable).await
            }
        }
    }

    /// `/remind` の作成。返事の文を返す。
    #[allow(clippy::too_many_arguments)]
    async fn create(
        &self,
        app: &ZooApp,
        event: &AppEvent,
        actor: &str,
        target: Target,
        rest: &str,
        zone: &Zone,
        now: Timestamp,
        opened_dm: Option<Option<String>>,
    ) -> Result<String, HandleError> {
        let parsed = match schedule::parse(rest, now, &zone.tz) {
            Ok(parsed) => parsed,
            Err(error) => return Ok(render::schedule_error(&error, &zone.tz)),
        };
        if parsed.message.chars().count() > MAX_CONTENT_CHARS {
            return Ok(format!(
                "⚠️ 本文が長すぎます（{MAX_CONTENT_CHARS} 文字まで）。"
            ));
        }
        let channel = event.channel_id.clone().unwrap_or_default();
        // Bot DM。自分宛ては届け先なので、開けない（4xx）なら作らずに理由を返す（発火の時も届かない）。
        // チャンネル・メンバー宛てでは、実行したチャンネルが Bot DM かを見分けるのに使うだけなので、開けなく
        // ても作成を続ける（返事を DM に送れなければ、`reply` が実行したチャンネルの一時メッセージで返す）。
        let dm = match opened_dm {
            Some(dm) => dm,
            None => self.dm_if_open(app, actor).await?,
        };
        let in_dm = !channel.is_empty() && dm.as_deref() == Some(channel.as_str());
        // 実行したチャンネルの名前（Zoo がイベントに添える。DM は無い）。`#name` がこの名前なら `here` と同じ
        // （Bot が参加していないチャンネルでも、名前だけで実行したチャンネルだと分かる）。
        let event_channel_name = event.data_str("channel_name").map(str::to_owned);
        let target = match target {
            Target::Channel(name)
                if !channel.is_empty()
                    && !in_dm
                    && event_channel_name.as_deref() == Some(name.as_str()) =>
            {
                Target::Here
            }
            other => other,
        };
        let mut new = NewReminder {
            id: Uuid::new_v4(),
            creator_id: actor.to_owned(),
            kind: TargetKind::SelfDm,
            target_user_id: Some(actor.to_owned()),
            target_channel_id: None,
            post_grant_id: None,
            creator_name: None,
            content: parsed.message.clone(),
            source_event_id: Some(event.id.clone()),
            source_channel_id: None,
            source_message_id: None,
            rule: match &parsed.schedule {
                Schedule::Repeat(r) => Some(StoredRule::from_recurrence(r)),
                Schedule::Once(_) => None,
            },
            time_zone: zone.name.clone(),
            first_fire_at: parsed.schedule.first().timestamp(),
        };
        let mut label = render::target_label(TargetKind::SelfDm, None);
        // このイベントで新しく取った投稿許可（断ったときに取り消す）。
        let mut new_grant: Option<String> = None;
        // 許可なしで、zoobot の参加を確かめられないまま作るか。
        let mut unverified_join = false;
        match target {
            Target::Me => {}
            // Bot との DM で here と書いたら、自分宛て。
            Target::Here if channel.is_empty() || in_dm => {}
            Target::Here => {
                // zoobot が参加済みと確かめられたチャンネルでは、許可を取らずに Bot として投稿する（管理者が
                // 未参加チャンネルへの投稿を止めていても使える）。確かめられなければ許可を取る。
                let joined = match self.bot_user() {
                    Some(bot) => {
                        directory::members(app, &channel, &[bot.as_str()]).await?
                            == Membership::AllMembers
                    }
                    None => false,
                };
                // 名前は任意（引けなくても作る）。再承認待ちだけはエラーで返す（作らずに、`handle` が承認の後に知らせる）。
                // Zoo への問い合わせは、すべて投稿許可を取る前に済ませる。許可を取った後は、作成（zoobot の DB）
                // だけにする: 許可を取った後に Zoo の答えで抜けると、許可がリマインダーにも取り消しにも届かずに残り、
                // インストールごとの上限（1,000 件・400 日）を使ってしまう。
                new.creator_name = match directory::user_by_id(app, actor).await {
                    Ok(user) => user.map(|u| u.user_name),
                    Err(error) if awaiting_approval(&error) => return Err(error.into()),
                    Err(_) => None,
                };
                // 許可は毎回このイベントから取り直す（取り消し・期限切れの許可を使い続けない）。作成できたら、
                // 作成者×チャンネルの許可をこれに差し替え、古い許可を取り消す（下）。
                let grant = if joined {
                    None
                } else {
                    match app.create_post_grant(&event.id).await {
                        // 同じイベントには同じ許可が返る。取り消し済みなら（作れなかった作成の許可を片付けた
                        // 後の再送など）使えないので作らない。
                        Ok(grant) if grant.revoked_at.is_some() => {
                            return Ok(GRANT_REVOKED_TEXT.into());
                        }
                        Ok(grant) => {
                            new_grant = Some(grant.id.clone());
                            Some(grant.id)
                        }
                        Err(error) => match error.api().and_then(|e| e.code()) {
                            // 非公開チャンネル（許可は作れない）・未参加チャンネルへの投稿が止められている: 許可は
                            // 取れないが、zoobot が参加していれば Bot として投稿できる。標準 App の権限
                            // （`channels:read` が無い）では参加を確かめられないので、作って、参加していなければ
                            // 発火の時に失敗を作成者に知らせる（確認にも書く）。
                            Some("UNJOINED_CHANNEL_UNSUPPORTED" | "UNJOINED_POSTS_DISABLED") => {
                                unverified_join = true;
                                None
                            }
                            Some("APP_GRANT_LIMIT") => {
                                return Ok("⚠️ チャンネル宛てのリマインダーの数が、ワークスペース全体の上限に達しています。管理者に連絡してください。".into());
                            }
                            // 再承認待ちは断らずにエラーで返す（`handle` が ACK し、承認の後にもう一度操作するよう知らせる）。
                            code if matches!(error.status(), Some(400 | 403 | 404))
                                && !awaiting_approval(&error) =>
                            {
                                tracing::info!(
                                    status = error.status().unwrap_or(0),
                                    code = code.unwrap_or(""),
                                    "zoobot could not get a post grant"
                                );
                                return Ok(format!(
                                    "⚠️ このチャンネルには投稿できません（{}）。自分宛て（`/remind me …`）は作れます。",
                                    render::zoo_refusal(error.status(), code)
                                ));
                            }
                            _ => return Err(error.into()),
                        },
                    }
                };
                new.kind = TargetKind::Channel;
                new.target_user_id = None;
                new.target_channel_id = Some(channel.clone());
                new.post_grant_id = grant;
                label = render::target_label(TargetKind::Channel, event_channel_name.as_deref());
            }
            // 実行したチャンネルと別のチャンネル。zoobot が参加していて、作成者もメンバーのチャンネルだけ
            // （Bot が参加していないチャンネルへの投稿許可は、実行したチャンネルにしか取れない）。
            Target::Channel(name) => {
                let found = match self.named_channel(app, actor, &name).await? {
                    Ok(found) => found,
                    Err(refusal) => return Ok(refusal),
                };
                new.creator_name = match directory::user_by_id(app, actor).await {
                    Ok(user) => user.map(|u| u.user_name),
                    Err(error) if awaiting_approval(&error) => return Err(error.into()),
                    Err(_) => None,
                };
                // Bot が参加しているので、許可なしで Bot として投稿する。
                new.kind = TargetKind::Channel;
                new.target_user_id = None;
                new.target_channel_id = Some(found.id);
                label = render::target_label(TargetKind::Channel, Some(&found.name));
            }
            Target::User(name) => {
                let Some(user) = directory::user_by_name(app, &name).await? else {
                    return Ok(format!("⚠️ @{name} が見つかりません。"));
                };
                if user.id != actor {
                    if user.is_bot || user.deactivated {
                        return Ok(format!("⚠️ @{} には作れません。", user.user_name));
                    }
                    if channel.is_empty() || in_dm {
                        return Ok("⚠️ 他の人宛てのリマインダーは、その人と一緒にいるチャンネルで実行してください。".into());
                    }
                    match directory::members(app, &channel, &[actor, &user.id]).await? {
                        Membership::AllMembers => {}
                        Membership::NotAllMembers => {
                            return Ok(format!(
                                "⚠️ @{} はこのチャンネルのメンバーではありません。他の人宛ては、同じチャンネルのメンバーにだけ作れます。",
                                user.user_name
                            ));
                        }
                        Membership::Unknown => {
                            return Ok("⚠️ zoobot がこのチャンネルのメンバーを確かめられないため、他の人宛ては作れません（zoobot の権限か、チャンネルへの参加が要ります。管理者に相談してください）。自分宛て・チャンネル宛ては作れます。".into());
                        }
                    }
                    new.kind = TargetKind::User;
                    new.target_user_id = Some(user.id.clone());
                    new.source_channel_id = Some(channel.clone());
                    new.creator_name = directory::user_by_id(app, actor)
                        .await?
                        .map(|u| u.user_name);
                    label = render::target_label(TargetKind::User, Some(&user.user_name));
                }
            }
        }
        if new.kind == TargetKind::SelfDm && dm.is_none() {
            return Ok(DM_REFUSED_TEXT.into());
        }
        // 作成と、作成者×チャンネルの許可の差し替えは同じトランザクションで確定する。古い許可はコミット後に
        // 取り消す（取り消す前に止まると古い許可は Zoo に残るが、使われはしない）。
        let (outcome, replaced) = match self
            .store
            .create_with_grant(&new, &self.settings.limits)
            .await
        {
            Ok(created) => created,
            Err(error) => {
                // ACK しないので Zoo が再送し、15 分のうちなら同じ許可で作れる。それを過ぎても作られなければ、
                // 保守が許可を取り消しに回す（プロセスが止まると忘れる。そのときは 400 日で失効する）。
                if let Some(grant) = &new_grant {
                    self.remember_unsaved_grant(&event.id, grant);
                }
                return Err(error.into());
            }
        };
        if let Some(old) = replaced {
            revoke_grants(app, &self.store, &[old]).await;
        }
        match (&outcome, &new_grant) {
            // 作成済み（差し替え済み）。再送は、同じ許可を使う作成済みの行がある。
            (Created::Created { .. } | Created::Existing { .. }, _) | (_, None) => {}
            // 取り消しが始まっている許可（取り消しは保守が続ける）。
            (Created::GrantRevoked, _) => {}
            // 上限で断った: 取った許可を残さない（インストールごとの上限 1000 件を使い切らないため）。
            (_, Some(grant)) => revoke_grants(app, &self.store, std::slice::from_ref(grant)).await,
        }
        let limits = &self.settings.limits;
        let number = match outcome {
            Created::Created { number } | Created::Existing { number } => number,
            Created::ActiveLimit => {
                return Ok(format!(
                    "⚠️ 有効なリマインダーは {} 件までです。`/remind list` で整理してください。",
                    limits.active_per_creator
                ));
            }
            Created::RateLimit => {
                return Ok(format!(
                    "⚠️ 作成が続いています（1 分に {} 件、1 日に {} 件まで）。少し待ってください。",
                    limits.per_minute, limits.per_day
                ));
            }
            Created::UserTargetLimit => {
                return Ok(format!(
                    "⚠️ 他の人宛てのリマインダーは {} 件までです。",
                    limits.user_targets_per_creator
                ));
            }
            Created::ReceivedLimit | Created::Blocked => {
                return Ok("⚠️ この人にはリマインダーを作れません。".into());
            }
            Created::GrantRevoked => return Ok(GRANT_REVOKED_TEXT.into()),
        };
        self.wake.notify_one();
        let mut notes = Vec::new();
        if zone.defaulted {
            notes.push(render::default_time_zone_notice(&zone.name));
        }
        if new.kind == TargetKind::User {
            notes.push("相手には、zoobot との DM に届きます（相手は止められます）。".into());
        }
        if unverified_join {
            notes.push(
                "ℹ️ zoobot がこのチャンネルに参加していないと届きません（届かなかったときは DM で知らせます）。"
                    .into(),
            );
        }
        Ok(render::created(
            new.kind == TargetKind::Channel,
            number,
            &label,
            &new.content,
            &model::describe_schedule(&parsed.schedule),
            &zone.name,
            &notes,
        ))
    }

    /// `#name` で指した、実行したチャンネルと別のチャンネルを引く。zoobot が参加している（`channels` の Shape に
    /// 載る）チャンネルのうち、作成者もメンバーのものだけを返す。断るときは、その理由の文を返す。
    async fn named_channel(
        &self,
        app: &ZooApp,
        actor: &str,
        name: &str,
    ) -> Result<Result<directory::Channel, String>, HandleError> {
        let shown = zoo_app_sdk::plain(name);
        let not_found = format!(
            "⚠️ #{shown} が見つかりません。zoobot が参加していて、あなたもメンバーのチャンネルだけ指定できます（いま実行しているチャンネルは `here`、または `#` を付けた名前で指せます）。"
        );
        let mut lookup = directory::channel_by_name(app, name).await?;
        if lookup == ChannelLookup::Denied && self.refresh_for_scope(app).await {
            // 再承認で足された scope は、更新した資格情報から使える。
            lookup = directory::channel_by_name(app, name).await?;
        }
        let found = match lookup {
            ChannelLookup::Found(found) => found,
            ChannelLookup::NotFound => return Ok(Err(not_found)),
            ChannelLookup::Unknown | ChannelLookup::Denied => {
                return Ok(Err(format!(
                    "⚠️ zoobot がチャンネルを確かめられないため、#{shown} は指定できません（zoobot の権限が足りません。管理者に相談してください）。いま実行しているチャンネルは `here` で指定できます。"
                )));
            }
        };
        // 作成者が閲覧できないチャンネルの存在は伝えない。先にメンバーかを確かめ、非公開チャンネルのメンバー
        // 以外には、見つからないときと同じ返事にする（アーカイブ済み・DM かどうかも、メンバーにだけ伝える）。
        match directory::members(app, &found.id, &[actor]).await? {
            Membership::AllMembers => {}
            Membership::NotAllMembers | Membership::Unknown if found.is_private || found.is_dm => {
                return Ok(Err(not_found));
            }
            Membership::NotAllMembers => {
                return Ok(Err(format!(
                    "⚠️ あなたは #{shown} のメンバーではないため、作れません。"
                )));
            }
            Membership::Unknown => {
                return Ok(Err(format!(
                    "⚠️ zoobot が #{shown} のメンバーを確かめられないため、作れません（管理者に相談してください）。"
                )));
            }
        }
        if found.is_dm || found.archived {
            return Ok(Err(format!(
                "⚠️ #{shown} には作れません（DM、またはアーカイブ済みのチャンネルです）。"
            )));
        }
        Ok(Ok(found))
    }

    /// `channels:read` が資格情報に無いとき（再承認の前に発行した、期限内のアクセストークン）、資格情報を更新して
    /// 新しい scope を取り込む。更新は 10 分に 1 回まで（scope が本当に足りないときに、更新を繰り返さない）。
    /// 更新できたら `true`。
    async fn refresh_for_scope(&self, app: &ZooApp) -> bool {
        {
            let mut last = self
                .scope_refresh
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if last.is_some_and(|at| at.elapsed() < Duration::from_secs(600)) {
                return false;
            }
            *last = Some(Instant::now());
        }
        match app.refresh_credentials().await {
            Ok(()) => true,
            Err(error) => {
                tracing::info!(%error, "zoobot could not refresh its credentials for a new scope");
                false
            }
        }
    }

    /// チャンネル宛ての作成の結果を、実行したチャンネルの一時メッセージ（実行した本人だけに見える）で返す。
    /// 一時メッセージを表示できないクライアント（TUI・Android）でも結果が分かるように、Bot DM にも同じ内容を
    /// 通知なし（`silent`）で残す（ID はイベントから決めるので、再送でも 1 回だけ）。
    async fn reply_in_channel(
        &self,
        app: &ZooApp,
        event: &AppEvent,
        user: &str,
        text: &str,
        dm_unavailable: bool,
    ) -> Result<(), HandleError> {
        if let Some(path) = event.data_str("response_path") {
            match app
                .respond(
                    path,
                    &render::status(&render::fit(text, render::MAX_TEXT_CHARS)),
                )
                .await
            {
                Ok(_) => {}
                Err(error) => tracing::info!(
                    status = error.status().unwrap_or(0),
                    "zoobot could not send an ephemeral reply"
                ),
            }
        }
        if dm_unavailable {
            return Ok(());
        }
        match self
            .post_reply(app, event, user, "reply", text, None, false)
            .await
        {
            // DM に送れなくても、一時メッセージで結果は出している（再送しても直らないので、記録して終える）。
            Err(HandleError::Zoo(error)) if is_permanent(&error) => {
                tracing::warn!(
                    status = error.status().unwrap_or(0),
                    "zoobot could not copy the result to the bot DM"
                );
                Ok(())
            }
            other => other,
        }
    }

    /// `/remind` の返事。チャンネル宛ての作成（`to_channel`）は実行したチャンネルの一時メッセージ、それ以外は
    /// Bot DM。
    async fn answer(
        &self,
        app: &ZooApp,
        event: &AppEvent,
        user: &str,
        text: &str,
        to_channel: bool,
        dm_unavailable: bool,
    ) -> Result<(), HandleError> {
        if to_channel {
            self.reply_in_channel(app, event, user, text, dm_unavailable)
                .await
        } else {
            self.reply(app, event, user, "reply", text, None).await
        }
    }

    /// メッセージショートカット: いつ知らせるかの選択肢を Bot DM に出す（本文は受け取らない）。
    async fn shortcut(&self, app: &ZooApp, event: &AppEvent) -> Result<(), HandleError> {
        let Some(actor) = event.actor_id.clone() else {
            return Ok(());
        };
        if !self.allow(&actor) {
            return self
                .reply(
                    app,
                    event,
                    &actor,
                    "rate",
                    "⚠️ 操作が続いています。1 分ほど待ってください。",
                    None,
                )
                .await;
        }
        let message = event.data.get("message");
        let id = message.and_then(|m| m.get("id")).and_then(Value::as_str);
        let channel = message
            .and_then(|m| m.get("channel_id"))
            .and_then(Value::as_str);
        let (Some(id), Some(channel)) = (id.and_then(zoo_id), channel.and_then(zoo_id)) else {
            return self
                .reply(
                    app,
                    event,
                    &actor,
                    "reply",
                    "⚠️ このメッセージにはリマインダーを作れません。",
                    None,
                )
                .await;
        };
        // 選択肢のボタンも、作るリマインダーの届け先も Bot DM。開けなければ、ボタンの無い問いを出さずに理由を返す。
        if self.dm_if_open(app, &actor).await?.is_none() {
            return self
                .reply(app, event, &actor, "reply", DM_REFUSED_TEXT, None)
                .await;
        }
        let link = self.link(channel, id);
        let text = format!("⏰ [このメッセージ]({link}) をいつ知らせますか？");
        self.reply(
            app,
            event,
            &actor,
            "reply",
            &text,
            Some(&render::shortcut_buttons(id, channel)),
        )
        .await
    }

    fn link(&self, channel: &str, message: &str) -> String {
        let path = format!("/channels/{channel}?message={message}");
        match &self.settings.public_url {
            Some(base) => format!("{base}{path}"),
            None => path,
        }
    }

    /// ボタンの操作（`rm:` は発火の投稿、`rs:` はショートカットの選択肢）。
    async fn action(
        &self,
        app: &ZooApp,
        event: &AppEvent,
        action: &str,
    ) -> Result<(), HandleError> {
        let Some(actor) = event.actor_id.clone() else {
            return Ok(());
        };
        let Some(message) = event.data_str("message_id").map(str::to_owned) else {
            return Ok(());
        };
        let parts: Vec<&str> = action.split(':').collect();
        let creating = match parts.as_slice() {
            ["rs", ..] if parts.len() == 4 => true,
            ["rm", _, id] if Uuid::parse_str(id).is_ok() => false,
            _ => return Ok(()),
        };
        // ボタンの操作も、イベントごとに 1 回だけ行う（再送では状態を変えず、記録した結果を出し直す）。
        // 再送は操作の回数に数えない。選択肢の作成は、結果を記録する前に止まっていても作成の記録で答える。
        let recorded = match self.store.operation_reply(&event.id).await? {
            Some(previous) => Some(previous.unwrap_or_else(|| REPLAYED_TEXT.to_owned())),
            None if creating => self
                .store
                .created_number(&event.id)
                .await?
                .map(created_replay_text),
            None => None,
        };
        let status = match recorded {
            Some(status) => status,
            None => {
                if !self.allow(&actor) {
                    // ボタンは残し（押し直せるように）、待つように DM で知らせる。
                    return self
                        .reply(
                            app,
                            event,
                            &actor,
                            "rate",
                            "⚠️ 操作が続いています。1 分ほど待ってから、もう一度ボタンを押してください。",
                            None,
                        )
                        .await;
                }
                let store = self.store.for_event(&event.id);
                let status = match parts.as_slice() {
                    ["rs", choice, message_id, channel_id] => {
                        self.shortcut_choice(app, event, &actor, choice, message_id, channel_id)
                            .await?
                    }
                    ["rm", op, id] => {
                        let Ok(id) = Uuid::parse_str(id) else {
                            return Ok(());
                        };
                        self.reminder_action(&store, &actor, op, id, event).await?
                    }
                    _ => return Ok(()),
                };
                store.set_operation_reply(&event.id, &status).await?;
                status
            }
        };
        show_components(app, &message, &render::status(&status)).await?;
        Ok(())
    }

    async fn shortcut_choice(
        &self,
        app: &ZooApp,
        event: &AppEvent,
        actor: &str,
        choice: &str,
        message_id: &str,
        channel_id: &str,
    ) -> Result<String, HandleError> {
        let (Some((_, _, phrase)), Some(message), Some(channel)) = (
            render::SHORTCUT_CHOICES
                .iter()
                .find(|(key, _, _)| *key == choice),
            zoo_id(&render::decode_id(message_id)).map(str::to_owned),
            zoo_id(&render::decode_id(channel_id)).map(str::to_owned),
        ) else {
            return Ok("⚠️ この選択肢は使えません。".into());
        };
        // 選んだ時点でも、届け先の Bot DM を確かめる（選択肢を出した後に権限が変わったかもしれない）。
        // 開けなければ作らず、ボタンを理由に置き換える。
        if self.dm_if_open(app, actor).await?.is_none() {
            return Ok(DM_REFUSED_TEXT.into());
        }
        let zone = self.zone(actor, event.data_str("client_timezone")).await?;
        let now = event_time(event);
        let at = match parse_when(phrase, now, &zone.tz) {
            Ok(at) => at,
            Err(error) => return Ok(render::when_error(&error, &zone.tz)),
        };
        let (message, channel) = (message.as_str(), channel.as_str());
        let link = self.link(channel, message);
        let new = NewReminder {
            id: Uuid::new_v4(),
            creator_id: actor.to_owned(),
            kind: TargetKind::SelfDm,
            target_user_id: Some(actor.to_owned()),
            target_channel_id: None,
            post_grant_id: None,
            creator_name: None,
            content: format!("[このメッセージ]({link})"),
            source_event_id: Some(event.id.clone()),
            source_channel_id: Some(channel.to_owned()),
            source_message_id: Some(message.to_owned()),
            rule: None,
            time_zone: zone.name.clone(),
            first_fire_at: at.timestamp(),
        };
        Ok(
            match self.store.create(&new, &self.settings.limits).await? {
                Created::Created { number } | Created::Existing { number } => {
                    self.wake.notify_one();
                    let mut text =
                        format!("✅ #{number} {} に知らせます。", model::format_full(&at));
                    if zone.defaulted {
                        text.push('\n');
                        text.push_str(&render::default_time_zone_notice(&zone.name));
                    }
                    text
                }
                Created::ActiveLimit => "⚠️ 有効なリマインダーの上限に達しています。".into(),
                _ => "⚠️ 作成が続いています。少し待ってください。".into(),
            },
        )
    }

    async fn reminder_action(
        &self,
        store: &ReminderStore,
        actor: &str,
        op: &str,
        id: Uuid,
        event: &AppEvent,
    ) -> Result<String, HandleError> {
        let Some(r) = store.get(id).await? else {
            return Ok("このリマインダーは削除されています。".into());
        };
        // 受け取る人だけが操作できる（自分宛ては作成者、他人宛ては相手）。
        if r.target_user_id.as_deref() != Some(actor) || r.kind == TargetKind::Channel {
            return Ok("⚠️ このリマインダーは操作できません。".into());
        }
        let zone = self.zone(actor, event.data_str("client_timezone")).await?;
        let pressed = event_time(event);
        let snooze = |phrase: &str| parse_when(phrase, pressed, &zone.tz).ok();
        let label = format!("#{}", r.number);
        Ok(match op {
            "done" => {
                store.complete(r.id).await?;
                format!("✅ 完了にしました（{label}）。")
            }
            "s20" | "s1h" | "stm" => {
                let phrase = match op {
                    "s20" => "20分後",
                    "s1h" => "1時間後",
                    _ => "明日 9時",
                };
                let Some(at) = snooze(phrase) else {
                    return Ok("⚠️ スヌーズできませんでした。".into());
                };
                match store
                    .snooze(r.id, at.timestamp(), &self.settings.limits)
                    .await?
                {
                    Snoozed::Snoozed { .. } => {
                        self.wake.notify_one();
                        let mut text = format!(
                            "💤 {} にもう一度知らせます（{label}）。",
                            model::format_full(&at)
                        );
                        if zone.defaulted {
                            text.push('\n');
                            text.push_str(&render::default_time_zone_notice(&zone.name));
                        }
                        text
                    }
                    refused => snooze_refused(refused, &self.settings.limits),
                }
            }
            "block" if r.kind == TargetKind::User => {
                if !store
                    .block(actor, &r.creator_id, &self.settings.limits)
                    .await?
                {
                    return Ok(BLOCK_LIMIT_TEXT.into());
                }
                let name = r
                    .creator_name
                    .as_deref()
                    .map(|n| format!("@{n}"))
                    .unwrap_or_else(|| "この人".into());
                format!(
                    "🚫 {name} からのリマインダーを止めました。`/remind unblock {name}` で戻せます。"
                )
            }
            _ => "⚠️ この操作は使えません。".into(),
        })
    }
}

const BLOCK_LIMIT_TEXT: &str =
    "⚠️ 止められる人数の上限に達しています。`/remind unblock` で整理してください。";

/// スヌーズを断った理由。
fn snooze_refused(outcome: Snoozed, limits: &Limits) -> String {
    match outcome {
        Snoozed::Snoozed { .. } => String::new(),
        Snoozed::NotFound => "このリマインダーは削除されています。".into(),
        Snoozed::ActiveLimit => format!(
            "⚠️ 有効なリマインダーは {} 件までなので、完了済みのものを戻せません。`/remind list` で整理してください。",
            limits.active_per_creator
        ),
        Snoozed::UserTargetLimit => format!(
            "⚠️ 他の人宛てのリマインダーは {} 件までなので、戻せません。",
            limits.user_targets_per_creator
        ),
        Snoozed::Blocked | Snoozed::ReceivedLimit => "⚠️ このリマインダーは戻せません。".into(),
    }
}

/// メッセージ・チャンネルの ID（UUID の表記）。Zoo は `Uuid::parse_str` が受け付ける表記（大文字・
/// ハイフンなし・波括弧付き・`urn:uuid:`）を、受け取ったまま保存するので、正規化せずに元の文字列を使う。
/// 最も長い表記（`urn:uuid:` 付き）は 45 文字。
fn zoo_id(s: &str) -> Option<&str> {
    (s.len() <= 45 && Uuid::parse_str(s).is_ok()).then_some(s)
}

/// このイベントで取った投稿許可が取り消されていた（取り消しが始まっていた）ときの返事。
const GRANT_REVOKED_TEXT: &str = "⚠️ このチャンネルへの投稿の許可を使えなくなったため、作成していません。もう一度実行してください。";

/// 作成のイベントの再送で、返事を記録する前に止まっていたときの返事（作成済みの番号だけを答える）。
fn created_replay_text(number: i32) -> String {
    format!(
        "✅ #{number} は作成済みです（この操作は処理済みです）。`/remind list` で確かめられます。"
    )
}

/// 処理済みの操作の再送で、記録した返事が無いとき（記録の前に止まった）の返事。
const REPLAYED_TEXT: &str =
    "✅ この操作は処理済みです。`/remind list` で今の状態を確かめられます。";

/// 自分宛ての届け先（zoobot との DM）を開けないときの返事。
const DM_REFUSED_TEXT: &str = "⚠️ zoobot との DM を開けないため、自分宛てのリマインダーは作れません（zoobot の権限か、DM の設定を管理者に確かめてください）。チャンネル宛て（`/remind here …`）は作れます。";

/// 再送しても直らない Zoo の拒否（権限・相手の状態・入力・投稿の削除・チャンネルのアーカイブ・ID の衝突）。
/// 一時的な失敗（通信・5xx・429）と分ける唯一の判定で、返事・ボタンの表示・発火・失敗の通知で使う。
/// App の再承認待ち（403 `APP_PENDING_APPROVAL`。[`awaiting_approval`]）は、承認の後に通るので含めない。
pub(crate) fn is_permanent(error: &SdkError) -> bool {
    matches!(error.status(), Some(400 | 403 | 404 | 409 | 410 | 422)) && !awaiting_approval(error)
}

/// 保存した Bot DM が使えない（403・404。App の無効化と再承認で DM が変わったなど）ので、開き直すべきか。
/// 再承認待ちの 403 は DM の問題ではないので開き直さない（承認の後に同じ DM へ送る）。
pub(crate) fn dm_unusable(error: &SdkError) -> bool {
    matches!(error.status(), Some(403 | 404)) && !awaiting_approval(error)
}

/// 記録した結果を、投稿の部品（ボタン）に出す。投稿が消された・見えなくなったなど、永続的に拒まれたら
/// ログに残して済んだことにする（結果は記録済み。エラーにすると ACK されず、再送のたびに同じ拒否を繰り返す）。
/// 一時的な失敗はエラーにする（ACK せず、再送で記録済みの結果を出し直す）。
pub(crate) async fn show_components(
    app: &ZooApp,
    message: &str,
    document: &Document,
) -> Result<(), SdkError> {
    match app.set_components(message, document).await {
        Ok(_) => Ok(()),
        Err(error) if is_permanent(&error) => {
            tracing::info!(
                status = error.status().unwrap_or(0),
                code = error.api().and_then(|e| e.code()).unwrap_or(""),
                "zoobot could not update the message components; the result is already recorded"
            );
            Ok(())
        }
        Err(error) => Err(error),
    }
}

/// 日時だけの指定（スヌーズ・ショートカットの「20分後」など）を読む。繰り返しなら最初の回。
///
/// [`schedule::parse`] は「本文 日時」の形だけを読み、本文の無い入力は `EmptyMessage` にするので、
/// 日時の語にならない仮の本文を前に置いて読む。`phrase` に日時以外の語があれば（本文が仮の本文と
/// 違えば）、日時を読めなかったとする。
pub fn parse_when(phrase: &str, now: Timestamp, tz: &TimeZone) -> Result<Zoned, ScheduleError> {
    const PLACEHOLDER: &str = "※";
    if phrase.trim().is_empty() {
        return Err(ScheduleError::Empty);
    }
    let parsed = schedule::parse(&format!("{PLACEHOLDER} {phrase}"), now, tz)?;
    if parsed.message != PLACEHOLDER {
        return Err(ScheduleError::NotFound);
    }
    Ok(parsed.schedule.first().clone())
}

/// コマンド・ボタンの日時の基準（「20分後」など）。配信が遅れても再送されても同じ予定になるよう、
/// 処理した時刻ではなく操作した時刻（`occurred_at`）にする。未来の値・24 時間（Zoo が再送する期間）より
/// 古い値・読めない値は、処理した時刻にする。
pub fn event_time(event: &AppEvent) -> Timestamp {
    let now = Timestamp::now();
    match event.occurred_at.parse::<Timestamp>() {
        Ok(at) if at <= now && now.as_second() - at.as_second() <= 86_400 => at,
        _ => now,
    }
}

/// 使われなくなった投稿許可を取り消す。どの経路（差し替え・上限で断った作成・削除・退会・保持期間切れ・
/// 取り消し直し）も、Zoo に送る前に [`ReminderStore::begin_grant_revocation`] で、採用されていないことを確かめて
/// `reminder_grant_revocations` に記録する（採用と同じ lock の下。採用されていれば取り消さない）。取り消せなかった
/// もの（404 以外の失敗。通信・5xx・App の再承認待ち）は行が残り、保守（[`retry_grant_revocations`]）が取り消し
/// 直す（Zoo の許可はインストールごとに 1,000 件・400 日なので、取り消せなかった許可で枠を使い切らない）。
pub async fn revoke_grants(app: &ZooApp, store: &ReminderStore, grants: &[String]) {
    if let Err(error) = revoke_recorded(app, store, grants, || false).await {
        tracing::warn!(error = %error, "zoobot could not record post grants to revoke");
    }
}

/// 採用されていないことを確かめて記録してから取り消し、取り消せた・既に無い（404）ものに印を付ける。
/// 記録できなかった（DB の失敗）許可は取り消さない（採用と順序を付けられないため。残った許可は 400 日で失効）。
async fn revoke_recorded(
    app: &ZooApp,
    store: &ReminderStore,
    grants: &[String],
    halted: impl Fn() -> bool,
) -> Result<(), sqlx::Error> {
    let mut begun = Vec::new();
    for grant in grants {
        if halted() {
            break;
        }
        if store.begin_grant_revocation(grant).await? {
            begun.push(grant.clone());
        }
    }
    let (done, _) = revoke_until(app, &begun, halted).await;
    store.grant_revocations_done(&done).await
}

/// 残した取り消しをやり直す（保守のループから呼ぶ。発火とは別のタスクなので、遅くても発火を待たせない）。
/// 取り消せた・既に無い（404）ものを表から消す。`halted` が真になったら（停止・切断）、残りは次の保守に回す。
pub async fn retry_grant_revocations(
    app: &ZooApp,
    store: &ReminderStore,
    halted: impl Fn() -> bool,
) -> Result<(), sqlx::Error> {
    // 1 日を過ぎた取り消し済みの印は、残りが無くなるまで `REVOCATION_BATCH` 行ずつ消す（1 回の SQL は
    // `REVOCATION_BATCH` 行まで。印は作成を断った操作などで 1 日に `REVOCATION_BATCH` 件を超えて増えうるので、
    // 1 回だけでは前日の分が残り続ける）。止まったら、残りは次の保守に回す。
    while !halted()
        && store
            .purge_revoked_grant_marks(store::REVOCATION_BATCH)
            .await?
            == store::REVOCATION_BATCH as u64
    {}
    let grants = store
        .claim_grant_revocations(store::REVOCATION_BATCH)
        .await?;
    if grants.is_empty() {
        return Ok(());
    }
    revoke_recorded(app, store, &grants, halted).await
}

/// 取り消す。`halted` が真になったら、残りは試さずに「取り消せなかった」に入れる。
async fn revoke_until(
    app: &ZooApp,
    grants: &[String],
    halted: impl Fn() -> bool,
) -> (Vec<String>, Vec<String>) {
    let (mut done, mut failed) = (Vec::new(), Vec::new());
    for grant in grants {
        if halted() {
            failed.push(grant.clone());
            continue;
        }
        match app.revoke_post_grant(grant).await {
            Ok(_) => done.push(grant.clone()),
            Err(error) if error.status() == Some(404) => done.push(grant.clone()),
            Err(error) => {
                tracing::warn!(
                    status = error.status().unwrap_or(0),
                    code = error.api().and_then(|e| e.code()).unwrap_or(""),
                    "zoobot could not revoke a post grant; it will retry"
                );
                failed.push(grant.clone());
            }
        }
    }
    (done, failed)
}

fn command_label(command: &Command) -> &'static str {
    match command {
        Command::Help => "help",
        Command::List(_) => "list",
        Command::Done(_) => "done",
        Command::Snooze { .. } => "snooze",
        Command::Delete(_) => "delete",
        Command::TimeZone(_) => "tz",
        Command::Block(_) => "block",
        Command::Unblock(_) => "unblock",
        Command::Create {
            target: Target::Me, ..
        } => "create_self",
        Command::Create {
            target: Target::Here | Target::Channel(_),
            ..
        } => "create_channel",
        Command::Create {
            target: Target::User(_),
            ..
        } => "create_user",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reminders() -> Reminders {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://localhost/unused")
            .unwrap();
        Reminders::new(
            ReminderStore::new(pool),
            Settings {
                default_time_zone: "Asia/Tokyo".into(),
                public_url: Some("https://zoo.example".into()),
                limits: Limits::default(),
            },
            Metrics::new(),
        )
    }

    #[tokio::test]
    async fn limits_operations_per_user_per_minute() {
        let r = reminders();
        for _ in 0..COMMANDS_PER_MINUTE {
            assert!(r.allow("u"));
        }
        assert!(!r.allow("u"));
        assert!(r.allow("v"));
    }

    #[tokio::test]
    async fn links_use_the_public_url_when_set() {
        let r = reminders();
        assert_eq!(r.link("c", "m"), "https://zoo.example/channels/c?message=m");
    }

    /// 本文にメンションが入っていても、本文はそのまま残り、日時は末尾から読む。
    #[test]
    fn mentions_in_the_body_stay_in_the_body() {
        let tz = TimeZone::get("Asia/Tokyo").unwrap();
        let now = "2026-12-15T18:37:00+09:00"
            .parse::<jiff::Timestamp>()
            .unwrap();
        for (rest, body) in [
            ("@kashu test 18:39", "@kashu test"),
            ("@kashu @alice 資料 明日9時", "@kashu @alice 資料"),
            ("＠kashu test 18:39", "＠kashu test"),
        ] {
            let parsed = schedule::parse(rest, now, &tz).unwrap();
            assert_eq!(parsed.message, body, "{rest}");
        }
    }

    #[test]
    fn dates_alone_are_read_for_snoozes_and_shortcuts() {
        let tz = TimeZone::get("Asia/Tokyo").unwrap();
        let now: Timestamp = "2026-12-13T01:00:00Z".parse().unwrap();
        let at = parse_when("1分後", now, &tz).unwrap();
        assert_eq!(at.timestamp().as_second() - now.as_second(), 60);
        // ショートカットとボタンの選択肢は、どれも日時だけで読める。
        for (_, _, phrase) in render::SHORTCUT_CHOICES {
            assert!(parse_when(phrase, now, &tz).is_ok(), "{phrase}");
        }
        for phrase in ["20分後", "1時間後", "明日 9時"] {
            assert!(parse_when(phrase, now, &tz).is_ok(), "{phrase}");
        }
        // 日時のほかに語がある・空・読めない。
        assert_eq!(
            parse_when("買い物 1分後", now, &tz),
            Err(ScheduleError::NotFound)
        );
        assert_eq!(parse_when(" ", now, &tz), Err(ScheduleError::Empty));
        assert_eq!(
            parse_when("そのうち", now, &tz),
            Err(ScheduleError::NotFound)
        );
    }

    /// #1023 の境界の規則（漢数字の日付、日時ではない語の途中から読み直さない、終わりのある繰り返し）も、
    /// 仮の本文を前に置く読み方で、そのまま効く。
    #[test]
    fn dates_alone_follow_the_schedule_boundary_rules() {
        use crate::schedule::Unsupported;
        let tz = TimeZone::get("Asia/Tokyo").unwrap();
        let now: Timestamp = "2026-12-13T01:00:00Z".parse().unwrap();
        let at = parse_when("十二月二十五日午後三時", now, &tz).unwrap();
        assert_eq!(
            at.strftime("%Y-%m-%d %H:%M").to_string(),
            "2026-12-25 15:00"
        );
        for phrase in ["深夜", "昨夜", "先月末", "14:05:00", "10-11時"] {
            assert_eq!(
                parse_when(phrase, now, &tz),
                Err(ScheduleError::NotFound),
                "{phrase}"
            );
        }
        assert_eq!(
            parse_when("every day until friday at 5pm", now, &tz),
            Err(ScheduleError::Unsupported(Unsupported::RepeatRange))
        );
        // 範囲は終わりの時刻だけの予定にしない。繰り返しと日付が隣り合うのは重なり。3 つ以上の時刻は 1 つにしない。
        for phrase in [
            "10〜11時",
            "10時から11時",
            "10時〜午後3時",
            "10am-11am",
            "月曜〜金曜",
        ] {
            assert_eq!(
                parse_when(phrase, now, &tz),
                Err(ScheduleError::NotFound),
                "{phrase}"
            );
        }
        assert_eq!(
            parse_when("毎日 月曜 9時", now, &tz),
            Err(ScheduleError::Conflict)
        );
        assert_eq!(
            parse_when("9時、13時、17時", now, &tz),
            Err(ScheduleError::Unsupported(Unsupported::MultipleTimes))
        );
        let at = parse_when("every other week on monday at 9am", now, &tz).unwrap();
        assert_eq!(
            at.strftime("%Y-%m-%d %H:%M").to_string(),
            "2026-12-14 09:00"
        );
        // 重なりの返事は、利用者向けの文になる。
        let text = render::when_error(&ScheduleError::Conflict, &tz);
        assert!(text.contains("重なっています"), "{text}");
    }
}
