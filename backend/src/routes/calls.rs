use std::{collections::HashMap, convert::Infallible, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    response::sse::{Event, KeepAlive, Sse},
    routing::{get, post},
};
use futures_util::Stream;
use serde::{Deserialize, Serialize};
use tokio::sync::{RwLock, mpsc};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    call_invites,
    call_sfu::{CallSfu, RoomMode},
    error::AppError,
    models::{Channel, ChannelUser},
    push,
    state::AppState,
};

pub const MAX_CALL_PARTICIPANTS: usize = 6;
/// 単一シグナル（SDP/ICE）の安全な上限（メタデータ込みで NOTIFY 上限を超えない値）
pub const MAX_SIGNAL_PAYLOAD_SIZE: usize = 6500;
/// PostgreSQL NOTIFY ペイロード上限 (8000 bytes) に対する安全な上限
pub const MAX_NOTIFY_PAYLOAD_BYTES: usize = 7500;
pub const CALL_PRESENCE_TTL_SECONDS: u64 = 30;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CallParticipant {
    pub session_id: Uuid,
    pub user_id: String,
    pub user_name: String,
    pub display_name: String,
    pub is_muted: bool,
    pub joined_at: String,
    /// The client can carry camera and screen video in mesh rooms (`?video=1`). Peers add video m-lines
    /// only when both sides can. `default` keeps events from replicas that predate these fields readable.
    #[serde(default)]
    pub video_capable: bool,
    #[serde(default)]
    pub is_video_on: bool,
    #[serde(default)]
    pub is_screen_sharing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublicCallParticipant {
    pub user_id: String,
    pub user_name: String,
    pub display_name: String,
    pub is_muted: bool,
    pub joined_at: String,
    #[serde(default)]
    pub is_video_on: bool,
    #[serde(default)]
    pub is_screen_sharing: bool,
}

impl From<&CallParticipant> for PublicCallParticipant {
    fn from(p: &CallParticipant) -> Self {
        Self {
            user_id: p.user_id.clone(),
            user_name: p.user_name.clone(),
            display_name: p.display_name.clone(),
            is_muted: p.is_muted,
            joined_at: p.joined_at.clone(),
            is_video_on: p.is_video_on,
            is_screen_sharing: p.is_screen_sharing,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CallStatusResponse {
    pub is_active: bool,
    pub channel_id: String,
    pub participant_count: usize,
    pub participants: Vec<PublicCallParticipant>,
    pub max_participants: usize,
    pub ice_servers: serde_json::Value,
    pub mode: RoomMode,
}

#[derive(Debug, Clone, Serialize)]
pub struct ActiveCallSummary {
    pub channel_id: String,
    pub participant_count: usize,
    pub participants: Vec<PublicCallParticipant>,
}

#[derive(Debug, Deserialize)]
pub struct SignalPayload {
    pub session_id: Uuid,
    pub target_session_id: Uuid,
    pub signal: serde_json::Value,
}

#[derive(Debug, Deserialize)]
pub struct UpdateStatePayload {
    pub session_id: Uuid,
    pub is_muted: bool,
    /// Omitted by clients that predate video; the stored value is kept then.
    #[serde(default)]
    pub is_video_on: Option<bool>,
    #[serde(default)]
    pub is_screen_sharing: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct HeartbeatPayload {
    pub session_id: Uuid,
}

#[derive(Debug, Deserialize)]
pub struct LeavePayload {
    pub session_id: Uuid,
}

#[derive(Debug, Deserialize)]
pub struct StreamQuery {
    pub session_id: Uuid,
    /// `1` なら、このクライアントは SFU に対応している（docs/calls-sfu.md）。古いクライアントは付けない。
    #[serde(default)]
    pub sfu: Option<String>,
    /// `1` なら、このクライアントは mesh の部屋でカメラと画面の映像を送受信できる（docs/calls.md）。
    #[serde(default)]
    pub video: Option<String>,
}

impl StreamQuery {
    pub fn sfu_capable(&self) -> bool {
        matches!(self.sfu.as_deref(), Some("1" | "true"))
    }

    pub fn video_capable(&self) -> bool {
        matches!(self.video.as_deref(), Some("1" | "true"))
    }
}

/// Cloudflare Realtime にある音声トラック。`id` を `sfu/cf/pull` に渡す。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SfuTrackInfo {
    pub id: String,
    pub session_id: Uuid,
    pub source: String,
    /// 公開の世代。Cloudflare のセッションと track 名と、bridge の push の ID から作る
    /// （`left(md5(cf_session_id || '/' || track_name || '/' || COALESCE(bridge_publish_id, '')), 12)`）。
    /// 同じ `id` のまま別のセッションで公開し直すと変わるので、pull する側は、変わったら pull し直す。
    pub rev: String,
}

#[derive(Debug, Clone)]
pub enum CallServerEvent {
    RoomState {
        participants: Vec<CallParticipant>,
        max_participants: usize,
        ice_servers: serde_json::Value,
        mode: RoomMode,
        epoch: i64,
    },
    /// 部屋が SFU モードに切り替わった。
    ModeChanged {
        mode: RoomMode,
        epoch: i64,
        max_participants: Option<usize>,
    },
    /// Cloudflare Realtime のトラック一覧が変わった。`version` が手元より古いものは捨てる。
    SfuTracks {
        epoch: i64,
        version: i64,
        tracks: Vec<SfuTrackInfo>,
    },
    /// LiveKit にいる人は、`sfu/join` をやり直す（bridge がないときに Cloudflare の人が来た）。
    SfuReassign {
        epoch: i64,
    },
    ParticipantJoined {
        participant: CallParticipant,
    },
    ParticipantLeft {
        session_id: Uuid,
        user_id: String,
    },
    ParticipantUpdated {
        participant: CallParticipant,
    },
    Signal {
        from_session_id: Uuid,
        signal: serde_json::Value,
    },
}

impl CallServerEvent {
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::RoomState { .. } => "room_state",
            Self::ParticipantJoined { .. } => "participant_joined",
            Self::ParticipantLeft { .. } => "participant_left",
            Self::ParticipantUpdated { .. } => "participant_updated",
            Self::Signal { .. } => "signal",
            Self::ModeChanged { .. } => "mode_changed",
            Self::SfuTracks { .. } => "sfu_tracks",
            Self::SfuReassign { .. } => "sfu_reassign",
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        match self {
            Self::RoomState {
                participants,
                max_participants,
                ice_servers,
                mode,
                epoch,
            } => serde_json::json!({
                "participants": participants,
                "max_participants": max_participants,
                "ice_servers": ice_servers,
                "mode": mode,
                "epoch": epoch,
            }),
            Self::ModeChanged {
                mode,
                epoch,
                max_participants,
            } => serde_json::json!({
                "mode": mode,
                "epoch": epoch,
                "max_participants": max_participants,
            }),
            Self::SfuTracks {
                epoch,
                version,
                tracks,
            } => serde_json::json!({
                "epoch": epoch,
                "version": version,
                "tracks": tracks,
            }),
            Self::SfuReassign { epoch } => serde_json::json!({ "epoch": epoch }),
            Self::ParticipantJoined { participant } => serde_json::json!({
                "participant": participant,
            }),
            Self::ParticipantLeft {
                session_id,
                user_id,
            } => serde_json::json!({
                "session_id": session_id,
                "user_id": user_id,
            }),
            Self::ParticipantUpdated { participant } => serde_json::json!({
                "participant": participant,
            }),
            Self::Signal {
                from_session_id,
                signal,
            } => serde_json::json!({
                "from_session_id": from_session_id,
                "signal": signal,
            }),
        }
    }
}

/// PostgreSQL LISTEN/NOTIFY による全レプリカ間ブロードキャスト用イベント
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum CallDistributedEvent {
    #[serde(rename = "signal")]
    Signal {
        channel_id: String,
        target_session_id: Uuid,
        from_session_id: Uuid,
        signal: serde_json::Value,
    },
    #[serde(rename = "participant_joined")]
    ParticipantJoined {
        channel_id: String,
        participant: CallParticipant,
    },
    #[serde(rename = "participant_left")]
    ParticipantLeft {
        channel_id: String,
        session_id: Uuid,
        user_id: String,
    },
    #[serde(rename = "participant_updated")]
    ParticipantUpdated {
        channel_id: String,
        participant: CallParticipant,
    },
    #[serde(rename = "room_closed")]
    RoomClosed { channel_id: String },
    #[serde(rename = "mode_changed")]
    ModeChanged {
        channel_id: String,
        mode: RoomMode,
        epoch: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_participants: Option<usize>,
    },
    /// 一覧そのものは載せない（NOTIFY の上限 8000 バイトを超えるため）。受けた各レプリカが DB から読む。
    #[serde(rename = "sfu_tracks_changed")]
    SfuTracksChanged {
        channel_id: String,
        epoch: i64,
        version: i64,
    },
    #[serde(rename = "sfu_reassign")]
    SfuReassign { channel_id: String, epoch: i64 },
    /// SFU に割り当てた人が退出した（`call_sfu_departures` に行がある）。
    #[serde(rename = "sfu_departed")]
    SfuDeparted,
}

struct LocalSession {
    channel_id: String,
    #[allow(dead_code)]
    user_id: String,
    sender: mpsc::Sender<CallServerEvent>,
}

/// SFU の worker を起こすための通知（SFU が有効なときだけ設定する）。
#[derive(Clone)]
struct SfuWakers {
    departures: Arc<tokio::sync::Notify>,
    bridge: Arc<tokio::sync::Notify>,
}

#[derive(Clone)]
pub struct CallRegistry {
    sfu_wakers: Arc<std::sync::OnceLock<SfuWakers>>,
    local_sessions: Arc<RwLock<HashMap<Uuid, LocalSession>>>,
    db: Arc<RwLock<Option<toasty::Db>>>,
    is_listening: Arc<std::sync::atomic::AtomicBool>,
    listener_epoch: Arc<std::sync::atomic::AtomicU64>,
    active_listener_generation: Arc<std::sync::atomic::AtomicU64>,
}

impl Default for CallRegistry {
    fn default() -> Self {
        Self {
            sfu_wakers: Arc::new(std::sync::OnceLock::new()),
            local_sessions: Arc::new(RwLock::new(HashMap::new())),
            db: Arc::new(RwLock::new(None)),
            is_listening: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            listener_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            active_listener_generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        }
    }
}

impl CallRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_sfu_wakers(
        &self,
        departures: Arc<tokio::sync::Notify>,
        bridge: Arc<tokio::sync::Notify>,
    ) {
        let _ = self.sfu_wakers.set(SfuWakers { departures, bridge });
    }

    fn wake_bridge(&self) {
        if let Some(w) = self.sfu_wakers.get() {
            w.bridge.notify_waiters();
        }
    }

    /// 同じチャンネルのローカル SSE セッションへ配る。送れなかった（キューが満杯か閉じた）セッションは、
    /// 既存のイベントと同じく切断して退出させる。
    async fn broadcast_local(
        &self,
        channel_id: &str,
        event: CallServerEvent,
        except: Option<Uuid>,
    ) {
        let mut failed_sessions = Vec::new();
        {
            let sessions = self.local_sessions.read().await;
            for (sid, session) in sessions.iter() {
                if session.channel_id == channel_id
                    && Some(*sid) != except
                    && let Err(e) = session.sender.try_send(event.clone())
                {
                    tracing::warn!(
                        session_id = %sid,
                        "Failed to deliver {} to local session (queue full or closed): {e}",
                        event.event_type()
                    );
                    failed_sessions.push((*sid, session.user_id.clone()));
                }
            }
        }
        if failed_sessions.is_empty() {
            return;
        }
        let mut write_sessions = self.local_sessions.write().await;
        for (sid, _) in &failed_sessions {
            write_sessions.remove(sid);
        }
        drop(write_sessions);
        if let Some(mut db) = self.get_db().await {
            for (sid, uid) in failed_sessions {
                let _ =
                    Self::delete_session_and_notify(&mut db, channel_id, &sid, Some(&uid)).await;
            }
        }
    }

    async fn has_local_sessions(&self, channel_id: &str) -> bool {
        self.local_sessions
            .read()
            .await
            .values()
            .any(|s| s.channel_id == channel_id)
    }

    pub fn is_listening(&self) -> bool {
        self.is_listening.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn active_listener_generation(&self) -> u64 {
        self.active_listener_generation
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn set_listening(&self, val: bool) {
        self.is_listening
            .store(val, std::sync::atomic::Ordering::SeqCst);
        if val {
            let next_gen = self
                .listener_epoch
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            self.active_listener_generation
                .store(next_gen, std::sync::atomic::Ordering::SeqCst);
        } else {
            self.active_listener_generation
                .store(0, std::sync::atomic::Ordering::SeqCst);
        }
    }

    pub async fn set_db(&self, db: toasty::Db) {
        *self.db.write().await = Some(db);
    }

    pub async fn get_db(&self) -> Option<toasty::Db> {
        self.db.read().await.clone()
    }

    /// PostgreSQL の LISTEN zoo_call_events を別タスクで実行し、
    /// 受信した通知をローカルセッションへディスパッチする。
    pub fn start_listener(&self, database_url: String) {
        let registry = self.clone();
        tokio::spawn(async move {
            loop {
                registry.set_listening(false);
                tracing::debug!("Connecting to PostgreSQL for call signaling LISTEN...");
                match crate::db::connect_raw_listener(&database_url).await {
                    Ok(mut listener) => {
                        if let Err(e) = listener
                            .client
                            .batch_execute("LISTEN zoo_call_events")
                            .await
                        {
                            tracing::warn!("Failed to execute LISTEN zoo_call_events: {e}");
                            registry.set_listening(false);
                            registry
                                .terminate_all_local_sessions("Failed to execute LISTEN")
                                .await;
                        } else {
                            tracing::info!("Subscribed to PostgreSQL channel zoo_call_events");
                            registry.set_listening(true);
                            while let Some(notification) = listener.notifications.recv().await {
                                if notification.channel() == "zoo_call_events" {
                                    registry
                                        .dispatch_distributed_event(notification.payload())
                                        .await;
                                }
                            }
                            tracing::warn!("PostgreSQL notification stream ended");
                            registry.set_listening(false);
                            registry
                                .terminate_all_local_sessions(
                                    "PostgreSQL notification stream ended",
                                )
                                .await;
                        }
                    }
                    Err(e) => {
                        tracing::warn!("Failed to connect to PostgreSQL for LISTEN: {e}");
                    }
                }
                registry.set_listening(false);
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }

    /// 期限切れセッションの定期スイープタスクを起動
    pub fn start_sweeper(&self, mut db: toasty::Db) {
        let registry = self.clone();
        let db_for_set = db.clone();
        let db_for_invites = db.clone();
        tokio::spawn(async move {
            registry.set_db(db_for_set).await;
            let mut interval = tokio::time::interval(Duration::from_secs(10));
            loop {
                interval.tick().await;
                if let Err(e) = Self::sweep_stale_presence(&mut db).await {
                    tracing::warn!("Failed to sweep stale call presence: {e}");
                }
            }
        });
        // 招待の期限は 30 秒と短いので、presence より短い間隔で見る。
        let mut invite_db = db_for_invites;
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(3));
            loop {
                interval.tick().await;
                if let Err(e) = call_invites::sweep(&mut invite_db).await {
                    tracing::warn!("Failed to sweep call invites: {e}");
                }
            }
        });
    }

    /// DB 上の期限切れセッションを検出し削除・通知する ([P1] アトミック整合性保証)
    pub async fn sweep_stale_presence(db: &mut toasty::Db) -> Result<(), AppError> {
        let mut tx = db.transaction().await?;
        toasty::sql::statement(
            "WITH deleted AS (
                 DELETE FROM call_presence
                 WHERE ctid IN (
                     SELECT ctid FROM call_presence
                     WHERE expires_at <= statement_timestamp()
                     LIMIT 100 FOR UPDATE SKIP LOCKED
                 )
                 RETURNING channel_id, session_id, user_id
             )
             SELECT pg_notify(
                 'zoo_call_events',
                 json_build_object(
                     'type', 'participant_left',
                     'channel_id', channel_id,
                     'session_id', session_id,
                     'user_id', user_id
                 )::text
             )
             FROM deleted",
        )
        .exec(&mut tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// 受信した分散イベントを、このインスタンス内のローカル SSE クライアントへ配送する
    pub async fn dispatch_distributed_event(&self, payload: &str) {
        let event: CallDistributedEvent = match serde_json::from_str(payload) {
            Ok(ev) => ev,
            Err(e) => {
                tracing::warn!("Failed to parse distributed call event: {e}, payload: {payload}");
                return;
            }
        };

        match event {
            CallDistributedEvent::Signal {
                channel_id,
                target_session_id,
                from_session_id,
                signal,
            } => {
                let sessions = self.local_sessions.read().await;
                if let Some(target) = sessions.get(&target_session_id) {
                    // チャンネル ID が一致していることを必ず照合（[P1] 越境配送防止）
                    if target.channel_id != channel_id {
                        tracing::warn!(
                            target_session_id = %target_session_id,
                            event_channel = %channel_id,
                            session_channel = %target.channel_id,
                            "Signal channel mismatch: ignoring signal"
                        );
                        return;
                    }

                    let sse_event = CallServerEvent::Signal {
                        from_session_id,
                        signal,
                    };
                    if let Err(e) = target.sender.try_send(sse_event) {
                        tracing::warn!(
                            target_session_id = %target_session_id,
                            channel_id = %channel_id,
                            "Failed to deliver signal to local session (queue full or closed): {e}. Terminating stale session."
                        );
                        // 宛先セッションのバッファ満杯時は不通セッションを切断・強制退出（[P2] アトミック削除＆通知）
                        let dropped_user_id = target.user_id.clone();
                        drop(sessions);

                        let mut write_sessions = self.local_sessions.write().await;
                        write_sessions.remove(&target_session_id);
                        drop(write_sessions);

                        if let Some(mut db) = self.get_db().await {
                            let _ = Self::delete_session_and_notify(
                                &mut db,
                                &channel_id,
                                &target_session_id,
                                Some(&dropped_user_id),
                            )
                            .await;
                        }
                    }
                }
            }
            CallDistributedEvent::ParticipantJoined {
                channel_id,
                participant,
            } => {
                self.wake_bridge();
                let mut failed_sessions = Vec::new();
                {
                    let sessions = self.local_sessions.read().await;
                    let sse_event = CallServerEvent::ParticipantJoined {
                        participant: participant.clone(),
                    };
                    for (sid, session) in sessions.iter() {
                        if session.channel_id == channel_id
                            && *sid != participant.session_id
                            && let Err(e) = session.sender.try_send(sse_event.clone())
                        {
                            tracing::warn!(
                                session_id = %sid,
                                "Failed to deliver ParticipantJoined to local session (queue full or closed): {e}"
                            );
                            failed_sessions.push((*sid, session.user_id.clone()));
                        }
                    }
                }
                if !failed_sessions.is_empty() {
                    let mut write_sessions = self.local_sessions.write().await;
                    for (sid, _) in &failed_sessions {
                        write_sessions.remove(sid);
                    }
                    drop(write_sessions);

                    if let Some(mut db) = self.get_db().await {
                        for (sid, uid) in failed_sessions {
                            let _ = Self::delete_session_and_notify(
                                &mut db,
                                &channel_id,
                                &sid,
                                Some(&uid),
                            )
                            .await;
                        }
                    }
                }
            }
            CallDistributedEvent::ParticipantLeft {
                channel_id,
                session_id,
                user_id,
            } => {
                self.wake_bridge();
                let sse_event = CallServerEvent::ParticipantLeft {
                    session_id,
                    user_id,
                };
                let mut failed_sessions = Vec::new();
                {
                    let sessions = self.local_sessions.read().await;
                    for (sid, session) in sessions.iter() {
                        if session.channel_id == channel_id
                            && *sid != session_id
                            && let Err(e) = session.sender.try_send(sse_event.clone())
                        {
                            tracing::warn!(
                                session_id = %sid,
                                "Failed to deliver ParticipantLeft to local session (queue full or closed): {e}"
                            );
                            failed_sessions.push((*sid, session.user_id.clone()));
                        }
                    }
                }
                let mut sessions = self.local_sessions.write().await;
                sessions.remove(&session_id);
                for (sid, _) in &failed_sessions {
                    sessions.remove(sid);
                }
                drop(sessions);

                if !failed_sessions.is_empty()
                    && let Some(mut db) = self.get_db().await
                {
                    for (sid, uid) in failed_sessions {
                        let _ =
                            Self::delete_session_and_notify(&mut db, &channel_id, &sid, Some(&uid))
                                .await;
                    }
                }
            }
            CallDistributedEvent::ParticipantUpdated {
                channel_id,
                participant,
            } => {
                let mut failed_sessions = Vec::new();
                {
                    let sessions = self.local_sessions.read().await;
                    let sse_event = CallServerEvent::ParticipantUpdated {
                        participant: participant.clone(),
                    };
                    for (sid, session) in sessions.iter() {
                        if session.channel_id == channel_id
                            && *sid != participant.session_id
                            && let Err(e) = session.sender.try_send(sse_event.clone())
                        {
                            tracing::warn!(
                                session_id = %sid,
                                "Failed to deliver ParticipantUpdated to local session (queue full or closed): {e}"
                            );
                            failed_sessions.push((*sid, session.user_id.clone()));
                        }
                    }
                }
                if !failed_sessions.is_empty() {
                    let mut write_sessions = self.local_sessions.write().await;
                    for (sid, _) in &failed_sessions {
                        write_sessions.remove(sid);
                    }
                    drop(write_sessions);

                    if let Some(mut db) = self.get_db().await {
                        for (sid, uid) in failed_sessions {
                            let _ = Self::delete_session_and_notify(
                                &mut db,
                                &channel_id,
                                &sid,
                                Some(&uid),
                            )
                            .await;
                        }
                    }
                }
            }
            CallDistributedEvent::RoomClosed { channel_id } => {
                let mut sessions = self.local_sessions.write().await;
                sessions.retain(|_, s| s.channel_id != channel_id);
                drop(sessions);
                self.wake_bridge();
            }
            CallDistributedEvent::ModeChanged {
                channel_id,
                mode,
                epoch,
                max_participants,
            } => {
                self.wake_bridge();
                self.broadcast_local(
                    &channel_id,
                    CallServerEvent::ModeChanged {
                        mode,
                        epoch,
                        max_participants,
                    },
                    None,
                )
                .await;
            }
            CallDistributedEvent::SfuReassign { channel_id, epoch } => {
                self.broadcast_local(&channel_id, CallServerEvent::SfuReassign { epoch }, None)
                    .await;
            }
            CallDistributedEvent::SfuTracksChanged {
                channel_id,
                epoch,
                version,
            } => {
                self.wake_bridge();
                if !self.has_local_sessions(&channel_id).await {
                    return;
                }
                let Some(mut db) = self.get_db().await else {
                    return;
                };
                // 通知の順番どおりに読めるとは限らない。版の古い一覧はクライアントが捨てる。
                match load_sfu_tracks(&mut db, &channel_id).await {
                    Ok(Some((cur_epoch, cur_version, tracks))) if cur_epoch == epoch => {
                        let event = CallServerEvent::SfuTracks {
                            epoch: cur_epoch,
                            version: cur_version.max(version),
                            tracks,
                        };
                        self.broadcast_local(&channel_id, event, None).await;
                    }
                    Ok(_) => {}
                    Err(e) => tracing::warn!("Failed to load SFU tracks: {e}"),
                }
            }
            CallDistributedEvent::SfuDeparted => {
                if let Some(w) = self.sfu_wakers.get() {
                    w.departures.notify_one();
                }
                self.wake_bridge();
            }
        }
    }

    /// ローカル宛先セッションのバッファが満杯かどうかを確認する
    pub async fn is_target_full(&self, session_id: &Uuid) -> bool {
        let sessions = self.local_sessions.read().await;
        if let Some(target) = sessions.get(session_id) {
            target.sender.capacity() == 0
        } else {
            false
        }
    }

    /// ローカルセッションを仮登録（既存エントリがあれば上書きを拒否）([P1])
    pub async fn try_register_local_session(
        &self,
        session_id: Uuid,
        channel_id: String,
        user_id: String,
        sender: mpsc::Sender<CallServerEvent>,
    ) -> Result<(), AppError> {
        let mut sessions = self.local_sessions.write().await;
        if sessions.contains_key(&session_id) {
            return Err(AppError::Conflict("Session ID is already in use".into()));
        }
        sessions.insert(
            session_id,
            LocalSession {
                channel_id,
                user_id,
                sender,
            },
        );
        Ok(())
    }

    /// ローカルセッションを登録
    pub async fn register_local_session(
        &self,
        session_id: Uuid,
        channel_id: String,
        user_id: String,
        sender: mpsc::Sender<CallServerEvent>,
    ) {
        let mut sessions = self.local_sessions.write().await;
        sessions.insert(
            session_id,
            LocalSession {
                channel_id,
                user_id,
                sender,
            },
        );
    }

    /// 登録者の一致を確認した上でローカルセッションを解除 ([P1])
    pub async fn unregister_local_session_if_user(&self, session_id: &Uuid, user_id: &str) {
        let mut sessions = self.local_sessions.write().await;
        if let Some(session) = sessions.get(session_id)
            && session.user_id == user_id
        {
            sessions.remove(session_id);
        }
    }

    /// ローカルセッションを解除
    pub async fn unregister_local_session(&self, session_id: &Uuid) {
        let mut sessions = self.local_sessions.write().await;
        sessions.remove(session_id);
    }

    /// PostgreSQL の pg_notify を発行して全インスタンスへイベントをブロードキャストする
    pub async fn notify_event(
        db: &toasty::Db,
        event: &CallDistributedEvent,
    ) -> Result<(), AppError> {
        let mut db = db.clone();
        let payload = serde_json::to_string(event).map_err(|e| AppError::Internal(e.into()))?;
        if payload.len() > MAX_NOTIFY_PAYLOAD_BYTES {
            tracing::warn!(
                payload_len = payload.len(),
                max_bytes = MAX_NOTIFY_PAYLOAD_BYTES,
                "Distributed call event payload exceeds PostgreSQL NOTIFY size limit"
            );
            return Err(AppError::BadRequest(format!(
                "Event payload size ({} bytes) exceeds limit of {} bytes",
                payload.len(),
                MAX_NOTIFY_PAYLOAD_BYTES
            )));
        }
        toasty::sql::statement("SELECT pg_notify('zoo_call_events', $1)")
            .bind(payload)
            .exec(&mut db)
            .await
            .map_err(AppError::from)?;
        Ok(())
    }

    /// チャンネル削除時にルームを破棄する ([P2] 削除と通知を単一 SQL でアトミックに実行)
    pub async fn close_room(&self, db: &toasty::Db, channel_id: &str) -> Result<(), AppError> {
        let mut sessions = self.local_sessions.write().await;
        sessions.retain(|_, s| s.channel_id != channel_id);
        drop(sessions);

        let mut db = db.clone();
        let query = "WITH deleted AS (
                         DELETE FROM call_presence
                         WHERE channel_id = $1
                         RETURNING channel_id
                     ),
                     notified_room AS (
                         SELECT pg_notify(
                             'zoo_call_events',
                             json_build_object(
                                 'type', 'room_closed',
                                 'channel_id', $1
                             )::text
                         )
                     )
                     SELECT count(*)::text
                     FROM notified_room
                     LEFT JOIN (SELECT count(*) AS del_cnt FROM deleted) d ON true";

        toasty::sql::query(query)
            .bind(channel_id.to_string())
            .exec(&mut db)
            .await?;

        Ok(())
    }

    /// 単一セッションの presence 削除と退出通知を単一 SQL でアトミックに実行する ([P2])
    pub async fn delete_session_and_notify(
        db: &mut toasty::Db,
        channel_id: &str,
        session_id: &Uuid,
        user_id: Option<&str>,
    ) -> Result<bool, AppError> {
        let rows = toasty::sql::query(
            "WITH deleted AS (
                 DELETE FROM call_presence
                 WHERE channel_id = $1
                   AND session_id = $2::uuid
                   AND ($3::text IS NULL OR user_id = $3)
                 RETURNING channel_id, session_id::text, user_id
             ),
             notified AS (
                 SELECT session_id, pg_notify(
                     'zoo_call_events',
                     json_build_object(
                         'type', 'participant_left',
                         'channel_id', channel_id,
                         'session_id', session_id,
                         'user_id', user_id
                     )::text
                 )
                 FROM deleted
             )
             SELECT count(*)::text FROM notified",
        )
        .bind(channel_id.to_string())
        .bind(session_id.to_string())
        .bind(user_id.map(ToString::to_string))
        .exec(db)
        .await?;

        let count: i64 = rows
            .into_iter()
            .find_map(|row| {
                if let toasty::stmt::Value::Record(rec) = row
                    && let Some(toasty::stmt::Value::String(cnt_str)) =
                        rec.fields.into_iter().next()
                {
                    cnt_str.parse().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);

        Ok(count > 0)
    }

    /// LISTEN 接続断など、分散同期喪失時に全ローカルセッションを安全に切断・解放する ([P1])
    pub async fn terminate_all_local_sessions(&self, reason: &str) {
        let mut sessions = self.local_sessions.write().await;
        if sessions.is_empty() {
            return;
        }
        tracing::warn!(
            count = sessions.len(),
            reason = reason,
            "Terminating all local call sessions due to signaling desynchronization"
        );
        sessions.clear();
    }

    /// 自インスタンス内の特定ユーザーのローカルセッションを直ちに切断する
    pub async fn terminate_user_local_sessions(&self, channel_id: &str, user_id: &str) {
        let mut sessions = self.local_sessions.write().await;
        sessions.retain(|_, s| !(s.channel_id == channel_id && s.user_id == user_id));
    }

    /// トランザクション内で特定チャンネルから特定ユーザーの call_presence を削除し退出通知を発行する ([P1], [P2])
    pub async fn delete_user_presence_and_notify_tx(
        tx: &mut toasty::Transaction<'_>,
        channel_id: &str,
        user_id: &str,
    ) -> Result<bool, toasty::Error> {
        let rows = toasty::sql::query(
            "WITH deleted AS (
                 DELETE FROM call_presence
                 WHERE channel_id = $1 AND user_id = $2
                 RETURNING channel_id, session_id::text, user_id
             ),
             notified AS (
                 SELECT session_id, pg_notify(
                     'zoo_call_events',
                     json_build_object(
                         'type', 'participant_left',
                         'channel_id', channel_id,
                         'session_id', session_id,
                         'user_id', user_id
                     )::text
                 )
                 FROM deleted
             )
             SELECT count(*)::text FROM notified",
        )
        .bind(channel_id.to_string())
        .bind(user_id.to_string())
        .exec(tx)
        .await?;

        let count: i64 = rows
            .into_iter()
            .find_map(|row| {
                if let toasty::stmt::Value::Record(rec) = row
                    && let Some(toasty::stmt::Value::String(cnt_str)) =
                        rec.fields.into_iter().next()
                {
                    cnt_str.parse().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);

        Ok(count > 0)
    }

    /// チャンネルからユーザーが脱退した際のクリーンアップ ([P1] 自インスタンス即時切断 & 通知アトミック保証)
    pub async fn remove_user_from_channel(&self, db: &toasty::Db, channel_id: &str, user_id: &str) {
        self.terminate_user_local_sessions(channel_id, user_id)
            .await;

        let mut db = db.clone();
        if let Ok(mut tx) = db.transaction().await {
            let _ = Self::delete_user_presence_and_notify_tx(&mut tx, channel_id, user_id).await;
            let _ = tx.commit().await;
        }
    }
}

pub struct SessionGuard {
    call_registry: CallRegistry,
    channel_id: String,
    session_id: Uuid,
    user_id: String,
    db: toasty::Db,
    cleaned_up: Arc<std::sync::atomic::AtomicBool>,
}

impl SessionGuard {
    pub async fn cleanup(&self) {
        if self
            .cleaned_up
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .is_ok()
        {
            Self::execute_cleanup(
                self.call_registry.clone(),
                self.channel_id.clone(),
                self.session_id,
                self.user_id.clone(),
                self.db.clone(),
            )
            .await;
        }
    }

    async fn execute_cleanup(
        registry: CallRegistry,
        channel_id: String,
        session_id: Uuid,
        user_id: String,
        mut db: toasty::Db,
    ) {
        registry
            .unregister_local_session_if_user(&session_id, &user_id)
            .await;

        if let Err(e) = CallRegistry::delete_session_and_notify(
            &mut db,
            &channel_id,
            &session_id,
            Some(&user_id),
        )
        .await
        {
            tracing::error!("Failed to delete call_presence and notify during cleanup: {e}");
        }
        // 呼んだ人が抜けて部屋が空になったら、呼び出しをやめる。
        call_invites::cancel_orphaned(&mut db, &channel_id).await;
    }
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        if self
            .cleaned_up
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .is_ok()
        {
            let registry = self.call_registry.clone();
            let channel_id = self.channel_id.clone();
            let session_id = self.session_id;
            let user_id = self.user_id.clone();
            let db = self.db.clone();

            tokio::spawn(async move {
                Self::execute_cleanup(registry, channel_id, session_id, user_id, db).await;
            });
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/channels/{id}/call", get(get_call_status))
        .route(
            "/api/channels/{id}/call/stream",
            get(call_stream).layer(axum::middleware::map_response(
                crate::routes::response::sensitive,
            )),
        )
        .route("/api/channels/{id}/call/signal", post(send_signal))
        .route("/api/channels/{id}/call/state", post(update_state))
        .route("/api/channels/{id}/call/heartbeat", post(heartbeat))
        .route("/api/channels/{id}/call/leave", post(leave_call))
        .route("/api/calls/active", get(list_active_calls))
        .route(
            "/api/channels/{id}/call/invites",
            post(call_invites::create),
        )
        .route("/api/call-invites/{id}", get(call_invites::pending))
        .route("/api/call-invites/{id}/accept", post(call_invites::accept))
        .route(
            "/api/call-invites/{id}/decline",
            post(call_invites::decline),
        )
        .route("/api/call-invites/{id}/cancel", post(call_invites::cancel))
}

pub(crate) async fn authorize_call_access(
    db: &mut toasty::Db,
    channel_id: &str,
    user: &AuthUser,
) -> Result<Channel, AppError> {
    authorize_call_access_on(db, channel_id, user).await
}

/// `authorize_call_access` を、渡した実行先（`Db` か、取り出した 1 本の `Connection`）で行う。
/// `sfu/join` の計測（`X-Test-Join-Timings`）が、接続の取得と SQL の時間を分けて測るのに使う。
pub(crate) async fn authorize_call_access_on(
    db: &mut dyn toasty::Executor,
    channel_id: &str,
    user: &AuthUser,
) -> Result<Channel, AppError> {
    let channel = Channel::get_by_id(&mut *db, channel_id)
        .await
        .map_err(|e| {
            if e.is_record_not_found() {
                AppError::NotFound("Channel not found".into())
            } else {
                AppError::from(e)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(AppError::NotFound("Channel not found".into()));
    }

    if channel.archive_at.is_some() {
        return Err(AppError::Forbidden("Channel is archived".into()));
    }

    // プライベートチャンネルおよび guest ユーザーはメンバーシップを要求 ([P1])
    let is_guest = {
        let mut tx = db.transaction().await?;
        crate::apps::events::guest(&mut tx, &user.id).await?
    };
    if channel.is_private || is_guest {
        let member = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(channel_id)
                .and(ChannelUser::fields().user_id().eq(user.id.as_str())),
        )
        .first()
        .exec(&mut *db)
        .await?;

        if member.is_none() {
            return Err(AppError::NotFound("Channel not found".into()));
        }
    }

    Ok(channel)
}

/// `WEBRTC_ICE_SERVERS_JSON`（既定は Cloudflare の STUN）。SIP もこの値を使う。
fn configured_ice_servers(config: &crate::config::Config) -> serde_json::Value {
    serde_json::from_str(&config.webrtc_ice_servers_json)
        .unwrap_or_else(|_| serde_json::json!([{"urls": [crate::config::DEFAULT_STUN_URL]}]))
}

/// 入室した人に配る ICE サーバー。`WEBRTC_ICE_SERVERS_JSON` の一覧に、TURN（Cloudflare）が使えれば
/// その STUN と TURN を足す（docs/calls.md の「STUN と TURN」）。設定にある URL は重ねない。
async fn room_ice_servers(state: &AppState) -> serde_json::Value {
    let configured = configured_ice_servers(&state.config);
    let Some(turn) = &state.call_turn else {
        return configured;
    };
    let Some(serde_json::Value::Array(extra)) = turn.ice_servers().await else {
        return configured;
    };
    merge_ice_servers(configured, extra)
}

/// `base` を残し、`extra` のうち `base` にない URL だけを足す。URL が残らない項目は捨てる。
fn merge_ice_servers(base: serde_json::Value, extra: Vec<serde_json::Value>) -> serde_json::Value {
    let mut list = match base {
        serde_json::Value::Array(list) => list,
        other => vec![other],
    };
    let mut seen: std::collections::HashSet<String> = list
        .iter()
        .flat_map(|server| match &server["urls"] {
            serde_json::Value::String(u) => vec![u.clone()],
            serde_json::Value::Array(urls) => urls
                .iter()
                .filter_map(|u| u.as_str().map(str::to_string))
                .collect(),
            _ => vec![],
        })
        .collect();
    for mut server in extra {
        let Some(urls) = server["urls"].as_array() else {
            continue;
        };
        let urls: Vec<serde_json::Value> = urls
            .iter()
            .filter_map(|u| u.as_str())
            .filter(|u| seen.insert(u.to_string()))
            .map(|u| serde_json::Value::String(u.to_string()))
            .collect();
        if urls.is_empty() {
            continue;
        }
        server["urls"] = serde_json::Value::Array(urls);
        list.push(server);
    }
    serde_json::Value::Array(list)
}

async fn get_call_status(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<CallStatusResponse>, AppError> {
    let mut db = state.db.clone();
    authorize_call_access(&mut db, &channel_id, &user).await?;

    // TURN の認証情報は、入室した人にだけ `room_state` で配る（docs/calls.md）。ここは STUN だけ。
    let ice_servers = configured_ice_servers(&state.config);

    let rows = toasty::sql::query(
        "SELECT json_build_object(
            'user_id', user_id,
            'user_name', user_name,
            'display_name', display_name,
            'is_muted', is_muted,
            'joined_at', joined_at,
            'is_video_on', is_video_on,
            'is_screen_sharing', is_screen_sharing
         )::text
         FROM call_presence
         WHERE channel_id = $1 AND expires_at > statement_timestamp()
         ORDER BY joined_at ASC",
    )
    .bind(channel_id.clone())
    .exec(&mut db)
    .await?;

    let mut participants = Vec::new();
    for row in rows {
        if let toasty::stmt::Value::Record(rec) = row
            && let Some(toasty::stmt::Value::String(json)) = rec.fields.into_iter().next()
            && let Ok(participant) = serde_json::from_str::<PublicCallParticipant>(&json)
        {
            participants.push(participant);
        }
    }

    let is_active = !participants.is_empty();
    let participant_count = participants.len();

    let sfu = state.call_sfu.as_ref();
    let (mode, _) = room_mode(&mut db, sfu, &channel_id).await?;
    // 空の部屋は、次に入る人から mesh で始まる。
    let mode = if is_active { mode } else { RoomMode::Mesh };

    Ok(Json(CallStatusResponse {
        is_active,
        channel_id,
        participant_count,
        participants,
        max_participants: crate::call_sfu::capacity(sfu, mode),
        ice_servers,
        mode,
    }))
}

async fn call_stream(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<StreamQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, AppError> {
    // LISTEN 未接続または再接続中は新規参加を拒否 ([P1])
    let start_listener_gen = state.call_registry.active_listener_generation();
    if start_listener_gen == 0 || !state.call_registry.is_listening() {
        return Err(AppError::ServiceUnavailable(
            "Call signaling service is reconnecting".into(),
        ));
    }

    let mut db = state.db.clone();
    authorize_call_access(&mut db, &channel_id, &user).await?;

    // 1. 期限切れレコードのクリーンアップ（通知付きで安全に実行）
    let _ = CallRegistry::sweep_stale_presence(&mut db).await;

    // 2. 他者への公開前にローカル受信キューを作成・仮登録 ([P1] 既存上書き拒否 & [P2] 参加イベント取りこぼし防止)
    let (tx_chan, rx) = mpsc::channel(256);
    state
        .call_registry
        .try_register_local_session(
            query.session_id,
            channel_id.clone(),
            user.id.clone(),
            tx_chan.clone(),
        )
        .await?;

    // 3. トランザクションを開始し、チャンネル行を排他ロックして同時参加・キックを直列化 ([P1])
    let mut tx = match db.transaction().await {
        Ok(t) => t,
        Err(e) => {
            state
                .call_registry
                .unregister_local_session_if_user(&query.session_id, &user.id)
                .await;
            return Err(AppError::from(e));
        }
    };

    #[derive(Deserialize)]
    struct ChannelLockRow {
        is_private: bool,
        is_dm: bool,
        deleted_at: Option<String>,
        archive_at: Option<String>,
    }

    let lock_rows = toasty::sql::query(
        "SELECT json_build_object(
            'is_private', is_private,
            'is_dm', is_dm,
            'deleted_at', deleted_at,
            'archive_at', archive_at
         )::text
         FROM channels WHERE id = $1 FOR UPDATE",
    )
    .bind(channel_id.clone())
    .exec(&mut tx)
    .await;

    let ch_info = match lock_rows {
        Ok(rows) => rows.into_iter().find_map(|row| {
            if let toasty::stmt::Value::Record(rec) = row
                && let Some(toasty::stmt::Value::String(json)) = rec.fields.into_iter().next()
            {
                serde_json::from_str::<ChannelLockRow>(&json).ok()
            } else {
                None
            }
        }),
        Err(e) => {
            state
                .call_registry
                .unregister_local_session_if_user(&query.session_id, &user.id)
                .await;
            return Err(AppError::from(e));
        }
    };

    let Some(ch) = ch_info else {
        state
            .call_registry
            .unregister_local_session_if_user(&query.session_id, &user.id)
            .await;
        return Err(AppError::NotFound("Channel not found".into()));
    };

    if ch.deleted_at.is_some() {
        state
            .call_registry
            .unregister_local_session_if_user(&query.session_id, &user.id)
            .await;
        return Err(AppError::NotFound("Channel not found".into()));
    }
    if ch.archive_at.is_some() {
        state
            .call_registry
            .unregister_local_session_if_user(&query.session_id, &user.id)
            .await;
        return Err(AppError::Forbidden("Channel is archived".into()));
    }

    // ロック下でプライベートチャンネルおよび guest のメンバーシップを再検証 ([P1] キックとの競合防止)
    let is_guest = match crate::apps::events::guest(&mut tx, &user.id).await {
        Ok(g) => g,
        Err(e) => {
            state
                .call_registry
                .unregister_local_session_if_user(&query.session_id, &user.id)
                .await;
            return Err(e);
        }
    };
    if ch.is_private || is_guest {
        let member_rows =
            toasty::sql::query("SELECT 1 FROM channel_user WHERE channel_id = $1 AND user_id = $2")
                .bind(channel_id.clone())
                .bind(user.id.clone())
                .exec(&mut tx)
                .await;

        match member_rows {
            Ok(rows) if !rows.is_empty() => {}
            _ => {
                state
                    .call_registry
                    .unregister_local_session_if_user(&query.session_id, &user.id)
                    .await;
                return Err(AppError::NotFound("Channel not found".into()));
            }
        }
    }

    // 部屋の mode（mesh / SFU）を決める。SFU の部屋に、SFU に対応していないクライアントは入れない。
    let sfu = state.call_sfu.as_ref();
    let sfu_capable = sfu.is_some() && query.sfu_capable();
    let (room_mode_before, _, as_of) =
        match prepare_room_for_join(&mut tx, sfu, &channel_id, sfu_capable).await {
            Ok(v) => v,
            Err(e) => {
                state
                    .call_registry
                    .unregister_local_session_if_user(&query.session_id, &user.id)
                    .await;
                return Err(e);
            }
        };
    // mesh の部屋でも、この入室で SFU に切り替わるなら SFU の定員で数える。映像の間は mesh の定員まで
    // 切り替えを保留するので、映像が止まったあとの入室で切り替えられるようにする。
    let switches_now = if room_mode_before == RoomMode::Mesh && sfu_capable {
        match join_switches_to_sfu(&mut tx, sfu, &channel_id, &as_of).await {
            Ok(v) => v,
            Err(e) => {
                state
                    .call_registry
                    .unregister_local_session_if_user(&query.session_id, &user.id)
                    .await;
                return Err(e);
            }
        }
    } else {
        false
    };
    let capacity = crate::call_sfu::capacity(
        sfu,
        if switches_now {
            RoomMode::Sfu
        } else {
            room_mode_before
        },
    );

    // 4. call_presence に挿入 (定員を超えないことを条件付きでアトミックに検証・挿入)
    let now_str = crate::models::now_utc_millis().to_string();
    let session_str = query.session_id.to_string();
    let reserved = crate::call_invites::reserved_seat_condition();
    let insert_query = format!(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at,
            sfu_capable, video_capable
         )
         SELECT $1, $2::uuid, $3, $4, $5, false, $6, statement_timestamp() + interval '{CALL_PRESENCE_TTL_SECONDS} seconds',
                $7::boolean, $9::boolean
         WHERE (
             -- 在室の判定は、部屋の準備（prepare_room_for_join）と SFU への切り替えと同じ時点で行う。
             SELECT count(*) FROM call_presence
             WHERE channel_id = $1
               AND expires_at > COALESCE(NULLIF($8, '')::timestamptz, transaction_timestamp())
         ) + (
             -- 呼び出し中の人と、応答してまだ入室していない人（自分以外）の席は空けておく。招待は空きの
             -- 数までしか作らないので、招待されていない人が先に入って、呼ばれた人が入れなくなることを防ぐ。
             SELECT count(*) FROM call_invites i
             WHERE i.channel_id = $1 AND i.invitee_id <> $3 AND {reserved}
         ) < {capacity}
         RETURNING session_id::text"
    );

    let insert_res = toasty::sql::query(&insert_query)
        .bind(channel_id.clone())
        .bind(session_str)
        .bind(user.id.clone())
        .bind(user.user_name.clone())
        .bind(user.display_name.clone())
        .bind(now_str.clone())
        .bind(sfu_capable.to_string())
        .bind(as_of.clone())
        .bind(query.video_capable().to_string())
        .exec(&mut tx)
        .await;

    let inserted_rows = match insert_res {
        Ok(rows) => rows,
        Err(e) => {
            state
                .call_registry
                .unregister_local_session_if_user(&query.session_id, &user.id)
                .await;
            if AppError::is_unique_violation(&e, None) {
                return Err(AppError::Conflict("Session ID is already in use".into()));
            }
            return Err(AppError::from(e));
        }
    };

    if inserted_rows.is_empty() {
        state
            .call_registry
            .unregister_local_session_if_user(&query.session_id, &user.id)
            .await;
        return Err(AppError::Conflict(format!(
            "Call room is full (max {capacity} participants)"
        )));
    }

    // 5. 参加通知 (ParticipantJoined) をトランザクション内で pg_notify に登録 ([P2] 退出との順序直列化)
    let participant = CallParticipant {
        session_id: query.session_id,
        user_id: user.id.clone(),
        user_name: user.user_name.clone(),
        display_name: user.display_name.clone(),
        is_muted: false,
        joined_at: now_str,
        video_capable: query.video_capable(),
        is_video_on: false,
        is_screen_sharing: false,
    };
    let join_event = CallDistributedEvent::ParticipantJoined {
        channel_id: channel_id.clone(),
        participant: participant.clone(),
    };
    let join_payload = match serde_json::to_string(&join_event) {
        Ok(p) => p,
        Err(e) => {
            state
                .call_registry
                .unregister_local_session_if_user(&query.session_id, &user.id)
                .await;
            return Err(AppError::Internal(e.into()));
        }
    };

    let notify_res = toasty::sql::statement("SELECT pg_notify('zoo_call_events', $1)")
        .bind(join_payload)
        .exec(&mut tx)
        .await;

    if let Err(e) = notify_res {
        state
            .call_registry
            .unregister_local_session_if_user(&query.session_id, &user.id)
            .await;
        return Err(AppError::from(e));
    }

    // 人数が増えたので、条件を満たせば SFU に切り替える（mode_changed は同じトランザクションで通知）。
    let (room_mode_now, room_epoch) =
        match maybe_switch_to_sfu(&mut tx, sfu, &channel_id, room_mode_before, &as_of).await {
            Ok(v) => v,
            Err(e) => {
                state
                    .call_registry
                    .unregister_local_session_if_user(&query.session_id, &user.id)
                    .await;
                return Err(e);
            }
        };

    // SFU に切り替わる見込みで SFU の定員で数えたのに、mesh のままだった場合は、mesh の定員で数え直す。
    // 超えていれば、この入室を取り消す（ロールバックで、挿入と参加の通知も無くなる）。見込みと切り替えは同じ
    // 基準時刻で、チャンネル行のロックの下で判定する（在室の延長も lock_channel_for_presence で待つ）ので
    // 通常は食い違わないが、食い違っても mesh の定員を超えないための備え。
    if switches_now && room_mode_now != RoomMode::Sfu {
        let mesh_capacity = crate::call_sfu::capacity(sfu, RoomMode::Mesh);
        let over = toasty::sql::query(format!(
            "SELECT ((
                 SELECT count(*) FROM call_presence
                 WHERE channel_id = $1 AND expires_at > $2::timestamptz
             ) + (
                 SELECT count(*) FROM call_invites i
                 WHERE i.channel_id = $1 AND i.invitee_id <> $3 AND {reserved}
             ) > {mesh_capacity})::text"
        ))
        .bind(channel_id.clone())
        .bind(as_of.clone())
        .bind(user.id.clone())
        .exec(&mut tx)
        .await;
        let over = match over {
            Ok(rows) => rows.into_iter().any(|row| {
                matches!(
                    row,
                    toasty::stmt::Value::Record(rec)
                        if matches!(rec.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true")
                )
            }),
            Err(e) => {
                state
                    .call_registry
                    .unregister_local_session_if_user(&query.session_id, &user.id)
                    .await;
                return Err(AppError::from(e));
            }
        };
        if over {
            state
                .call_registry
                .unregister_local_session_if_user(&query.session_id, &user.id)
                .await;
            return Err(AppError::Conflict(format!(
                "Call room is full (max {mesh_capacity} participants)"
            )));
        }
    }

    // 6. 自身を含む現在の有効参加者一覧を取得
    let rows = toasty::sql::query(
        "SELECT json_build_object(
            'session_id', session_id,
            'user_id', user_id,
            'user_name', user_name,
            'display_name', display_name,
            'is_muted', is_muted,
            'joined_at', joined_at,
            'video_capable', video_capable,
            'is_video_on', is_video_on,
            'is_screen_sharing', is_screen_sharing
         )::text
         FROM call_presence
         WHERE channel_id = $1 AND expires_at > statement_timestamp()
         ORDER BY joined_at ASC",
    )
    .bind(channel_id.clone())
    .exec(&mut tx)
    .await;

    let participant_rows = match rows {
        Ok(r) => r,
        Err(e) => {
            state
                .call_registry
                .unregister_local_session_if_user(&query.session_id, &user.id)
                .await;
            return Err(AppError::from(e));
        }
    };

    let mut participants = Vec::new();
    for row in participant_rows {
        if let toasty::stmt::Value::Record(rec) = row
            && let Some(toasty::stmt::Value::String(json)) = rec.fields.into_iter().next()
            && let Ok(p) = serde_json::from_str::<CallParticipant>(&json)
        {
            participants.push(p);
        }
    }

    // 自分以外に誰もいなければ、空の部屋に最初に入った人。自分の古いセッション（切断に気づく前）が残っていても数えない。
    let first_in_room = participants.iter().all(|p| p.user_id == user.id);

    if let Err(e) = tx.commit().await {
        state
            .call_registry
            .unregister_local_session_if_user(&query.session_id, &user.id)
            .await;
        return Err(AppError::from(e));
    }

    // コミット成功直後から presence を安全に管理・回収するガードを即座に生成 ([P2])
    let guard = SessionGuard {
        call_registry: state.call_registry.clone(),
        channel_id: channel_id.clone(),
        session_id: query.session_id,
        user_id: user.id.clone(),
        db: state.db.clone(),
        cleaned_up: Arc::new(std::sync::atomic::AtomicBool::new(false)),
    };

    // コミット直後にリスナー世代を再検証 ([P2]):
    // 参加処理中に LISTEN 接続の切断・再接続が発生していた場合は未同期セッションの残留を防ぐため即座に破棄
    let current_listener_gen = state.call_registry.active_listener_generation();
    if current_listener_gen == 0 || current_listener_gen != start_listener_gen {
        guard.cleanup().await;
        return Err(AppError::ServiceUnavailable(
            "Call signaling service reconnected during join".into(),
        ));
    }

    // 7. コミット直後のセッション生存再確認および権限再確認 ([P1], [P2])
    let verify_rows = toasty::sql::query(
        "SELECT 1 FROM call_presence WHERE channel_id = $1 AND session_id = $2::uuid",
    )
    .bind(channel_id.clone())
    .bind(query.session_id.to_string())
    .exec(&mut db)
    .await;

    match verify_rows {
        Ok(rows) if !rows.is_empty() => {}
        Ok(_) => {
            // 他のトランザクション（退出・キック等）で削除された失効ケース ([P2])
            guard.cleanup().await;
            return Err(AppError::NotFound("Call session was revoked".into()));
        }
        Err(e) => {
            // DB エラーケース：エラーと失効を明確に区別し presence を回収して 500 を返却 ([P2])
            guard.cleanup().await;
            return Err(AppError::from(e));
        }
    }

    // プライベートチャンネルまたは guest の場合、コミット後にもメンバーシップが失効していないことを再確認 ([P1])
    let is_guest_post = crate::apps::events::guest_in_db(&mut db, &user.id).await?;
    if ch.is_private || is_guest_post {
        let member_check =
            toasty::sql::query("SELECT 1 FROM channel_user WHERE channel_id = $1 AND user_id = $2")
                .bind(channel_id.clone())
                .bind(user.id.clone())
                .exec(&mut db)
                .await;

        match member_check {
            Ok(rows) if !rows.is_empty() => {}
            Ok(_) => {
                guard.cleanup().await;
                return Err(AppError::NotFound("Channel not found".into()));
            }
            Err(e) => {
                guard.cleanup().await;
                return Err(AppError::from(e));
            }
        }
    }

    // 招待の更新 (失敗しても通話への参加は妨げない)。
    // 呼ばれた人が入ったら、その招待は応答済み。DM は、空の部屋に最初の 1 人が入ったら相手を呼ぶ。
    match call_invites::accept_on_join(&mut db, &channel_id, &user.id).await {
        Ok(ended) => push::dispatch_call_invite_ends(state.db.clone(), ended).await,
        Err(e) => tracing::warn!("Failed to mark call invites accepted on join: {e}"),
    }
    if ch.is_dm && first_in_room {
        match call_invites::create_dm_invites(&mut db, sfu, &channel_id, &user.id).await {
            Ok(created) => {
                push::dispatch_call_invites(state.db.clone(), created, sfu.is_some()).await
            }
            Err(e) => tracing::warn!("Failed to create DM call invites: {e}"),
        }
    }

    let ice_servers = room_ice_servers(&state).await;

    // 8. 新規参加者自身への初期 RoomState イベント送信
    let room_state_event = CallServerEvent::RoomState {
        participants,
        max_participants: crate::call_sfu::capacity(sfu, room_mode_now),
        ice_servers,
        mode: room_mode_now,
        epoch: room_epoch,
    };
    if let Err(e) = tx_chan.try_send(room_state_event) {
        guard.cleanup().await;
        return Err(AppError::Internal(anyhow::anyhow!(
            "Failed to send RoomState: {e}"
        )));
    }

    let stream = futures_util::stream::unfold((rx, guard), |(mut rx, guard)| async move {
        match rx.recv().await {
            Some(msg) => {
                let event = Event::default()
                    .event(msg.event_type())
                    .data(msg.to_json().to_string());
                Some((Ok::<_, Infallible>(event), (rx, guard)))
            }
            None => {
                // ストリーム終了時に明示的に非同期クリーンアップを実行 ([P1])
                guard.cleanup().await;
                None
            }
        }
    });

    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("ping"),
    ))
}

async fn send_signal(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<SignalPayload>,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut db = state.db.clone();
    authorize_call_access(&mut db, &channel_id, &user).await?;

    let payload_len = serde_json::to_string(&body.signal)
        .unwrap_or_default()
        .len();
    if payload_len > MAX_SIGNAL_PAYLOAD_SIZE {
        return Err(AppError::BadRequest("Signal payload too large".into()));
    }

    // 送信元と宛先セッションの存在および認証ユーザーとの整合性を検証
    let rows = toasty::sql::query(
        "SELECT json_build_object(
            'session_id', session_id,
            'user_id', user_id
         )::text
         FROM call_presence
         WHERE channel_id = $1
           AND session_id IN ($2::uuid, $3::uuid)
           AND expires_at > statement_timestamp()",
    )
    .bind(channel_id.clone())
    .bind(body.session_id.to_string())
    .bind(body.target_session_id.to_string())
    .exec(&mut db)
    .await?;

    #[derive(Deserialize)]
    struct PresenceRow {
        session_id: Uuid,
        user_id: String,
    }

    let mut found_sender = false;
    let mut found_target = false;

    for row in rows {
        if let toasty::stmt::Value::Record(rec) = row
            && let Some(toasty::stmt::Value::String(json)) = rec.fields.into_iter().next()
            && let Ok(p) = serde_json::from_str::<PresenceRow>(&json)
        {
            if p.session_id == body.session_id {
                if p.user_id != user.id {
                    return Err(AppError::Forbidden(
                        "Session belongs to another user".into(),
                    ));
                }
                found_sender = true;
            }
            if p.session_id == body.target_session_id {
                found_target = true;
            }
        }
    }

    if !found_sender {
        return Err(AppError::Forbidden(
            "Sender is not an active participant in this call".into(),
        ));
    }
    if !found_target {
        return Err(AppError::NotFound("Target participant not in call".into()));
    }

    // ローカル宛先のバッファ満杯チェック ([P2] 満杯時は不通セッションとして切断・退出処理を行い NotFound を返却)
    if state
        .call_registry
        .is_target_full(&body.target_session_id)
        .await
    {
        state
            .call_registry
            .unregister_local_session(&body.target_session_id)
            .await;

        let _ = toasty::sql::statement(
            "WITH deleted AS (
                 DELETE FROM call_presence
                 WHERE channel_id = $1 AND session_id = $2::uuid
                 RETURNING user_id
             )
             SELECT pg_notify(
                 'zoo_call_events',
                 json_build_object(
                     'type', 'participant_left',
                     'channel_id', $1,
                     'session_id', $2::text,
                     'user_id', user_id
                 )::text
             )
             FROM deleted",
        )
        .bind(channel_id.clone())
        .bind(body.target_session_id.to_string())
        .exec(&mut db)
        .await;

        return Err(AppError::NotFound(
            "Target participant disconnected (buffer full)".into(),
        ));
    }

    // 送信元の有効期限をアトミックに延長確認（入室の定員の判定と直列にする）
    let mut tx = db.transaction().await?;
    lock_channel_for_presence(&mut tx, &channel_id).await?;
    let update_res = toasty::sql::query(format!(
        "UPDATE call_presence
         SET expires_at = statement_timestamp() + interval '{CALL_PRESENCE_TTL_SECONDS} seconds'
         WHERE channel_id = $1 AND session_id = $2::uuid AND user_id = $3 AND expires_at > statement_timestamp()
         RETURNING session_id::text"
    ))
    .bind(channel_id.clone())
    .bind(body.session_id.to_string())
    .bind(user.id)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;

    if update_res.is_empty() {
        return Err(AppError::Forbidden(
            "Sender session expired or not found".into(),
        ));
    }

    // 分散イベント通知を発行
    let event = CallDistributedEvent::Signal {
        channel_id,
        target_session_id: body.target_session_id,
        from_session_id: body.session_id,
        signal: body.signal,
    };
    CallRegistry::notify_event(&db, &event).await?;

    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn update_state(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<UpdateStatePayload>,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut db = state.db.clone();
    authorize_call_access(&mut db, &channel_id, &user).await?;

    // UPDATE と通知発行を単一クエリ内でアトミックに実行 ([P2])
    // 映像は mesh の部屋だけで送る。SFU の部屋では映像の状態を false に丸める。部屋の行を FOR SHARE で
    // 読むので、同時に SFU へ切り替える入室（call_rooms を UPDATE する）とは直列になり、切り替え後の
    // mode を見る。部屋の行がない（SFU を使わない設定や、空の部屋）なら mesh。
    //
    // ロックの順は、自分の call_presence の行 → call_rooms にする。SFU の join・publish・退出
    // （call_sfu.rs の own_presence(.., true) → bump_tracks、削除のトリガー）と同じ順で、逆順だと
    // デッドロックになる。先に取るのは行ロックだけで、行は変えないので、切り替えの入室（call_rooms →
    // 映像の状態の UPDATE）はこの行を待たない（変わっていない行は条件に合わず、飛ばされる）。
    let lock_query = "SELECT session_id::text FROM call_presence
         WHERE channel_id = $1 AND session_id = $2::uuid AND user_id = $3
           AND expires_at > statement_timestamp()
         FOR UPDATE";
    // SFU が無効なら、入室（prepare_room_for_join）と同じく、部屋の行に以前の mode = 'sfu' が残っていても
    // mesh と見る（映像の状態を false に丸めない）。
    let sfu_enabled = state.call_sfu.is_some();
    let update_query = format!(
        "WITH room AS (
             SELECT CASE WHEN {sfu_enabled} THEN mode ELSE 'mesh' END AS mode
             FROM call_rooms WHERE channel_id = $1 FOR SHARE
         ),
         updated AS (
             UPDATE call_presence
             SET is_muted = $4,
                 is_video_on = CASE
                     WHEN COALESCE((SELECT mode FROM room), 'mesh') = 'sfu' THEN false
                     ELSE COALESCE(NULLIF($5, '')::boolean, is_video_on)
                 END,
                 is_screen_sharing = CASE
                     WHEN COALESCE((SELECT mode FROM room), 'mesh') = 'sfu' THEN false
                     ELSE COALESCE(NULLIF($6, '')::boolean, is_screen_sharing)
                 END,
                 expires_at = statement_timestamp() + interval '{CALL_PRESENCE_TTL_SECONDS} seconds'
             WHERE channel_id = $1 AND session_id = $2::uuid AND user_id = $3 AND expires_at > statement_timestamp()
             RETURNING channel_id, session_id::text, user_id, user_name, display_name, is_muted, joined_at,
                       video_capable, is_video_on, is_screen_sharing
         ),
         notified AS (
             SELECT session_id, pg_notify(
                 'zoo_call_events',
                 json_build_object(
                     'type', 'participant_updated',
                     'channel_id', channel_id,
                     'participant', json_build_object(
                         'session_id', session_id,
                         'user_id', user_id,
                         'user_name', user_name,
                         'display_name', display_name,
                         'is_muted', is_muted,
                         'joined_at', joined_at,
                         'video_capable', video_capable,
                         'is_video_on', is_video_on,
                         'is_screen_sharing', is_screen_sharing
                     )
                 )::text
             )
             FROM updated
         )
         SELECT count(*)::text FROM notified"
    );

    let mut tx = db.transaction().await?;
    // 期限も延ばすので、入室の定員の判定と直列にする（チャンネル行 → 自分の行 → call_rooms の順）
    lock_channel_for_presence(&mut tx, &channel_id).await?;
    let locked = toasty::sql::query(lock_query)
        .bind(channel_id.clone())
        .bind(body.session_id.to_string())
        .bind(user.id.clone())
        .exec(&mut tx)
        .await?;
    if locked.is_empty() {
        return Err(AppError::NotFound("Session not found in call".into()));
    }
    let rows = toasty::sql::query(update_query)
        .bind(channel_id)
        .bind(body.session_id.to_string())
        .bind(user.id)
        .bind(body.is_muted)
        .bind(body.is_video_on.map(|v| v.to_string()).unwrap_or_default())
        .bind(
            body.is_screen_sharing
                .map(|v| v.to_string())
                .unwrap_or_default(),
        )
        .exec(&mut tx)
        .await?;
    tx.commit().await?;

    let count: i64 = rows
        .into_iter()
        .find_map(|row| {
            if let toasty::stmt::Value::Record(rec) = row
                && let Some(toasty::stmt::Value::String(cnt_str)) = rec.fields.into_iter().next()
            {
                cnt_str.parse().ok()
            } else {
                None
            }
        })
        .unwrap_or(0);

    if count == 0 {
        return Err(AppError::NotFound("Session not found in call".into()));
    }

    Ok(Json(serde_json::json!({ "ok": true })))
}

/// 在室の期限を延ばす前に、チャンネル行を `FOR KEY SHARE` でロックする（heartbeat・シグナルの送信・状態の更新）。
/// 入室はチャンネル行を `FOR UPDATE` でロックしてから、基準時刻で在室を数え、定員と SFU への切り替えを
/// 判定する。延長がこのロックを取らないと、基準時刻より前に始まって未コミットの延長が、判定のあとで
/// コミットされ、期限切れと数えた人が在室に戻る（mesh の定員を超える）。このロックで、延長は入室の判定と
/// 直列になる。入室を待った延長は、そのあとの文の時刻で期限を確かめるので、入室が期限切れと数えた人を
/// 戻さない。`KEY SHARE` は、メッセージの投稿などのチャンネル行の更新（`NO KEY UPDATE`）とは競合しない。
async fn lock_channel_for_presence(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
) -> Result<(), AppError> {
    toasty::sql::query("SELECT 1 FROM channels WHERE id = $1 FOR KEY SHARE")
        .bind(channel_id.to_string())
        .exec(&mut *tx)
        .await?;
    Ok(())
}

async fn heartbeat(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<HeartbeatPayload>,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut db = state.db.clone();
    authorize_call_access(&mut db, &channel_id, &user).await?;

    let hb_query = format!(
        "UPDATE call_presence
         SET expires_at = statement_timestamp() + interval '{CALL_PRESENCE_TTL_SECONDS} seconds'
         WHERE channel_id = $1 AND session_id = $2::uuid AND user_id = $3 AND expires_at > statement_timestamp()
         RETURNING session_id::text"
    );

    let mut tx = db.transaction().await?;
    lock_channel_for_presence(&mut tx, &channel_id).await?;
    let rows = toasty::sql::query(hb_query)
        .bind(channel_id)
        .bind(body.session_id.to_string())
        .bind(user.id)
        .exec(&mut tx)
        .await?;
    tx.commit().await?;

    if rows.is_empty() {
        return Err(AppError::NotFound("Session not found in call".into()));
    }

    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn leave_call(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<LeavePayload>,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut db = state.db.clone();
    authorize_call_access(&mut db, &channel_id, &user).await?;

    let deleted = CallRegistry::delete_session_and_notify(
        &mut db,
        &channel_id,
        &body.session_id,
        Some(&user.id),
    )
    .await?;

    if !deleted {
        return Err(AppError::NotFound("Session not found in call".into()));
    }

    state
        .call_registry
        .unregister_local_session(&body.session_id)
        .await;
    call_invites::cancel_orphaned(&mut db, &channel_id).await;

    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn list_active_calls(
    State(state): State<AppState>,
    user: AuthUser,
) -> Result<Json<Vec<ActiveCallSummary>>, AppError> {
    let mut db = state.db.clone();
    let is_guest = crate::apps::events::guest_in_db(&mut db, &user.id).await?;

    #[derive(Deserialize)]
    struct ActiveRow {
        channel_id: String,
        user_id: String,
        user_name: String,
        display_name: String,
        is_muted: bool,
        joined_at: String,
        #[serde(default)]
        is_video_on: bool,
        #[serde(default)]
        is_screen_sharing: bool,
    }

    // 単一クエリで channels と channel_user を JOIN し、ユーザーがアクセス可能なチャンネルのみを一度に取得 ([P1] guest制限 & [P2] N+1 解消)
    let rows = toasty::sql::query(
        "SELECT json_build_object(
            'channel_id', cp.channel_id,
            'user_id', cp.user_id,
            'user_name', cp.user_name,
            'display_name', cp.display_name,
            'is_muted', cp.is_muted,
            'joined_at', cp.joined_at,
            'is_video_on', cp.is_video_on,
            'is_screen_sharing', cp.is_screen_sharing
         )::text
         FROM call_presence cp
         INNER JOIN channels c ON c.id = cp.channel_id
         WHERE cp.expires_at > statement_timestamp()
           AND c.deleted_at IS NULL
           AND c.archive_at IS NULL
           AND (
               ($2::boolean = false AND c.is_private = false)
               OR EXISTS (
                   SELECT 1 FROM channel_user cu
                   WHERE cu.channel_id = c.id AND cu.user_id = $1
               )
           )
         ORDER BY cp.channel_id, cp.joined_at ASC",
    )
    .bind(user.id)
    .bind(is_guest)
    .exec(&mut db)
    .await?;

    let mut channel_map: HashMap<String, Vec<PublicCallParticipant>> = HashMap::new();
    for row in rows {
        if let toasty::stmt::Value::Record(rec) = row
            && let Some(toasty::stmt::Value::String(json)) = rec.fields.into_iter().next()
            && let Ok(r) = serde_json::from_str::<ActiveRow>(&json)
        {
            channel_map
                .entry(r.channel_id)
                .or_default()
                .push(PublicCallParticipant {
                    user_id: r.user_id,
                    user_name: r.user_name,
                    display_name: r.display_name,
                    is_muted: r.is_muted,
                    joined_at: r.joined_at,
                    is_video_on: r.is_video_on,
                    is_screen_sharing: r.is_screen_sharing,
                });
        }
    }

    let mut active = Vec::new();
    for (cid, participants) in channel_map {
        if !participants.is_empty() {
            active.push(ActiveCallSummary {
                channel_id: cid,
                participant_count: participants.len(),
                participants,
            });
        }
    }

    active.sort_by(|a, b| a.channel_id.cmp(&b.channel_id));
    Ok(Json(active))
}

/// 部屋の定員を返す SQL の式（チャンネルは `$1`）。SFU が無効なら mesh の定員の定数。
pub fn room_capacity_sql(sfu: Option<&CallSfu>) -> String {
    match sfu {
        None => MAX_CALL_PARTICIPANTS.to_string(),
        Some(sfu) => format!(
            "COALESCE((SELECT CASE WHEN r.mode = 'sfu' THEN {} ELSE {} END
                       FROM call_rooms r WHERE r.channel_id = $1), {})",
            sfu.capacity(RoomMode::Sfu),
            MAX_CALL_PARTICIPANTS,
            MAX_CALL_PARTICIPANTS
        ),
    }
}

