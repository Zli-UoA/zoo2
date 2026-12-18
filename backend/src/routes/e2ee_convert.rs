//! 既存の非公開チャンネルと DM を暗号化に切り替える（#367）。仕様は `docs/e2ee.md` の「既存のチャンネルの暗号化」。
//!
//! `POST /api/channels/{id}/encrypt` は、`channels.encrypted` を false から true にだけ変える（戻せない）。
//! 切り替える前のメッセージは平文のまま残り、切り替えたあとのメッセージだけを暗号化する。
//!
//! ロックの順は `routes/e2ee.rs` の先頭のとおり：メンバー単位のロック（今のメンバー全員、`user_id` の昇順）、
//! `channels` の行（`FOR UPDATE`）。`FOR UPDATE` は、平文の経路が取る `FOR KEY SHARE`（外部キーの検査、
//! `e2ee_channels::lock_encryption`、DB のトリガー）と衝突するので、平文の送信、メンバーの変更、Slack の取り込みは、
//! 切り替えの前か後のどちらかに並ぶ。

use axum::{
    Json, Router,
    extract::{Path, State},
    routing::post,
};
use uuid::Uuid;

use crate::{
    auth::{
        AuthUser,
        rbac::{can_manage_channel, is_workspace_admin},
    },
    db::get_current_txid,
    error::AppError,
    models::{Channel, ChannelUser},
    routes::{
        channels::ChannelResponse,
        e2ee::{first, limit_exceeded, rows},
        e2ee_channels::{
            self, MAX_ENCRYPTED_CHANNEL_MEMBERS, apps_forbidden, conversion_blocked, disabled,
            public_forbidden,
        },
        response::ApiResponse,
    },
    state::AppState,
};

/// 読んだメンバーと、チャンネルの行をロックしたあとのメンバーが違ったときに、最初からやり直す回数。
const ATTEMPTS: usize = 3;

pub fn router() -> Router<AppState> {
    Router::new().route("/api/channels/{id}/encrypt", post(encrypt_channel))
}

