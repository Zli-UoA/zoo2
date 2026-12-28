//! 暗号化チャンネル（#357）。仕様は `docs/e2ee.md` の「暗号化チャンネル」「配布先のスナップショット」「メッセージ」
//! 「membership_epoch と送信の順序」。
//!
//! - `membership_epoch` を増やす処理と、送信と編集の epoch の照合
//! - `messages.ciphertext` の検証
//! - `GET /api/e2ee/channels/{channel_id}/recipients`（配布先のスナップショット）
//!
//! ロックの順は `routes/e2ee.rs` の先頭のとおり（`users` の行、ユーザー単位のロック、端末単位のロック、
//! `channels` の行（`id` の昇順）、`e2ee_devices` の行）。

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderValue, StatusCode, header},
    middleware,
    response::Response,
    routing::get,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{
    auth::AuthUser,
    error::AppError,
    routes::e2ee::{coded, first, limit_exceeded, rows},
    state::AppState,
};

/// `messages.ciphertext` の JSON の大きさの上限（バイト）。
pub const MAX_CIPHERTEXT_BYTES: usize = 256 * 1024;
/// `recipients` の 1 ページのユーザー数の上限（既定値でもある）。
pub const RECIPIENTS_PAGE_USERS: usize = 50;
/// `recipients` の 1 ページの応答の大きさの上限（バイト）。
pub const MAX_RECIPIENTS_PAGE_BYTES: usize = 4 * 1024 * 1024;
/// 暗号化チャンネルのメンバー数の上限。
///
/// Megolm セッションは送信者が全メンバーの全端末（1 人 20 台まで）に to-device で配るので、
/// 200 人 × 20 台 = 4000 台が 1 回の配布の上限になる（`keys/claim` の 1000 台ずつで 4 回）。
pub const MAX_ENCRYPTED_CHANNEL_MEMBERS: i64 = 200;
/// `messages.ciphertext.algorithm` に入れる値。
pub const MEGOLM_ALGORITHM: &str = "m.megolm.v1.aes-sha2";

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/e2ee/channels/{channel_id}/recipients",
            get(get_recipients),
        )
        .layer(middleware::map_response(
            |mut response: Response| async move {
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                response
            },
        ))
}

// ---------------------------------------------------------------------------
// エラー

pub fn stale_epoch(current: i64) -> AppError {
    coded(
        StatusCode::CONFLICT,
        "E2EE_STALE_EPOCH",
        "The membership epoch has changed",
        json!({"current_epoch": current}),
    )
}

pub fn invalid_epoch() -> AppError {
    coded(
        StatusCode::BAD_REQUEST,
        "E2EE_INVALID_EPOCH",
        "The epoch is newer than the channel's membership epoch",
        Value::Null,
    )
}

pub fn stale_revision(current: i64) -> AppError {
    coded(
        StatusCode::CONFLICT,
        "E2EE_STALE_REVISION",
        "The message has been edited",
        json!({"current_revision": current}),
    )
}

pub fn plaintext_forbidden() -> AppError {
    coded(
        StatusCode::BAD_REQUEST,
        "E2EE_PLAINTEXT_FORBIDDEN",
        "Plaintext and encrypted fields cannot be mixed in this channel",
        Value::Null,
    )
}

pub fn ciphertext_required() -> AppError {
    coded(
        StatusCode::BAD_REQUEST,
        "E2EE_CIPHERTEXT_REQUIRED",
        "An encrypted channel requires ciphertext",
        Value::Null,
    )
}

/// 暗号化チャンネルの添付のファイル名（`zoo_crypto::ENCRYPTED_ATTACHMENT_FILE_NAME`）。
pub const ENCRYPTED_ATTACHMENT_FILE_NAME: &str = zoo_crypto::ENCRYPTED_ATTACHMENT_FILE_NAME;
/// 暗号化チャンネルの添付の Content-Type（`zoo_crypto::ENCRYPTED_ATTACHMENT_CONTENT_TYPE`）。
pub const ENCRYPTED_ATTACHMENT_CONTENT_TYPE: &str = zoo_crypto::ENCRYPTED_ATTACHMENT_CONTENT_TYPE;

/// 暗号化チャンネルの `POST /api/attachments/presign` は、決まったファイル名と Content-Type だけを受け付ける
/// （#364）。本当の値は Megolm で暗号化した本文に入れる。違えば 400 `E2EE_PLAINTEXT_FORBIDDEN`。
pub fn check_encrypted_attachment(file_name: &str, content_type: &str) -> Result<(), AppError> {
    if file_name == ENCRYPTED_ATTACHMENT_FILE_NAME
        && content_type == ENCRYPTED_ATTACHMENT_CONTENT_TYPE
    {
        Ok(())
    } else {
        Err(coded(
            StatusCode::BAD_REQUEST,
            "E2EE_PLAINTEXT_FORBIDDEN",
            "Attachments in an encrypted channel must be encrypted on the client: use file_name \"encrypted.bin\" and content_type \"application/octet-stream\"",
            Value::Null,
        ))
    }
}

