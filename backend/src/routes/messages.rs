use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::HeaderMap,
    routing::{patch, post},
};
use serde::{Deserialize, Serialize};
use std::time::Instant;
use uuid::Uuid;

use crate::{
    auth::{
        AuthUser,
        rbac::{can_delete_message, is_workspace_admin},
    },
    db::get_current_txid,
    error::AppError,
    models::{Attachment, Channel, ChannelUser, Message, MessageReaction},
    routes::{e2ee_channels, forwards, response::ApiResponse},
    state::AppState,
    validation::{normalize_and_validate_emoji, validate_message_content_with_options},
};

#[derive(Debug, Deserialize)]
pub struct CreateMessageRequest {
    // Set exclusively by the private MCP listener after authenticating the MCP user.
    #[serde(skip)]
    pub(crate) mcp_app_name: Option<String>,
    /// Bot が参加していないチャンネルへの App の投稿の文脈。App API が scope を確かめてから入れる
    /// （`crate::apps::grants`。利用者の API からは入らない）。
    #[serde(skip)]
    pub(crate) app_unjoined: Option<crate::apps::grants::Unjoined>,
    pub id: Option<String>,
    pub channel_id: String,
    pub content: String,
    pub parent_id: Option<String>,
    pub attachment_ids: Option<Vec<String>>,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default)]
    pub sensitive_attachment_ids: Vec<String>,
    #[serde(default = "default_message_kind")]
    pub kind: String,
    #[serde(default)]
    pub broadcast: bool,
    pub metadata: Option<serde_json::Value>,
    /// 暗号化チャンネルの Megolm の暗号文（`content` は空にする。docs/e2ee.md）。
    #[serde(default)]
    pub ciphertext: Option<serde_json::Value>,
    /// 暗号化したセッションの `membership_epoch`。
    #[serde(default)]
    pub epoch: Option<i64>,
    /// 作成では 0 だけ（省略できる）。
    #[serde(default)]
    pub revision: Option<i64>,
    /// 暗号化チャンネルのメンション（平文。通知と Web Push の宛先だけに使う）。
    /// 平文チャンネルでは使わず、今までどおり本文から作る（docs/e2ee.md の「機能ごとの扱い」）。
    #[serde(default)]
    pub mentions: Option<e2ee_channels::Mentions>,
    /// 転送（引用）元のメッセージ ID 一覧（ユーザー投稿では最大 1 件、省略可）。
    #[serde(default)]
    pub forwarded_message_ids: Option<Vec<String>>,
}

fn default_message_kind() -> String {
    "message".into()
}

#[derive(Debug, Deserialize)]
pub struct UpdateMessageRequest {
    pub content: String,
    #[serde(default)]
    pub ciphertext: Option<serde_json::Value>,
    #[serde(default)]
    pub epoch: Option<i64>,
    /// 暗号化チャンネルでは必須で、今の値 + 1。平文チャンネルでは省略できる（送ったときだけ照合する）。
    #[serde(default)]
    pub revision: Option<i64>,
    /// Bot が参加していないチャンネルにある、自分の投稿の編集の文脈（App API だけが入れる）。
    #[serde(skip)]
    pub(crate) app_unjoined: Option<crate::apps::grants::Unjoined>,
}

#[derive(Debug, Deserialize)]
pub struct ListMessagesQuery {
    pub channel_id: String,
}

#[derive(Debug, Deserialize)]
pub struct AddReactionRequest {
    pub id: Option<String>,
    pub emoji: String,
}

#[derive(Debug, Deserialize)]
pub struct DeleteReactionQuery {
    pub emoji: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageResponse {
    pub id: String,
    pub user_id: String,
    pub channel_id: String,
    pub content: String,
    pub card: Option<String>,
    #[serde(default)]
    pub components: Option<String>,
    #[serde(default)]
    pub apub: bool,
    pub apub_visibility: Option<String>,
    pub created_at: String,
    pub updated_at: Option<String>,
    pub deleted_at: Option<String>,
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_app_name: Option<String>,
    /// 暗号化チャンネルの暗号文（平文チャンネルと削除済みの行は null）。
    #[serde(default)]
    pub ciphertext: Option<serde_json::Value>,
    #[serde(default)]
    pub epoch: Option<i64>,
    #[serde(default)]
    pub revision: i64,
    /// 転送（引用）元のメッセージ ID 一覧。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forwarded_message_ids: Option<Vec<String>>,
}

impl From<Message> for MessageResponse {
    fn from(m: Message) -> Self {
        Self {
            id: m.id,
            user_id: m.user_id,
            channel_id: m.channel_id,
            content: m.content,
            card: m.card,
            components: m.components,
            apub: m.apub,
            apub_visibility: m.apub_visibility,
            created_at: m.created_at.to_string(),
            updated_at: m.updated_at.map(|t| t.to_string()),
            deleted_at: m.deleted_at.map(|t| t.to_string()),
            parent_id: m.parent_id,
            mcp_app_name: m.mcp_app_name,
            // toasty のモデルに含めない列。fill_e2ee_fields で埋める。
            ciphertext: None,
            epoch: None,
            revision: 0,
            forwarded_message_ids: None,
        }
    }
}

/// `ciphertext`、`epoch`、`revision`、`forwarded_message_ids`（toasty のモデルに含めない列）を DB から読んで埋める。
pub(crate) async fn fill_e2ee_fields(
    executor: &mut dyn toasty::Executor,
    messages: &mut [MessageResponse],
) -> Result<(), AppError> {
    if messages.is_empty() {
        return Ok(());
    }
    let ids = serde_json::Value::from(messages.iter().map(|m| m.id.clone()).collect::<Vec<_>>())
        .to_string();
    let rows = toasty::sql::query(
        "SELECT json_build_object('id', id, 'ciphertext', ciphertext, 'epoch', epoch, 'revision', revision, 'forwarded_message_ids', forwarded_message_ids)::text
         FROM messages WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))",
    )
    .bind(ids.as_str())
    .exec(executor)
    .await?;
    let mut fields = HashMap::new();
    for row in rows {
        if let toasty::stmt::Value::Record(r) = row
            && let Some(toasty::stmt::Value::String(text)) = r.fields.into_iter().next()
            && let Ok(value) = serde_json::from_str::<serde_json::Value>(&text)
            && let Some(id) = value["id"].as_str()
        {
            fields.insert(id.to_owned(), value);
        }
    }
    for message in messages.iter_mut() {
        if let Some(value) = fields.get(&message.id) {
            message.ciphertext = Some(value["ciphertext"].clone()).filter(|v| !v.is_null());
            message.epoch = value["epoch"].as_i64();
            message.revision = value["revision"].as_i64().unwrap_or(0);
            message.forwarded_message_ids = serde_json::from_value::<Option<Vec<String>>>(
                value["forwarded_message_ids"].clone(),
            )
            .ok()
            .flatten()
            .filter(|v| !v.is_empty());
        }
    }
    Ok(())
}