#[derive(Debug, Deserialize)]
struct RoomRow {
    mode: RoomMode,
    epoch: i64,
    track_version: i64,
}

/// 部屋の mode を読む。SFU が無効なら常に mesh（表は読まない）。
pub async fn room_mode(
    executor: &mut dyn toasty::Executor,
    sfu: Option<&CallSfu>,
    channel_id: &str,
) -> Result<(RoomMode, i64), AppError> {
    if sfu.is_none() {
        return Ok((RoomMode::Mesh, 0));
    }
    let rows = toasty::sql::query(
        "SELECT json_build_object('mode', mode, 'epoch', epoch, 'track_version', track_version)::text
         FROM call_rooms WHERE channel_id = $1",
    )
    .bind(channel_id.to_string())
    .exec(executor)
    .await?;
    Ok(crate::call_sfu::rows_json::<RoomRow>(rows)
        .into_iter()
        .next()
        .map_or((RoomMode::Mesh, 0), |r| (r.mode, r.epoch)))
}

/// Cloudflare Realtime のトラック一覧と、その版。部屋がなければ `None`。
///
/// 探索：`call_rooms` を主キーで 1 行、`call_sfu_tracks` を主キーの先頭（channel_id）で、
/// その部屋の在室者 × source（最大 2）行と、トラックごとに `call_presence` を主キーで 1 行。
/// 在室は定員（`CALL_SFU_MAX_PARTICIPANTS`）以下。
pub async fn load_sfu_tracks(
    executor: &mut dyn toasty::Executor,
    channel_id: &str,
) -> Result<Option<(i64, i64, Vec<SfuTrackInfo>)>, AppError> {
    let rows = toasty::sql::query(
        "SELECT json_build_object(
             'mode', r.mode, 'epoch', r.epoch, 'track_version', r.track_version,
             'tracks', COALESCE((
                 SELECT json_agg(json_build_object(
                     'id', t.session_id::text || ':' || t.source,
                     'session_id', t.session_id,
                     'source', t.source,
                     'rev', left(md5(t.cf_session_id || '/' || t.track_name || '/' || COALESCE(t.bridge_publish_id, '')), 12))
                     ORDER BY t.session_id, t.source)
                 FROM call_sfu_tracks t
                 -- 期限の切れた（まだ消されていない）話者のトラックは、新しい通話の一覧に入れない。
                 -- LIMIT で半結合への展開を止め、トラックごとに call_presence の主キーで 1 行だけ引く。
                 CROSS JOIN LATERAL (
                     SELECT 1 FROM call_presence p
                     WHERE p.channel_id = t.channel_id AND p.session_id = t.session_id
                       AND p.expires_at > statement_timestamp()
                     LIMIT 1) live
                 WHERE t.channel_id = r.channel_id), '[]'::json)
         )::text
         FROM call_rooms r WHERE r.channel_id = $1",
    )
    .bind(channel_id.to_string())
    .exec(executor)
    .await?;
    #[derive(Deserialize)]
    struct Row {
        #[serde(flatten)]
        room: RoomRow,
        tracks: Vec<SfuTrackInfo>,
    }
    Ok(crate::call_sfu::rows_json::<Row>(rows)
        .into_iter()
        .next()
        .map(|r| (r.room.epoch, r.room.track_version, r.tracks)))
}