pub fn encrypted_immutable() -> AppError {
    coded(
        StatusCode::CONFLICT,
        "E2EE_ENCRYPTED_IMMUTABLE",
        "The encryption of a channel cannot be changed",
        Value::Null,
    )
}

pub fn encrypted_mismatch() -> AppError {
    coded(
        StatusCode::CONFLICT,
        "E2EE_ENCRYPTED_MISMATCH",
        "The encrypted direct message is not encrypted",
        Value::Null,
    )
}

pub fn public_forbidden() -> AppError {
    coded(
        StatusCode::BAD_REQUEST,
        "E2EE_PUBLIC_FORBIDDEN",
        "Only private channels can be encrypted",
        Value::Null,
    )
}

pub fn apps_forbidden() -> AppError {
    coded(
        StatusCode::FORBIDDEN,
        "E2EE_APPS_FORBIDDEN",
        "Apps cannot use encrypted channels",
        Value::Null,
    )
}

/// 暗号化チャンネルに Bot を入れるのに、メンバーの明示的な許可（`e2ee_allowed: true`）がない（#366）。
pub fn bot_consent_required() -> AppError {
    coded(
        StatusCode::BAD_REQUEST,
        "E2EE_BOT_CONSENT_REQUIRED",
        "Adding an app to an encrypted channel requires explicit consent",
        Value::Null,
    )
}

/// Bot がまだ E2EE の端末を用意していない（クロス署名鍵と、自己署名鍵で署名した端末がない。#366）。
pub fn bot_not_ready() -> AppError {
    coded(
        StatusCode::CONFLICT,
        "E2EE_BOT_NOT_READY",
        "The app has not set up an end-to-end encryption device",
        Value::Null,
    )
}

/// Bot が、マスター鍵、自己署名鍵と、今の自己署名鍵で署名した削除されていない端末を持つかを確かめる（#366）。
/// 持たなければ 409 `E2EE_BOT_NOT_READY`。入れても鍵を受け取れない Bot を、メンバーに数えないため。
pub async fn require_bot_device(
    tx: &mut toasty::Transaction<'_>,
    bot_user_id: &str,
) -> Result<(), AppError> {
    let ready = first(
        tx,
        "SELECT '{}'::text FROM e2ee_cross_signing_keys m
         JOIN e2ee_cross_signing_keys ss ON ss.user_id = m.user_id AND ss.usage = 'self_signing'
         JOIN e2ee_key_signatures s ON s.signer_user_id = m.user_id AND s.target_user_id = m.user_id
           AND s.signer_key_id = 'ed25519:' || ss.public_key
         JOIN e2ee_devices d ON d.user_id = m.user_id AND d.device_id = s.target_key_id AND d.deleted_at IS NULL
         WHERE m.user_id = $1 AND m.usage = 'master'
         LIMIT 1",
        &[bot_user_id],
    )
    .await?;
    if ready.is_none() {
        return Err(bot_not_ready());
    }
    Ok(())
}

pub fn add_forbidden() -> AppError {
    coded(
        StatusCode::FORBIDDEN,
        "E2EE_ADD_FORBIDDEN",
        "Only current members can add members to an encrypted channel",
        Value::Null,
    )
}

pub fn disabled() -> AppError {
    coded(
        StatusCode::FORBIDDEN,
        "E2EE_DISABLED",
        "Encrypted channels are disabled on this server",
        Value::Null,
    )
}

pub fn webhooks_forbidden() -> AppError {
    coded(
        StatusCode::FORBIDDEN,
        "E2EE_WEBHOOKS_FORBIDDEN",
        "Incoming webhooks cannot post to an encrypted channel",
        Value::Null,
    )
}

/// 既存のチャンネルを暗号化に切り替えられない理由がある（#367）。`blockers` は `apps`（許可のない App（Bot）
/// か Webhook のユーザーがメンバーにいる）、`webhooks`（Incoming Webhook がある）、`encrypted_dm`（同じ 2 人の
/// 暗号化 DM がすでにある）、`channel_notes`（有効または復元可能なChannel Notesがある）。
pub fn conversion_blocked(blockers: &[&str]) -> AppError {
    coded(
        StatusCode::CONFLICT,
        "E2EE_CONVERSION_BLOCKED",
        "Remove what blocks encryption before encrypting this channel",
        json!({ "blockers": blockers }),
    )
}

/// 暗号化に切り替える前の平文のメッセージを編集しようとした（#367）。
pub fn legacy_immutable() -> AppError {
    coded(
        StatusCode::CONFLICT,
        "E2EE_LEGACY_IMMUTABLE",
        "Messages sent before the channel was encrypted cannot be edited",
        Value::Null,
    )
}

pub struct PlaintextChannelLock {
    pub encrypted: bool,
    pub deleted: bool,
}