async fn with_e2ee_fields(
    executor: &mut dyn toasty::Executor,
    message: MessageResponse,
) -> Result<MessageResponse, AppError> {
    let mut messages = [message];
    fill_e2ee_fields(executor, &mut messages).await?;
    let [message] = messages;
    Ok(message)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReactionResponse {
    pub id: String,
    pub message_id: String,
    pub user_id: String,
    pub emoji: String,
    pub created_at: String,
}

impl From<MessageReaction> for ReactionResponse {
    fn from(r: MessageReaction) -> Self {
        Self {
            id: r.id,
            message_id: r.message_id,
            user_id: r.user_id,
            emoji: r.emoji,
            created_at: r.created_at.to_string(),
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/messages", post(create_message).get(list_messages))
        .route(
            "/api/messages/{id}",
            patch(update_message).delete(delete_message),
        )
        .route(
            "/api/messages/{id}/reactions",
            post(add_reaction).delete(delete_reaction),
        )
}

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use tokio::sync::Notify;

static TEST_SYNC_GATES: LazyLock<Mutex<HashMap<String, Arc<Notify>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn get_or_create_test_gate(key: &str) -> Arc<Notify> {
    let mut map = TEST_SYNC_GATES.lock().unwrap();
    map.entry(key.to_string())
        .or_insert_with(|| Arc::new(Notify::new()))
        .clone()
}

/// The test gate of `key`, for a test that runs the router in its own process: it waits for a
/// request to reach a gate (`TestGate::reached`) and releases one that waits (`TestGate::wait`).
#[doc(hidden)]
pub fn test_gate(key: &str) -> Arc<Notify> {
    get_or_create_test_gate(key)
}

/// A request that pauses after its first idempotency check (development authentication only).
/// `X-Test-Gate-Wait` names the gate it waits at; `X-Test-Gate-Reached` names a gate it signals on
/// arriving (a permit, so a test that looks later still sees it); `X-Test-Gate-Wait-Ms` is how long
/// it waits at most (default 1000). A test that needs an exact order releases the gate itself and
/// uses the timeout only so that it cannot hang.
pub(crate) struct TestGate {
    wait: String,
    reached: Option<String>,
    timeout_ms: u64,
}

async fn create_message(
    State(state): State<AppState>,
    auth_user: AuthUser,
    headers: HeaderMap,
    Json(payload): Json<CreateMessageRequest>,
) -> Result<(HeaderMap, Json<ApiResponse<MessageResponse>>), AppError> {
    let test_delay_ms = if state.config.dev_auth_enabled {
        headers
            .get("X-Test-Delay-Attachment-Verify")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
            .map(|d| d.min(1000))
    } else {
        None
    };
    let test_gate_wait = if state.config.dev_auth_enabled {
        let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
        header("X-Test-Gate-Wait").map(|wait| TestGate {
            wait: wait.to_string(),
            reached: header("X-Test-Gate-Reached").map(str::to_string),
            timeout_ms: header("X-Test-Gate-Wait-Ms")
                .and_then(|ms| ms.parse::<u64>().ok())
                .map_or(1000, |ms| ms.min(30_000)),
        })
    } else {
        None
    };
    let test_gate_notify = if state.config.dev_auth_enabled {
        headers
            .get("X-Test-Gate-Notify")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
    } else {
        None
    };
    create_message_impl(
        state,
        auth_user,
        payload,
        true,
        None,
        test_delay_ms,
        test_gate_wait,
        test_gate_notify,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn check_idempotent_existing_message(
    db: &mut toasty::Db,
    id: &str,
    auth_user_id: &str,
    channel_id: &str,
    content: &str,
    parent_id: Option<&str>,
    kind: &str,
    broadcast: bool,
    metadata: Option<&serde_json::Value>,
    attachment_ids: &[String],
    forwarded_message_ids: &[String],
    from_mcp: bool,
) -> Result<Option<MessageResponse>, AppError> {
    // 本文（モデル）、オプション、revision などの追加の列を別々の SELECT で読むので、同じスナップショットにそろえる。
    // そろえないと、間に編集がコミットしたとき、編集前の本文に編集後の revision を付けて返す（一覧と同じ）。
    let mut tx = db.transaction().await?;
    toasty::sql::statement("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .exec(&mut tx)
        .await?;
    let result = idempotent_existing_message_in_snapshot(
        &mut tx,
        id,
        auth_user_id,
        channel_id,
        content,
        parent_id,
        kind,
        broadcast,
        metadata,
        attachment_ids,
        forwarded_message_ids,
        from_mcp,
    )
    .await;
    match result {
        Ok(response) => {
            tx.commit().await?;
            Ok(response)
        }
        Err(err) => {
            let _ = tx.rollback().await;
            Err(err)
        }
    }
}

/// 同じ投稿 ID の再送に、保存済みの投稿を返すかを決める（[`check_idempotent_existing_message`]）。
/// Bot が参加していないチャンネルへの投稿（`unjoined`）では、文脈の検証（チャンネルの行・グラントの行を
/// FOR SHARE）から保存済みの投稿の照合までを 1 つのトランザクションで行う。その間は暗号化・非公開化・
/// グラントの取り消しがコミットできないので、検証した状態と違う状態の投稿を返さない。使用回数は数えない
/// （新しく書くときだけ authorize が数える）。投稿の行も FOR SHARE にし、照合の複数の SELECT の間に編集が
/// 割り込まないようにする（主キーの 1 行）。一意制約の競合のあとの読み直しも、すべてここを通す。
#[allow(clippy::too_many_arguments)]
pub(crate) async fn stored_retry(
    db: &mut toasty::Db,
    unjoined: Option<&crate::apps::grants::Unjoined>,
    dev: bool,
    id: &str,
    auth_user_id: &str,
    channel_id: &str,
    content: &str,
    parent_id: Option<&str>,
    kind: &str,
    broadcast: bool,
    metadata: Option<&serde_json::Value>,
    attachment_ids: &[String],
    forwarded_message_ids: &[String],
    from_mcp: bool,
) -> Result<Option<MessageResponse>, AppError> {
    let Some(unjoined) = unjoined else {
        return check_idempotent_existing_message(
            db,
            id,
            auth_user_id,
            channel_id,
            content,
            parent_id,
            kind,
            broadcast,
            metadata,
            attachment_ids,
            forwarded_message_ids,
            from_mcp,
        )
        .await;
    };
    let mut tx = db.transaction().await?;
    crate::apps::grants::verify(&mut tx, unjoined, channel_id, dev).await?;
    // 行が無ければ（まだ保存されていない）、照合しない。READ COMMITTED では後の SELECT がこの後に作られた
    // ロックしていない行を読みうるので、別々の版を混ぜて返さない。後から作られた投稿との競合は、一意制約の
    // 違反の後の読み直しがここを通り直す。
    let locked = crate::apps::query(
        &mut tx,
        "SELECT '{}'::text FROM messages WHERE id=$1 FOR SHARE",
        &[id],
    )
    .await?;
    if locked.is_empty() {
        tx.commit().await?;
        return Ok(None);
    }
    // 投稿の行のロックを待つ間に、このトークンが失効したり文脈が期限を過ぎたりしていれば返さない（401・403）。
    crate::apps::grants::recheck(&mut tx, unjoined, channel_id, dev).await?;
    let existing = idempotent_existing_message_in_snapshot(
        &mut tx,
        id,
        auth_user_id,
        channel_id,
        content,
        parent_id,
        kind,
        broadcast,
        metadata,
        attachment_ids,
        forwarded_message_ids,
        from_mcp,
    )
    .await?;
    tx.commit().await?;
    Ok(existing)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn idempotent_existing_message_in_snapshot(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
    auth_user_id: &str,
    channel_id: &str,
    content: &str,
    parent_id: Option<&str>,
    kind: &str,
    broadcast: bool,
    metadata: Option<&serde_json::Value>,
    attachment_ids: &[String],
    forwarded_message_ids: &[String],
    from_mcp: bool,
) -> Result<Option<MessageResponse>, AppError> {
    let existing = Message::filter(Message::fields().id().eq(id))
        .first()
        .exec(&mut *tx)
        .await?;
    let Some(existing_msg) = existing else {
        return Ok(None);
    };

    // 他チャンネルのメッセージ UUID を探る攻撃を防ぐため、channel_id が異なる場合は 404 を返す
    if existing_msg.channel_id != channel_id {
        return Err(AppError::NotFound(format!(
            "Channel not found: {channel_id}"
        )));
    }

    if from_mcp != existing_msg.mcp_app_name.is_some() {
        return Err(AppError::Conflict("Idempotency key already used".into()));
    }

    // 暗号化チャンネルでは、同じ id、user_id、channel_id の行があれば、新しい暗号文を保存せずに既存の行を返す
    // （応答をなくした再送。暗号文は送り直すたびに変わるので、内容では比べない）。
    if Channel::get_by_id(&mut *tx, channel_id).await?.encrypted {
        if !forwarded_message_ids.is_empty() {
            return Err(e2ee_channels::plaintext_forbidden());
        }
        if existing_msg.user_id == auth_user_id {
            return Ok(Some(
                with_e2ee_fields(&mut *tx, MessageResponse::from(existing_msg)).await?,
            ));
        }
        return Err(AppError::Conflict("Idempotency key already used".into()));
    }

    let mut req_att_ids = attachment_ids.to_vec();
    req_att_ids.sort();

    let existing_atts = Attachment::filter(Attachment::fields().message_id().eq(id))
        .exec(&mut *tx)
        .await?;
    let mut existing_att_ids: Vec<String> = existing_atts.into_iter().map(|a| a.id).collect();
    existing_att_ids.sort();

    let opt_rows = toasty::sql::query(
        "SELECT json_build_object(
            'reply_target_id', reply_target_id,
            'kind', COALESCE(message_kind, 'message'),
            'broadcast', COALESCE(broadcast, false),
            'metadata', CASE WHEN metadata IS NOT NULL AND metadata <> '' THEN metadata::jsonb ELSE NULL END,
            'forwarded_message_ids', COALESCE(forwarded_message_ids, '[]'::jsonb)
         )::text FROM messages WHERE id = $1",
    )
    .bind(id)
    .exec(&mut *tx)
    .await?;

    let mut options_match = false;
    let mut parent_matches = existing_msg.parent_id.as_deref() == parent_id;
    if let Some(toasty::stmt::Value::Record(r)) = opt_rows.into_iter().next()
        && let Some(toasty::stmt::Value::String(s)) = r.fields.into_iter().next()
        && let Ok(saved_opts) = serde_json::from_str::<serde_json::Value>(&s)
    {
        parent_matches |=
            parent_id.is_some() && saved_opts["reply_target_id"].as_str() == parent_id;
        let saved_kind = saved_opts["kind"].as_str().unwrap_or("message");
        let saved_broadcast = saved_opts["broadcast"].as_bool().unwrap_or(false);
        let saved_metadata = saved_opts.get("metadata").filter(|v| !v.is_null()).cloned();
        let req_metadata = metadata.filter(|v| !v.is_null()).cloned();
        let saved_forwards =
            serde_json::from_value::<Vec<String>>(saved_opts["forwarded_message_ids"].clone())
                .unwrap_or_default();

        options_match = saved_kind == kind
            && saved_broadcast == broadcast
            && saved_metadata == req_metadata
            && same_forwarded_message_ids(&saved_forwards, forwarded_message_ids);
    }

    if existing_msg.user_id == auth_user_id
        && existing_msg.channel_id == channel_id
        && existing_msg.content == content
        && parent_matches
        && existing_msg.deleted_at.is_none()
        && req_att_ids == existing_att_ids
        && options_match
    {
        // 編集で増えた revision など、モデルに含めない列も保存済みの値を返す（暗号化側と同じ）。
        return Ok(Some(
            with_e2ee_fields(&mut *tx, MessageResponse::from(existing_msg)).await?,
        ));
    }
    Err(AppError::Conflict("Idempotency key already used".into()))
}

/// `code` of the 403 for a reply to a thread that tracks participants, from someone who has not
/// joined it. Joining (after reopening an archived thread) lets the same reply go through.
pub const THREAD_JOIN_REQUIRED_CODE: &str = "THREAD_JOIN_REQUIRED";

fn same_forwarded_message_ids(a: &[String], b: &[String]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b.iter()).all(|(lhs, rhs)| {
            match (Uuid::parse_str(lhs.trim()), Uuid::parse_str(rhs.trim())) {
                (Ok(lu), Ok(ru)) => lu == ru,
                _ => lhs == rhs,
            }
        })
}

/// Reply gate lookup (`$1` = thread root, `$2` = author): whether the thread has participant
/// rows and whether the author is joined. Shared with the scale test so it measures exactly the
/// SQL the write path runs.
///
/// Both terms are bounded independent of other threads' rows. `joined` is one primary-key probe
/// on (thread_id,user_id). `tracked` only asks whether any row exists, as a scalar subquery with
/// a real `ORDER BY user_id LIMIT 1`: inside `EXISTS` the planner drops the `ORDER BY`, and for a
/// thread that holds a few percent of the table it then chose a sequential scan that skipped
/// every other thread's rows. With the `LIMIT` kept, it reads the first index entry of this
/// thread instead.
pub fn reply_participation_sql() -> &'static str {
    "SELECT json_build_object('tracked',(SELECT true FROM thread_participants WHERE thread_id=$1 ORDER BY user_id LIMIT 1) IS NOT NULL,'joined',EXISTS(SELECT 1 FROM thread_participants WHERE thread_id=$1 AND user_id=$2 AND left_at IS NULL))::text"
}

/// 返信のルート行ロック待ちがタイムアウトしたときは、接続を握ったまま待ち続けず 503 で返す。
fn reply_lock_error(err: AppError) -> AppError {
    if let AppError::Database(ref db_err) = err
        && (AppError::is_lock_timeout(db_err) || AppError::is_statement_timeout(db_err))
    {
        // 返信のルート行ロック競合だけ 5 秒後の再送を案内する。
        AppError::Coded {
            status: axum::http::StatusCode::SERVICE_UNAVAILABLE,
            code: "THREAD_BUSY",
            message: "The thread is busy; retry shortly".into(),
            extra: serde_json::json!({"retry_after": 5})
                .as_object()
                .unwrap()
                .clone(),
        }
    } else {
        err
    }
}

pub(crate) async fn create_message_impl(
    state: AppState,
    auth_user: AuthUser,
    payload: CreateMessageRequest,
    notify: bool,
    components: Option<String>,
    test_delay_ms: Option<u64>,
    test_gate_wait: Option<TestGate>,
    test_gate_notify: Option<String>,
) -> Result<(HeaderMap, Json<ApiResponse<MessageResponse>>), AppError> {
    let attachment_ids = payload.attachment_ids.unwrap_or_default();
    const MAX_ATTACHMENTS_PER_MESSAGE: usize = 10;
    if attachment_ids.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        return Err(AppError::BadRequest(format!(
            "Too many attachments: maximum allowed is {MAX_ATTACHMENTS_PER_MESSAGE}, got {}",
            attachment_ids.len()
        )));
    }

    if payload
        .sensitive_attachment_ids
        .iter()
        .any(|id| !attachment_ids.contains(id))
    {
        return Err(AppError::BadRequest(
            "Sensitive attachment IDs must belong to this message".into(),
        ));
    }
    if !matches!(payload.kind.as_str(), "message" | "emote")
        || payload.broadcast && payload.parent_id.is_none()
    {
        return Err(AppError::BadRequest(
            "Invalid message kind or broadcast target".into(),
        ));
    }
    if let Some(metadata) = &payload.metadata {
        crate::apps::events::object(metadata)?;
    }
    let forwarded_ids = forwards::normalize_forwarded_message_ids(
        payload.forwarded_message_ids.as_deref().unwrap_or(&[]),
        forwards::MAX_FORWARDED_MESSAGES_USER_POST,
    )?;
    // 暗号化の項目のない要求（平文チャンネル向け）は、チャンネルを読む前に本文を検証する（#357 より前と同じ順）。
    // 暗号化チャンネルの要求は content が空なので、チャンネルを読んだあとで分岐して検証する。
    let plaintext_request =
        payload.ciphertext.is_none() && payload.epoch.is_none() && payload.revision.is_none();
    if plaintext_request {
        validate_message_content_with_options(
            &payload.content,
            !attachment_ids.is_empty() || !forwarded_ids.is_empty(),
        )?;
    }

    Uuid::parse_str(&payload.channel_id).map_err(|_| {
        AppError::BadRequest(format!(
            "channel_id is not a valid UUID: {}",
            payload.channel_id
        ))
    })?;

    let supplied_id = payload.id.clone();
    let id = payload.id.unwrap_or_else(|| Uuid::new_v4().to_string());
    Uuid::parse_str(&id)
        .map_err(|_| AppError::BadRequest(format!("message id is not a valid UUID: {id}")))?;

    let mut db = state.db.clone();

    // チャンネル存在確認・所属確認（他人のUUIDの存在漏洩防止のため冪等性チェックより前に検証）
    // Bot が参加していないチャンネルへの App の投稿では、無い・削除済みのチャンネルを、文脈が合わないときと
    // 同じ 404（同じ文言。grants::hidden_channel）にする（応答の違いからチャンネルの有無を探らせない）。
    let missing_channel = || {
        if payload.app_unjoined.is_some() {
            crate::apps::grants::hidden_channel()
        } else {
            AppError::NotFound(format!("Channel not found: {}", payload.channel_id))
        }
    };
    let channel = Channel::get_by_id(&mut db, payload.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                missing_channel()
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(missing_channel());
    }

    // ユーザー属性（bot, active, guest）を取得
    let principal_rows = toasty::sql::query(
        "SELECT json_build_object(
            'bot', EXISTS(SELECT 1 FROM users WHERE id = $1 AND is_bot),
            'active', EXISTS(SELECT 1 FROM apps a JOIN app_installations i ON i.app_id = a.id WHERE a.bot_user_id = $1 AND a.status = 'installed' AND i.active),
            'guest', EXISTS(SELECT 1 FROM users WHERE id = $1 AND is_guest)
        )::text",
    )
    .bind(&auth_user.id)
    .exec(&mut db)
    .await?;

    let mut bot_actor = false;
    let mut guest_actor = false;
    if let Some(toasty::stmt::Value::Record(r)) = principal_rows.into_iter().next()
        && let Some(toasty::stmt::Value::String(s)) = r.fields.into_iter().next()
        && let Ok(v) = serde_json::from_str::<serde_json::Value>(&s)
    {
        bot_actor = v["bot"] == true;
        if bot_actor && v["active"] != true {
            return Err(AppError::Forbidden("App is not installed".into()));
        }
        guest_actor = v["guest"] == true;
    }

    // プライベートチャンネル、Bot、またはゲストの場合、チャンネルに所属していなければ 404 で存在を隠蔽
    // （他人の UUID の存在漏洩防止のため冪等性チェックおよびアーカイブ確認より前に検証）
    // 参加していないチャンネルへの App の投稿は、アーカイブを verify がロックした行で判定する（上の読み取りの後に
    // アーカイブが解除されていれば、解除後の状態で判定する）。
    let mut unjoined_verified = false;
    if channel.is_private || bot_actor || guest_actor || payload.mcp_app_name.is_some() {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(payload.channel_id.as_str())
                .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
        )
        .first()
        .exec(&mut db)
        .await?;

        if membership.is_none() {
            // 参加していないチャンネルへの App の投稿は、文脈がこのチャンネルを指すときだけ先へ進め、
            // 残りの判定はトランザクションの中で行う（根拠のない要求には存在を隠す）。
            match (&payload.app_unjoined, bot_actor) {
                (Some(unjoined), true) => {
                    // 投稿 ID を指定した再送（stored_retry）と同じ verify で、同じ順（文脈が合わなければ 404、
                    // 停止設定・暗号化・非公開・アーカイブ…）に判定する。投稿 ID の有無で拒否の理由を変えない。
                    // 使用回数は数えない（書き込みのトランザクションの authorize が数える）。
                    let mut check = db.transaction().await?;
                    crate::apps::grants::verify(
                        &mut check,
                        unjoined,
                        &payload.channel_id,
                        state.config.dev_auth_enabled,
                    )
                    .await?;
                    check.commit().await?;
                    unjoined_verified = true;
                }
                _ => {
                    return Err(AppError::NotFound(format!(
                        "Channel not found: {}",
                        payload.channel_id
                    )));
                }
            }
        }
    }

    if !unjoined_verified && channel.archive_at.is_some() {
        return Err(AppError::BadRequest(
            "Cannot post message to an archived channel".into(),
        ));
    }

    // 暗号化チャンネルは content を空にして ciphertext を送る。平文チャンネルに暗号化の項目は送れない。
    let sender = if channel.encrypted {
        if !payload.content.is_empty() || !forwarded_ids.is_empty() {
            return Err(e2ee_channels::plaintext_forbidden());
        }
        let Some(ciphertext) = payload.ciphertext.as_ref().filter(|v| !v.is_null()) else {
            return Err(e2ee_channels::ciphertext_required());
        };
        // 添付は、クライアントで暗号化したもの（presign で決まったファイル名と Content-Type に限った行）を
        // 紐付ける（#364）。センシティブの印は暗号化した本文の `attachments[].sensitive` に入れる。
        if payload.sensitive || !payload.sensitive_attachment_ids.is_empty() {
            return Err(e2ee_channels::plaintext_forbidden());
        }
        if payload.metadata.is_some() {
            return Err(AppError::BadRequest(
                "metadata cannot be used in an encrypted channel".into(),
            ));
        }
        if payload.epoch.is_none() {
            return Err(AppError::BadRequest(
                "epoch is required in an encrypted channel".into(),
            ));
        }
        if payload.revision.is_some_and(|r| r != 0) {
            return Err(AppError::BadRequest(
                "revision must be 0 for a new message".into(),
            ));
        }
        if let Some(mentions) = &payload.mentions {
            e2ee_channels::check_mentions(mentions)?;
        }
        Some(e2ee_channels::check_ciphertext_shape(ciphertext)?)
    } else {
        if !plaintext_request {
            return Err(e2ee_channels::plaintext_forbidden());
        }
        None
    };

    // クライアント指定の ID が既に存在する場合、同一属性（本文・チャンネル・親・添付ファイル）の再送であれば既存メッセージを返して成功とする (冪等性)
    if supplied_id.is_some()
        && let Some(msg_res) = stored_retry(
            &mut db,
            payload.app_unjoined.as_ref(),
            state.config.dev_auth_enabled,
            &id,
            &auth_user.id,
            &payload.channel_id,
            &payload.content,
            payload.parent_id.as_deref(),
            &payload.kind,
            payload.broadcast,
            payload.metadata.as_ref(),
            &attachment_ids,
            &forwarded_ids,
            payload.mcp_app_name.is_some(),
        )
        .await?
    {
        return Ok((HeaderMap::new(), Json(ApiResponse::new(msg_res, None))));
    }

    if let Some(test_gate) = test_gate_wait {
        if let Some(reached) = &test_gate.reached {
            get_or_create_test_gate(reached).notify_one();
        }
        let gate = get_or_create_test_gate(&test_gate.wait);
        let _ = tokio::time::timeout(
            tokio::time::Duration::from_millis(test_gate.timeout_ms),
            gate.notified(),
        )
        .await;
    }

    if let Some(delay_ms) = test_delay_ms {
        tokio::time::sleep(tokio::time::Duration::from_millis(delay_ms.min(1000))).await;
    }

    // 添付ファイルの検証 (外部ストレージへの HeadObject 検証はトランザクション外で実行)
    let mut verified_attachments = Vec::new();
    if !attachment_ids.is_empty() {
        let mut seen = std::collections::HashSet::new();
        for att_id in &attachment_ids {
            Uuid::parse_str(att_id).map_err(|_| {
                AppError::BadRequest(format!("attachment id is not a valid UUID: {att_id}"))
            })?;
            if !seen.insert(att_id) {
                return Err(AppError::BadRequest(format!(
                    "Duplicate attachment_id in request: {att_id}"
                )));
            }

            let att = Attachment::get_by_id(&mut db, att_id.as_str())
                .await
                .map_err(|err| {
                    if err.is_record_not_found() {
                        AppError::NotFound(format!("Attachment not found: {att_id}"))
                    } else {
                        AppError::from(err)
                    }
                })?;

            if att.uploader_id != auth_user.id {
                return Err(AppError::Forbidden(format!(
                    "Cannot attach file uploaded by another user: {att_id}"
                )));
            }

            if att.channel_id != payload.channel_id {
                return Err(AppError::BadRequest(format!(
                    "Attachment channel mismatch: expected {}, got {}",
                    payload.channel_id, att.channel_id
                )));
            }

            if att.message_id.is_some() {
                if supplied_id.is_some() && att.message_id.as_deref() == Some(id.as_str()) {
                    if let Some(msg_res) = stored_retry(
                        &mut db,
                        payload.app_unjoined.as_ref(),
                        state.config.dev_auth_enabled,
                        &id,
                        &auth_user.id,
                        &payload.channel_id,
                        &payload.content,
                        payload.parent_id.as_deref(),
                        &payload.kind,
                        payload.broadcast,
                        payload.metadata.as_ref(),
                        &attachment_ids,
                        &forwarded_ids,
                        payload.mcp_app_name.is_some(),
                    )
                    .await?
                    {
                        let mut resp_headers = HeaderMap::new();
                        if state.config.dev_auth_enabled {
                            resp_headers.insert(
                                "X-Test-Fallback",
                                "attachment-already-attached".parse().unwrap(),
                            );
                        }
                        return Ok((resp_headers, Json(ApiResponse::new(msg_res, None))));
                    }
                }
                return Err(AppError::BadRequest(format!(
                    "Attachment {att_id} is already attached to a message"
                )));
            }

            // HeadObject による実体検証
            crate::storage::verify_uploaded_object(
                &state.s3_client,
                &state.config.s3.bucket,
                &att.storage_key,
                att.file_size,
                &att.content_type,
            )
            .await?;

            // 暗号化チャンネルの添付は暗号文なので、画像として読まない（#364）。
            let metadata = if sender.is_some() {
                None
            } else {
                crate::storage::verify::uploaded_image_metadata(
                    &state.s3_client,
                    &state.config.s3.bucket,
                    &att.storage_key,
                    att.file_size,
                    &att.content_type,
                    None,
                )
                .await?
            };
            verified_attachments.push((att.id, metadata));
        }
    }

    let conn_began = Instant::now();
    let mut tx = db.transaction().await?;
    crate::notifications::emit_timing("conn_acquire", &id, conn_began);
    crate::apps::events::actor_context(&mut tx, &auth_user.id).await?;
    let options = serde_json::json!({"kind":payload.kind,"broadcast":payload.broadcast,"metadata":payload.metadata});
    crate::apps::one(
        &mut tx,
        "SELECT json_build_object('options',set_config('zoo.message_options',$1,true))::text",
        &[&options.to_string()],
    )
    .await?;

    let principal = crate::apps::one(&mut tx,
        "SELECT json_build_object('bot',EXISTS(SELECT 1 FROM users WHERE id=$1 AND is_bot),'active',EXISTS(SELECT 1 FROM apps a JOIN app_installations i ON i.app_id=a.id WHERE a.bot_user_id=$1 AND a.status='installed' AND i.active))::text", &[auth_user.id.as_str()]).await?;
    let bot_actor = principal["bot"] == true;
    if bot_actor && principal["active"] != true {
        return Err(AppError::Forbidden("App is not installed".into()));
    }

    // チャンネル存在確認
    let channel = Channel::get_by_id(&mut tx, payload.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                missing_channel()
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(missing_channel());
    }

    // プライベートチャンネルの場合、所属していなければ 404 で存在を隠蔽（アーカイブ確認より前に検証）
    let guest_actor = crate::apps::events::guest(&mut tx, &auth_user.id).await?;
    // 参加していないチャンネルへの App の投稿は、文脈の利用者で認可し、投稿制限もその利用者で判定する。
    let mut unjoined_checked = false;
    if channel.is_private || bot_actor || guest_actor {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(payload.channel_id.as_str())
                .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
        )
        .first()
        .exec(&mut tx)
        .await?;

        if membership.is_none() {
            match (&payload.app_unjoined, bot_actor) {
                (Some(unjoined), true) => {
                    let authorized = crate::apps::grants::authorize(
                        &mut tx,
                        unjoined,
                        &payload.channel_id,
                        crate::apps::grants::Write::Post,
                        state.config.dev_auth_enabled,
                    )
                    .await;
                    match authorized {
                        Ok(_) => {}
                        // 同じ投稿 ID の要求が重なると、先にコミットした要求がイベントの最後の 1 回を使い、後続は
                        // 使用回数の行のロックが外れた時点で上限に当たる。投稿 ID を指定した要求では、トランザクションを
                        // 終えてから文脈と保存済みの投稿を照合し（stored_retry）、同じ投稿なら成功として返す。
                        // 一致しなければ（新しい 4 件目）、これまでどおり上限の 403 にする。
                        Err(err)
                            if supplied_id.is_some()
                                && crate::apps::grants::is_context_limit(&err) =>
                        {
                            let _ = tx.rollback().await;
                            let mut retry_db = state.db.clone();
                            if let Some(msg_res) = stored_retry(
                                &mut retry_db,
                                Some(unjoined),
                                state.config.dev_auth_enabled,
                                &id,
                                &auth_user.id,
                                &payload.channel_id,
                                &payload.content,
                                payload.parent_id.as_deref(),
                                &payload.kind,
                                payload.broadcast,
                                payload.metadata.as_ref(),
                                &attachment_ids,
                                &forwarded_ids,
                                payload.mcp_app_name.is_some(),
                            )
                            .await?
                            {
                                return Ok((
                                    HeaderMap::new(),
                                    Json(ApiResponse::new(msg_res, None)),
                                ));
                            }
                            return Err(err);
                        }
                        Err(err) => return Err(err),
                    }
                    unjoined_checked = true;
                }
                _ => {
                    return Err(AppError::NotFound(format!(
                        "Channel not found: {}",
                        payload.channel_id
                    )));
                }
            }
        }
    }

    // 参加していないチャンネルへの App の投稿は、authorize がロックしたチャンネルの行でアーカイブを判定した。
    if !unjoined_checked && channel.archive_at.is_some() {
        return Err(AppError::BadRequest(
            "Cannot post message to an archived channel".into(),
        ));
    }

    if !unjoined_checked {
        crate::apps::events::posting(
            &mut tx,
            &auth_user.id,
            &payload.channel_id,
            state.config.dev_auth_enabled,
        )
        .await?;
    }
    // チャンネルの行を FOR SHARE で読み、membership_epoch を増やす処理と直列にしてから epoch を比べる。
    if let Some(sender) = &sender {
        let current = e2ee_channels::lock_channel_epoch(&mut tx, &payload.channel_id).await?;
        if !current.encrypted {
            return Err(e2ee_channels::plaintext_forbidden());
        }
        // ロックより前の所属の確認のあとに退出、キックが確定していたら、ここで拒否する。
        e2ee_channels::require_member(
            &mut tx,
            &payload.channel_id,
            &auth_user.id,
            &format!("Channel not found: {}", payload.channel_id),
        )
        .await?;
        e2ee_channels::check_epoch(payload.epoch.unwrap_or(0), current.membership_epoch)?;
        e2ee_channels::check_sender_device(&mut tx, &auth_user.id, sender).await?;
    } else if e2ee_channels::lock_encryption(&mut tx, &payload.channel_id).await? {
        // ロックなしで平文と読んだあとに暗号化へ切り替わっていたら（#367）、平文を書かない。チャンネルの行を
        // FOR KEY SHARE で読むので、切り替え（FOR UPDATE）の前か後のどちらかに並ぶ。
        return Err(e2ee_channels::plaintext_forbidden());
    }
    if payload.mcp_app_name.is_some()
        && crate::apps::query(
            &mut tx,
            "SELECT '{}'::text FROM channel_user WHERE channel_id=$1 AND user_id=$2 FOR KEY SHARE",
            &[&payload.channel_id, &auth_user.id],
        )
        .await?
        .is_empty()
    {
        return Err(AppError::NotFound(format!(
            "Channel not found: {}",
            payload.channel_id
        )));
    }
    // スレッド親メッセージ検証
    let mut parent_author_id: Option<String> = None;
    let mut thread_root_id: Option<String> = None;
    if let Some(ref parent_id) = payload.parent_id {
        Uuid::parse_str(parent_id).map_err(|_| {
            AppError::BadRequest(format!("parent_id is not a valid UUID: {parent_id}"))
        })?;

        let parent = Message::get_by_id(&mut tx, parent_id.as_str())
            .await
            .map_err(|err| {
                if err.is_record_not_found() {
                    AppError::NotFound(format!("Parent message not found: {parent_id}"))
                } else {
                    AppError::from(err)
                }
            })?;

        if parent.deleted_at.is_some()
            || parent.channel_id != payload.channel_id
            || parent_id == &id
        {
            return Err(AppError::NotFound(format!(
                "Parent message not found: {parent_id}"
            )));
        }

        let roots = crate::apps::query(&mut tx,
            "SELECT json_build_object('id',r.id,'deleted',r.deleted_at IS NOT NULL)::text FROM messages r WHERE r.id=thread_root($1) AND (SELECT phase FROM thread_rollout WHERE id)<>'collecting'",
            &[parent_id]).await?;
        if let Some(root) = roots.first() {
            if root["deleted"].as_bool() == Some(true) {
                return Err(AppError::NotFound("Thread root has been deleted".into()));
            }
            if sender.is_some() && root["id"].as_str() != Some(parent_id.as_str()) {
                return Err(AppError::BadRequest(
                    "Encrypted replies must target the thread root; encrypt again with that parent_id".into(),
                ));
            }
        }

        // Like a channel, replying needs membership: join the thread first. The first reply
        // creates the thread, so only threads that already track participants are gated.
        // The target is the one join/leave act on (the requested ID until a staged migration has
        // moved the thread), and the row is locked as a leave does, so a leave and a reply serialize.
        // Lock order matches thread_operation: the canonical root first, then the join target.
        // 同じルートへの同時返信が増えると、ロック待ちの間も DB 接続を占有し続ける。
        // lock_timeout は待ちを「1回のロック取得」単位でしか計時しないため、連鎖する
        // 同時返信では待ち全体が 5 秒を超えても打ち切られない。statement_timeout で
        // 取得文全体を制限し、プール枯渇が API 全体に広がらないようにする。
        toasty::sql::statement("SET LOCAL statement_timeout = '5s'")
            .exec(&mut tx)
            .await?;
        let root_lock_began = Instant::now();
        crate::apps::query(
            &mut tx,
            "SELECT '{}'::text FROM messages WHERE id=thread_root($1) FOR NO KEY UPDATE",
            &[parent_id.as_str()],
        )
        .await
        .map_err(reply_lock_error)?;
        let gate = crate::apps::one(&mut tx,
            "SELECT json_build_object('id',CASE WHEN (SELECT phase FROM thread_rollout WHERE id)='collecting' OR ((SELECT phase FROM thread_rollout WHERE id)='normalizing' AND NOT EXISTS(SELECT 1 FROM thread_migration_completed done WHERE done.thread_id=thread_root($1))) THEN $1 ELSE thread_root($1) END)::text",
            &[parent_id.as_str()]).await?;
        let gate_root = gate["id"].as_str().unwrap_or(parent_id.as_str()).to_owned();
        crate::apps::query(
            &mut tx,
            "SELECT '{}'::text FROM messages WHERE id=$1 FOR NO KEY UPDATE",
            &[gate_root.as_str()],
        )
        .await
        .map_err(reply_lock_error)?;
        // ルート行を確保したら statement_timeout を戻す。以降の添付 UPDATE などが
        // 同じ5秒で打ち切られて 500 になるのを防ぐ (503 はロック待ちだけの扱い)。
        toasty::sql::statement("SET LOCAL statement_timeout = DEFAULT")
            .exec(&mut tx)
            .await?;
        crate::notifications::emit_timing("root_lock", &id, root_lock_began);
        let participation = crate::apps::one(
            &mut tx,
            reply_participation_sql(),
            &[gate_root.as_str(), auth_user.id.as_str()],
        )
        .await?;
        // Bots (Apps API) have no way to join a thread, so they are not gated.
        if participation["tracked"] == true && participation["joined"] != true && !bot_actor {
            // A concurrent request with the same ID may have committed (and its author then left)
            // while this one waited for the root lock. That is a retry of a stored post, not a
            // new reply, so return it instead of refusing.
            let _ = tx.rollback().await;
            if supplied_id.is_some() {
                let mut retry_db = state.db.clone();
                match stored_retry(
                    &mut retry_db,
                    payload.app_unjoined.as_ref(),
                    state.config.dev_auth_enabled,
                    &id,
                    &auth_user.id,
                    &payload.channel_id,
                    &payload.content,
                    payload.parent_id.as_deref(),
                    &payload.kind,
                    payload.broadcast,
                    payload.metadata.as_ref(),
                    &attachment_ids,
                    &forwarded_ids,
                    payload.mcp_app_name.is_some(),
                )
                .await
                {
                    Ok(Some(msg_res)) => {
                        let mut headers = HeaderMap::new();
                        // Lets a test tell this branch from the ordinary path of the same answer.
                        if state.config.dev_auth_enabled {
                            headers.insert("X-Test-Fallback", "thread-join-retry".parse().unwrap());
                        }
                        return Ok((headers, Json(ApiResponse::new(msg_res, None))));
                    }
                    // Not a retry of this author's stored post. A reused ID that belongs to
                    // someone else (409) or to another channel (404) must not reveal that the
                    // ID exists to a non-participant, so it falls through to the 403 below.
                    Ok(None) | Err(AppError::Conflict(_) | AppError::NotFound(_)) => {}
                    Err(error) => return Err(error),
                }
            }
            // Clients decide on `code` (a changed or translated message cannot break them). The message
            // text stays as it was: clients released before the code existed match it instead.
            return Err(AppError::Coded {
                status: axum::http::StatusCode::FORBIDDEN,
                code: THREAD_JOIN_REQUIRED_CODE,
                message: "Join the thread before replying".into(),
                extra: serde_json::Map::new(),
            });
        }

        parent_author_id = Some(parent.user_id);
        // thread_participants のキーは正規化済みのルート (#447)。ゲートの対象と同じ ID を使う。
        thread_root_id = Some(gate_root);
    }

    let forwarded_ids = forwards::verify_forward_sources(
        &mut tx,
        &auth_user.id,
        bot_actor,
        guest_actor,
        &forwarded_ids,
    )
    .await?;

    // Slack 転送の未取り込み参照に予約された決定的 ID（大文字・別表記を含む）は事前作成させない
    // （Slack 側の予約登録との競合はアドバイザリロックで直列化する）。
    if supplied_id.is_some() {
        let canonical_id = Uuid::parse_str(&id)
            .map(|u| u.to_string())
            .unwrap_or_else(|_| id.clone());
        crate::slack::lock_message_id_reservation(&mut tx, std::slice::from_ref(&canonical_id))
            .await?;
        let reserved = crate::apps::query(
            &mut tx,
            "SELECT json_build_object('ok', true)::text FROM slack_forward_targets WHERE message_id = $1",
            &[canonical_id.as_str()],
        )
        .await?;
        if !reserved.is_empty() {
            return Err(AppError::Conflict("Message ID is reserved".into()));
        }
    }

    let now = crate::models::now_utc_millis();

    // 投稿者は必ず認証済みユーザー (auth_user.id) を強制
    let create_result = if sender.is_some() {
        // 暗号文の列は toasty のモデルにないので、SQL で入れる。
        let ciphertext = payload
            .ciphertext
            .as_ref()
            .map(|v| v.to_string())
            .unwrap_or_default();
        let inserted = toasty::sql::statement(
            "INSERT INTO messages (id, user_id, channel_id, content, components, created_at, parent_id, ciphertext, epoch, revision)
             VALUES ($1, $2, $3, '', NULLIF($4, ''), $5::timestamp, NULLIF($6, ''), $7::jsonb, $8::bigint, 0)",
        )
        .bind(id.as_str())
        .bind(auth_user.id.as_str())
        .bind(payload.channel_id.as_str())
        .bind(components.as_deref().unwrap_or_default())
        .bind(now.to_string())
        .bind(payload.parent_id.as_deref().unwrap_or_default())
        .bind(ciphertext.as_str())
        .bind(payload.epoch.unwrap_or(0).to_string())
        .exec(&mut tx)
        .await;
        match inserted {
            Ok(_) => Message::get_by_id(&mut tx, id.as_str()).await,
            Err(err) => Err(err),
        }
    } else if !forwarded_ids.is_empty() {
        // forwarded_message_ids は toasty のモデルに含めない列なので、SQL で入れる。
        let forwarded_json =
            serde_json::to_string(&forwarded_ids).map_err(|err| AppError::Internal(err.into()))?;
        let inserted = toasty::sql::statement(
            "INSERT INTO messages (id, user_id, channel_id, content, components, created_at, parent_id, forwarded_message_ids)
             VALUES ($1, $2, $3, $4, NULLIF($5, ''), $6::timestamp, NULLIF($7, ''), $8::jsonb)",
        )
        .bind(id.as_str())
        .bind(auth_user.id.as_str())
        .bind(payload.channel_id.as_str())
        .bind(payload.content.as_str())
        .bind(components.as_deref().unwrap_or_default())
        .bind(now.to_string())
        .bind(payload.parent_id.as_deref().unwrap_or_default())
        .bind(forwarded_json.as_str())
        .exec(&mut tx)
        .await;
        match inserted {
            Ok(_) => Message::get_by_id(&mut tx, id.as_str()).await,
            Err(err) => Err(err),
        }
    } else {
        toasty::create!(Message {
            id: id.as_str(),
            user_id: auth_user.id.as_str(),
            channel_id: payload.channel_id.as_str(),
            content: payload.content.as_str(),
            card: None,
            components,
            apub: false,
            apub_visibility: None,
            created_at: now,
            updated_at: None,
            deleted_at: None,
            parent_id: payload.parent_id.clone(),
            mcp_app_name: payload.mcp_app_name.clone(),
        })
        .exec(&mut tx)
        .await
    };

    let message = match create_result {
        // Toasty can return supplied fields without re-reading BEFORE-trigger changes.
        Ok(_) => Message::get_by_id(&mut tx, id.as_str()).await?,
        Err(err) if supplied_id.is_some() && AppError::is_unique_violation(&err, None) => {
            let _ = tx.rollback().await;
            let mut retry_db = state.db.clone();
            for _ in 0..10 {
                tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;
                if let Some(msg_res) = stored_retry(
                    &mut retry_db,
                    payload.app_unjoined.as_ref(),
                    state.config.dev_auth_enabled,
                    &id,
                    &auth_user.id,
                    &payload.channel_id,
                    &payload.content,
                    payload.parent_id.as_deref(),
                    &payload.kind,
                    payload.broadcast,
                    payload.metadata.as_ref(),
                    &attachment_ids,
                    &forwarded_ids,
                    payload.mcp_app_name.is_some(),
                )
                .await?
                {
                    return Ok((HeaderMap::new(), Json(ApiResponse::new(msg_res, None))));
                }
            }
            return Err(AppError::Conflict("Idempotency key already used".into()));
        }
        Err(err) => return Err(AppError::from(err)),
    };

    // 添付ファイルの紐付け (条件付き原子的 UPDATE)
    for (att_id, metadata) in &verified_attachments {
        let rows = toasty::sql::query(
            "UPDATE attachments SET message_id = $1, width = NULLIF($5,'')::integer, height = NULLIF($6,'')::integer, blurhash = NULLIF($7,''), is_sensitive = is_sensitive OR $8::boolean OR (SELECT is_nsfw FROM channels WHERE id=$4)
             WHERE id = $2 AND uploader_id = $3 AND channel_id = $4
               AND message_id IS NULL
               AND created_at > (now() AT TIME ZONE 'UTC') - INTERVAL '23 hours'
             RETURNING id",
        )
        .bind(&id)
        .bind(att_id)
        .bind(&auth_user.id)
        .bind(&payload.channel_id)
        .bind(metadata.as_ref().map(|m| m.width.to_string()).unwrap_or_default())
        .bind(metadata.as_ref().map(|m| m.height.to_string()).unwrap_or_default())
        .bind(metadata.as_ref().map(|m| m.blurhash.as_str()).unwrap_or_default())
        .bind((payload.sensitive || payload.sensitive_attachment_ids.contains(att_id)).to_string())
        .exec(&mut tx)
        .await?;

        if rows.len() != 1 {
            let _ = tx.rollback().await;
            return Err(AppError::BadRequest(format!(
                "Failed to attach file {att_id}: conflict, already attached, or expired"
            )));
        }
    }

    let notifications = if notify {
        crate::notifications::create_message_notifications(
            &mut tx,
            &message,
            auth_user.id.as_str(),
            parent_author_id.as_deref(),
            thread_root_id.as_deref(),
            payload.mentions.as_ref(),
        )
        .await?
    } else {
        Vec::new()
    };

    // 参加していないチャンネルへの投稿は、最後に待つロック（スレッドの親・投稿 ID の予約・添付の行）の後、
    // コミットの前に、トークンと文脈の期限を確かめ直す。失効・期限切れなら、投稿・監査・使用回数をまとめて
    // ロールバックする（401・403）。
    if unjoined_checked && let Some(unjoined) = &payload.app_unjoined {
        crate::apps::grants::recheck(
            &mut tx,
            unjoined,
            &payload.channel_id,
            state.config.dev_auth_enabled,
        )
        .await?;
    }
    let txid = get_current_txid(&mut tx).await?;
    let commit_began = Instant::now();
    let commit_result = tx.commit().await;
    crate::notifications::emit_timing("commit", &id, commit_began);
    if let Err(err) = commit_result {
        if supplied_id.is_some() && AppError::is_unique_violation(&err, None) {
            let mut retry_db = state.db.clone();
            for _ in 0..10 {
                tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;
                if let Some(msg_res) = stored_retry(
                    &mut retry_db,
                    payload.app_unjoined.as_ref(),
                    state.config.dev_auth_enabled,
                    &id,
                    &auth_user.id,
                    &payload.channel_id,
                    &payload.content,
                    payload.parent_id.as_deref(),
                    &payload.kind,
                    payload.broadcast,
                    payload.metadata.as_ref(),
                    &attachment_ids,
                    &forwarded_ids,
                    payload.mcp_app_name.is_some(),
                )
                .await?
                {
                    return Ok((HeaderMap::new(), Json(ApiResponse::new(msg_res, None))));
                }
            }
            return Err(AppError::Conflict("Idempotency key already used".into()));
        }
        return Err(AppError::from(err));
    }
    // 端末の last_seen_at は、コミットのあとに別の文で更新する（docs/e2ee.md の「端末」）。
    if let Some(sender) = &sender {
        e2ee_channels::touch_sender_device(&mut db, &auth_user.id, sender).await;
    }
    if let Some(gate_key) = test_gate_notify {
        let gate = get_or_create_test_gate(&gate_key);
        gate.notify_waiters();
    }
    crate::push::dispatch(state.clone(), notifications);

    let mut response = MessageResponse::from(message);
    if sender.is_some() {
        response.ciphertext = payload.ciphertext.clone();
        response.epoch = payload.epoch;
    }
    if !forwarded_ids.is_empty() {
        response.forwarded_message_ids = Some(forwarded_ids);
    }
    Ok((HeaderMap::new(), Json(ApiResponse::new(response, txid))))
}