/// SFU の入室処理（チャンネル行をロックしたトランザクションの中）。部屋の mode を決め、
/// 対応していないクライアントが SFU モードの部屋に入るのを断る。戻り値は (mode, epoch, 基準時刻)。
///
/// 在室の判定は、この関数、定員つきの INSERT、`maybe_switch_to_sfu` のすべてで、ここで読む 1 つの時刻
/// （基準時刻）を使う。文ごとの時刻（`statement_timestamp()`）だと、そのあいだに期限の切れた人を、部屋の
/// 準備では在室、定員や切り替えでは不在と数えてしまい、空の部屋を古い epoch のまま使うことがある。
/// 基準時刻は、チャンネル行のロックを取ったあとの時刻（`clock_timestamp()`）。トランザクションの開始時刻
/// （`transaction_timestamp()`）だと、ロックを待つあいだに期限の切れた最後の人を在室と数え、空の SFU の
/// 部屋を mesh に戻せず、SFU に対応していない最初の人を断ってしまう。SFU が無効なら空文字（各 SQL は
/// `transaction_timestamp()` を使う。mode も epoch も変えないので、ずれても困らない）。
async fn prepare_room_for_join(
    tx: &mut toasty::Transaction<'_>,
    sfu: Option<&CallSfu>,
    channel_id: &str,
    sfu_capable: bool,
) -> Result<(RoomMode, i64, String), AppError> {
    if sfu.is_none() {
        return Ok((RoomMode::Mesh, 0, String::new()));
    }
    // 呼び出し元は、チャンネル行のロックを取り終えている。
    let rows = toasty::sql::query("SELECT clock_timestamp()::text")
        .exec(&mut *tx)
        .await?;
    let as_of = rows
        .into_iter()
        .find_map(|row| match row {
            toasty::stmt::Value::Record(rec) => match rec.fields.into_iter().next() {
                Some(toasty::stmt::Value::String(s)) => Some(s),
                _ => None,
            },
            _ => None,
        })
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("clock_timestamp returned nothing")))?;
    // 在室が 0 人なら、新しい通話として mesh から始め、epoch を進める（古い LiveKit のルームと分ける）。
    let rows = toasty::sql::query(
        "INSERT INTO call_rooms AS r (channel_id) VALUES ($1)
         ON CONFLICT (channel_id) DO UPDATE
           SET (mode, epoch) = (
               SELECT CASE WHEN empty THEN 'mesh' ELSE r.mode END,
                      CASE WHEN empty THEN r.epoch + 1 ELSE r.epoch END
               FROM (SELECT NOT EXISTS (
                         SELECT 1 FROM call_presence
                         WHERE channel_id = $1 AND expires_at > $2::timestamptz) AS empty) e)
         RETURNING json_build_object('mode', r.mode, 'epoch', r.epoch, 'track_version', r.track_version)::text",
    )
    .bind(channel_id.to_string())
    .bind(as_of.clone())
    .exec(&mut *tx)
    .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(e) => return Err(AppError::from(e)),
    };
    let room = crate::call_sfu::rows_json::<RoomRow>(rows)
        .into_iter()
        .next()
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("call_rooms upsert returned nothing")))?;
    if room.mode == RoomMode::Sfu && !sfu_capable {
        return Err(AppError::Coded {
            status: axum::http::StatusCode::CONFLICT,
            code: "CALL_SFU_UNSUPPORTED",
            message: "This call uses an SFU. Update the app to join.".into(),
            extra: Default::default(),
        });
    }
    let _ = room.track_version;
    Ok((room.mode, room.epoch, as_of))
}

