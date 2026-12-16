use std::collections::HashSet;

use axum::{Json, Router, extract::State, routing::post};
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    db::get_current_txid,
    error::AppError,
    models::{Channel, ChannelUser, User},
    routes::{channels::ChannelResponse, e2ee, e2ee_channels, e2ee_convert, response::ApiResponse},
    state::AppState,
};

#[derive(Debug, Deserialize)]
pub struct CreateDmRequest {
    pub id: Option<String>,
    pub target_user_ids: Vec<String>,
    /// 暗号化 DM にするか（1 対 1 は既存の平文 DM があれば暗号化へ切り替え、既存の暗号化 DM があれば
    /// `encrypted: false` でもそれを返す。グループ DM は作成時だけ。docs/e2ee.md）。
    #[serde(default)]
    pub encrypted: bool,
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/dms", post(create_or_get_dm))
}

async fn ensure_guest_can_dm(
    tx: &mut toasty::Transaction<'_>,
    auth_user_id: &str,
    target_ids: &[&str],
) -> Result<(), AppError> {
    if crate::apps::events::guest(tx, auth_user_id).await? {
        for target in target_ids {
            // 自分自身との DM（メモ用）は、共有するチャンネルがなくてもよい。
            if *target == auth_user_id {
                continue;
            }
            crate::apps::one(
                tx,
                "SELECT '{}'::text FROM channel_user me \
                 JOIN channel_user other ON other.channel_id=me.channel_id \
                 JOIN channels c ON c.id=me.channel_id \
                 WHERE me.user_id=$1 AND other.user_id=$2 AND c.deleted_at IS NULL LIMIT 1",
                &[auth_user_id, target],
            )
            .await?;
        }
    }
    Ok(())
}

/// 1 対 1 DM の退出済みメンバーを復帰させる。`ChannelUser_pkey` 衝突時はロールバックして `Ok(None)`。
async fn rejoin_missing_participants(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
    auth_user_id: &str,
    target_id: &str,
) -> Result<Option<bool>, AppError> {
    let now = crate::models::now_utc_millis();
    let mut missing_members = Vec::with_capacity(2);
    // 自分自身との DM では auth_user_id と target_id が同じなので、1 人分だけ確認する。
    let participants: &[&str] = if auth_user_id == target_id {
        &[auth_user_id]
    } else {
        &[auth_user_id, target_id]
    };
    for &uid in participants {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(channel_id)
                .and(ChannelUser::fields().user_id().eq(uid)),
        )
        .first()
        .exec(&mut *tx)
        .await?;

        if membership.is_none() {
            missing_members.push(uid);
        }
    }

    let mut added_any = false;
    for uid in missing_members {
        let res = toasty::create!(ChannelUser {
            user_id: uid,
            channel_id: channel_id,
            joined_at: now,
        })
        .exec(&mut *tx)
        .await;

        if let Err(err) = res {
            // ChannelUser_pkey 衝突の場合は並行追加による競合なので呼び出し側でリトライする。
            if AppError::is_unique_violation(&err, Some("ChannelUser_pkey")) {
                tracing::warn!(
                    "Concurrent channel_user insert conflict (ChannelUser_pkey), retrying: {err}"
                );
                return Ok(None);
            }
            return Err(AppError::from(err));
        }
        added_any = true;
    }

    Ok(Some(added_any))
}