pub(crate) async fn update_message(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(id): Path<String>,
    Json(payload): Json<UpdateMessageRequest>,
) -> Result<Json<ApiResponse<MessageResponse>>, AppError> {
    validate_message_content_with_options(&payload.content, true)?;

    Uuid::parse_str(&id)
        .map_err(|_| AppError::BadRequest(format!("message id is not a valid UUID: {id}")))?;

    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;

    let message = Message::get_by_id(&mut tx, id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Message not found: {id}"))
            } else {
                AppError::from(err)
            }
        })?;

    // Bot が参加していないチャンネルへの編集（App API が app_unjoined を入れる）では、他人の投稿を、無い投稿と
    // 同じ 404 にする。チャンネルを読む前に判定し、Bot が見られないチャンネルの投稿の有無やチャンネルの ID を、
    // 403 と 404 の違いや文言で知らせない。自分の投稿だけ、下の authorize が文脈とチャンネルの状態で判定する。
    if message.deleted_at.is_some()
        || (payload.app_unjoined.is_some() && message.user_id != auth_user.id)
    {
        return Err(AppError::NotFound(format!("Message not found: {id}")));
    }

    let channel = Channel::get_by_id(&mut tx, message.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Channel not found: {}", message.channel_id))
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(AppError::NotFound(format!(
            "Channel not found: {}",
            message.channel_id
        )));
    }

    // Bot が参加していないチャンネルにある自分の投稿は、投稿と同じ文脈で認可する（App API が入れる）。
    // 所属の確認より先に行い、チャンネルが非公開・暗号化に変わったときも、投稿・部品の差し替えと同じ
    // 拒否理由（UNJOINED_CHANNEL_UNSUPPORTED・E2EE_APPS_FORBIDDEN）を返す。文脈がこのチャンネルを
    // 指さないときは authorize が 404 にする（他人の投稿は上で 404 にした）。
    if let Some(unjoined) = &payload.app_unjoined {
        crate::apps::grants::authorize(
            &mut tx,
            unjoined,
            &message.channel_id,
            crate::apps::grants::Write::Edit,
            state.config.dev_auth_enabled,
        )
        .await?;
        // チャンネルの後に投稿の行をロックし（削除・部品の差し替えと同じ順）、待つ間に削除やトークンの失効が
        // コミットしていれば、編集しない。
        let live = crate::apps::query(
            &mut tx,
            "SELECT '{}'::text FROM messages WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
            &[&id],
        )
        .await?;
        // ロックを待つ間のトークンの失効（401）・投稿の削除（404）・文脈の期限切れなど（403）を、待つ間に別の編集が
        // 進めた revision との競合（409）より先に返す。コミットの前の確かめ直しも残す。
        crate::apps::grants::after_row_lock(
            &mut tx,
            &unjoined.credential_id,
            &unjoined.installation_id,
            !live.is_empty(),
            AppError::NotFound(format!("Message not found: {id}")),
            Some((unjoined, &message.channel_id, state.config.dev_auth_enabled)),
        )
        .await?;
    } else if channel.is_private || crate::apps::events::guest(&mut tx, &auth_user.id).await? {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(message.channel_id.as_str())
                .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
        )
        .first()
        .exec(&mut tx)
        .await?;

        if membership.is_none() {
            return Err(AppError::NotFound(format!("Message not found: {id}")));
        }
    }

    if message.user_id != auth_user.id {
        return Err(AppError::Forbidden(
            "Only the message author can edit this message".into(),
        ));
    }

    // Webhook と Slack の取り込みの部品は、本文が部品の代わりの文字なので編集させない。
    // アプリが自分のメッセージに付けた部品（app_origin_id がある）は、本文と別に持つので編集してよい。
    let integration_components = message.components.is_some()
        && crate::apps::one(
            &mut tx,
            "SELECT json_build_object('app',app_origin_id IS NOT NULL)::text FROM messages WHERE id=$1",
            &[message.id.as_str()],
        )
        .await?["app"]
            != true;
    if message.card.is_some() || integration_components {
        return Err(AppError::Forbidden(
            "Integration cards cannot be edited through the user API".into(),
        ));
    }

    // 参加していないチャンネルの編集は、authorize がロックしたチャンネルの行でアーカイブを判定した（最初の読み取りの
    // 後にアーカイブが解除されていれば、解除後の状態で認可している）。
    if payload.app_unjoined.is_none() && channel.archive_at.is_some() {
        return Err(AppError::BadRequest(
            "Cannot edit message in an archived channel".into(),
        ));
    }

    // ロックの順：チャンネルの行（FOR SHARE。membership_epoch の増加と直列にする）、メッセージの行（FOR UPDATE）。
    let mut touched_sender = None;
    let current = e2ee_channels::lock_channel_epoch(&mut tx, &message.channel_id).await?;
    if current.encrypted {
        // ロックより前の所属の確認のあとに退出、キックが確定していたら、ここで拒否する。
        e2ee_channels::require_member(
            &mut tx,
            &message.channel_id,
            &auth_user.id,
            &format!("Message not found: {id}"),
        )
        .await?;
    }
    let row = crate::apps::query(
        &mut tx,
        "SELECT json_build_object('revision', revision, 'deleted', deleted_at IS NOT NULL,
           'legacy', epoch IS NULL AND ciphertext IS NULL)::text
         FROM messages WHERE id = $1 FOR UPDATE",
        &[id.as_str()],
    )
    .await?
    .into_iter()
    .next()
    .filter(|row| row["deleted"] != true)
    .ok_or_else(|| AppError::NotFound(format!("Message not found: {id}")))?;
    let current_revision = row["revision"].as_i64().unwrap_or(0);
    // 暗号化に切り替える前の平文のメッセージは、切り替えたあとは編集できない（#367）。平文で上書きすると暗号化
    // チャンネルに新しい平文が入り、暗号文に置き換えても、元の平文は Home や通知などに残るため。削除はできる。
    if current.encrypted && row["legacy"] == true {
        return Err(e2ee_channels::legacy_immutable());
    }
    let now = crate::models::now_utc_millis();

    if current.encrypted {
        if !payload.content.is_empty() {
            return Err(e2ee_channels::plaintext_forbidden());
        }
        let Some(ciphertext) = payload.ciphertext.as_ref().filter(|v| !v.is_null()) else {
            return Err(e2ee_channels::ciphertext_required());
        };
        let (Some(epoch), Some(revision)) = (payload.epoch, payload.revision) else {
            return Err(AppError::BadRequest(
                "epoch and revision are required in an encrypted channel".into(),
            ));
        };
        let sender = e2ee_channels::check_ciphertext_shape(ciphertext)?;
        e2ee_channels::check_epoch(epoch, current.membership_epoch)?;
        if revision != current_revision + 1 {
            return Err(e2ee_channels::stale_revision(current_revision));
        }
        e2ee_channels::check_sender_device(&mut tx, &auth_user.id, &sender).await?;
        touched_sender = Some(sender);
        toasty::sql::statement(
            "UPDATE messages SET ciphertext = $2::jsonb, epoch = $3::bigint, revision = $4::integer,
               updated_at = $5::timestamp
             WHERE id = $1",
        )
        .bind(id.as_str())
        .bind(ciphertext.to_string())
        .bind(epoch.to_string())
        .bind(revision.to_string())
        .bind(now.to_string())
        .exec(&mut tx)
        .await?;
    } else {
        if payload.ciphertext.is_some() || payload.epoch.is_some() {
            return Err(e2ee_channels::plaintext_forbidden());
        }
        // 省略したとき（更新前のクライアント）は照合せず、1 増やすだけ。
        if let Some(revision) = payload.revision
            && revision != current_revision + 1
        {
            return Err(e2ee_channels::stale_revision(current_revision));
        }
        if payload.content.trim().is_empty() {
            let has_attachments =
                Attachment::filter(Attachment::fields().message_id().eq(id.as_str()))
                    .first()
                    .exec(&mut tx)
                    .await?
                    .is_some();
            let has_extras = if has_attachments {
                true
            } else {
                crate::apps::one(
                    &mut tx,
                    "SELECT json_build_object('has', forwarded_message_ids IS NOT NULL AND jsonb_typeof(forwarded_message_ids) = 'array' AND jsonb_array_length(forwarded_message_ids) > 0)::text FROM messages WHERE id = $1",
                    &[id.as_str()],
                )
                .await?["has"]
                    == true
            };
            validate_message_content_with_options(&payload.content, has_extras)?;
        }
        toasty::sql::statement(
            "UPDATE messages SET content = $2, updated_at = $3::timestamp, revision = revision + 1
             WHERE id = $1",
        )
        .bind(id.as_str())
        .bind(payload.content.as_str())
        .bind(now.to_string())
        .exec(&mut tx)
        .await?;
        // 本文を書き換えたので、Slack の同期が補ったファイル名の行も投稿者の文字として扱い、
        // 添付を取得できたときに本文から外さない
        toasty::sql::statement(
            "UPDATE slack_files SET in_content = false WHERE message_id = $1 AND in_content",
        )
        .bind(id.as_str())
        .exec(&mut tx)
        .await?;
    }

    // 最後のロック（投稿・添付の行）を待った後、コミットの前に、トークンと文脈の期限を確かめ直す。
    if let Some(unjoined) = &payload.app_unjoined {
        crate::apps::grants::recheck(
            &mut tx,
            unjoined,
            &message.channel_id,
            state.config.dev_auth_enabled,
        )
        .await?;
    }
    let updated_message = Message::get_by_id(&mut tx, id.as_str()).await?;
    let response = with_e2ee_fields(&mut tx, MessageResponse::from(updated_message)).await?;
    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;
    // 端末の last_seen_at は、コミットのあとに別の文で更新する（docs/e2ee.md の「端末」）。
    if let Some(sender) = &touched_sender {
        e2ee_channels::touch_sender_device(&mut db, &auth_user.id, sender).await;
    }

    Ok(Json(ApiResponse::new(response, txid)))
}

