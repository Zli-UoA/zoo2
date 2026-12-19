//! HTTP authorization and Notify orchestration for call invitations.
use crate::{
    auth::AuthUser,
    error::AppError,
    models::{Channel, Notification, now_utc_millis},
    push::{self, CALL_INVITE_TTL_SECONDS, CallInvitePush},
    routes::calls::authorize_call_access,
    state::AppState,
};
use axum::{
    Json,
    extract::{Path, State},
};
use citadel_calls::call_invites::CreateInvitesRequest;
use citadel_calls::{call_invites as invites, call_sfu::CallSfu};
use invites::{Action, Invite};
use uuid::Uuid;

fn push_invites(invites: Vec<Invite>) -> Vec<CallInvitePush> {
    invites
        .into_iter()
        .map(|i| CallInvitePush {
            id: i.id,
            channel_id: i.channel_id,
            inviter_id: i.inviter_id,
            invitee_id: i.invitee_id,
        })
        .collect()
}

pub async fn pending(
    State(state): State<AppState>,
    actor: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<serde_json::Value>, AppError> {
    let pending = invites::pending(&mut state.db.clone(), &actor.id, id).await?;
    Ok(Json(serde_json::json!({"pending": pending})))
}

pub async fn create_dm_invites(
    db: &mut toasty::Db,
    sfu: Option<&CallSfu>,
    channel_id: &str,
    inviter_id: &str,
) -> Result<Vec<CallInvitePush>, AppError> {
    let members = invites::dm_invitees(db, channel_id, inviter_id).await?;
    if members.is_empty() {
        return Ok(Vec::new());
    }
    let mut tx = db.transaction().await?;
    let created = push_invites(
        invites::insert_invites(
            &mut tx,
            sfu,
            CALL_INVITE_TTL_SECONDS,
            channel_id,
            inviter_id,
            &members,
        )
        .await?,
    );
    push::worker::calls(&mut tx, &created, false, sfu.is_some()).await?;
    tx.commit().await?;
    Ok(created)
}

pub async fn accept_on_join(
    db: &mut toasty::Db,
    channel_id: &str,
    user_id: &str,
) -> Result<Vec<CallInvitePush>, AppError> {
    let mut tx = db.transaction().await?;
    let ended = push_invites(invites::accept_on_join(&mut tx, channel_id, user_id).await?);
    push::worker::calls(&mut tx, &ended, true, false).await?;
    tx.commit().await?;
    Ok(ended)
}

pub async fn cancel_orphaned(db: &mut toasty::Db, channel_id: &str) {
    cancel_orphaned_in(db, Some(channel_id)).await;
}

async fn cancel_orphaned_in(db: &mut toasty::Db, channel_id: Option<&str>) {
    let result: Result<_, AppError> = async {
        let mut tx = db.transaction().await?;
        let ended = push_invites(invites::cancel_orphaned(&mut tx, channel_id).await?);
        push::worker::calls(&mut tx, &ended, true, false).await?;
        tx.commit().await?;
        Ok(ended)
    }
    .await;
    match result {
        Ok(ended) => push::dispatch_call_invite_ends(db.clone(), ended).await,
        Err(e) => tracing::warn!("Failed to cancel orphaned call invites: {e}"),
    }
}

pub async fn sweep(db: &mut toasty::Db) -> Result<(), AppError> {
    invites::repair_joined(db).await?;
    let mut tx = db.transaction().await?;
    let ended = push_invites(invites::accept_joined(&mut tx).await?);
    push::worker::calls(&mut tx, &ended, true, false).await?;
    tx.commit().await?;
    push::dispatch_call_invite_ends(db.clone(), ended).await;

    let mut tx = db.transaction().await?;
    let missed = invites::mark_missed(&mut tx).await?;
    let candidates: Vec<_> = missed
        .iter()
        .map(|invite| citadel_notify::MissedCall {
            id: &invite.notification_id,
            user_id: &invite.invitee_id,
            actor_id: &invite.inviter_id,
            channel_id: &invite.channel_id,
        })
        .collect();
    let notified = citadel_notify::record_missed_calls(&mut tx, &candidates).await?;
    {
        let now = now_utc_millis();
        let notifications: Vec<_> = missed
            .iter()
            .filter(|m| notified.contains(&m.notification_id))
            .map(|m| Notification {
                id: m.notification_id.clone(),
                user_id: m.invitee_id.clone(),
                actor_id: m.inviter_id.clone(),
                channel_id: m.channel_id.clone(),
                message_id: None,
                notification_type: "missed_call".into(),
                is_read: false,
                created_at: now,
            })
            .collect();
        let ended: Vec<_> = missed
            .iter()
            .map(|m| CallInvitePush {
                id: m.id.clone(),
                channel_id: m.channel_id.clone(),
                inviter_id: m.inviter_id.clone(),
                invitee_id: m.invitee_id.clone(),
            })
            .collect();
        push::worker::calls(&mut tx, &ended, true, false).await?;
        push::worker::events(&mut tx, &notifications).await?;
        tx.commit().await?;
        push::dispatch_call_invite_ends(db.clone(), ended).await;
        push::dispatch_db(db.clone(), notifications).await;
    }
    cancel_orphaned_in(db, None).await;
    Ok(())
}

/// 招待される人が、そのチャンネルの通話に入れる人か（有効なユーザーで、非公開・guest ならメンバー）。
async fn invitee_can_join(
    db: &mut toasty::Db,
    channel: &Channel,
    user_id: &str,
) -> Result<bool, AppError> {
    let usable = toasty::sql::query(
        "SELECT 1 FROM users WHERE id = $1 AND NOT is_bot AND NOT is_deactivated",
    )
    .bind(user_id.to_string())
    .exec(&mut *db)
    .await?;
    if usable.is_empty() {
        return Ok(false);
    }
    let is_guest = crate::apps::events::guest_in_db(&mut *db, user_id).await?;
    if channel.is_private || is_guest {
        let member =
            toasty::sql::query("SELECT 1 FROM channel_user WHERE channel_id = $1 AND user_id = $2")
                .bind(channel.id.clone())
                .bind(user_id.to_string())
                .exec(&mut *db)
                .await?;
        return Ok(!member.is_empty());
    }
    Ok(true)
}

/// `POST /api/channels/{id}/call/invites`: 通話中の人が、チャンネルのメンバーを呼ぶ。DM では使えない
/// （DM は、通話を始めると相手を自動で呼ぶ）。
pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<CreateInvitesRequest>,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut db = state.db.clone();
    let channel = authorize_call_access(&mut db, &channel_id, &user).await?;
    if channel.is_dm {
        return Err(AppError::BadRequest(
            "DM では、通話を始めると相手を自動で呼びます".into(),
        ));
    }

    let ids = invites::validate_invitees(body, &user.id)?;
    invites::require_presence(&mut db, &channel_id, &user.id).await?;

    // 見えないチャンネルのメンバーかどうかを漏らさないよう、どれが理由でも同じ 404。
    for id in &ids {
        if !invitee_can_join(&mut db, &channel, id).await? {
            return Err(AppError::NotFound("User not found in this channel".into()));
        }
    }

    let mut tx = db.transaction().await?;
    let created = push_invites(
        invites::insert_invites(
            &mut tx,
            state.call_sfu.as_ref(),
            CALL_INVITE_TTL_SECONDS,
            &channel_id,
            &user.id,
            &ids,
        )
        .await?,
    );
    push::worker::calls(&mut tx, &created, false, state.call_sfu.is_some()).await?;
    tx.commit().await?;
    push::dispatch_call_invites(state.db.clone(), created.clone(), state.call_sfu.is_some()).await;

    Ok(Json(serde_json::json!({
        "invites": created
            .iter()
            .map(|i| serde_json::json!({ "id": i.id, "invitee_id": i.invitee_id }))
            .collect::<Vec<_>>(),
    })))
}