/// 平文の投稿経路で、チャンネルの行を `FOR KEY SHARE` で読み、`encrypted` と `deleted_at IS NOT NULL` を返す。
/// 暗号化への切り替え（#367）や既存分割 DM の統合完了（`FOR UPDATE`）と直列にする。
pub async fn lock_plaintext_channel(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
) -> Result<PlaintextChannelLock, AppError> {
    let row = first(
        tx,
        "SELECT json_build_object('encrypted', encrypted, 'deleted', deleted_at IS NOT NULL)::text
         FROM channels WHERE id = $1 FOR KEY SHARE",
        &[channel_id],
    )
    .await?;
    Ok(match row {
        Some(row) => PlaintextChannelLock {
            encrypted: row["encrypted"] == true,
            deleted: row["deleted"] == true,
        },
        None => PlaintextChannelLock {
            encrypted: false,
            deleted: true,
        },
    })
}

/// 平文の経路（メンバーの変更、平文の送信など）で、チャンネルの行を `FOR KEY SHARE` で読み、`encrypted` を返す
/// （ないチャンネルは false）。暗号化への切り替え（#367）は行を `FOR UPDATE` でロックするので、これと直列になる。
/// `FOR KEY SHARE` は `FOR UPDATE` とだけ衝突し、外部キーの検査と同じ強さなので、ほかの書き込みを待たせない。
/// `WHERE` に `encrypted` を入れない（条件に合わない版の行はロックされず、切り替えを待たない）。
pub async fn lock_encryption(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
) -> Result<bool, AppError> {
    Ok(
        first(tx, crate::core_import::pin_encryption(), &[channel_id])
            .await?
            .is_some_and(|row| row["encrypted"] == true),
    )
}

/// ロックなしで平文と判定したあとの、メンバーの変更の経路で呼ぶ。そのあいだに暗号化へ切り替わっていたら 409
/// にする（`membership_epoch` を増やさずにメンバーを変えないため）。クライアントは、やり直せば暗号化の経路を通る。
pub async fn ensure_still_plaintext(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
) -> Result<(), AppError> {
    if lock_encryption(tx, channel_id).await? {
        return Err(AppError::Conflict(
            "The channel was encrypted while changing its members; retry".into(),
        ));
    }
    Ok(())
}

/// チャンネルが暗号化チャンネルか（ないチャンネルは false）。
pub async fn is_encrypted_channel(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
) -> Result<bool, AppError> {
    Ok(first(
        tx,
        "SELECT json_build_object('encrypted', encrypted)::text FROM channels WHERE id = $1",
        &[channel_id],
    )
    .await?
    .is_some_and(|row| row["encrypted"] == true))
}

// ---------------------------------------------------------------------------
// mentions

/// 1 通の `mentions.user_ids` の上限（暗号化チャンネルのメンバー数の上限と同じ）。
pub const MAX_MENTION_USERS: usize = MAX_ENCRYPTED_CHANNEL_MEMBERS as usize;

/// 暗号化チャンネルの送信で、送信側が平文で付けるメンション（#358。docs/e2ee.md の「機能ごとの扱い」）。
///
/// サーバーは本文を読めないので、メンション通知と Web Push の宛先はこれだけから作る。
/// 平文チャンネルでは使わない（今までどおり本文から作る）。
pub use zoo_rpc::proto::zoo::mentions::v1::MessageMentions as Mentions;

/// 既存の JSON 投稿で使う snake_case 名と省略時の既定値を維持する。
pub fn deserialize_mentions<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Mentions>, D::Error> {
    #[derive(Default, Deserialize)]
    #[serde(default)]
    struct JsonMentions {
        user_ids: Vec<String>,
        channel: bool,
        here: bool,
        warm_user_ids: Vec<String>,
    }
    Ok(
        Option::<JsonMentions>::deserialize(deserializer)?.map(|value| Mentions {
            user_ids: value.user_ids,
            channel: value.channel,
            here: value.here,
            warm_user_ids: value.warm_user_ids,
            ..Default::default()
        }),
    )
}

/// `mentions` の形を確かめる。`user_ids` は UUID だけ（重複は通知を作るときに 1 つにまとまる）。
pub fn check_mentions(mentions: &Mentions) -> Result<(), AppError> {
    if mentions.user_ids.len() > MAX_MENTION_USERS
        || mentions.warm_user_ids.len() > MAX_MENTION_USERS
    {
        return Err(limit_exceeded("mentions"));
    }
    for id in &mentions.user_ids {
        uuid::Uuid::parse_str(id).map_err(|_| {
            AppError::BadRequest(format!("mentions.user_ids has an invalid user id: {id}"))
        })?;
    }
    if !mentions.warm_user_ids.is_empty() {
        let mentioned: std::collections::HashSet<_> = mentions.user_ids.iter().collect();
        if mentions
            .warm_user_ids
            .iter()
            .any(|id| !mentioned.contains(id))
        {
            return Err(AppError::BadRequest(
                "mentions.warm_user_ids must be a subset of mentions.user_ids".into(),
            ));
        }
    }
    Ok(())
}

