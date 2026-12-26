use axum::{
    Json, Router,
    extract::{Path, Query, State},
    middleware,
    routing::get,
};
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    db::get_current_txid,
    error::AppError,
    models::{Channel, ChannelUser, Message},
    routes::response::{ApiResponse, legacy_no_store},
    state::AppState,
};

#[derive(Deserialize)]
pub struct MarkReadRequest {
    message_id: String,
}

#[derive(Deserialize)]
pub struct DetailsQuery {
    details: Option<String>,
    boundary: Option<String>,
    window: Option<String>,
    cursor_at: Option<String>,
    cursor_id: Option<String>,
}

impl DetailsQuery {
    fn requested(&self) -> bool {
        matches!(self.details.as_deref(), Some("1" | "true"))
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/channel-read-states", get(list))
        .route(
            "/api/channels/{channel_id}/read-state",
            get(show).post(mark_read),
        )
        .layer(middleware::map_response(legacy_no_store))
}

async fn authorize(
    tx: &mut toasty::Transaction<'_>,
    actor: &str,
    channel_id: &str,
) -> Result<(), AppError> {
    Uuid::parse_str(channel_id).map_err(|_| AppError::BadRequest("Invalid channel ID".into()))?;
    let channel = Channel::filter(Channel::fields().id().eq(channel_id))
        .first()
        .exec(&mut *tx)
        .await?
        .filter(|c| c.deleted_at.is_none())
        .ok_or_else(|| AppError::NotFound("Channel not found".into()))?;
    if channel.is_private || channel.is_dm || crate::apps::events::guest(tx, actor).await? {
        let member = ChannelUser::filter(
            ChannelUser::fields()
                .channel_id()
                .eq(channel_id)
                .and(ChannelUser::fields().user_id().eq(actor)),
        )
        .first()
        .exec(&mut *tx)
        .await?;
        if member.is_none() {
            return Err(AppError::NotFound("Channel not found".into()));
        }
    }
    Ok(())
}

/// Unread authors inspected per channel when the catch-up screen asks for details.
pub const UNREAD_AUTHOR_LIMIT: i64 = 100;
/// Root messages counted per unread author. One extra row signals "1000+".
pub const UNREAD_PER_AUTHOR_SCAN: i64 = 1_001;
/// Authors probed for the conversation's oldest unread message. Each probe is
/// one bounded index lookup, independent of the author limit used for counts.
pub const FIRST_UNREAD_AUTHOR_LIMIT: i64 = 1_000;
/// Largest exact unread count reported by the API.
pub const UNREAD_COUNT_MAX: i64 = 1_000;

/// The production SQL is shared with bounded-work regression tests.
///
/// `details = false` only uses the author watermarks and never scans messages;
/// the 10-second sidebar poll and the mark-read response use that form. The
/// catch-up screen asks for `details = true` once when it opens the queue.
#[doc(hidden)]
pub fn states_sql(single: bool, details: bool) -> String {
    let scope = match single {
        true => "c.id = $2".to_string(),
        false => {
            // Archived channels are read-only, so their leftover unread never belongs in the
            // sidebar or the catch-up queue. The single-channel form stays available for them.
            "c.archive_at IS NULL AND EXISTS (SELECT 1 FROM channel_user cu WHERE cu.channel_id = c.id AND cu.user_id = $1)"
                .to_string()
        }
    };
    let (detail_fields, detail_join) = if details {
        (
            format!(
                r#",'unread_count', LEAST(COALESCE(u.n, 0), {UNREAD_COUNT_MAX}),
        'unread_count_truncated', COALESCE(u.n, 0) > {UNREAD_COUNT_MAX}
            OR COALESCE(u.extra_authors, 0) > 0,
        'first_unread_at', f.first_at"#
            ),
            format!(
                r#"LEFT JOIN LATERAL (
            SELECT COALESCE(sum(per_author.n) FILTER (WHERE per_author.rn <= {UNREAD_AUTHOR_LIMIT}), 0)::int AS n,
                   count(*) FILTER (WHERE per_author.rn > {UNREAD_AUTHOR_LIMIT})::int AS extra_authors
            FROM (
                SELECT a.user_id,
                    row_number() OVER (ORDER BY a.latest_at DESC, a.user_id DESC) AS rn,
                    (SELECT count(*)::int FROM (
                        SELECT 1 FROM messages m
                        WHERE m.channel_id = a.channel_id AND m.user_id = a.user_id
                          AND m.parent_id IS NULL AND m.deleted_at IS NULL
                          AND m.created_at > COALESCE(r.last_read_at, '-infinity'::timestamp)
                        LIMIT {UNREAD_PER_AUTHOR_SCAN}
                    ) counted) AS n
                FROM channel_message_authors a
                WHERE a.channel_id = c.id AND a.user_id <> $1
                  AND a.latest_at > COALESCE(r.last_read_at, '-infinity'::timestamp)
                ORDER BY a.latest_at DESC, a.user_id DESC LIMIT {UNREAD_AUTHOR_LIMIT} + 1
            ) per_author
        ) u ON h.has_unread
        LEFT JOIN LATERAL (
            SELECT min(firsts.at) AS first_at
            FROM (
                SELECT (
                    SELECT m.created_at FROM messages m
                    WHERE m.channel_id = a.channel_id AND m.user_id = a.user_id
                      AND m.parent_id IS NULL AND m.deleted_at IS NULL
                      AND m.created_at > COALESCE(r.last_read_at, '-infinity'::timestamp)
                    ORDER BY m.created_at LIMIT 1
                ) AS at
                FROM channel_message_authors a
                WHERE a.channel_id = c.id AND a.user_id <> $1
                  AND a.latest_at > COALESCE(r.last_read_at, '-infinity'::timestamp)
                ORDER BY a.latest_at DESC, a.user_id DESC LIMIT {FIRST_UNREAD_AUTHOR_LIMIT}
            ) firsts
        ) f ON h.has_unread"#
            ),
        )
    } else {
        (String::new(), String::new())
    };
    format!(
        r#"SELECT json_build_object(
        'channel_id', c.id, 'last_read_at', r.last_read_at,
        'has_unread', h.has_unread{detail_fields}
        )::text FROM channels c LEFT JOIN channel_read_states r
        ON r.channel_id = c.id AND r.user_id = $1
        LEFT JOIN LATERAL (
            SELECT EXISTS (SELECT 1 FROM (
                SELECT a.user_id FROM channel_message_authors a WHERE a.channel_id=c.id
                  AND a.latest_at>COALESCE(r.last_read_at,'-infinity'::timestamp)
                ORDER BY a.latest_at DESC,a.user_id DESC LIMIT 2
            ) latest WHERE latest.user_id<>$1) AS has_unread
        ) h ON true
        {detail_join}
        WHERE c.deleted_at IS NULL AND {scope}"#
    )
}

