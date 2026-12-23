use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    response::sse::{Event, KeepAlive, Sse},
    routing::{get, post},
};
use futures_util::Stream;
use serde::Deserialize;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::AppError,
    models::{Channel, ChannelUser},
    push,
    routes::call_invites,
    state::AppState,
};

use citadel_calls::calls::{
    self, ActiveCallSummary, CallActor, CallRegistry, CallServerEvent, CallStatusResponse,
    HeartbeatPayload, JoinedRoom, LeavePayload, SignalPayload, StreamQuery, UpdateStatePayload,
};

/// PostgreSQL の LISTEN zoo_call_events を別タスクで実行し、
/// 受信した通知をローカルセッションへディスパッチする。
pub(crate) fn start_listener(registry: &CallRegistry, database_url: String) {
    let registry = registry.clone();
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
                            .terminate_all_local_sessions("PostgreSQL notification stream ended")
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

    // TURN の認証情報は入室した人にだけ room_state で渡す。
    Ok(Json(
        calls::call_status(
            &mut db,
            state.call_sfu.as_ref(),
            channel_id,
            configured_ice_servers(&state.config),
        )
        .await?,
    ))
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

    let sfu = state.call_sfu.as_ref();
    let actor = CallActor {
        id: &user.id,
        user_name: &user.user_name,
        display_name: &user.display_name,
    };
    let JoinedRoom {
        participants,
        first_in_room,
        mode: room_mode_now,
        epoch: room_epoch,
    } = match calls::join_room(
        &mut tx,
        sfu,
        channel_id.clone(),
        actor,
        &query,
        crate::models::now_utc_millis().to_string(),
    )
    .await
    {
        Ok(room) => room,
        Err(error) => {
            state
                .call_registry
                .unregister_local_session_if_user(&query.session_id, &user.id)
                .await;
            return Err(error.into());
        }
    };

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
    match calls::session_exists(&mut db, &channel_id, query.session_id).await {
        Ok(true) => {}
        Ok(false) => {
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
        max_participants: citadel_calls::call_sfu::capacity(sfu, room_mode_now),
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

    calls::send_signal(&mut db, &state.call_registry, channel_id, &user.id, body).await?;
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

    calls::update_state(
        &mut db,
        state.call_sfu.is_some(),
        channel_id,
        &user.id,
        body,
    )
    .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

async fn heartbeat(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<HeartbeatPayload>,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut db = state.db.clone();
    authorize_call_access(&mut db, &channel_id, &user).await?;

    calls::heartbeat(&mut db, channel_id, &user.id, body).await?;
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

    Ok(Json(
        calls::list_active_calls(&mut db, &user.id, is_guest).await?,
    ))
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
}
