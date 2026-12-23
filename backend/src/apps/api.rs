use super::*;
use crate::routes::{channels as c, dms, messages as m};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    routing::{get, patch, post},
};
use futures_util::StreamExt;
use std::collections::HashMap;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/apps/v1/auth", get(auth))
        .route("/api/apps/v1/messages", post(create_message))
        .route(
            "/api/apps/v1/messages/{id}",
            patch(update_message).delete(delete_message),
        )
        .route(
            "/api/apps/v1/messages/{id}/reactions",
            post(add_reaction).delete(delete_reaction),
        )
        .route("/api/apps/v1/channels", post(create_channel))
        .route(
            "/api/apps/v1/channels/{id}",
            patch(update_channel).delete(delete_channel),
        )
        .route("/api/apps/v1/channels/{id}/join", post(join_channel))
        .route("/api/apps/v1/channels/{id}/leave", post(leave_channel))
        .route("/api/apps/v1/channels/{id}/archive", post(archive_channel))
        .route(
            "/api/apps/v1/channels/{id}/unarchive",
            post(unarchive_channel),
        )
        .route("/api/apps/v1/dms", post(dm))
        .route("/api/apps/v1/shapes/{shape}", get(shape))
        .layer(axum::middleware::map_response(super::no_store))
}

/// Only the MCP workloads can reach this listener. Browser consent uses AuthUser on the Zoo API.
pub fn mcp_router(state: AppState) -> Router {
    Router::new()
        .merge(
            super::mcp_oauth::public_routes().with_state(axum::extract::FromRef::from_ref(&state)),
        )
        .route("/api/apps/v1/auth", get(mcp_auth))
        .route("/api/apps/v1/shapes/{shape}", get(mcp_shape))
        .route("/api/apps/v1/messages", post(create_mcp_message))
        .layer(axum::middleware::map_response(super::record_error))
        .layer(axum::middleware::from_fn(super::app_api_rejections))
        .layer(axum::middleware::map_response(super::no_store))
        .with_state(state)
}

use super::mcp_oauth::McpUser;

async fn mcp_auth(user: McpUser) -> Json<Value> {
    Json(user.credentials())
}

async fn mcp_shape(
    State(state): State<AppState>,
    user: McpUser,
    Path(name): Path<String>,
    Query(mut params): Query<HashMap<String, String>>,
) -> Result<axum::response::Response, AppError> {
    use crate::routes::shapes;
    params
        .retain(|name, _| !matches!(name.as_str(), "live" | "live_sse" | "experimental_live_sse"));
    let limit_key = format!("mcp:{}", user.actor().id());
    crate::routes::shape_limit::SHAPE_LIMIT_KEY
        .scope(limit_key, async {
            match name.as_str() {
                "channels" => {
                    user.require("channels:read")?;
                    shapes::member_channels_shape(state, user.actor().id(), params).await
                }
                "messages" => {
                    user.require("messages:read")?;
                    let id = params
                        .get("channel_id")
                        .ok_or_else(|| AppError::BadRequest("channel_id is required".into()))?
                        .clone();
                    uuid::Uuid::parse_str(&id)
                        .map_err(|_| AppError::BadRequest("Invalid channel ID".into()))?;
                    let actor_id = user.actor().id().to_owned();
                    require_mcp_message_channel(&state, &id, &actor_id).await?;
                    params.insert("_app_metadata_allowed".into(), "false".into());
                    let response = shapes::messages_shape(
                        State(state.clone()),
                        user.into_actor().into(),
                        Query(params),
                    )
                    .await?;
                    let (parts, body) = response.into_parts();
                    use futures_util::StreamExt;
                    let mut body = body.into_data_stream();
                    let mut bytes = Vec::new();
                    while let Some(chunk) = body.next().await {
                        let chunk = chunk.map_err(|_| {
                            AppError::BadGateway("Invalid MCP history response".into())
                        })?;
                        if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                            return Err(AppError::Coded {
                                status: axum::http::StatusCode::PAYLOAD_TOO_LARGE,
                                code: "mcp_history_page_too_large",
                                message: "MCP history response exceeds 2 MiB".into(),
                                extra: serde_json::Map::new(),
                            });
                        }
                        bytes.extend_from_slice(&chunk);
                    }
                    require_mcp_message_channel(&state, &id, &actor_id).await?;
                    Ok(axum::response::Response::from_parts(
                        parts,
                        axum::body::Body::from(bytes),
                    ))
                }
                _ => Err(AppError::NotFound("Unknown MCP shape".into())),
            }
        })
        .await
}