async fn states(
    tx: &mut toasty::Transaction<'_>,
    actor: &str,
    channel: Option<&str>,
    details: bool,
) -> Result<Vec<Value>, AppError> {
    let sql = states_sql(channel.is_some(), details);
    let mut query = toasty::sql::query(sql).bind(actor);
    if let Some(id) = channel {
        query = query.bind(id);
    }
    let rows = query.exec(&mut *tx).await?;
    let mut result = Vec::new();
    for row in rows {
        if let toasty::stmt::Value::Record(rec) = row
            && let Some(toasty::stmt::Value::String(json)) = rec.fields.into_iter().next()
        {
            result.push(serde_json::from_str(&json).map_err(|e| AppError::Internal(e.into()))?);
        }
    }
    Ok(result)
}

async fn list(
    State(state): State<AppState>,
    actor: AuthUser,
    Query(query): Query<DetailsQuery>,
) -> Result<Json<Vec<Value>>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    Ok(Json(
        states(&mut tx, &actor.id, None, query.requested()).await?,
    ))
}

// One seek per other author. Never return an approximate boundary if the author limit is exceeded.
#[doc(hidden)]
pub fn unread_boundary_sql() -> String {
    unread_boundary_select(
        "json_build_object('id', first.id, 'created_at', first.created_at)::text",
    )
}

