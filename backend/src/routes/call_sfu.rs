//! 通話の SFU の API（docs/calls-sfu.md）。
//!
//! - `POST /api/channels/{id}/call/sfu/join`：SFU に割り当てる（LiveKit のトークン、または Cloudflare のセッション）。
//! - `POST /api/channels/{id}/call/sfu/cf/{publish,pull,answer}`：Cloudflare Realtime の代理。
//!   pull する相手は backend が一覧から決め、クライアントに Cloudflare のセッション ID や track 名を指定させない。
//! - `/internal/sfu-bridge/...`：sfu-bridge 用（`SFU_BRIDGE_TOKEN`）。
//!
//! SFU が無効（`CALL_SFUS_JSON` が未設定）なら、どれも 404。

use crate::{
    auth::AuthUser,
    error::AppError,
    routes::calls::{authorize_call_access, authorize_call_access_on},
    state::AppState,
};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State},
    http::{Extensions, HeaderMap, header},
    routing::{get, post},
};
use citadel_calls::call_sfu::{CallSfu, cloudflare::TracksResponse};
use citadel_calls::sfu_sessions::{
    self, AnswerBody, BridgeAnswerBody, BridgeCloseBody, BridgePublishBody, BridgePullBody,
    BridgeSessionBody, JoinBody, JoinResponse, JoinTimingKey, PauseGate, PublishBody, PullBody,
    RoomsQuery, acquire, begin,
};
use serde_json::Value;
use std::{net::SocketAddr, time::Duration};

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/channels/{id}/call/sfu/join",
            post(join).layer(axum::middleware::map_response(
                crate::routes::response::sensitive,
            )),
        )
        .route("/api/channels/{id}/call/sfu/cf/publish", post(cf_publish))
        .route("/api/channels/{id}/call/sfu/cf/pull", post(cf_pull))
        .route("/api/channels/{id}/call/sfu/cf/answer", post(cf_answer))
        .route("/internal/sfu-bridge/register", post(bridge_register))
        .route(
            "/internal/sfu-bridge/rooms",
            get(bridge_rooms).layer(axum::middleware::map_response(
                crate::routes::response::sensitive,
            )),
        )
        .route("/internal/sfu-bridge/cf/session", post(bridge_cf_session))
        .route("/internal/sfu-bridge/cf/publish", post(bridge_cf_publish))
        .route("/internal/sfu-bridge/cf/pull", post(bridge_cf_pull))
        .route("/internal/sfu-bridge/cf/answer", post(bridge_cf_answer))
        .route("/internal/sfu-bridge/cf/close", post(bridge_cf_close))
        // SDP が入るだけの小さな本文。
        .layer(DefaultBodyLimit::max(64 * 1024))
}

fn sfu(state: &AppState) -> Result<&CallSfu, AppError> {
    state
        .call_sfu
        .as_ref()
        .ok_or_else(|| AppError::NotFound("Call SFU is not enabled".into()))
}

fn client_ip(extensions: &Extensions, headers: &HeaderMap) -> Option<std::net::IpAddr> {
    let peer = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip());
    let tunnel = matches!(
        std::env::var("ACTIVITYPUB_CLOUDFLARE_TUNNEL").as_deref(),
        Ok("true" | "1")
    );
    crate::outbound_http::client_ip::resolve(peer, headers, tunnel)
        .ok()
        .flatten()
}

fn bridge_auth<'a>(state: &'a AppState, headers: &HeaderMap) -> Result<&'a CallSfu, AppError> {
    let sfu = sfu(state)?;
    let Some(expected) = sfu.config.bridge_token.as_deref() else {
        return Err(AppError::NotFound("sfu-bridge is not enabled".into()));
    };
    let given = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    let same = given.len() == expected.len()
        && given
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0;
    if same {
        Ok(sfu)
    } else {
        Err(AppError::Unauthorized("Invalid sfu-bridge token".into()))
    }
}

/// テスト用の一時停止。開発用の認証が有効なときだけ、ヘッダーで指定できる（`routes::messages` の
/// test gate と同じヘッダー）。`X-Test-Gate-Reached` の gate に到着を知らせ、`X-Test-Gate-Wait` の gate が
/// 開くまで（最長 `X-Test-Gate-Wait-Ms`、既定 1000 ミリ秒）待つ。競合の順序を固定するテストに使う。
fn pause_gate(state: &AppState, headers: &HeaderMap) -> Option<PauseGate> {
    if !state.config.dev_auth_enabled {
        return None;
    }
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    header("X-Test-Gate-Wait").map(|wait| PauseGate {
        wait: crate::routes::messages::test_gate(wait),
        reached: header("X-Test-Gate-Reached").map(crate::routes::messages::test_gate),
        timeout: Duration::from_millis(
            header("X-Test-Gate-Wait-Ms")
                .and_then(|ms| ms.parse::<u64>().ok())
                .map_or(1000, |ms| ms.min(30_000)),
        ),
    })
}
async fn join(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    headers: HeaderMap,
    extensions: Extensions,
    Json(body): Json<JoinBody>,
) -> Result<Json<JoinResponse>, AppError> {
    let sfu = sfu(&state)?;
    let mut db = state.db.clone();
    // 計測（`X-Test-Join-Timings`。開発用の認証のときだけ）。`None` なら、どの段階も記録せず、処理も変わらない。
    let timings = join_timings(&state, &headers);
    let t = timings.as_ref();
    if t.is_some() {
        // 計測：権限の確認を、取り出した 1 本の接続で行い、接続の取得と SQL を分けて測る。
        let mut conn = acquire(&db, t, "auth").await?;
        timed_sql(
            t,
            "auth",
            authorize_call_access_on(&mut conn, &channel_id, &user),
        )
        .await?;
    } else {
        authorize_call_access(&mut db, &channel_id, &user).await?;
    }
    let lan_client = sfu.is_lan_client(client_ip(&extensions, &headers));
    Ok(Json(
        sfu_sessions::join(&mut db, sfu, &user.id, channel_id, lan_client, t, body).await?,
    ))
}