pub(crate) async fn delete_message(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<MessageResponse>>, AppError> {
    delete_message_audited(state, auth_user, id, None).await
}

/// App API の、Bot が参加していないチャンネルの自分の投稿の削除（`crate::apps::grants`）。
pub(crate) struct UnjoinedDelete<'a> {
    pub app_id: &'a str,
    /// 削除と同じトランザクションで書く監査の action。
    pub action: String,
    /// 要求のトークン。ロックの後に、今も失効していないかを確かめ直す。
    pub credential_id: &'a str,
    pub installation_id: &'a str,
}

/// App の監査を、削除と同じトランザクションで書く削除（[`UnjoinedDelete`]）。
pub(crate) async fn delete_message_audited(
    state: AppState,
    auth_user: AuthUser,
    id: String,
    app_audit: Option<UnjoinedDelete<'_>>,
) -> Result<Json<ApiResponse<MessageResponse>>, AppError> {
    Uuid::parse_str(&id)
        .map_err(|_| AppError::BadRequest(format!("message id is not a valid UUID: {id}")))?;

    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;

    // Bot が参加していないチャンネルの自分の投稿の削除（App API）: 投稿と同じ順で、チャンネルの行を FOR SHARE、
    // 投稿の行を FOR UPDATE でロックしてから、もう一度確かめる。非公開化・暗号化が先にコミットしていれば投稿と
    // 同じ 403、別の削除が先にコミットしていれば（同時の 2 回目）、順に呼んだときと同じ 404 にし、監査を
    // 二重に書かない。チャンネルと投稿の主キーの 1 行ずつ。
    if let Some(unjoined) = &app_audit {
        let hidden = || AppError::NotFound("Message not found".into());
        let found = crate::apps::query(
            &mut tx,
            "SELECT json_build_object('channel',channel_id)::text FROM messages WHERE id=$1",
            &[&id],
        )
        .await?
        .into_iter()
        .next()
        .ok_or_else(hidden)?;
        let channel_id = found["channel"].as_str().unwrap_or_default().to_owned();
        let c = crate::apps::one(&mut tx,"SELECT json_build_object('encrypted',encrypted,'private',is_private OR is_dm,'deleted',deleted_at IS NOT NULL,'archived',archive_at IS NOT NULL)::text FROM channels WHERE id=$1 FOR SHARE",&[&channel_id]).await?;
        let live = crate::apps::query(
            &mut tx,
            "SELECT '{}'::text FROM messages WHERE id=$1 AND user_id=$2 AND channel_id=$3 AND deleted_at IS NULL FOR UPDATE",
            &[&id, &auth_user.id, &channel_id],
        )
        .await?;
        // ロックを待つ間に再承認・失効がコミットしていれば、投稿・チャンネルの誤り（404・403）より先に 401 を返す
        // （編集・部品の差し替えと同じ順。削除は文脈を使わない）。
        crate::apps::grants::after_row_lock(
            &mut tx,
            unjoined.credential_id,
            unjoined.installation_id,
            !live.is_empty() && c["deleted"] != true,
            hidden(),
            None,
        )
        .await?;
        // 暗号化チャンネルは常に非公開なので、非公開より先に見る。
        if c["encrypted"] == true {
            return Err(e2ee_channels::apps_forbidden());
        }
        if c["private"] == true {
            return Err(crate::apps::grants::unsupported_channel());
        }
        // アーカイブ済みは、投稿・編集（未参加の経路）と同じ 400 にする。App API の通常の経路はアーカイブ済みの
        // チャンネルを書き込めない（404）ので、参加したままの Bot もここに来る。下の削除制限はチャンネルの作成者を
        // 例外にするため、ここで止めないと、作成者の Bot が消せてしまい、未参加の削除として記録される。
        if c["archived"] == true {
            return Err(AppError::BadRequest(
                "Cannot delete message in an archived channel".into(),
            ));
        }
    }

    let message = Message::get_by_id(&mut tx, id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Message not found: {id}"))
            } else {
                AppError::from(err)
            }
        })?;

    if message.deleted_at.is_some() {
        return Err(AppError::NotFound(format!("Message not found: {id}")));
    }

    let channel = Channel::get_by_id(&mut tx, message.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Channel not found: {}", message.channel_id))
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(AppError::NotFound(format!(
            "Channel not found: {}",
            message.channel_id
        )));
    }

    let is_admin = if channel.is_dm {
        false
    } else {
        is_workspace_admin(&mut tx, &auth_user.id, state.config.dev_auth_enabled).await?
    };

    if channel.is_private || crate::apps::events::guest(&mut tx, &auth_user.id).await? {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(message.channel_id.as_str())
                .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
        )
        .first()
        .exec(&mut tx)
        .await?;

        // ワークスペース管理者でもなくメンバーでもない場合は存在隠蔽 (404)
        // DM の場合は管理者であってもメンバーでなければ存在隠蔽 (404)
        if membership.is_none() && (!is_admin || channel.is_dm) {
            return Err(AppError::NotFound(format!("Message not found: {id}")));
        }
    }

    if !can_delete_message(
        &message.user_id,
        &channel.created_user_id,
        &auth_user.id,
        is_admin,
        channel.is_dm,
    ) {
        return Err(AppError::Forbidden(
            "You do not have permission to delete this message".into(),
        ));
    }

    // アーカイブ中の削除制限: 管理者およびチャンネル作成者は例外として強制削除を許可 (DM の場合は管理者・作成者特権無効)
    if channel.archive_at.is_some()
        && (channel.is_dm || (!is_admin && auth_user.id != channel.created_user_id))
    {
        return Err(AppError::BadRequest(
            "Cannot delete message in an archived channel".into(),
        ));
    }

    let now = crate::models::now_utc_millis();

    Message::update_by_id(id.as_str())
        .deleted_at(Some(now))
        .updated_at(Some(now))
        .exec(&mut tx)
        .await?;

    if let Some(UnjoinedDelete {
        app_id,
        action,
        credential_id,
        installation_id,
    }) = &app_audit
    {
        crate::apps::audit(&mut tx, app_id, &auth_user.id, action).await?;
        // 最後の文（削除の UPDATE。トリガーがスレッドの親の行をロックするので、同じスレッドの別の返信を待ちうる。
        // 監査の INSERT）の後、コミットの前に、トークンを確かめ直す。失効していれば消さずに 401（投稿・監査は
        // ロールバックする）。
        crate::apps::grants::require_live_token(&mut tx, credential_id, installation_id).await?;
    }
    let deleted_message = Message::get_by_id(&mut tx, id.as_str()).await?;
    // 暗号文は DB のトリガーが消している。
    let response = with_e2ee_fields(&mut tx, MessageResponse::from(deleted_message)).await?;
    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;

    Ok(Json(ApiResponse::new(response, txid)))
}