fn unread_boundary_select(projection: &str) -> String {
    format!(
        r#"WITH authors AS MATERIALIZED (
            SELECT a.user_id
            FROM channel_message_authors a
            WHERE a.channel_id = $2 AND a.user_id <> $1
              AND a.latest_at > COALESCE(NULLIF($3, '')::timestamp, '-infinity'::timestamp)
            ORDER BY a.latest_at DESC, a.user_id DESC
            LIMIT {FIRST_UNREAD_AUTHOR_LIMIT} + 1
        )
        SELECT {projection}
        FROM authors a
        CROSS JOIN LATERAL (
            SELECT m.id, m.created_at FROM messages m
            WHERE m.channel_id = $2 AND m.user_id = a.user_id
              AND m.parent_id IS NULL AND m.deleted_at IS NULL
              AND m.created_at > COALESCE(NULLIF($3, '')::timestamp, '-infinity'::timestamp)
            ORDER BY m.created_at, m.id LIMIT 1
        ) first
        WHERE (SELECT count(*) FROM authors) <= {FIRST_UNREAD_AUTHOR_LIMIT}
        ORDER BY first.created_at, first.id LIMIT 1"#
    )
}

// The extra row only determines whether the cursor can advance. Both aggregates
// and the edge lookup run over the bounded page, including with a generic plan.
fn history_ids_sql(channel: &str, cursor: &str, newer: bool, inclusive: bool, limit: u8) -> String {
    let compare = if !newer {
        "<"
    } else if inclusive {
        ">="
    } else {
        ">"
    };
    let order = if newer { "ASC" } else { "DESC" };
    let reverse = if newer { "DESC" } else { "ASC" };
    format!(
        r#"WITH candidates AS MATERIALIZED (
            SELECT id, created_at FROM messages
            WHERE channel_id = {channel} AND parent_id IS NULL AND deleted_at IS NULL
              AND (created_at, id) {compare} {cursor}
            ORDER BY created_at {order}, id {order} LIMIT {limit} + 1
        ), page AS MATERIALIZED (
            SELECT id, created_at FROM candidates
            ORDER BY created_at {order}, id {order} LIMIT {limit}
        )
        SELECT json_build_object(
            'ids', COALESCE((SELECT json_agg(id ORDER BY created_at {order}, id {order}) FROM page), '[]'::json),
            'edge', (SELECT json_build_object('id', id, 'created_at', created_at)
                     FROM page ORDER BY created_at {reverse}, id {reverse} LIMIT 1),
            'has_more', (SELECT count(*) > {limit} FROM candidates)
        )"#
    )
}

#[doc(hidden)]
pub fn unread_boundary_window_sql() -> String {
    let boundary = unread_boundary_select("first.id, first.created_at");
    let cursor = "(boundary.created_at, boundary.id)";
    let older = history_ids_sql("$2", cursor, false, false, 25);
    let newer = history_ids_sql("$2", cursor, true, true, 25);
    format!(
        r#"WITH boundary AS MATERIALIZED ({boundary})
        SELECT json_build_object(
            'boundary', json_build_object('id', boundary.id, 'created_at', boundary.created_at),
            'window', json_build_object('older', ({older}), 'newer', ({newer}))
        )::text FROM boundary"#
    )
}

#[doc(hidden)]
pub fn unread_history_page_sql(newer: bool) -> String {
    let page = history_ids_sql("$1", "(cursor.stamp, $3::text)", newer, false, 50);
    format!(
        r#"WITH cursor AS (
            SELECT CASE WHEN pg_input_is_valid($2::text, 'timestamp without time zone')
                        THEN $2::text::timestamp END AS stamp
        )
        SELECT (({page}))::text FROM cursor
        WHERE cursor.stamp IS NOT NULL AND isfinite(cursor.stamp)"#
    )
}

fn single_json(rows: Vec<toasty::stmt::Value>) -> Result<Option<Value>, AppError> {
    if let Some(toasty::stmt::Value::Record(record)) = rows.into_iter().next()
        && let Some(toasty::stmt::Value::String(value)) = record.fields.into_iter().next()
    {
        return serde_json::from_str(&value)
            .map(Some)
            .map_err(|e| AppError::Internal(e.into()));
    }
    Ok(None)
}