async fn require_mcp_message_channel(
    state: &AppState,
    channel: &str,
    actor: &str,
) -> Result<(), AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let row = one(
        &mut tx,
        "SELECT json_build_object('encrypted',c.encrypted)::text
         FROM channels c JOIN channel_user m ON m.channel_id=c.id
         WHERE c.id=$1 AND m.user_id=$2 AND c.deleted_at IS NULL",
        &[channel, actor],
    )
    .await?;
    if row["encrypted"] == true {
        return Err(crate::routes::e2ee_channels::apps_forbidden());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct McpPost {
    id: String,
    channel_id: String,
    content: String,
    parent_id: Option<String>,
}

async fn create_mcp_message(
    State(state): State<AppState>,
    user: McpUser,
    Json(body): Json<McpPost>,
) -> Result<Json<crate::routes::response::ApiResponse<m::MessageResponse>>, AppError> {
    user.require("messages:write")?;
    let payload = m::CreateMessageRequest {
        app_unjoined: None,
        mcp_app_name: Some(user.client_label().to_owned()),
        id: Some(body.id),
        channel_id: body.channel_id,
        parent_id: body.parent_id,
        content: body.content,
        attachment_ids: None,
        sensitive: false,
        sensitive_attachment_ids: vec![],
        kind: "message".into(),
        broadcast: false,
        metadata: None,
        ciphertext: None,
        epoch: None,
        revision: None,
        mentions: None,
        forwarded_message_ids: None,
    };
    let (_, response) = m::create_message_impl(
        state,
        user.into_actor().into(),
        payload,
        true,
        None,
        None,
        None,
        None,
    )
    .await?;
    Ok(response)
}
async fn auth(p: Principal) -> Json<Value> {
    Json(
        json!({"app_id":p.app_id,"installation_id":p.installation_id,"user_id":p.user_id,"bot_user_id":p.bot_user_id,"scopes":p.scopes,"delegated":p.delegated}),
    )
}
async fn check(
    state: &AppState,
    p: &Principal,
    channel: &str,
    scope: &str,
    write: bool,
) -> Result<(), AppError> {
    p.require(scope)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    Ok(p.channel(&mut tx, channel, write).await?)
}
/// [`check`] と同じだが、メンバーが許可した Bot の端末には暗号化チャンネルも通す（#366。
/// 暗号文だけを扱う経路だけが使う。[`Principal::e2ee_channel`]）。
async fn check_e2ee(
    state: &AppState,
    p: &Principal,
    channel: &str,
    scope: &str,
    write: bool,
) -> Result<(), AppError> {
    p.require(scope)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    Ok(p.e2ee_channel(&mut tx, channel, write).await?)
}
/// メッセージのチャンネルを確かめる。メンバーが許可した Bot の端末には暗号化チャンネルも通す
/// （作成、編集、削除、リアクションは、暗号化チャンネルでもサーバーが平文を受け取らない。#366）。
/// 無いメッセージと、Bot が見られないチャンネルのメッセージは、同じ 404（同じ文言）にする。
async fn message_check(
    state: &AppState,
    p: &Principal,
    id: &str,
    scope: &str,
) -> Result<(), AppError> {
    p.require(scope)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let message = super::message_or_not_found(&mut tx, id).await?;
    match p
        .e2ee_channel(&mut tx, &message.channel_id, true)
        .await
        .map_err(AppError::from)
    {
        Err(AppError::NotFound(_)) => Err(super::message_not_found()),
        other => other,
    }
}
/// `POST /api/apps/v1/messages` の本文。利用者の投稿の本文に、App だけが使う項目を足したもの。
#[derive(Deserialize)]
struct AppMessageRequest {
    #[serde(flatten)]
    message: m::CreateMessageRequest,
    /// Bot が参加していないチャンネルへ投稿するときの文脈（`messages:write.unjoined`。[`super::grants`]）。
    /// Bot が参加しているチャンネルでは使わない（使用回数も数えない）。
    #[serde(default)]
    /// 形の誤り（`{"event_id":123}` など）は、編集・部品の差し替えと同じ 400 にするため、`Value` で受けて
    /// [`parse_context`] で読む（型で受けると、ハンドラーに届く前に 422 になる）。
    context: Option<Value>,
    /// 通知とプッシュを作らずに投稿する（未読は増える）。Bot と利用者 1 人の DM だけ。
    #[serde(default)]
    silent: bool,
}
#[derive(Deserialize)]
struct AppUpdateRequest {
    #[serde(flatten)]
    message: m::UpdateMessageRequest,
    /// 形は投稿者と削除の状態を確かめた後に読む（他人の投稿・無い投稿は、形に関わらず同じ 404）。
    #[serde(default)]
    context: Option<Value>,
}
/// `context` の形を読む（誤りは 400。部品の差し替えと同じ文言）。
fn parse_context(v: Value) -> Result<super::grants::PostContext, AppError> {
    serde_json::from_value(v).map_err(|_| AppError::BadRequest("Invalid context".into()))
}

/// Bot がチャンネルに参加していれば `None`。参加しておらず文脈があれば、参加していないチャンネルへの
/// 書き込みとして返す（認可は書き込みのトランザクションで行う）。どちらでもなければ、これまでどおりの誤り。
async fn member_or_unjoined(
    state: &AppState,
    p: &Principal,
    channel: &str,
    context: Option<Value>,
) -> Result<Option<super::grants::Unjoined>, AppError> {
    match check_e2ee(state, p, channel, "messages:write", true).await {
        Ok(()) => {
            // 参加しているチャンネルでは使わないが、形の誤りは編集と同じく 400 にする。
            if let Some(v) = context {
                parse_context(v)?;
            }
            Ok(None)
        }
        Err(AppError::NotFound(_)) if context.is_some() => {
            super::grants::unjoined(p, parse_context(context.unwrap())?).map(Some)
        }
        Err(err) => Err(err),
    }
}

async fn create_message(
    State(state): State<AppState>,
    p: Principal,
    Json(body): Json<AppMessageRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<m::MessageResponse>>, AppError> {
    let AppMessageRequest {
        message: mut body,
        context,
        silent,
    } = body;
    body.app_unjoined = member_or_unjoined(&state, &p, &body.channel_id, context).await?;
    if silent {
        super::grants::require_silent_target(&state, &p, &body.channel_id).await?;
    }
    if body.metadata.is_some() {
        p.require("metadata:write")?;
    }
    if body.forwarded_message_ids.is_some() {
        return Err(AppError::BadRequest(
            "forwarded_message_ids is not supported by the App API".into(),
        ));
    }
    // A supplied UUID is the idempotency key; never return another author's write.
    if let Some(id) = &body.id {
        let mut db = state.db.clone();
        let att_ids = body.attachment_ids.clone().unwrap_or_default();
        // 参加していないチャンネルへの再送は、文脈の検証から照合までを 1 つのトランザクションで行う（stored_retry）。
        let existing = m::stored_retry(
            &mut db,
            body.app_unjoined.as_ref(),
            state.config.dev_auth_enabled,
            id,
            &p.user_id,
            &body.channel_id,
            &body.content,
            body.parent_id.as_deref(),
            &body.kind,
            body.broadcast,
            body.metadata.as_ref(),
            &att_ids,
            &[],
            false,
        )
        .await?;
        if let Some(msg_res) = existing {
            return Ok(Json(crate::routes::response::ApiResponse::new(
                msg_res, None,
            )));
        }
    }
    let (_, res) = m::create_message_impl(
        state,
        p.actor().into(),
        body,
        !silent,
        None,
        None,
        None,
        None,
    )
    .await?;
    Ok(res)
}
async fn update_message(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(b): Json<AppUpdateRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<m::MessageResponse>>, AppError> {
    let AppUpdateRequest {
        message: mut b,
        context,
    } = b;
    // 参加していないチャンネルの自分の投稿の編集は、投稿と同じ文脈を要求する（認可は update_message の中）。
    match message_check(&s, &p, &id, "messages:write").await {
        Ok(()) => {
            if let Some(v) = context {
                parse_context(v)?;
            }
        }
        Err(AppError::NotFound(_)) if context.is_some() => {
            // 他人の投稿・削除済み・無い投稿は、文脈や scope を確かめる前に同じ 404 にする（400・403 との
            // 違いから、Bot が見られないチャンネルの投稿の有無を探らせない）。
            own_live_message(&s, &p, &id).await?;
            b.app_unjoined = Some(super::grants::unjoined(
                &p,
                parse_context(context.unwrap())?,
            )?);
        }
        Err(err) => return Err(err),
    }
    m::update_message(State(s), p.actor().into(), Path(id), Json(b)).await
}
async fn delete_message(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<m::MessageResponse>>, AppError> {
    let unjoined_channel = match message_check(&s, &p, &id, "messages:write").await {
        Ok(()) => None,
        // 参加していないチャンネルに残る自分の投稿は、文脈なしで消せる（messages:write.unjoined の App だけ）。
        Err(AppError::NotFound(_)) if p.scopes.iter().any(|s| s == UNJOINED_SCOPE) => {
            Some(unjoined_own_message(&s, &p, &id).await?)
        }
        Err(err) => return Err(err),
    };
    // 監査は削除と同じトランザクションで書く（削除だけが残る、監査だけが残る、を起こさない）。
    let app_audit = unjoined_channel.map(|channel| m::UnjoinedDelete {
        app_id: p.app_id.as_str(),
        action: format!("unjoined.deleted message:{id} channel:{channel}"),
        credential_id: p.credential_id.as_str(),
        installation_id: p.installation_id.as_str(),
    });
    m::delete_message_audited(s.clone(), p.actor().into(), id.clone(), app_audit).await
}
/// このトークンの利用者自身の、削除されていない投稿か。違えば（無い投稿を含めて）[`super::message_not_found`]。
/// メッセージの主キーで 1 行を引く。
async fn own_live_message(state: &AppState, p: &Principal, id: &str) -> Result<(), AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let row = query(
        &mut tx,
        "SELECT '{}'::text FROM messages WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL",
        &[id, &p.user_id],
    )
    .await?;
    tx.commit().await?;
    if row.is_empty() {
        return Err(super::message_not_found());
    }
    Ok(())
}
/// 参加していないチャンネルにある、この Bot 自身の投稿か（委任でない Bot のトークン）。他人の投稿・無い投稿は
/// 同じ 404。チャンネルの ID を返す（監査用）。メッセージの主キーで 1 行を引く。
///
/// チャンネルの状態（削除済み 404、暗号化・非公開 403、アーカイブ 400）は、ここでは見ない。削除の処理
/// （[`m::delete_message_audited`]）がチャンネルの行をロックした後に、投稿・編集と同じ順でまとめて判定する
/// （ここで非公開を先に返すと、削除済みのチャンネルの 404 に届かない）。
async fn unjoined_own_message(
    state: &AppState,
    p: &Principal,
    id: &str,
) -> Result<String, AppError> {
    if p.delegated || p.user_id != p.bot_user_id {
        return Err(AppError::NotFound("Message not found".into()));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let row = query(&mut tx,"SELECT json_build_object('channel',channel_id)::text FROM messages WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL",&[id,&p.bot_user_id]).await?;
    let row = row
        .into_iter()
        .next()
        .ok_or_else(super::message_not_found)?;
    tx.commit().await?;
    Ok(row["channel"].as_str().unwrap_or_default().to_owned())
}
async fn add_reaction(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(b): Json<m::AddReactionRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<m::ReactionResponse>>, AppError> {
    message_check(&s, &p, &id, "reactions:write").await?;
    m::add_reaction(State(s), p.actor().into(), Path(id), Json(b)).await
}
async fn delete_reaction(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Query(b): Query<m::DeleteReactionQuery>,
) -> Result<Json<crate::routes::response::ApiResponse<m::ReactionResponse>>, AppError> {
    message_check(&s, &p, &id, "reactions:write").await?;
    m::delete_reaction(State(s), p.actor().into(), Path(id), Query(b)).await
}
async fn create_channel(
    State(s): State<AppState>,
    p: Principal,
    Json(b): Json<c::CreateChannelRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    p.require("channels:manage")?;
    if b.encrypted {
        // 委任トークンを含め、App からは暗号化チャンネルを作れない（設定より先に判定する）。
        return Err(crate::routes::e2ee_channels::apps_forbidden());
    }
    c::create_channel(State(s), p.actor().into(), Json(b)).await
}
async fn update_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(b): Json<c::UpdateChannelRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    check(&s, &p, &id, "channels:manage", true).await?;
    c::update_channel(State(s), p.actor().into(), Path(id), Json(b)).await
}
async fn delete_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    check(&s, &p, &id, "channels:manage", true).await?;
    c::delete_channel(State(s), p.actor().into(), Path(id)).await
}
async fn join_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelUserResponse>>, AppError> {
    p.require("channels:manage")?;
    c::join_channel(State(s), p.actor().into(), Path(id)).await
}
async fn leave_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::LeaveChannelResponse>>, AppError> {
    check_e2ee(&s, &p, &id, "channels:manage", false).await?;
    c::leave_channel(State(s), p.actor().into(), Path(id)).await
}
async fn archive_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    check(&s, &p, &id, "channels:manage", true).await?;
    c::archive_channel(State(s), p.actor().into(), Path(id)).await
}
async fn unarchive_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    check(&s, &p, &id, "channels:manage", false).await?;
    c::unarchive_channel(State(s), p.actor().into(), Path(id)).await
}
async fn dm(
    State(s): State<AppState>,
    p: Principal,
    Json(b): Json<dms::CreateDmRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    p.require("dm:write")?;
    if b.encrypted {
        // dms::create_or_get_dm は人間の POST /api/dms と共用で Principal を受け取らないので、ここで拒否する。
        return Err(crate::routes::e2ee_channels::apps_forbidden());
    }
    if !p.manifest.dm_enabled {
        return Err(AppError::Forbidden("App DMs are disabled".into()));
    }
    dms::create_or_get_dm_for_app(State(s), p.actor().into(), Json(b)).await
}
async fn shape(
    State(s): State<AppState>,
    p: Principal,
    Path(name): Path<String>,
    Query(mut params): Query<HashMap<String, String>>,
) -> Result<axum::response::Response, AppError> {
    use crate::routes::shapes;
    let guard_state = s.clone();
    let guard_principal = p.clone();
    let guard_channel = params.get("channel_id").cloned();
    // App のストリームは、委任元の利用者本人の枠から引かず、資格情報ごとに数える。
    let limit_key = format!("app:{}", p.credential_id);
    let response = crate::routes::shape_limit::SHAPE_LIMIT_KEY
        .scope(limit_key, async {
            match name.as_str() {
                "messages" | "message_reactions" => {
                    let channel = params
                        .get("channel_id")
                        .ok_or_else(|| AppError::BadRequest("channel_id is required".into()))?;
                    check(&s, &p, channel, "messages:read", false).await?;
                    if name == "messages" {
                        params.insert(
                            "_app_metadata_allowed".into(),
                            p.scopes.iter().any(|s| s == "metadata:read").to_string(),
                        );
                        shapes::messages_shape(State(s), p.actor().into(), Query(params)).await
                    } else {
                        shapes::message_reactions_shape(State(s), p.actor().into(), Query(params))
                            .await
                    }
                }
                "channels" => {
                    p.require("channels:read")?;
                    shapes::member_channels_shape(s, &p.user_id, params).await
                }
                "users" => {
                    p.require("users:read")?;
                    shapes::users_shape(State(s), p.actor().into(), Query(params)).await
                }
                "channel_users" => {
                    let channel = params
                        .get("channel_id")
                        .ok_or_else(|| AppError::BadRequest("channel_id is required".into()))?;
                    check(&s, &p, channel, "channels:read", false).await?;
                    shapes::channel_users_shape(State(s), p.actor().into(), Query(params)).await
                }
                _ => Err(AppError::NotFound("Unknown app shape".into())),
            }
        })
        .await?;
    let (mut parts, body) = response.into_parts();
    parts.headers.insert(
        "cache-control",
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    // Check after waiting for data, including the initial snapshot. During
    // silence retain the existing 30 s cleanup budget without holding a DB connection.
    let stream = futures_util::stream::unfold(
        (
            body.into_data_stream(),
            guard_state,
            guard_principal,
            guard_channel,
        ),
        |(mut source, state, p, channel)| async move {
            loop {
                let next =
                    tokio::time::timeout(std::time::Duration::from_secs(30), source.next()).await;
                if matches!(next, Ok(None)) {
                    return None;
                }
                let mut db = state.db.clone();
                let mut tx = db.transaction().await.ok()?;
                if !p.session_active(&mut tx).await.ok()? {
                    return None;
                }
                if let Some(id) = &channel {
                    p.channel(&mut tx, id, false).await.ok()?;
                }
                if let Ok(Some(chunk)) = next {
                    return Some((chunk, (source, state, p, channel)));
                }
            }
        },
    );
    Ok(axum::response::Response::from_parts(
        parts,
        axum::body::Body::from_stream(stream),
    ))
}