/// SFU に対応したクライアントが mesh の部屋に入ると、その入室で SFU に切り替わるか。条件は
/// `maybe_switch_to_sfu` と同じで、入室する本人を足した人数で判定する。`prepare_room_for_join` が部屋の行を
/// ロックしているので、判定から切り替えまでの間に映像の状態（`update_state` は部屋の行を FOR SHARE で読む）
/// は変わらない。
async fn join_switches_to_sfu(
    tx: &mut toasty::Transaction<'_>,
    sfu: Option<&CallSfu>,
    channel_id: &str,
    as_of: &str,
) -> Result<bool, AppError> {
    let Some(sfu) = sfu else {
        return Ok(false);
    };
    let rows = toasty::sql::query(format!(
        "SELECT (count(*) + 1 > {} AND COALESCE(bool_and(sfu_capable), true)
                 AND NOT COALESCE(bool_or(is_video_on OR is_screen_sharing), false))::text
         FROM call_presence
         WHERE channel_id = $1 AND expires_at > $2::timestamptz",
        sfu.config.threshold
    ))
    .bind(channel_id.to_string())
    .bind(as_of.to_string())
    .exec(&mut *tx)
    .await?;
    Ok(rows.into_iter().any(|row| {
        matches!(
            row,
            toasty::stmt::Value::Record(rec)
                if matches!(rec.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true")
        )
    }))
}