pub(crate) async fn encrypt_channel(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<ChannelResponse>>, AppError> {
    Uuid::parse_str(&id)
        .map_err(|_| AppError::BadRequest(format!("channel id is not a valid UUID: {id}")))?;
    for _ in 0..ATTEMPTS {
        if let Some(response) = try_encrypt(&state, &auth_user, &id).await? {
            return Ok(Json(response));
        }
    }
    Err(AppError::Conflict(
        "The channel members changed while encrypting the channel; retry".into(),
    ))
}

/// 1 回の試み。メンバーの読み直しが合わなければ `None`（ロールバックしてやり直す）。
async fn try_encrypt(
    state: &AppState,
    auth_user: &AuthUser,
    id: &str,
) -> Result<Option<ApiResponse<ChannelResponse>>, AppError> {
    let not_found = || AppError::NotFound(format!("Channel not found with id: {id}"));
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    crate::apps::events::actor_context(&mut tx, &auth_user.id).await?;

    let channel = Channel::get_by_id(&mut tx, id).await.map_err(|err| {
        if err.is_record_not_found() {
            not_found()
        } else {
            AppError::from(err)
        }
    })?;
    if channel.deleted_at.is_some() {
        return Err(not_found());
    }
    let member = ChannelUser::filter(
        ChannelUser::fields()
            .channel_id()
            .eq(id)
            .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
    )
    .first()
    .exec(&mut tx)
    .await?
    .is_some();
    // 非公開チャンネルと DM は、メンバーでなければ存在を隠す（管理者でも、メンバーでなければ切り替えられない。
    // 暗号化チャンネルでメンバーでない管理者が自分を足せないのと同じ。docs/e2ee.md の E2EE_ADD_FORBIDDEN）。
    if (channel.is_private || channel.is_dm) && !member {
        return Err(not_found());
    }
    // App（Bot）のトークンは、作成と同じく、設定より先に拒否する。
    let bot = crate::apps::one(
        &mut tx,
        "SELECT json_build_object('bot', EXISTS (SELECT 1 FROM users WHERE id = $1 AND is_bot))::text",
        &[auth_user.id.as_str()],
    )
    .await?["bot"]
        == true;
    if bot {
        return Err(apps_forbidden());
    }
    if !channel.is_private {
        return Err(public_forbidden());
    }
    // すでに暗号化されていれば、何もせずに返す（応答をなくした再送）。
    if channel.encrypted {
        return Ok(Some(ApiResponse::new(ChannelResponse::from(channel), None)));
    }
    if !state.config.e2ee_encrypted_channels_enabled {
        return Err(disabled());
    }
    // 非公開チャンネルは、チャンネルを管理できる人（作成者か管理者）だけ。DM とグループ DM は、メンバーなら誰でも。
    if !channel.is_dm {
        let is_admin =
            is_workspace_admin(&mut tx, &auth_user.id, state.config.dev_auth_enabled).await?;
        if !can_manage_channel(&channel.created_user_id, &auth_user.id, is_admin, false) {
            return Err(AppError::Forbidden(
                "Only the channel creator or a workspace admin can encrypt this channel".into(),
            ));
        }
    }
    if channel.archive_at.is_some() {
        return Err(AppError::BadRequest(
            "Cannot encrypt an archived channel".into(),
        ));
    }

    // メンバー単位のロック（端末の削除などでの一括の epoch の増加と直列にする）を、チャンネルの行より前に取る。
    // 一括の増加が、切り替えの前の参加先（平文なので対象外）を確定してから、切り替えのあとにコミットすると、
    // 削除した端末が切り替えのあとのスナップショットに残るため。
    let members = member_ids(&mut tx, id).await?;
    if members.len() as i64 > MAX_ENCRYPTED_CHANNEL_MEMBERS {
        return Err(limit_exceeded("members"));
    }
    let member_refs: Vec<&str> = members.iter().map(String::as_str).collect();
    e2ee_channels::lock_members(&mut tx, &member_refs).await?;

    let locked = first(
        &mut tx,
        "SELECT json_build_object('encrypted', encrypted, 'deleted', deleted_at IS NOT NULL,
           'archived', archive_at IS NOT NULL, 'is_private', is_private, 'channel_name', channel_name)::text
         FROM channels WHERE id = $1 FOR UPDATE",
        &[id],
    )
    .await?
    .ok_or_else(not_found)?;
    if locked["deleted"] == true {
        return Err(not_found());
    }
    if locked["encrypted"] == true {
        let channel = Channel::get_by_id(&mut tx, id).await?;
        tx.commit().await?;
        return Ok(Some(ApiResponse::new(ChannelResponse::from(channel), None)));
    }
    if locked["is_private"] != true {
        return Err(public_forbidden());
    }
    if locked["archived"] == true {
        return Err(AppError::BadRequest(
            "Cannot encrypt an archived channel".into(),
        ));
    }
    // ロックより前に読んだメンバーと違えば（そのあいだに平文の経路で参加、退出した人がいる）、やり直す。
    // 足された人はメンバー単位のロックを取っていないので、そのまま切り替えると、上の直列化が崩れる。
    if member_ids(&mut tx, id).await? != members {
        let _ = tx.rollback().await;
        return Ok(None);
    }
    if !members.iter().any(|m| m == &auth_user.id) {
        return Err(not_found());
    }

    let channel_name = locked["channel_name"].as_str().unwrap_or_default();
    let renamed = encrypted_dm_name(channel_name);
    let blockers = find_conversion_blockers(&mut tx, id, renamed.as_deref()).await?;
    if !blockers.is_empty() {
        return Err(conversion_blocked(&blockers));
    }

    // 切り替えでも epoch を増やす。切り替えの前に Shape で見ていた epoch のまま、送信の準備を進めないため。
    let orphans = apply_channel_encryption(&mut tx, id, renamed.as_deref()).await?;

    let channel = Channel::get_by_id(&mut tx, id).await?;
    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;
    if !orphans.is_empty() {
        remove_orphan_objects(state, orphans);
    }
    Ok(Some(ApiResponse::new(ChannelResponse::from(channel), txid)))
}

