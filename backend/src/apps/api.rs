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

/// This route belongs solely to the dedicated listener reachable from the Zoo MCP workload.
pub fn mcp_write_router(state: AppState) -> Router {
    Router::new()
        .route("/api/apps/v1/messages", post(create_mcp_message))
        .layer(axum::middleware::map_response(super::no_store))
        .with_state(state)
}

async fn create_mcp_message(
    State(state): State<AppState>,
    p: Principal,
    Json(mut body): Json<m::CreateMessageRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<m::MessageResponse>>, AppError> {
    if p.delegated {
        return Err(AppError::Forbidden("A Bot App token is required".into()));
    }
    if body.ciphertext.is_some() || body.epoch.is_some() {
        return Err(AppError::BadRequest(
            "MCP supports plain messages only".into(),
        ));
    }
    body.mcp_app_name = Some(p.app_name.clone());
    create_message(State(state), p, Json(body)).await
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
    p.channel(&mut tx, channel, write).await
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
    p.e2ee_channel(&mut tx, channel, write).await
}
/// メッセージのチャンネルを確かめる。メンバーが許可した Bot の端末には暗号化チャンネルも通す
/// （作成、編集、削除、リアクションは、暗号化チャンネルでもサーバーが平文を受け取らない。#366）。
async fn message_check(
    state: &AppState,
    p: &Principal,
    id: &str,
    scope: &str,
) -> Result<(), AppError> {
    p.require(scope)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let message = crate::models::Message::get_by_id(&mut tx, id).await?;
    p.e2ee_channel(&mut tx, &message.channel_id, true).await
}
async fn create_message(
    State(state): State<AppState>,
    p: Principal,
    Json(body): Json<m::CreateMessageRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<m::MessageResponse>>, AppError> {
    check_e2ee(&state, &p, &body.channel_id, "messages:write", true).await?;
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
        if let Some(msg_res) = m::check_idempotent_existing_message(
            &mut db,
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
        )
        .await?
        {
            return Ok(Json(crate::routes::response::ApiResponse::new(
                msg_res, None,
            )));
        }
    }
    let (_, res) =
        m::create_message_impl(state, p.actor(), body, true, None, None, None, None).await?;
    Ok(res)
}
async fn update_message(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(b): Json<m::UpdateMessageRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<m::MessageResponse>>, AppError> {
    message_check(&s, &p, &id, "messages:write").await?;
    m::update_message(State(s), p.actor(), Path(id), Json(b)).await
}
async fn delete_message(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<m::MessageResponse>>, AppError> {
    message_check(&s, &p, &id, "messages:write").await?;
    m::delete_message(State(s), p.actor(), Path(id)).await
}
async fn add_reaction(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(b): Json<m::AddReactionRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<m::ReactionResponse>>, AppError> {
    message_check(&s, &p, &id, "reactions:write").await?;
    m::add_reaction(State(s), p.actor(), Path(id), Json(b)).await
}
async fn delete_reaction(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Query(b): Query<m::DeleteReactionQuery>,
) -> Result<Json<crate::routes::response::ApiResponse<m::ReactionResponse>>, AppError> {
    message_check(&s, &p, &id, "reactions:write").await?;
    m::delete_reaction(State(s), p.actor(), Path(id), Query(b)).await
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
    c::create_channel(State(s), p.actor(), Json(b)).await
}
async fn update_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(b): Json<c::UpdateChannelRequest>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    check(&s, &p, &id, "channels:manage", true).await?;
    c::update_channel(State(s), p.actor(), Path(id), Json(b)).await
}
async fn delete_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    check(&s, &p, &id, "channels:manage", true).await?;
    c::delete_channel(State(s), p.actor(), Path(id)).await
}
async fn join_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelUserResponse>>, AppError> {
    p.require("channels:manage")?;
    c::join_channel(State(s), p.actor(), Path(id)).await
}
async fn leave_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::LeaveChannelResponse>>, AppError> {
    check_e2ee(&s, &p, &id, "channels:manage", false).await?;
    c::leave_channel(State(s), p.actor(), Path(id)).await
}
async fn archive_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    check(&s, &p, &id, "channels:manage", true).await?;
    c::archive_channel(State(s), p.actor(), Path(id)).await
}
async fn unarchive_channel(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
) -> Result<Json<crate::routes::response::ApiResponse<c::ChannelResponse>>, AppError> {
    check(&s, &p, &id, "channels:manage", false).await?;
    c::unarchive_channel(State(s), p.actor(), Path(id)).await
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
    dms::create_or_get_dm(State(s), p.actor(), Json(b)).await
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
                        shapes::messages_shape(State(s), p.actor(), Query(params)).await
                    } else {
                        shapes::message_reactions_shape(State(s), p.actor(), Query(params)).await
                    }
                }
                "channels" => {
                    p.require("channels:read")?;
                    shapes::app_channels_shape(s, &p, params).await
                }
                "users" => {
                    p.require("users:read")?;
                    shapes::users_shape(State(s), p.actor(), Query(params)).await
                }
                "channel_users" => {
                    let channel = params
                        .get("channel_id")
                        .ok_or_else(|| AppError::BadRequest("channel_id is required".into()))?;
                    check(&s, &p, channel, "channels:read", false).await?;
                    shapes::channel_users_shape(State(s), p.actor(), Query(params)).await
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
    // 資格情報とチャンネルの権限の再確認は、1 本ごとに毎秒ではなく 30 秒おきにする（接続プールを使い切らないため）。
    let interval = tokio::time::interval(std::time::Duration::from_secs(30));
    let stream = futures_util::stream::unfold(
        (
            body.into_data_stream(),
            interval,
            guard_state,
            guard_principal,
            guard_channel,
        ),
        |(mut source, mut ticks, state, p, channel)| async move {
            loop {
                tokio::select! {
                 _=ticks.tick()=>{
                  if !super::delivery::active(&state,&p.credential_id).await.unwrap_or(false){return None;}
                  if let Some(id)=&channel {let mut db=state.db.clone();let Ok(mut tx)=db.transaction().await else{return None;};if p.channel(&mut tx,id,false).await.is_err(){return None;}}
                 },
                 data=source.next()=>return data.map(|d|(d,(source,ticks,state,p,channel)))
                }
            }
        },
    );
    Ok(axum::response::Response::from_parts(
        parts,
        axum::body::Body::from_stream(stream),
    ))
}