/// 入室のあと、mesh の部屋が条件を満たしていれば SFU モードに切り替える（同じトランザクション）。
/// 条件は、在室の人数が `threshold` を超え、全員が SFU に対応していて、誰も映像を送っていないこと。
/// 映像は mesh だけで送るので、映像の間は mesh の定員まで切り替えを保留する（docs/calls-sfu.md）。
async fn maybe_switch_to_sfu(
    tx: &mut toasty::Transaction<'_>,
    sfu: Option<&CallSfu>,
    channel_id: &str,
    mode: RoomMode,
    as_of: &str,
) -> Result<(RoomMode, i64), AppError> {
    let Some(sfu) = sfu else {
        return Ok((RoomMode::Mesh, 0));
    };
    let rows = toasty::sql::query(format!(
        "UPDATE call_rooms r SET mode = 'sfu'
         FROM (SELECT count(*) AS n, bool_and(sfu_capable) AS all_capable,
                      bool_or(is_video_on OR is_screen_sharing) AS any_video
               FROM call_presence
               WHERE channel_id = $1 AND expires_at > $2::timestamptz) live
         WHERE r.channel_id = $1 AND r.mode = 'mesh'
           AND live.n > {} AND live.all_capable AND NOT live.any_video
         RETURNING json_build_object('mode', r.mode, 'epoch', r.epoch, 'track_version', r.track_version)::text",
        sfu.config.threshold
    ))
    .bind(channel_id.to_string())
    .bind(as_of.to_string())
    .exec(&mut *tx)
    .await?;
    let Some(room) = crate::call_sfu::rows_json::<RoomRow>(rows)
        .into_iter()
        .next()
    else {
        return room_mode(&mut *tx, Some(sfu), channel_id)
            .await
            .map(|(m, e)| {
                let _ = mode;
                (m, e)
            });
    };
    // 判定と同時に映像を始めた人がいても、SFU の部屋に映像の状態を残さない。クライアントは mode_changed
    // で映像を止め、表示も mesh のときだけにする。
    toasty::sql::statement(
        "UPDATE call_presence SET is_video_on = false, is_screen_sharing = false
         WHERE channel_id = $1 AND expires_at > $2::timestamptz AND (is_video_on OR is_screen_sharing)",
    )
    .bind(channel_id.to_string())
    .bind(as_of.to_string())
    .exec(&mut *tx)
    .await?;
    let event = CallDistributedEvent::ModeChanged {
        channel_id: channel_id.to_string(),
        mode: RoomMode::Sfu,
        epoch: room.epoch,
        max_participants: Some(sfu.capacity(RoomMode::Sfu)),
    };
    let payload = serde_json::to_string(&event).map_err(|e| AppError::Internal(e.into()))?;
    toasty::sql::statement("SELECT pg_notify('zoo_call_events', $1)")
        .bind(payload)
        .exec(&mut *tx)
        .await?;
    Ok((RoomMode::Sfu, room.epoch))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_ice_servers_keeps_configured_and_drops_duplicate_urls() {
        let base = serde_json::json!([
            {"urls": "stun:stun.cloudflare.com:3478"},
            {"urls": ["turn:turn.internal:3478"], "username": "a", "credential": "b"}
        ]);
        let extra = vec![
            serde_json::json!({"urls": ["stun:stun.cloudflare.com:3478"]}),
            serde_json::json!({
                "urls": ["turn:turn.cloudflare.com:3478?transport=udp"],
                "username": "u",
                "credential": "c"
            }),
        ];
        assert_eq!(
            merge_ice_servers(base, extra),
            serde_json::json!([
                {"urls": "stun:stun.cloudflare.com:3478"},
                {"urls": ["turn:turn.internal:3478"], "username": "a", "credential": "b"},
                {
                    "urls": ["turn:turn.cloudflare.com:3478?transport=udp"],
                    "username": "u",
                    "credential": "c"
                }
            ])
        );
    }

    #[tokio::test]
    async fn mode_change_reports_the_new_capacity_to_existing_sessions() {
        let registry = CallRegistry::new();
        let (tx, mut rx) = mpsc::channel(4);
        registry
            .register_local_session(Uuid::new_v4(), "chan-1".into(), "user-1".into(), tx)
            .await;

        for (payload, expected) in [
            (
                serde_json::json!({"type": "mode_changed", "channel_id": "chan-1", "mode": "sfu", "epoch": 2, "max_participants": 50}),
                Some(50),
            ),
            (
                serde_json::json!({"type": "mode_changed", "channel_id": "chan-1", "mode": "sfu", "epoch": 3}),
                None,
            ),
        ] {
            registry
                .dispatch_distributed_event(&payload.to_string())
                .await;
            let event = rx
                .try_recv()
                .expect("mode change is delivered to existing sessions");
            assert_eq!(event.event_type(), "mode_changed");
            assert_eq!(event.to_json()["max_participants"].as_u64(), expected);
        }
    }

    #[tokio::test]
    async fn test_call_registry_dispatch_events() {
        let registry = CallRegistry::new();
        let (tx1, mut rx1) = mpsc::channel(256);
        let session_1 = Uuid::new_v4();

        registry
            .register_local_session(session_1, "chan-1".into(), "user-1".into(), tx1)
            .await;

        let session_2 = Uuid::new_v4();
        let p2 = CallParticipant {
            session_id: session_2,
            user_id: "user-2".into(),
            user_name: "bob".into(),
            display_name: "Bob".into(),
            is_muted: false,
            joined_at: "2026-10-28T00:00:01Z".into(),
            video_capable: true,
            is_video_on: false,
            is_screen_sharing: false,
        };

        // ParticipantJoined イベントのディスパッチテスト
        let join_event = CallDistributedEvent::ParticipantJoined {
            channel_id: "chan-1".into(),
            participant: p2.clone(),
        };
        let join_json = serde_json::to_string(&join_event).unwrap();
        registry.dispatch_distributed_event(&join_json).await;

        let ev1 = rx1.recv().await.expect("should receive event");
        match ev1 {
            CallServerEvent::ParticipantJoined { participant } => {
                assert_eq!(participant.session_id, session_2);
            }
            _ => panic!("expected ParticipantJoined event"),
        }

        // Signal イベントのディスパッチテスト
        let sig_event = CallDistributedEvent::Signal {
            channel_id: "chan-1".into(),
            target_session_id: session_1,
            from_session_id: session_2,
            signal: serde_json::json!({"type": "offer", "sdp": "v=0..."}),
        };
        let sig_json = serde_json::to_string(&sig_event).unwrap();
        registry.dispatch_distributed_event(&sig_json).await;

        let ev2 = rx1.recv().await.expect("should receive event");
        match ev2 {
            CallServerEvent::Signal {
                from_session_id,
                signal,
            } => {
                assert_eq!(from_session_id, session_2);
                assert_eq!(signal["type"], "offer");
            }
            _ => panic!("expected Signal event"),
        }

        // ParticipantLeft イベントのディスパッチテスト
        let left_event = CallDistributedEvent::ParticipantLeft {
            channel_id: "chan-1".into(),
            session_id: session_2,
            user_id: "user-2".into(),
        };
        let left_json = serde_json::to_string(&left_event).unwrap();
        registry.dispatch_distributed_event(&left_json).await;

        let ev3 = rx1.recv().await.expect("should receive event");
        match ev3 {
            CallServerEvent::ParticipantLeft { session_id, .. } => {
                assert_eq!(session_id, session_2);
            }
            _ => panic!("expected ParticipantLeft event"),
        }
    }
}