/// 既存のチャンネルを暗号化に切り替えるのを止める理由を調べる（`channels` の行を `FOR UPDATE` で
/// ロックしたトランザクションで呼ぶ）。
pub(crate) async fn find_conversion_blockers(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
    renamed: Option<&str>,
) -> Result<Vec<&'static str>, AppError> {
    let mut blockers = Vec::new();
    let found = first(
        tx,
        "SELECT json_build_object(
           'apps', EXISTS (SELECT 1 FROM channel_user cu JOIN users u ON u.id = cu.user_id
             WHERE cu.channel_id = $1 AND u.is_bot
               AND NOT EXISTS (SELECT 1 FROM e2ee_bot_grants g
                 WHERE g.channel_id = cu.channel_id AND g.bot_user_id = cu.user_id)),
           'webhooks', EXISTS (SELECT 1 FROM channel_webhooks WHERE channel_id = $1),
           'encrypted_dm', $2 <> '' AND EXISTS (SELECT 1 FROM channels WHERE channel_name = $2),
           'channel_notes', (EXISTS (SELECT 1 FROM channel_notes
             WHERE channel_id = $1 AND deleted_at IS NULL)
             OR EXISTS (SELECT 1 FROM channel_notes
               WHERE channel_id = $1
                 AND deleted_at >= (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours')))::text",
        &[channel_id, renamed.unwrap_or("")],
    )
    .await?
    .unwrap_or_default();
    for blocker in ["apps", "webhooks", "encrypted_dm", "channel_notes"] {
        if found[blocker] == true {
            blockers.push(blocker);
        }
    }
    Ok(blockers)
}

/// `FOR UPDATE` でロック済みの平文チャンネルを暗号化へ切り替え、未紐付けの平文添付の
/// `storage_key` 一覧を返す（コミット後に [`remove_orphan_objects`] で消す）。
pub(crate) async fn apply_channel_encryption(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
    renamed: Option<&str>,
) -> Result<Vec<String>, AppError> {
    let now = crate::models::now_utc_millis();
    toasty::sql::statement(
        "UPDATE channels SET encrypted = true, membership_epoch = membership_epoch + 1,
           channel_name = COALESCE(NULLIF($2, ''), channel_name), updated_at = $3::timestamp
         WHERE id = $1",
    )
    .bind(channel_id)
    .bind(renamed.unwrap_or(""))
    .bind(now.to_string())
    .exec(tx)
    .await?;

    // 切り替える前に presign した、まだメッセージに紐付けていない添付の行を消す（チャンネルの行を FOR UPDATE で
    // ロックしているので、今ある行はすべて切り替えの前に平文のチャンネルとして presign したもの）。発行済みの署名付き URL への
    // PUT が切り替えのあとに終わると、平文の本体がストレージに残るため（紐付けは DB のトリガーが拒否するので、
    // メッセージには入らない）。オブジェクトはコミットのあとに消し、署名付き URL の期限が切れたあとにもう一度消す。
    let orphans: Vec<String> = rows(
        tx,
        "DELETE FROM attachments
         WHERE channel_id = $1 AND message_id IS NULL
         RETURNING json_build_object('key', storage_key)::text",
        &[channel_id],
    )
    .await?
    .into_iter()
    .filter_map(|row| row["key"].as_str().map(str::to_owned))
    .collect();
    Ok(orphans)
}

/// 切り替えで消した、紐付けていない平文の添付のオブジェクトを消す。すぐに 1 回消し、進行中の PUT が終わりうる
/// あいだ（署名付き URL の期限と余裕）を待ってから、もう一度消す。期限が切れた URL では PUT できないので、
/// 2 回目のあとに残ることはない（その前に backend が止まった場合を除く。そのオブジェクトは DB の行がなく、
/// API からは読めない）。
pub(crate) fn remove_orphan_objects(state: &AppState, keys: Vec<String>) {
    let client = state.s3_client.clone();
    let bucket = state.config.s3.bucket.clone();
    let wait = std::time::Duration::from_secs(state.config.s3.presigned_put_expiry_secs + 60);
    tokio::spawn(async move {
        for round in 0..2 {
            if round == 1 {
                tokio::time::sleep(wait).await;
            }
            for key in keys
                .iter()
                .flat_map(|key| [super::home_images::thumbnail_key(key), key.clone()])
            {
                if let Err(e) = client
                    .delete_object()
                    .bucket(&bucket)
                    .key(&key)
                    .send()
                    .await
                {
                    tracing::warn!(
                        %key,
                        "Failed to remove an unattached attachment of an encrypted channel: {e}"
                    );
                }
            }
        }
    });
}

/// チャンネルのメンバーの `user_id`（昇順）。
pub(crate) async fn member_ids(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
) -> Result<Vec<String>, AppError> {
    Ok(rows(
        tx,
        "SELECT json_build_object('user_id', user_id)::text FROM channel_user
         WHERE channel_id = $1 ORDER BY user_id COLLATE \"C\"",
        &[id],
    )
    .await?
    .into_iter()
    .filter_map(|row| row["user_id"].as_str().map(str::to_owned))
    .collect())
}

/// 1 対 1 の平文の DM（`dm:{a}:{b}`）は、暗号化 DM の名前（`edm:{a}:{b}`）に変える。
/// クライアントの格下げ検出（`edm:` 接頭辞）に使い、`POST /api/dms` は `edm:` を優先して返すため、
/// 同じ 2 人で平文と暗号化の DM が分かれない。グループ DM とチャンネルは名前を変えない。
pub(crate) fn encrypted_dm_name(channel_name: &str) -> Option<String> {
    let rest = channel_name.strip_prefix("dm:")?;
    if rest.starts_with("group:") {
        return None;
    }
    Some(format!("edm:{rest}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renames_only_one_to_one_direct_messages() {
        assert_eq!(encrypted_dm_name("dm:a:b").as_deref(), Some("edm:a:b"));
        assert_eq!(encrypted_dm_name("dm:group:x"), None);
        assert_eq!(encrypted_dm_name("edm:a:b"), None);
        assert_eq!(encrypted_dm_name("general"), None);
    }
}