/// 1 対 1 DM の作成・復帰・暗号化切替を最大 2 回試す。PostgreSQL のデッドロック
/// (`deadlock_detected`, SQLSTATE 40P01) だけを 1 回再試行し、既存の UNIQUE
/// 制約違反による `Ok(None)` (呼び出し側の再試行) はそのまま保つ。
#[allow(clippy::too_many_arguments)]
async fn try_create_or_get_1on1_dm(
    state: &AppState,
    db: &mut toasty::Db,
    auth_user_id: &str,
    target_id: &str,
    plain_name: &str,
    enc_name: &str,
    custom_id: Option<String>,
    encrypted: bool,
    from_app: bool,
    extra_lock_members: &mut Vec<String>,
) -> Result<Option<ApiResponse<ChannelResponse>>, AppError> {
    let mut deadlock_retried = false;
    loop {
        match try_create_or_get_1on1_dm_once(
            state,
            db,
            auth_user_id,
            target_id,
            plain_name,
            enc_name,
            custom_id.clone(),
            encrypted,
            from_app,
            extra_lock_members,
        )
        .await
        {
            Ok(result) => return Ok(result),
            Err(AppError::Database(err))
                if !deadlock_retried && AppError::is_deadlock_detected(&err) =>
            {
                // `try_create_or_get_1on1_dm_once` returns after dropping its
                // transaction; toasty rolls back an unfinalized transaction on
                // drop, so the retry starts from a clean connection.
                tracing::warn!(
                    "Concurrent 1-on-1 DM transaction deadlocked (SQLSTATE 40P01), retrying once: {err}"
                );
                deadlock_retried = true;
            }
            Err(err) => return Err(err),
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn try_create_or_get_1on1_dm_once(
    state: &AppState,
    db: &mut toasty::Db,
    auth_user_id: &str,
    target_id: &str,
    plain_name: &str,
    enc_name: &str,
    custom_id: Option<String>,
    encrypted: bool,
    from_app: bool,
    extra_lock_members: &mut Vec<String>,
) -> Result<Option<ApiResponse<ChannelResponse>>, AppError> {
    let mut tx = db.transaction().await?;
    // 1 対 1 DM は平文要求でも既存の暗号化 DM を返して再参加（epoch 増加）しうるため、
    // 暗号化要求と同じくメンバー単位のロック（users FOR NO KEY UPDATE → advisory）を先に取る。
    // Slack 連携移行などで実メンバーが DM 名の 2 人と異なる場合は、extra_lock_members も合わせてロックする。
    // これにより、端末削除の一括 epoch 増加・POST /api/channels/{id}/encrypt・同じ 2 人の並行
    // POST /api/dms とも同じロック順（users → advisory → channels）で直列になる。
    let mut lock_ids: Vec<&str> = Vec::with_capacity(2 + extra_lock_members.len());
    lock_ids.push(auth_user_id);
    lock_ids.push(target_id);
    for id in extra_lock_members.iter() {
        lock_ids.push(id.as_str());
    }
    e2ee_channels::lock_members(&mut tx, &lock_ids).await?;
    // users 行をロックした後に、待機中にゲストへ変更されていないか再確認する（ロック順は users → 読み取り専用 SELECT）。
    // 無効化も同様に、ロック待ちの間に確定していたら 403 にする。
    e2ee_channels::ensure_actor_not_deactivated(&mut tx, auth_user_id).await?;
    ensure_guest_can_dm(&mut tx, auth_user_id, &[target_id]).await?;

    // 同じ 2 人で平文と暗号化の DM が分かれないよう、まず既存の暗号化 DM（edm:）を探す。
    // 既存データに両方ある場合も、暗号化 DM を優先して返す（DB 統合は行わない）。
    let existing_enc = Channel::filter(
        Channel::fields()
            .channel_name()
            .eq(enc_name)
            .and(Channel::fields().is_dm().eq(true))
            .and(Channel::fields().deleted_at().is_none()),
    )
    .first()
    .exec(&mut tx)
    .await?;

    if let Some(existing_channel) = existing_enc {
        // edm: の名前の行は暗号化 DM のはず。不整合なら平文の DM として返さない。
        if !existing_channel.encrypted {
            return Err(e2ee_channels::encrypted_mismatch());
        }
        // App（委任トークンを含む）は暗号化 DM にアクセスできない。
        if from_app {
            return Err(e2ee_channels::apps_forbidden());
        }
        // E2EE_ENCRYPTED_CHANNELS_ENABLED が false の間は、encrypted の指定にかかわらず
        // POST /api/dms 経路での暗号化 DM の取得・再参加（epoch 増加）を止める（docs/e2ee.md）。
        if !state.config.e2ee_encrypted_channels_enabled {
            return Err(e2ee_channels::disabled());
        }
        // 暗号化 DM の復帰も、並行する退出（leave_channel の channels FOR UPDATE）と直列にする。
        toasty::sql::query("SELECT id FROM channels WHERE id = $1 FOR NO KEY UPDATE")
            .bind(existing_channel.id.as_str())
            .exec(&mut tx)
            .await?;

        let Some(added_any) =
            rejoin_missing_participants(&mut tx, &existing_channel.id, auth_user_id, target_id)
                .await?
        else {
            let _ = tx.rollback().await;
            return Ok(None);
        };

        if !added_any {
            // 両者とも既に所属中: WAL 書き込みなしで既存チャンネルを返却 (txid: None)
            return Ok(Some(ApiResponse::new(
                ChannelResponse::from(existing_channel),
                None,
            )));
        }

        // 退出していたメンバーが戻ったときだけ epoch を増やす。
        e2ee_channels::bump_channel_epoch(&mut tx, &existing_channel.id).await?;
        let txid = get_current_txid(&mut tx).await?;
        let channel = Channel::get_by_id(&mut tx, existing_channel.id.as_str()).await?;
        tx.commit().await?;

        return Ok(Some(ApiResponse::new(ChannelResponse::from(channel), txid)));
    }

    // 次に既存の平文 DM（dm:）を探す。
    let existing_plain = Channel::filter(
        Channel::fields()
            .channel_name()
            .eq(plain_name)
            .and(Channel::fields().is_dm().eq(true))
            .and(Channel::fields().deleted_at().is_none()),
    )
    .first()
    .exec(&mut tx)
    .await?;

    if let Some(existing_channel) = existing_plain {
        // 防御的検査: dm: の行が何らかの理由で暗号化済みなら、平文として扱わない。
        if existing_channel.encrypted {
            if from_app {
                return Err(e2ee_channels::apps_forbidden());
            }
            if !state.config.e2ee_encrypted_channels_enabled {
                return Err(e2ee_channels::disabled());
            }
            toasty::sql::query("SELECT id FROM channels WHERE id = $1 FOR NO KEY UPDATE")
                .bind(existing_channel.id.as_str())
                .exec(&mut tx)
                .await?;
            let Some(added_any) =
                rejoin_missing_participants(&mut tx, &existing_channel.id, auth_user_id, target_id)
                    .await?
            else {
                let _ = tx.rollback().await;
                return Ok(None);
            };
            if !added_any {
                return Ok(Some(ApiResponse::new(
                    ChannelResponse::from(existing_channel),
                    None,
                )));
            }
            e2ee_channels::bump_channel_epoch(&mut tx, &existing_channel.id).await?;
            let txid = get_current_txid(&mut tx).await?;
            let channel = Channel::get_by_id(&mut tx, existing_channel.id.as_str()).await?;
            tx.commit().await?;
            return Ok(Some(ApiResponse::new(ChannelResponse::from(channel), txid)));
        }

        if encrypted {
            // 既存の平文 DM がある状態で暗号化 DM を求められたら、新しい edm: を作らず
            // この DM をそのまま暗号化へ切り替える（POST /api/channels/{id}/encrypt と同じ規則）。
            let Some(locked) = e2ee::first(
                &mut tx,
                "SELECT json_build_object('encrypted', encrypted, 'deleted', deleted_at IS NOT NULL,
                   'archived', archive_at IS NOT NULL, 'is_private', is_private)::text
                 FROM channels WHERE id = $1 FOR UPDATE",
                &[existing_channel.id.as_str()],
            )
            .await?
            else {
                let _ = tx.rollback().await;
                return Ok(None);
            };
            if locked["deleted"] == true {
                let _ = tx.rollback().await;
                return Ok(None);
            }
            if locked["encrypted"] == true {
                let Some(added_any) = rejoin_missing_participants(
                    &mut tx,
                    &existing_channel.id,
                    auth_user_id,
                    target_id,
                )
                .await?
                else {
                    let _ = tx.rollback().await;
                    return Ok(None);
                };
                if added_any {
                    e2ee_channels::bump_channel_epoch(&mut tx, &existing_channel.id).await?;
                }
                let txid = if added_any {
                    Some(get_current_txid(&mut tx).await?)
                } else {
                    None
                };
                let channel = Channel::get_by_id(&mut tx, existing_channel.id.as_str()).await?;
                tx.commit().await?;
                return Ok(Some(ApiResponse::new(ChannelResponse::from(channel), txid)));
            }
            if locked["is_private"] != true {
                return Err(e2ee_channels::public_forbidden());
            }
            if locked["archived"] == true {
                return Err(AppError::BadRequest(
                    "Cannot encrypt an archived channel".into(),
                ));
            }
            // 実メンバー（Slack 連携移行などで DM 名の 2 人と異なりうる）を channels FOR UPDATE 後に確認する。
            // ロックしていないメンバーがいれば、全員を ID 順でロックし直すためにやり直す（e2ee_convert と同じ規則）。
            let actual_members = e2ee_convert::member_ids(&mut tx, &existing_channel.id).await?;
            let missing_lock = actual_members.iter().any(|m| {
                m != auth_user_id
                    && m != target_id
                    && !extra_lock_members.iter().any(|locked_id| locked_id == m)
            });
            if missing_lock {
                *extra_lock_members = actual_members;
                let _ = tx.rollback().await;
                return Ok(None);
            }
            let mut final_members: HashSet<&str> =
                actual_members.iter().map(String::as_str).collect();
            final_members.insert(auth_user_id);
            final_members.insert(target_id);
            if final_members.len() as i64 > e2ee_channels::MAX_ENCRYPTED_CHANNEL_MEMBERS {
                return Err(e2ee::limit_exceeded("members"));
            }
            let blockers = e2ee_convert::find_conversion_blockers(
                &mut tx,
                &existing_channel.id,
                Some(enc_name),
            )
            .await?;
            if !blockers.is_empty() {
                return Err(e2ee_channels::conversion_blocked(&blockers));
            }

            let orphans = e2ee_convert::apply_channel_encryption(
                &mut tx,
                &existing_channel.id,
                Some(enc_name),
            )
            .await?;
            if rejoin_missing_participants(&mut tx, &existing_channel.id, auth_user_id, target_id)
                .await?
                .is_none()
            {
                let _ = tx.rollback().await;
                return Ok(None);
            }

            let txid = get_current_txid(&mut tx).await?;
            let channel = Channel::get_by_id(&mut tx, existing_channel.id.as_str()).await?;
            tx.commit().await?;
            if !orphans.is_empty() {
                e2ee_convert::remove_orphan_objects(state, orphans);
            }
            return Ok(Some(ApiResponse::new(ChannelResponse::from(channel), txid)));
        }

        // 平文の DM は、ロックなしで読んだあとに暗号化へ切り替わっていることがある。
        // 切り替えと直列にし、切り替わっていたら最初からやり直す（やり直しで edm: を返す）。
        if e2ee_channels::lock_encryption(&mut tx, &existing_channel.id).await? {
            let _ = tx.rollback().await;
            return Ok(None);
        }

        let Some(added_any) =
            rejoin_missing_participants(&mut tx, &existing_channel.id, auth_user_id, target_id)
                .await?
        else {
            let _ = tx.rollback().await;
            return Ok(None);
        };

        if !added_any {
            return Ok(Some(ApiResponse::new(
                ChannelResponse::from(existing_channel),
                None,
            )));
        }

        let txid = get_current_txid(&mut tx).await?;
        let channel = Channel::get_by_id(&mut tx, existing_channel.id.as_str()).await?;
        tx.commit().await?;

        return Ok(Some(ApiResponse::new(ChannelResponse::from(channel), txid)));
    }

    // 1対1 DM の新規作成
    let channel_name = if encrypted { enc_name } else { plain_name };
    let channel_id = custom_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let now = crate::models::now_utc_millis();

    let channel_res = toasty::create!(Channel {
        id: channel_id.as_str(),
        channel_name: channel_name,
        description: None,
        created_user_id: auth_user_id,
        is_private: true,
        is_nsfw: false,
        is_dm: true,
        created_at: now,
        updated_at: None,
        archive_at: None,
        deleted_at: None,
        encrypted,
        membership_epoch: 0,
    })
    .exec(&mut tx)
    .await;

    let channel = match channel_res {
        Ok(c) => c,
        Err(err) => {
            let _ = tx.rollback().await;
            // channels_channel_name_key 衝突の場合は並行作成競合なのでリトライ
            if AppError::is_unique_violation(&err, Some("channels_channel_name_key")) {
                tracing::warn!(
                    "Concurrent 1-on-1 DM channel creation conflict (channels_channel_name_key), retrying: {err}"
                );
                return Ok(None);
            }
            return Err(AppError::from(err));
        }
    };

    if let Err(err) = toasty::create!(ChannelUser {
        user_id: auth_user_id,
        channel_id: channel_id.as_str(),
        joined_at: now,
    })
    .exec(&mut tx)
    .await
    {
        let _ = tx.rollback().await;
        if AppError::is_unique_violation(&err, Some("ChannelUser_pkey")) {
            tracing::warn!(
                "Concurrent channel_user insert conflict (ChannelUser_pkey), retrying: {err}"
            );
            return Ok(None);
        }
        return Err(AppError::from(err));
    }

    // 自分自身との DM は、メンバーが自分 1 人だけ。
    if target_id != auth_user_id
        && let Err(err) = toasty::create!(ChannelUser {
            user_id: target_id,
            channel_id: channel_id.as_str(),
            joined_at: now,
        })
        .exec(&mut tx)
        .await
    {
        let _ = tx.rollback().await;
        if AppError::is_unique_violation(&err, Some("ChannelUser_pkey")) {
            tracing::warn!(
                "Concurrent channel_user insert conflict (ChannelUser_pkey), retrying: {err}"
            );
            return Ok(None);
        }
        return Err(AppError::from(err));
    }

    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;

    Ok(Some(ApiResponse::new(ChannelResponse::from(channel), txid)))
}

pub(crate) async fn create_or_get_dm(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Json(payload): Json<CreateDmRequest>,
) -> Result<Json<ApiResponse<ChannelResponse>>, AppError> {
    create_or_get_dm_inner(state, auth_user, payload, false).await
}

pub(crate) async fn create_or_get_dm_for_app(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Json(payload): Json<CreateDmRequest>,
) -> Result<Json<ApiResponse<ChannelResponse>>, AppError> {
    create_or_get_dm_inner(state, auth_user, payload, true).await
}

async fn create_or_get_dm_inner(
    state: AppState,
    auth_user: AuthUser,
    payload: CreateDmRequest,
    from_app: bool,
) -> Result<Json<ApiResponse<ChannelResponse>>, AppError> {
    if payload.target_user_ids.is_empty() {
        return Err(AppError::BadRequest(
            "target_user_ids must not be empty".into(),
        ));
    }

    // 自身を含め最大 10 名 (ターゲットは最大 9 名)
    if payload.target_user_ids.len() > 9 {
        return Err(AppError::BadRequest(
            "Direct message group cannot exceed 10 members (including yourself)".into(),
        ));
    }

    if payload.encrypted {
        e2ee_channels::check_encrypted_creation(&state, from_app)?;
    }

    if let Some(ref id) = payload.id {
        Uuid::parse_str(id)
            .map_err(|_| AppError::BadRequest(format!("channel id is not a valid UUID: {id}")))?;
    }

    // 重複チェック
    let mut seen = HashSet::new();
    for uid in &payload.target_user_ids {
        Uuid::parse_str(uid)
            .map_err(|_| AppError::BadRequest(format!("user_id is not a valid UUID: {uid}")))?;

        // 自分自身は、単独で指定したときだけ許す（メモ用の自分との DM）。グループには含められない。
        if uid == &auth_user.id && payload.target_user_ids.len() > 1 {
            return Err(AppError::BadRequest(
                "Cannot include yourself in target_user_ids".into(),
            ));
        }

        if !seen.insert(uid) {
            return Err(AppError::BadRequest(
                "target_user_ids must not contain duplicate users".into(),
            ));
        }
    }

    let mut db = state.db.clone();

    if payload.encrypted {
        // Bot ユーザーが直接 /api/dms で暗号化 DM を作ったり切り替えたりできないようにする。
        let actor = User::get_by_id(&mut db, auth_user.id.as_str()).await?;
        if actor.is_bot {
            return Err(e2ee_channels::apps_forbidden());
        }
    }

    let target_refs: Vec<&str> = payload.target_user_ids.iter().map(String::as_str).collect();
    if crate::apps::events::guest_in_db(&mut db, &auth_user.id).await? {
        let mut tx = db.transaction().await?;
        ensure_guest_can_dm(&mut tx, &auth_user.id, &target_refs).await?;
    }
    // 参加予定ユーザーの存在確認 (リード操作のためトランザクション外で実行)
    for uid in &payload.target_user_ids {
        let target = User::get_by_id(&mut db, uid.as_str())
            .await
            .map_err(|err| {
                if err.is_record_not_found() {
                    AppError::BadRequest(format!("Target user not found: {uid}"))
                } else {
                    AppError::from(err)
                }
            })?;
        // 暗号化 DM には App（Bot）を入れない（#358）。Webhook のユーザーなどの bot も同じ。
        if target.is_bot && payload.encrypted {
            return Err(e2ee_channels::apps_forbidden());
        }
        // Bot 自身との DM（自分自身との DM は人間のメモ用）は作らない。
        if target.is_bot && uid == &auth_user.id {
            return Err(AppError::BadRequest(
                "Cannot start a DM with yourself as an integration user".into(),
            ));
        }
        if target.is_bot && !crate::apps::bot_can_chat(&mut db, uid).await? {
            return Err(AppError::BadRequest(
                "Cannot start a DM with an integration user".into(),
            ));
        }
    }

    // 1対1 DM
    // 並行作成・並行復帰による UNIQUE 制約違反 (channels_channel_name_key, ChannelUser_pkey) に備え、
    // 競合時は最大 1 回リトライして既存チャンネルの取得・復帰処理を行う。
    if payload.target_user_ids.len() == 1 {
        let target_id = &payload.target_user_ids[0];
        let (user_a, user_b) = if auth_user.id < *target_id {
            (auth_user.id.as_str(), target_id.as_str())
        } else {
            (target_id.as_str(), auth_user.id.as_str())
        };
        let plain_name = format!("dm:{user_a}:{user_b}");
        let enc_name = format!("edm:{user_a}:{user_b}");

        let mut extra_lock_members = Vec::new();
        for _ in 0..4 {
            if let Some(resp) = try_create_or_get_1on1_dm(
                &state,
                &mut db,
                &auth_user.id,
                target_id,
                &plain_name,
                &enc_name,
                payload.id.clone(),
                payload.encrypted,
                from_app,
                &mut extra_lock_members,
            )
            .await?
            {
                return Ok(Json(resp));
            }
        }

        return Err(AppError::Conflict(
            "Failed to create or get direct message channel due to concurrent conflict. Please retry.".into(),
        ));
    }

    // グループ DM の新規作成
    let mut tx = db.transaction().await?;
    let mut members: Vec<&str> = payload.target_user_ids.iter().map(String::as_str).collect();
    members.push(auth_user.id.as_str());
    if payload.encrypted {
        // メンバー単位のロック（端末の削除などでの一括の epoch の増加と直列にする）を、チャンネルの行より前に取る。
        e2ee_channels::lock_members(&mut tx, &members).await?;
    } else {
        e2ee_channels::lock_membership_users(&mut tx, &members).await?;
    }
    // users 行をロックした後に、待機中にゲストへ変更されていないか再確認する（ロック順は users → 読み取り専用 SELECT）。
    // 無効化も同様に、ロック待ちの間に確定していたら 403 にする。
    e2ee_channels::ensure_actor_not_deactivated(&mut tx, &auth_user.id).await?;
    ensure_guest_can_dm(&mut tx, &auth_user.id, &target_refs).await?;
    let channel_id = payload.id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let group_uuid = Uuid::new_v4().to_string();
    let channel_name = format!("dm:group:{group_uuid}");
    let now = crate::models::now_utc_millis();

    let channel = toasty::create!(Channel {
        id: channel_id.as_str(),
        channel_name: channel_name.as_str(),
        description: None,
        created_user_id: auth_user.id.as_str(),
        is_private: true,
        is_nsfw: false,
        is_dm: true,
        created_at: now,
        updated_at: None,
        archive_at: None,
        deleted_at: None,
        encrypted: payload.encrypted,
        membership_epoch: 0,
    })
    .exec(&mut tx)
    .await?;

    // 自分を追加
    toasty::create!(ChannelUser {
        user_id: auth_user.id.as_str(),
        channel_id: channel_id.as_str(),
        joined_at: now,
    })
    .exec(&mut tx)
    .await?;

    // ターゲットユーザー全員を追加
    for uid in &payload.target_user_ids {
        toasty::create!(ChannelUser {
            user_id: uid.as_str(),
            channel_id: channel_id.as_str(),
            joined_at: now,
        })
        .exec(&mut tx)
        .await?;
    }

    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;

    Ok(Json(ApiResponse::new(ChannelResponse::from(channel), txid)))
}