async fn list_messages(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Query(query): Query<ListMessagesQuery>,
) -> Result<Json<Vec<MessageResponse>>, AppError> {
    let mut db = state.db.clone();

    Uuid::parse_str(&query.channel_id).map_err(|_| {
        AppError::BadRequest(format!(
            "channel_id is not a valid UUID: {}",
            query.channel_id
        ))
    })?;

    let channel = Channel::get_by_id(&mut db, query.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Channel not found: {}", query.channel_id))
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(AppError::NotFound(format!(
            "Channel not found: {}",
            query.channel_id
        )));
    }

    if channel.is_private || crate::apps::events::guest_in_db(&mut db, &auth_user.id).await? {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(query.channel_id.as_str())
                .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
        )
        .first()
        .exec(&mut db)
        .await?;

        if membership.is_none() {
            return Err(AppError::NotFound(format!(
                "Channel not found: {}",
                query.channel_id
            )));
        }
    }

    // 本文（モデル）と revision などの追加の列を別の SELECT で読むので、同じスナップショットにそろえる。
    // そろえないと、間に編集がコミットしたとき、編集前の本文に編集後の revision が付く。
    let mut tx = db.transaction().await?;
    toasty::sql::statement("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .exec(&mut tx)
        .await?;
    let messages = Message::filter(
        Message::fields()
            .channel_id()
            .eq(query.channel_id.as_str())
            .and(Message::fields().deleted_at().is_none()),
    )
    .order_by(Message::fields().created_at().asc())
    .exec(&mut tx)
    .await?;

    let mut res: Vec<MessageResponse> = messages.into_iter().map(MessageResponse::from).collect();
    fill_e2ee_fields(&mut tx, &mut res).await?;
    tx.commit().await?;
    Ok(Json(res))
}