async fn respond(
    state: AppState,
    user: AuthUser,
    id: String,
    action: Action,
) -> Result<Json<serde_json::Value>, AppError> {
    let mut db = state.db.clone();
    let channel_id = invites::response_channel(&mut db, &user.id, &id, action).await?;
    if action == Action::Accept {
        authorize_call_access(&mut db, &channel_id, &user).await?;
    }
    let mut tx = db.transaction().await?;
    let ended = push_invites(invites::respond(&mut tx, &id, action).await?);
    push::worker::calls(&mut tx, &ended, true, false).await?;
    tx.commit().await?;
    // 応答・拒否・取り消しを、呼ばれた人の他の端末に伝えて、出ている通知を閉じる。
    push::dispatch_call_invite_ends(state.db.clone(), ended).await;

    Ok(Json(
        serde_json::json!({ "ok": true, "channel_id": channel_id }),
    ))
}

/// `POST /api/call-invites/{id}/accept`: 呼ばれた人が応答する（通話への参加は、続けて SSE で行う）。
pub async fn accept(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, AppError> {
    respond(state, user, id, Action::Accept).await
}

/// `POST /api/call-invites/{id}/decline`: 呼ばれた人が拒否する。
pub async fn decline(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, AppError> {
    respond(state, user, id, Action::Decline).await
}

/// `POST /api/call-invites/{id}/cancel`: 呼んだ人が呼び出しをやめる。
pub async fn cancel(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, AppError> {
    respond(state, user, id, Action::Cancel).await
}

pub(crate) fn start_sweeper(db: toasty::Db) {
    // 招待の期限は 30 秒と短いので、presence より短い間隔で見る。
    let mut invite_db = db;
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(3));
        loop {
            interval.tick().await;
            if let Err(e) = sweep(&mut invite_db).await {
                tracing::warn!("Failed to sweep call invites: {e}");
            }
        }
    });
}