/// `encrypted: true` の作成を受け付けるか。App（委任トークンを含む）は設定によらず拒否する
/// （判定の順は、App かどうか、設定）。
pub fn check_encrypted_creation(state: &AppState, from_app: bool) -> Result<(), AppError> {
    if from_app {
        return Err(apps_forbidden());
    }
    if !state.config.e2ee_encrypted_channels_enabled {
        return Err(disabled());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// membership_epoch

/// そのユーザーが参加しているすべての暗号化チャンネル（削除済みを除く）の `membership_epoch` を 1 増やす。
///
/// 行は `id` の昇順にまとめて `FOR NO KEY UPDATE` でロックしてから更新する（DB の関数
/// `e2ee_bump_membership_epochs`。アカウントの無効化のトリガーと同じ）。端末単位のロックより後、
/// `e2ee_devices` の行より前に呼ぶ。
pub async fn bump_user_epochs(
    tx: &mut toasty::Transaction<'_>,
    user_id: &str,
) -> Result<(), AppError> {
    first(
        tx,
        "SELECT '{}'::text FROM (SELECT e2ee_bump_membership_epochs($1)) s",
        &[user_id],
    )
    .await?;
    Ok(())
}

/// 暗号化チャンネルへのメンバーの追加で、追加する人ごとにメンバー単位の advisory lock
/// `(3, hashtext(user_id))` を `user_id` の昇順に取る。チャンネルの行より前に取る。
/// guest_kind がこの処理中に変わって INSERT トリガーが users を後からロックしないよう、
/// 全メンバーの users 行を先に `FOR NO KEY UPDATE` で固定する。
///
/// 端末の削除などでの一括の増加（`e2ee_bump_membership_epochs`）も、参加先を読む前に同じロックを取る。
/// これで、一括の増加が参加先を確定してからコミットするまでに新しい所属が確定せず、追加された
/// チャンネルが増加から漏れない（漏れると、削除した端末に配った鍵で、削除のあとの送信が通ってしまう）。
pub async fn lock_members(
    tx: &mut toasty::Transaction<'_>,
    user_ids: &[&str],
) -> Result<(), AppError> {
    let mut ids: Vec<&str> = user_ids.to_vec();
    ids.sort_unstable();
    ids.dedup();
    // Membership inserts and guest_kind changes both lock the users row. Take every user row
    // before member advisory locks so an insert never waits for users after holding an advisory
    // lock. This also keeps deactivation's users → device/member advisory → channels order.
    lock_membership_users(tx, &ids).await?;
    for id in ids {
        first(
            tx,
            "SELECT '{}'::text FROM pg_advisory_xact_lock(3, hashtext($1))",
            &[id],
        )
        .await?;
    }
    Ok(())
}

/// `lock_members` と同じロックを、人数によらず 2 回の往復で取る (多数の人を一度に加えるとき用)。
/// 順序は `lock_members` と同じ: 全員の users 行 → 全員のメンバー単位の advisory lock。どちらも ID のバイト順
/// (Rust の `sort_unstable` と同じ。`COLLATE "C"`) で取る。users は主キーで 1 行ずつ引く (`= ANY(ARRAY(...))`。
/// `IN (副問い合わせ)` だと、汎用の実行計画で users 全体を読むことがある)
pub async fn lock_members_batch(
    tx: &mut toasty::Transaction<'_>,
    user_ids: &[&str],
) -> Result<(), AppError> {
    if user_ids.is_empty() {
        return Ok(());
    }
    let ids = serde_json::to_string(user_ids).map_err(|e| AppError::Internal(e.into()))?;
    first(tx, crate::core_import::pin_users(), &[&ids]).await?;
    first(
        tx,
        "SELECT json_build_object('locked',count(*))::text FROM (SELECT pg_advisory_xact_lock(3, hashtext(id)) \
         FROM (SELECT id FROM (SELECT DISTINCT id FROM jsonb_array_elements_text($1::jsonb) AS t(id)) d \
         ORDER BY id COLLATE \"C\" OFFSET 0) o) a",
        &[&ids],
    )
    .await?;
    Ok(())
}

/// Lock all users whose channel memberships will be inserted, in stable ID order.
/// The database trigger takes the same row lock as a final guard for direct SQL paths.
pub async fn lock_membership_users(
    tx: &mut toasty::Transaction<'_>,
    user_ids: &[&str],
) -> Result<(), AppError> {
    let mut ids: Vec<&str> = user_ids.to_vec();
    ids.sort_unstable();
    ids.dedup();
    for id in ids {
        first(tx, crate::core_import::pin_user(), &[id]).await?;
    }
    Ok(())
}

/// users 行をロックしたあとの無効化の再確認。認証時の検査（`active_user`）とは別
/// トランザクションのため、ロック待ちの間に無効化が確定した場合にここで 403 にする。
/// 無効化は users 行の UPDATE なので、`lock_membership_users` / `lock_members` が取った
/// 行ロックと直列になる（ゲスト再確認と同じタイミングで同じ行を読む）。
pub(crate) async fn ensure_actor_not_deactivated(
    tx: &mut toasty::Transaction<'_>,
    auth_user_id: &str,
) -> Result<(), AppError> {
    let rows = toasty::sql::query("SELECT id FROM users WHERE id = $1 AND NOT is_deactivated")
        .bind(auth_user_id)
        .exec(&mut *tx)
        .await?;
    if rows.is_empty() {
        return Err(AppError::Forbidden("Account is deactivated".into()));
    }
    Ok(())
}

/// 送信と編集で、チャンネルの行をロックした（`lock_channel_epoch`）あとに、まだメンバーであることを確かめる。
/// ロックより前の確認のあとで退出、キックが確定していたら、ここで 404 にする。
pub async fn require_member(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
    user_id: &str,
    not_found: &str,
) -> Result<(), AppError> {
    let row = first(
        tx,
        "SELECT '{}'::text FROM channel_user WHERE channel_id = $1 AND user_id = $2",
        &[channel_id, user_id],
    )
    .await?;
    if row.is_none() {
        return Err(AppError::NotFound(not_found.to_owned()));
    }
    Ok(())
}

/// 1 つのチャンネルの `membership_epoch` を 1 増やす（暗号化チャンネルだけ）。
/// `channel_user` の行が実際に変わったとき（参加、追加、退出、キック、DM への再参加）に呼ぶ。
pub async fn bump_channel_epoch(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
) -> Result<(), AppError> {
    let mut statement = toasty::sql::statement(
        "UPDATE channels SET membership_epoch = membership_epoch + 1
         WHERE id = $1 AND encrypted AND deleted_at IS NULL",
    );
    statement = statement.bind(channel_id);
    statement.exec(tx).await?;
    Ok(())
}

/// 暗号化チャンネルのメンバー数の上限を確かめる（追加の前に呼ぶ）。
pub async fn check_member_limit(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
    adding: i64,
) -> Result<(), AppError> {
    let row = first(
        tx,
        "SELECT json_build_object('count', count(*))::text FROM channel_user WHERE channel_id = $1",
        &[channel_id],
    )
    .await?
    .unwrap_or_default();
    if row["count"].as_i64().unwrap_or(0) + adding > MAX_ENCRYPTED_CHANNEL_MEMBERS {
        return Err(limit_exceeded("members"));
    }
    Ok(())
}

/// 送信と編集のトランザクションで、チャンネルの行を `FOR SHARE` で読む。
/// `membership_epoch` を増やす処理（`UPDATE`）と直列になる。
pub struct ChannelEpoch {
    pub encrypted: bool,
    pub membership_epoch: i64,
}

pub async fn lock_channel_epoch(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
) -> Result<ChannelEpoch, AppError> {
    let row = first(
        tx,
        "SELECT json_build_object('encrypted', encrypted, 'epoch', membership_epoch)::text
         FROM channels WHERE id = $1 FOR SHARE",
        &[channel_id],
    )
    .await?
    .ok_or_else(|| AppError::NotFound(format!("Channel not found: {channel_id}")))?;
    Ok(ChannelEpoch {
        encrypted: row["encrypted"] == true,
        membership_epoch: row["epoch"].as_i64().unwrap_or(0),
    })
}

/// 送信と編集の `epoch` を、今の `membership_epoch` と比べる。
pub fn check_epoch(sent: i64, current: i64) -> Result<(), AppError> {
    match sent.cmp(&current) {
        std::cmp::Ordering::Less => Err(stale_epoch(current)),
        std::cmp::Ordering::Greater => Err(invalid_epoch()),
        std::cmp::Ordering::Equal => Ok(()),
    }
}

// ---------------------------------------------------------------------------
// messages.ciphertext

/// 検証した `ciphertext` の送信端末。
#[derive(Debug)]
pub struct CiphertextSender {
    pub device_id: String,
    pub sender_key: String,
}

/// `ciphertext` の形を確かめる（DB を使わない）。
pub fn check_ciphertext_shape(ciphertext: &Value) -> Result<CiphertextSender, AppError> {
    let object = ciphertext
        .as_object()
        .ok_or_else(|| AppError::BadRequest("ciphertext must be an object".into()))?;
    if crate::routes::e2ee::json_size(ciphertext) > MAX_CIPHERTEXT_BYTES {
        return Err(limit_exceeded("ciphertext_size"));
    }
    if object.get("algorithm").and_then(Value::as_str) != Some(MEGOLM_ALGORITHM) {
        return Err(AppError::BadRequest(format!(
            "ciphertext.algorithm must be {MEGOLM_ALGORITHM}"
        )));
    }
    let field = |name: &str| -> Result<String, AppError> {
        object
            .get(name)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| AppError::BadRequest(format!("ciphertext.{name} is required")))
    };
    field("session_id")?;
    field("ciphertext")?;
    Ok(CiphertextSender {
        device_id: field("device_id")?,
        sender_key: field("sender_key")?,
    })
}

/// `ciphertext` の送信端末が、送信者の削除されていない端末で、`sender_key` がその端末の識別鍵と一致することを
/// 確かめる（端末の行はロックしない）。チャンネルの行のロックのあとで呼ぶ。
///
/// `last_seen_at` の更新は、コミットのあとに `touch_sender_device` で行う。
pub async fn check_sender_device(
    tx: &mut toasty::Transaction<'_>,
    user_id: &str,
    sender: &CiphertextSender,
) -> Result<(), AppError> {
    first(
        tx,
        "SELECT '{}'::text FROM e2ee_devices
         WHERE user_id = $1 AND device_id = $2 AND deleted_at IS NULL AND curve25519_key = $3",
        &[user_id, &sender.device_id, &sender.sender_key],
    )
    .await?
    .ok_or_else(|| {
        AppError::BadRequest(
            "ciphertext.device_id and sender_key must be one of your current devices".into(),
        )
    })?;
    Ok(())
}

/// 送信端末の `last_seen_at` を更新する（5 分に 1 回まで）。送信と編集のトランザクションのコミットのあとに、
/// 別の文として呼ぶ（docs/e2ee.md の「端末」。失敗しても送信は成功のまま）。
///
/// トランザクションの中で更新すると、メッセージの行（編集の `FOR UPDATE`、返信の外部キーの検査）と端末の行を
/// 経路ごとに逆の順でロックしてデッドロックし、`channels` の行を `FOR SHARE` で持ったまま端末の行を待つため。
pub async fn touch_sender_device(db: &mut toasty::Db, user_id: &str, sender: &CiphertextSender) {
    let result = toasty::sql::statement(
        "UPDATE e2ee_devices SET last_seen_at = now()
         WHERE user_id = $1 AND device_id = $2 AND deleted_at IS NULL
           AND (last_seen_at IS NULL OR last_seen_at < now() - interval '5 minutes')",
    )
    .bind(user_id)
    .bind(sender.device_id.as_str())
    .exec(db)
    .await;
    if let Err(err) = result {
        tracing::warn!(error = %err, "failed to update e2ee device last_seen_at");
    }
}

// ---------------------------------------------------------------------------
// 配布先のスナップショット

#[derive(Deserialize)]
pub struct RecipientsQuery {
    limit: Option<usize>,
    after: Option<String>,
    epoch: Option<i64>,
}

/// `GET /api/e2ee/channels/{channel_id}/recipients`：配布先のスナップショット。
///
/// 各ページは 1 つの `REPEATABLE READ READ ONLY` のトランザクションで作る。続きのページは、最初のページの
/// `membership_epoch` を `epoch` に入れて取り、今の epoch と違えば 409 `E2EE_STALE_EPOCH`。
pub(crate) async fn get_recipients(
    State(state): State<AppState>,
    actor: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<RecipientsQuery>,
) -> Result<Json<Value>, AppError> {
    let limit = query.limit.unwrap_or(RECIPIENTS_PAGE_USERS);
    if limit == 0 || limit > RECIPIENTS_PAGE_USERS {
        return Err(AppError::BadRequest(format!(
            "limit must be between 1 and {RECIPIENTS_PAGE_USERS}"
        )));
    }
    let after = query.after.unwrap_or_default();
    if !after.is_empty() && query.epoch.is_none() {
        return Err(AppError::BadRequest(
            "epoch is required when after is given".into(),
        ));
    }

    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    // BEGIN の直後（最初の文）に、スナップショットを固定する。
    toasty::sql::statement("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .exec(&mut tx)
        .await?;
    let not_found = || AppError::NotFound(format!("Channel not found with id: {channel_id}"));
    let channel = first(
        &mut tx,
        "SELECT json_build_object('epoch', c.membership_epoch, 'member', EXISTS (
           SELECT 1 FROM channel_user cu WHERE cu.channel_id = c.id AND cu.user_id = $2))::text
         FROM channels c WHERE c.id = $1 AND c.encrypted AND c.deleted_at IS NULL",
        &[&channel_id, &actor.id],
    )
    .await?
    .ok_or_else(not_found)?;
    if channel["member"] != true {
        return Err(not_found());
    }
    let epoch = channel["epoch"].as_i64().unwrap_or(0);
    if let Some(sent) = query.epoch
        && sent != epoch
    {
        return Err(stale_epoch(epoch));
    }

    // 1 人分ずつ組み立て、続きがあるかを知るため 1 人多く読む。
    let fetch = (limit + 1).to_string();
    let users = rows(
        &mut tx,
        "SELECT json_build_object(
           'user_id', m.user_id,
           'device_keys', COALESCE((SELECT json_object_agg(d.device_id, d.device_keys ORDER BY d.device_id)
             FROM e2ee_devices d WHERE d.user_id = m.user_id AND d.deleted_at IS NULL), '{}'::json),
           'master_key', (SELECT k.key_json FROM e2ee_cross_signing_keys k
             WHERE k.user_id = m.user_id AND k.usage = 'master'),
           'self_signing_key', (SELECT k.key_json FROM e2ee_cross_signing_keys k
             WHERE k.user_id = m.user_id AND k.usage = 'self_signing'),
           'user_signing_key', (SELECT k.key_json FROM e2ee_cross_signing_keys k
             WHERE k.user_id = m.user_id AND k.user_id = $2 AND k.usage = 'user_signing'),
           -- 配布先の判定が使う、呼び出したユーザーの署名と、そのユーザー自身の署名だけ。
           'signatures', COALESCE((SELECT json_agg(json_build_object(
               'signer_user_id', s.signer_user_id, 'signer_key_id', s.signer_key_id,
               'target_user_id', s.target_user_id, 'target_key_id', s.target_key_id, 'signature', s.signature)
               ORDER BY s.target_key_id, s.signer_user_id, s.signer_key_id)
             FROM e2ee_key_signatures s
             WHERE s.target_user_id = m.user_id
               AND (s.signer_user_id = $2 OR s.signer_user_id = s.target_user_id)), '[]'::json),
           'tofu_pin', (SELECT p.pin_json FROM e2ee_tofu_pins p
             WHERE p.user_id = $2 AND p.target_user_id = m.user_id)
         )::text
         FROM (SELECT cu.user_id FROM channel_user cu
               WHERE cu.channel_id = $1 AND cu.user_id COLLATE \"C\" > $3
               ORDER BY cu.user_id COLLATE \"C\" LIMIT $4::int) m
         ORDER BY m.user_id COLLATE \"C\"",
        &[&channel_id, &actor.id, &after, &fetch],
    )
    .await?;
    tx.commit().await?;

    Ok(Json(build_recipients_page(
        &channel_id,
        epoch,
        users,
        limit,
        MAX_RECIPIENTS_PAGE_BYTES,
    )?))
}