/// 計測：`AuthUser` の取り出しのときの、有効なユーザーかの確認（`apps::events::active_user` と同じ）を、
/// 接続の取得（`auth_user`）、BEGIN（`auth_user_begin`）、SQL（`auth_user`）に分けて測りながら行う。
pub(crate) async fn timed_active_user(
    state: &AppState,
    key: &JoinTimingKey,
    user: &str,
) -> Result<(), AppError> {
    let mut conn = acquire(&state.db, Some(key), "auth_user").await?;
    let mut tx = begin(&mut conn, Some(key), "auth_user_begin").await?;
    timed_sql(
        Some(key),
        "auth_user",
        crate::apps::events::active_user_tx(&mut tx, user),
    )
    .await
}

pub(crate) fn join_timing_key(state: &AppState, headers: &HeaderMap) -> Option<JoinTimingKey> {
    if !state.config.dev_auth_enabled {
        return None;
    }
    headers
        .get("X-Test-Join-Timings")
        .and_then(|v| v.to_str().ok())
        .map(|key| JoinTimingKey::new(key.to_owned()))
}

fn join_timings(state: &AppState, headers: &HeaderMap) -> Option<JoinTimingKey> {
    let key = join_timing_key(state, headers)?;
    let sent = headers
        .get("X-Test-Join-Sent-At")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok());
    if let Some(sent) = sent {
        key.record_pre_handler(sent);
    }
    Some(key)
}

async fn timed_sql<T>(
    key: Option<&JoinTimingKey>,
    name: &str,
    fut: impl std::future::Future<Output = Result<T, AppError>>,
) -> Result<T, AppError> {
    let started = std::time::Instant::now();
    let result = fut.await;
    if let Some(key) = key {
        key.sql_time(name, started.elapsed());
    }
    result
}

async fn cf_publish(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<PublishBody>,
) -> Result<Json<TracksResponse>, AppError> {
    let sfu = sfu(&state)?;
    authorize_call_access(&mut state.db.clone(), &channel_id, &user).await?;
    Ok(Json(
        sfu_sessions::cf_publish(
            &state.db,
            sfu,
            &user.id,
            channel_id,
            body,
            pause_gate(&state, &headers).as_ref(),
        )
        .await?,
    ))
}

async fn cf_pull(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<PullBody>,
) -> Result<Json<TracksResponse>, AppError> {
    let sfu = sfu(&state)?;
    authorize_call_access(&mut state.db.clone(), &channel_id, &user).await?;
    Ok(Json(
        sfu_sessions::cf_pull(
            &state.db,
            sfu,
            &user.id,
            channel_id,
            body,
            pause_gate(&state, &headers).as_ref(),
        )
        .await?,
    ))
}

async fn cf_answer(
    State(state): State<AppState>,
    user: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<AnswerBody>,
) -> Result<Json<Value>, AppError> {
    let sfu = sfu(&state)?;
    body.validate()?;
    authorize_call_access(&mut state.db.clone(), &channel_id, &user).await?;
    Ok(Json(
        sfu_sessions::cf_answer(&state.db, sfu, &user.id, channel_id, body).await?,
    ))
}

async fn bridge_register(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, AppError> {
    bridge_auth(&state, &headers)?;
    Ok(Json(sfu_sessions::bridge_register(&state.db).await?))
}

async fn bridge_rooms(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<RoomsQuery>,
) -> Result<Json<Value>, AppError> {
    let sfu = bridge_auth(&state, &headers)?;
    Ok(Json(
        sfu_sessions::bridge_rooms(&state.db, sfu, query).await?,
    ))
}

async fn bridge_cf_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BridgeSessionBody>,
) -> Result<Json<Value>, AppError> {
    let sfu = bridge_auth(&state, &headers)?;
    Ok(Json(
        sfu_sessions::bridge_cf_session(&state.db, sfu, body).await?,
    ))
}

async fn bridge_cf_publish(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BridgePublishBody>,
) -> Result<Json<TracksResponse>, AppError> {
    let sfu = bridge_auth(&state, &headers)?;
    Ok(Json(
        sfu_sessions::bridge_cf_publish(
            &state.db,
            sfu,
            body,
            pause_gate(&state, &headers).as_ref(),
        )
        .await?,
    ))
}

async fn bridge_cf_pull(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BridgePullBody>,
) -> Result<Json<TracksResponse>, AppError> {
    let sfu = bridge_auth(&state, &headers)?;
    Ok(Json(
        sfu_sessions::bridge_cf_pull(&state.db, sfu, body).await?,
    ))
}

async fn bridge_cf_answer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BridgeAnswerBody>,
) -> Result<Json<Value>, AppError> {
    let sfu = bridge_auth(&state, &headers)?;
    Ok(Json(sfu_sessions::bridge_cf_answer(sfu, body).await?))
}

async fn bridge_cf_close(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<BridgeCloseBody>,
) -> Result<Json<Value>, AppError> {
    let sfu = bridge_auth(&state, &headers)?;
    Ok(Json(
        sfu_sessions::bridge_cf_close(&state.db, sfu, body).await?,
    ))
}