pub(crate) async fn add_reaction(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(id): Path<String>,
    Json(payload): Json<AddReactionRequest>,
) -> Result<Json<ApiResponse<ReactionResponse>>, AppError> {
    add_reaction_with_validated_remote_emoji(State(state), auth_user, Path(id), payload, false)
        .await
}

pub(crate) async fn add_reaction_with_validated_remote_emoji(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(id): Path<String>,
    payload: AddReactionRequest,
    allow_remote: bool,
) -> Result<Json<ApiResponse<ReactionResponse>>, AppError> {
    Uuid::parse_str(&id)
        .map_err(|_| AppError::BadRequest(format!("message id is not a valid UUID: {id}")))?;

    let normalized_emoji = if allow_remote && payload.emoji.starts_with("apub:") {
        payload.emoji.clone()
    } else {
        reaction_emoji(&state, &id, &payload.emoji, true).await?
    };

    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;

    let message = Message::get_by_id(&mut tx, id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Message not found: {id}"))
            } else {
                AppError::from(err)
            }
        })?;

    if message.deleted_at.is_some() {
        return Err(AppError::NotFound(format!("Message not found: {id}")));
    }

    let channel = Channel::get_by_id(&mut tx, message.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Channel not found: {}", message.channel_id))
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(AppError::NotFound(format!(
            "Channel not found: {}",
            message.channel_id
        )));
    }

    if channel.archive_at.is_some() {
        return Err(AppError::BadRequest(
            "Cannot add reaction in an archived channel".into(),
        ));
    }

    if channel.is_private || crate::apps::events::guest(&mut tx, &auth_user.id).await? {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(message.channel_id.as_str())
                .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
        )
        .first()
        .exec(&mut tx)
        .await?;

        if membership.is_none() {
            return Err(AppError::NotFound(format!("Message not found: {id}")));
        }
    }

    let reaction_id = if let Some(req_id) = payload.id {
        Uuid::parse_str(&req_id).map_err(|_| {
            AppError::BadRequest(format!("reaction id is not a valid UUID: {req_id}"))
        })?;
        req_id
    } else {
        Uuid::new_v4().to_string()
    };

    // 重複チェック
    let existing = MessageReaction::filter(
        MessageReaction::fields()
            .message_id()
            .eq(id.as_str())
            .and(
                MessageReaction::fields()
                    .user_id()
                    .eq(auth_user.id.as_str()),
            )
            .and(
                MessageReaction::fields()
                    .emoji()
                    .eq(normalized_emoji.as_str()),
            ),
    )
    .first()
    .exec(&mut tx)
    .await?;

    if let Some(reaction) = existing {
        // no-op: WAL 書き込みがないため txid: None を返却
        return Ok(Json(ApiResponse::new(
            ReactionResponse::from(reaction),
            None,
        )));
    }

    let now = crate::models::now_utc_millis();

    let created_res = toasty::create!(MessageReaction {
        id: reaction_id.as_str(),
        message_id: id.as_str(),
        user_id: auth_user.id.as_str(),
        emoji: normalized_emoji.as_str(),
        created_at: now,
    })
    .exec(&mut tx)
    .await;

    let mut notifications = Vec::new();
    let reaction = match created_res {
        Ok(r) => {
            if let Some(notification) = crate::notifications::create_reaction_notification(
                &mut tx,
                &message,
                auth_user.id.as_str(),
            )
            .await?
            {
                notifications.push(notification);
            }
            r
        }
        Err(err) => {
            // UNIQUE制約違反等でトランザクションがabortされた場合、ロールバックして新しいtxで取得
            let _ = tx.rollback().await;
            let mut retry_tx = db.transaction().await?;
            let check = MessageReaction::filter(
                MessageReaction::fields()
                    .message_id()
                    .eq(id.as_str())
                    .and(
                        MessageReaction::fields()
                            .user_id()
                            .eq(auth_user.id.as_str()),
                    )
                    .and(
                        MessageReaction::fields()
                            .emoji()
                            .eq(normalized_emoji.as_str()),
                    ),
            )
            .first()
            .exec(&mut retry_tx)
            .await?;

            if let Some(r) = check {
                return Ok(Json(ApiResponse::new(ReactionResponse::from(r), None)));
            }

            // 指定された reaction_id が既に存在する場合は PK 衝突として 409 Conflict を返す
            let pk_check =
                MessageReaction::filter(MessageReaction::fields().id().eq(reaction_id.as_str()))
                    .first()
                    .exec(&mut retry_tx)
                    .await?;
            if pk_check.is_some() {
                return Err(AppError::Conflict(format!(
                    "Reaction with ID '{reaction_id}' already exists"
                )));
            }

            tracing::error!(?err, "Failed to create reaction");
            return Err(AppError::Internal(anyhow::anyhow!(
                "Failed to create reaction: {err}"
            )));
        }
    };

    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;

    crate::push::dispatch(state.clone(), notifications);
    Ok(Json(ApiResponse::new(
        ReactionResponse::from(reaction),
        txid,
    )))
}