async fn show(
    State(state): State<AppState>,
    actor: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<DetailsQuery>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    authorize(&mut tx, &actor.id, &channel_id).await?;
    if let Some(direction @ ("older" | "newer")) = query.window.as_deref() {
        let stamp = query
            .cursor_at
            .filter(|value| !value.is_empty() && value.len() <= 64 && !value.contains('\0'));
        let id = query
            .cursor_id
            .filter(|value| !value.is_empty() && value.len() <= 1024 && !value.contains('\0'));
        let (Some(stamp), Some(id)) = (stamp, id) else {
            return Err(AppError::BadRequest("Invalid history cursor".into()));
        };
        let page = toasty::sql::query(unread_history_page_sql(direction == "newer"))
            .bind(&channel_id)
            .bind(&stamp)
            .bind(&id)
            .exec(&mut tx)
            .await?;
        return single_json(page)?
            .map(Json)
            .ok_or_else(|| AppError::BadRequest("Invalid history cursor".into()));
    }
    let mut state = states(&mut tx, &actor.id, Some(&channel_id), false)
        .await?
        .pop()
        .ok_or_else(|| AppError::NotFound("Channel not found".into()))?;
    if query.boundary.as_deref() == Some("1") {
        let window = query.window.as_deref() == Some("1");
        let sql = if window {
            unread_boundary_window_sql()
        } else {
            unread_boundary_sql()
        };
        let cursor = state["last_read_at"].as_str().unwrap_or("");
        let result = single_json(
            toasty::sql::query(sql)
                .bind(&actor.id)
                .bind(&channel_id)
                .bind(cursor)
                .exec(&mut tx)
                .await?,
        )?
        .unwrap_or(Value::Null);
        if window {
            state["unread_boundary"] = result["boundary"].clone();
            state["unread_window"] = result["window"].clone();
        } else {
            state["unread_boundary"] = result;
        }
    }
    Ok(Json(state))
}

async fn mark_read(
    State(state): State<AppState>,
    actor: AuthUser,
    Path(channel_id): Path<String>,
    Json(payload): Json<MarkReadRequest>,
) -> Result<Json<ApiResponse<Value>>, AppError> {
    Uuid::parse_str(&payload.message_id)
        .map_err(|_| AppError::BadRequest("Invalid message ID".into()))?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    authorize(&mut tx, &actor.id, &channel_id).await?;
    let message = Message::filter(Message::fields().id().eq(payload.message_id.as_str()))
        .first()
        .exec(&mut tx)
        .await?
        .filter(|m| m.channel_id == channel_id && m.parent_id.is_none() && m.deleted_at.is_none())
        .ok_or_else(|| AppError::NotFound("Message not found".into()))?;
    // An atomic maximum prevents a delayed request from another device moving the cursor backwards.
    let sql = "INSERT INTO channel_read_states (user_id, channel_id, last_read_at)
        VALUES ($1, $2, $3::text::timestamp)
        ON CONFLICT (user_id, channel_id) DO UPDATE
        SET last_read_at = EXCLUDED.last_read_at
        WHERE channel_read_states.last_read_at < EXCLUDED.last_read_at";
    let advanced = toasty::sql::statement(sql)
        .bind(actor.id.as_str())
        .bind(channel_id.as_str())
        .bind(message.created_at.to_string())
        .exec(&mut tx)
        .await?;
    let result = states(&mut tx, &actor.id, Some(&channel_id), false)
        .await?
        .pop()
        .ok_or_else(|| AppError::NotFound("Channel not found".into()))?;
    let read_push = if advanced > 0 {
        Some(
            citadel_notify::push::ReadPush::channel(
                &mut tx,
                &actor.id,
                &channel_id,
                &message.id,
                message.created_at,
            )
            .await?,
        )
    } else {
        None
    };
    let txid = get_current_txid(&mut tx).await?;
    tx.commit().await?;
    if let Some(push) = read_push {
        push.dispatch(db);
    }
    Ok(Json(ApiResponse::new(result, txid)))
}