/// 1 人分の行（`user_id` の昇順。`limit` より 1 人多く読んだもの）から、1 ページの応答を組み立てる。
///
/// 応答が `max_bytes` を超えるときは、入る人数で切って `next_after` を返す。1 人分だけで超えるときは
/// 400 `E2EE_LIMIT_EXCEEDED`（`response_size`）。
pub fn build_recipients_page(
    channel_id: &str,
    epoch: i64,
    users: Vec<Value>,
    limit: usize,
    max_bytes: usize,
) -> Result<Value, AppError> {
    let mut user_ids = Vec::new();
    let mut device_keys = Map::new();
    let mut master_keys = Map::new();
    let mut self_signing_keys = Map::new();
    let mut user_signing_keys = Map::new();
    let mut signatures = Vec::new();
    let mut tofu_pins = Map::new();

    let base = json!({
        "channel_id": channel_id, "membership_epoch": epoch, "user_ids": [],
        "device_keys": {}, "master_keys": {}, "self_signing_keys": {}, "user_signing_keys": {},
        "signatures": [], "tofu_pins": {}, "next_after": Value::Null,
    });
    // next_after に入る user_id の分も見込む。
    let mut size = crate::routes::e2ee::json_size(&base);
    let has_more_rows = users.len() > limit;
    let mut truncated = false;
    for user in users.into_iter().take(limit) {
        let Some(user_id) = user["user_id"].as_str().map(str::to_owned) else {
            continue;
        };
        // 1 人分の大きさ（キー名と区切りを含めて多めに見積もる）。
        let user_size = crate::routes::e2ee::json_size(&user) + 2 * user_id.len() * 6 + 64;
        if user_size + crate::routes::e2ee::json_size(&base) > max_bytes {
            if user_ids.is_empty() {
                return Err(limit_exceeded("response_size"));
            }
            truncated = true;
            break;
        }
        if size + user_size > max_bytes {
            truncated = true;
            break;
        }
        size += user_size;
        device_keys.insert(user_id.clone(), user["device_keys"].clone());
        for (map, key) in [
            (&mut master_keys, "master_key"),
            (&mut self_signing_keys, "self_signing_key"),
            (&mut user_signing_keys, "user_signing_key"),
            (&mut tofu_pins, "tofu_pin"),
        ] {
            if !user[key].is_null() {
                map.insert(user_id.clone(), user[key].clone());
            }
        }
        if let Value::Array(items) = &user["signatures"] {
            signatures.extend(items.iter().cloned());
        }
        user_ids.push(user_id);
    }
    let next_after = if (has_more_rows || truncated) && !user_ids.is_empty() {
        Value::from(user_ids.last().cloned())
    } else {
        Value::Null
    };
    Ok(json!({
        "channel_id": channel_id,
        "membership_epoch": epoch,
        "user_ids": user_ids,
        "device_keys": device_keys,
        "master_keys": master_keys,
        "self_signing_keys": self_signing_keys,
        "user_signing_keys": user_signing_keys,
        "signatures": signatures,
        "tofu_pins": tofu_pins,
        "next_after": next_after,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(id: &str, pad: usize) -> Value {
        json!({
            "user_id": id,
            "device_keys": {"dev": {"pad": "x".repeat(pad)}},
            "master_key": null, "self_signing_key": null, "user_signing_key": null,
            "signatures": [], "tofu_pin": null,
        })
    }

    #[test]
    fn mentions_shape() {
        assert_eq!(
            deserialize_mentions(json!({})).unwrap(),
            Some(Mentions::default())
        );
        let ok = Mentions {
            user_ids: vec![uuid::Uuid::new_v4().to_string()],
            channel: true,
            here: false,
            ..Mentions::default()
        };
        assert!(check_mentions(&ok).is_ok());
        let bad = Mentions {
            user_ids: vec!["alice".into()],
            ..Mentions::default()
        };
        assert!(matches!(
            check_mentions(&bad).unwrap_err(),
            AppError::BadRequest(_)
        ));
        let many = Mentions {
            user_ids: (0..=MAX_MENTION_USERS)
                .map(|_| uuid::Uuid::new_v4().to_string())
                .collect(),
            ..Mentions::default()
        };
        assert!(matches!(
            check_mentions(&many).unwrap_err(),
            AppError::Coded { code: "E2EE_LIMIT_EXCEEDED", ref extra, .. } if extra["limit"] == "mentions"
        ));
    }

    #[test]
    fn epoch_comparison() {
        assert!(check_epoch(3, 3).is_ok());
        let err = check_epoch(2, 3).unwrap_err();
        assert!(
            matches!(err, AppError::Coded { code: "E2EE_STALE_EPOCH", ref extra, .. } if extra["current_epoch"] == 3)
        );
        assert!(matches!(
            check_epoch(4, 3).unwrap_err(),
            AppError::Coded {
                code: "E2EE_INVALID_EPOCH",
                ..
            }
        ));
    }

    #[test]
    fn ciphertext_shape() {
        let ok = json!({"algorithm": MEGOLM_ALGORITHM, "sender_key": "sk", "device_id": "d",
            "session_id": "s", "ciphertext": "c"});
        let sender = check_ciphertext_shape(&ok).unwrap();
        assert_eq!(sender.device_id, "d");
        assert_eq!(sender.sender_key, "sk");
        let mut wrong = ok.clone();
        wrong["algorithm"] = "m.olm.v1.curve25519-aes-sha2".into();
        assert!(check_ciphertext_shape(&wrong).is_err());
        let mut missing = ok.clone();
        missing.as_object_mut().unwrap().remove("session_id");
        assert!(check_ciphertext_shape(&missing).is_err());
        assert!(check_ciphertext_shape(&json!("text")).is_err());
        let mut big = ok;
        big["ciphertext"] = "a".repeat(MAX_CIPHERTEXT_BYTES).into();
        assert!(matches!(
            check_ciphertext_shape(&big).unwrap_err(),
            AppError::Coded { code: "E2EE_LIMIT_EXCEEDED", ref extra, .. } if extra["limit"] == "ciphertext_size"
        ));
    }

    #[test]
    fn recipients_page_without_more() {
        let page =
            build_recipients_page("c", 4, vec![user("a", 1), user("b", 1)], 50, 1 << 20).unwrap();
        assert_eq!(page["user_ids"], json!(["a", "b"]));
        assert_eq!(page["membership_epoch"], 4);
        assert!(page["next_after"].is_null());
        assert!(page["master_keys"].as_object().unwrap().is_empty());
    }

    #[test]
    fn recipients_page_with_more_rows() {
        let page = build_recipients_page(
            "c",
            0,
            vec![user("a", 1), user("b", 1), user("c", 1)],
            2,
            1 << 20,
        )
        .unwrap();
        assert_eq!(page["user_ids"], json!(["a", "b"]));
        assert_eq!(page["next_after"], "b");
    }

    #[test]
    fn recipients_page_cut_by_size() {
        let page = build_recipients_page(
            "c",
            0,
            vec![user("a", 600), user("b", 600), user("c", 600)],
            50,
            2000,
        )
        .unwrap();
        assert_eq!(page["user_ids"], json!(["a", "b"]));
        assert_eq!(page["next_after"], "b");
        assert!(crate::routes::e2ee::json_size(&page) <= 2000);
    }

    #[test]
    fn recipients_single_user_too_large() {
        assert!(matches!(
            build_recipients_page("c", 0, vec![user("a", 2000)], 50, 1500).unwrap_err(),
            AppError::Coded { code: "E2EE_LIMIT_EXCEEDED", ref extra, .. } if extra["limit"] == "response_size"
        ));
    }
}
