use std::collections::HashSet;

use axum::{Json, Router, extract::State, routing::post};
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    db::get_current_txid,
    error::AppError,
    models::{Channel, ChannelUser, User},
    routes::{channels::ChannelResponse, e2ee_channels, response::ApiResponse},
    state::AppState,
};

#[derive(Debug, Deserialize)]
pub struct CreateDmRequest {
    pub id: Option<String>,
    pub target_user_ids: Vec<String>,
    /// 暗号化 DM にするか（作成時だけ。1 対 1 は `edm:` の名前で別の行になる。docs/e2ee.md）。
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

/// 1 対 1 DM の作成・復帰を最大 2 回試す。PostgreSQL のデッドロック
/// (`deadlock_detected`, SQLSTATE 40P01) だけを 1 回再試行し、既存の UNIQUE
/// 制約違反による `Ok(None)` (呼び出し側の再試行) はそのまま保つ。
async fn try_create_or_get_1on1_dm(
    db: &mut toasty::Db,
    auth_user_id: &str,
    target_id: &str,
    channel_name: &str,
    custom_id: Option<String>,
    encrypted: bool,
) -> Result<Option<ApiResponse<ChannelResponse>>, AppError> {
    let mut deadlock_retried = false;
    loop {
        match try_create_or_get_1on1_dm_once(
            db,
            auth_user_id,
            target_id,
            channel_name,
            custom_id.clone(),
            encrypted,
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

async fn try_create_or_get_1on1_dm_once(
    db: &mut toasty::Db,
    auth_user_id: &str,
    target_id: &str,
    channel_name: &str,
    custom_id: Option<String>,
    encrypted: bool,
) -> Result<Option<ApiResponse<ChannelResponse>>, AppError> {
    let mut tx = db.transaction().await?;
    if encrypted {
        // メンバー単位のロック（端末の削除などでの一括の epoch の増加と直列にする）を、チャンネルの行より前に取る。
        e2ee_channels::lock_members(&mut tx, &[auth_user_id, target_id]).await?;
    } else {
        // 平文 DM の再開で channel_user を追加する場合、DB トリガーが users をロックする。
        // E2EE 切替は users → channels の順にロックするため、先に両ユーザーを ID 順で
        // ロックし、channel KEY SHARE を取った後で users を待つ逆順を作らない。
        e2ee_channels::lock_membership_users(&mut tx, &[auth_user_id, target_id]).await?;
    }
    // users 行をロックした後に、待機中にゲストへ変更されていないか再確認する（ロック順は users → 読み取り専用 SELECT）。
    // 無効化も同様に、ロック待ちの間に確定していたら 403 にする。
    e2ee_channels::ensure_actor_not_deactivated(&mut tx, auth_user_id).await?;
    ensure_guest_can_dm(&mut tx, auth_user_id, &[target_id]).await?;

    let existing = Channel::filter(
        Channel::fields()
            .channel_name()
            .eq(channel_name)
            .and(Channel::fields().is_dm().eq(true))
            .and(Channel::fields().deleted_at().is_none()),
    )
    .first()
    .exec(&mut tx)
    .await?;

    if let Some(existing_channel) = existing {
        // edm: の名前の行は暗号化 DM のはず。不整合なら平文の DM として返さない。
        if existing_channel.encrypted != encrypted {
            return Err(e2ee_channels::encrypted_mismatch());
        }
        // 平文の DM は、ロックなしで読んだあとに暗号化へ切り替わっている（名前も edm: に変わる。#367）ことがある。
        // 切り替えと直列にし、切り替わっていたら最初からやり直す（dm: の名前では見つからず、新しい平文の DM を作る）。
        if !encrypted && e2ee_channels::lock_encryption(&mut tx, &existing_channel.id).await? {
            let _ = tx.rollback().await;
            return Ok(None);
        }
        // 暗号化 DM の復帰も、並行する退出（leave_channel の channels FOR UPDATE）と直列にする。
        // メンバー単位のロック（users FOR NO KEY UPDATE → advisory）を取ったあと、所属の読み取りの
        // 前にチャンネルの行を FOR NO KEY UPDATE で固定する。退出側があとで必要とする users の
        // ロックは FK 検査の FOR KEY SHARE だけなので、この順序は退出側とデッドロックしない
        // （暗号化への切り替えも同じ users → channels の順でロックを取る）。
        if encrypted {
            toasty::sql::query("SELECT id FROM channels WHERE id = $1 FOR NO KEY UPDATE")
                .bind(existing_channel.id.as_str())
                .exec(&mut tx)
                .await?;
        }
        let mut added_any = false;
        let now = crate::models::now_utc_millis();

        // 先に退出済みメンバーを特定する。users は上でロック済み。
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
                    .eq(existing_channel.id.as_str())
                    .and(ChannelUser::fields().user_id().eq(uid)),
            )
            .first()
            .exec(&mut tx)
            .await?;

            if membership.is_none() {
                missing_members.push(uid);
            }
        }

        // 1対1 DM の両者について、退出済みなら復帰させる。
        for uid in missing_members {
            let res = toasty::create!(ChannelUser {
                user_id: uid,
                channel_id: existing_channel.id.as_str(),
                joined_at: now,
            })
            .exec(&mut tx)
            .await;

            if let Err(err) = res {
                let _ = tx.rollback().await;
                // ChannelUser_pkey 衝突の場合は並行追加による競合なのでリトライ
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

        // 退出していたメンバーが戻ったときだけ増やす。
        if added_any && existing_channel.encrypted {
            e2ee_channels::bump_channel_epoch(&mut tx, &existing_channel.id).await?;
        }

        if !added_any {
            // 両者とも既に所属中: WAL 書き込みなしで既存チャンネルを返却 (txid: None)
            return Ok(Some(ApiResponse::new(
                ChannelResponse::from(existing_channel),
                None,
            )));
        }

        let txid = get_current_txid(&mut tx).await?;

        // epoch を増やしたので読み直す。
        let channel = Channel::get_by_id(&mut tx, existing_channel.id.as_str()).await?;
        tx.commit().await?;

        return Ok(Some(ApiResponse::new(ChannelResponse::from(channel), txid)));
    }

    // 1対1 DM の新規作成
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
        // App からの作成は apps/api.rs の dm で拒否する（ここは人間の POST /api/dms と共用）。
        e2ee_channels::check_encrypted_creation(&state, false)?;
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
        // 暗号化 DM は edm: の名前で、平文の DM とは別の行にする。
        let prefix = if payload.encrypted { "edm" } else { "dm" };
        let channel_name = format!("{prefix}:{user_a}:{user_b}");

        for _ in 0..2 {
            if let Some(resp) = try_create_or_get_1on1_dm(
                &mut db,
                &auth_user.id,
                target_id,
                &channel_name,
                payload.id.clone(),
                payload.encrypted,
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