pub(crate) async fn delete_reaction(
    State(state): State<AppState>,
    auth_user: AuthUser,
    Path(id): Path<String>,
    Query(query): Query<DeleteReactionQuery>,
) -> Result<Json<ApiResponse<ReactionResponse>>, AppError> {
    delete_channel_reaction(state, auth_user, id, query.emoji, false).await
}

pub(crate) async fn delete_channel_reaction(
    state: AppState,
    auth_user: AuthUser,
    id: String,
    emoji: String,
    stored_key: bool,
) -> Result<Json<ApiResponse<ReactionResponse>>, AppError> {
    Uuid::parse_str(&id)
        .map_err(|_| AppError::BadRequest(format!("message id is not a valid UUID: {id}")))?;

    let normalized_emoji = if stored_key {
        emoji.clone()
    } else {
        reaction_emoji(&state, &id, &emoji, false).await?
    };

    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;

    let message = Message::get_by_id(&mut tx, id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Message not found: {id}"))
            } else {
                AppError::from(err)
            }
        })?;

    if message.deleted_at.is_some() {
        return Err(AppError::NotFound(format!("Message not found: {id}")));
    }

    let channel = Channel::get_by_id(&mut tx, message.channel_id.as_str())
        .await
        .map_err(|err| {
            if err.is_record_not_found() {
                AppError::NotFound(format!("Channel not found: {}", message.channel_id))
            } else {
                AppError::from(err)
            }
        })?;

    if channel.deleted_at.is_some() {
        return Err(AppError::NotFound(format!(
            "Channel not found: {}",
            message.channel_id
        )));
    }

    if channel.archive_at.is_some() {
        return Err(AppError::BadRequest(
            "Cannot remove reaction in an archived channel".into(),
        ));
    }

    if channel.is_private || crate::apps::events::guest(&mut tx, &auth_user.id).await? {
        let membership = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(message.channel_id.as_str())
                .and(ChannelUser::fields().user_id().eq(auth_user.id.as_str())),
        )
        .first()
        .exec(&mut tx)
        .await?;

        if membership.is_none() {
            return Err(AppError::NotFound(format!("Message not found: {id}")));
        }
    }

    let reaction = MessageReaction::filter(
        MessageReaction::fields()
            .message_id()
            .eq(id.as_str())
            .and(
                MessageReaction::fields()
                    .user_id()
                    .eq(auth_user.id.as_str()),
            )
            .and(
                MessageReaction::fields()
                    .emoji()
                    .eq(normalized_emoji.as_str())
                    .or(MessageReaction::fields().emoji().eq(emoji.trim())),
            ),
    )
    .first()
    .exec(&mut tx)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("Reaction not found: {emoji}")))?;

    MessageReaction::filter(MessageReaction::fields().id().eq(reaction.id.as_str()))
        .delete()
        .exec(&mut tx)
        .await?;

    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;

    Ok(Json(ApiResponse::new(
        ReactionResponse::from(reaction),
        txid,
    )))
}

async fn reaction_emoji(
    state: &AppState,
    message_id: &str,
    input: &str,
    require_existing: bool,
) -> Result<String, AppError> {
    if !require_existing && crate::activitypub::emoji::channel_reaction_parts(input).is_some() {
        return Ok(input.to_owned());
    }
    if crate::validation::account_shortcode_username(input).is_some() {
        return normalize_and_validate_emoji(input);
    }
    if let Some(name) = input
        .trim()
        .strip_prefix(':')
        .and_then(|s| s.strip_suffix(':'))
    {
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        if let Some(emoji) = crate::apps::resources::resolve_workspace_emoji(&mut tx, name).await? {
            // Keep a message's existing spelling across registry renames so old chips,
            // aliases and the picker all join the same reaction group.
            let canonical = format!(":{}:", emoji["name"].as_str().unwrap());
            let mut spellings = vec![canonical.clone()];
            if let Some(aliases) = emoji["aliases"].as_array() {
                spellings.extend(
                    aliases
                        .iter()
                        .filter_map(|a| a.as_str())
                        .map(|a| format!(":{a}:")),
                );
            }
            let rows = crate::apps::query(&mut tx, "SELECT to_json(emoji)::text FROM message_reactions WHERE message_id=$1 AND emoji IN (SELECT jsonb_array_elements_text($2::jsonb)) ORDER BY created_at,id LIMIT 1", &[message_id, &serde_json::json!(spellings).to_string()]).await?;
            if let Some(name) = rows.first().and_then(|row| row.as_str()) {
                return Ok(name.to_owned());
            }
            return Ok(if require_existing {
                canonical
            } else {
                input.trim().to_owned()
            });
        }
        if !require_existing {
            return normalize_and_validate_emoji(input);
        }
    }
    let normalized = normalize_and_validate_emoji(input)?;
    if normalized.starts_with(':') {
        return Err(AppError::BadRequest("Unknown custom emoji".into()));
    }
    Ok(normalized)
}
