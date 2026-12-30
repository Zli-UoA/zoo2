//! Authenticated operations that produce the additional native events.
use super::{
    events::{self, Actor},
    *,
};
use axum::{
    Json, Router,
    extract::{MatchedPath, Path, State},
    middleware,
    routing::{delete, get, patch, post},
};

use crate::revalidate_read;

pub fn router(state: &AppState) -> Router<AppState> {
    Router::new()
        // Profiles carry the time zone, which is not kept in any cache (`private, no-store` from
        // the API default): docs/user-status.md.
        .route("/api/users/me/profile", get(my_profile).patch(profile))
        .route("/api/users/{id}/profile", get(user_profile))
        .route("/api/users/{id}/guest", patch(guest_status))
        .route("/api/presence/heartbeat", post(heartbeat))
        .route("/api/presence/query", post(presence_query))
        .route(
            "/api/channels/{channel}/settings",
            get(channel_settings)
                .layer(middleware::map_response_with_state(
                    state.clone(),
                    revalidate_read,
                ))
                .patch(settings),
        )
        .route("/api/channels/{channel}/view", post(view))
        .route(
            "/api/conversation-views",
            get(views).layer(middleware::map_response_with_state(
                state.clone(),
                revalidate_read,
            )),
        )
        .route("/api/channels/{channel}/history", delete(clear_history))
        .route(
            "/api/channels/{channel}/pins",
            get(pins)
                .layer(middleware::map_response_with_state(
                    state.clone(),
                    revalidate_read,
                ))
                .post(add_pin),
        )
        .route(
            "/api/channels/{channel}/pins/{kind}/{id}",
            delete(remove_pin),
        )
        .route("/api/stars", get(stars).post(add_star))
        .route("/api/stars/{kind}/{id}", delete(remove_star))
        .route(
            "/api/emoji-service",
            get(emoji_service).layer(middleware::map_response_with_state(
                state.clone(),
                revalidate_read,
            )),
        )
        .route(
            "/api/emoji-shortcodes",
            get(emoji_shortcodes).layer(middleware::map_response_with_state(
                state.clone(),
                revalidate_read,
            )),
        )
        .route(
            "/api/emoji-accounts",
            get(emoji_accounts).layer(middleware::map_response_with_state(
                state.clone(),
                revalidate_read,
            )),
        )
        .route("/api/emojis", get(emojis).post(put_emoji))
        // 静的ルートでも、登録可能な名前 `sync` の取得・削除は名前指定のハンドラーへ渡す。
        .route(
            "/api/emojis/sync",
            get(sync_named_emoji)
                .layer(middleware::map_response_with_state(
                    state.clone(),
                    revalidate_read,
                ))
                .post(sync_emojis)
                .delete(remove_sync_named_emoji),
        )
        .route(
            "/api/emojis/upload",
            get(upload_named_emoji)
                .layer(middleware::map_response_with_state(
                    state.clone(),
                    revalidate_read,
                ))
                .post(upload_emoji)
                .delete(remove_upload_named_emoji)
                .layer(axum::extract::DefaultBodyLimit::max(3 * 1024 * 1024)),
        )
        .route(
            "/api/emojis/{name}",
            get(emoji)
                .layer(middleware::map_response_with_state(
                    state.clone(),
                    revalidate_read,
                ))
                .delete(remove_emoji),
        )
        .route(
            "/api/workspace",
            get(workspace)
                .layer(middleware::map_response_with_state(
                    state.clone(),
                    revalidate_read,
                ))
                .patch(update_workspace),
        )
        .route("/api/usergroups", get(groups).post(create_group))
        .route("/api/usergroups/{id}", patch(update_group))
        .route(
            "/api/usergroups/{id}/members",
            get(group_members).put(set_group_members),
        )
        .route("/api/invite-requests", get(invites).post(invite))
        .route("/api/invite-requests/{id}", patch(resolve_invite))
        .route("/api/reminders", get(reminders).post(create_reminder))
        .route(
            "/api/reminders/{id}",
            patch(complete_reminder).delete(remove_reminder),
        )
        .route(
            "/api/messages/{id}/metadata",
            patch(metadata).delete(remove_metadata),
        )
        .route(
            "/api/assistant-sessions",
            get(sessions).post(create_session),
        )
        .route("/api/assistant-sessions/{id}", patch(update_session))
        .route("/api/apps/{id}/context", post(context))
        .route(
            "/api/apps/{id}/connection",
            get(connection).post(request_connection),
        )
        .route("/api/apps/{id}/functions/{name}/invoke", post(function))
        .route("/api/apps/{id}/entities/requests", post(entity))
        .route(
            "/api/apps/v1/users/me/profile",
            get(my_profile).patch(profile),
        )
        .route("/api/apps/v1/users/{id}/profile", get(user_profile))
        .route("/api/apps/v1/users/{id}/guest", patch(guest_status))
        .route("/api/apps/v1/presence/heartbeat", post(heartbeat))
        .route(
            "/api/apps/v1/channels/{channel}/settings",
            get(channel_settings).patch(settings),
        )
        .route("/api/apps/v1/channels/{channel}/view", post(view))
        .route(
            "/api/apps/v1/channels/{channel}/history",
            delete(clear_history),
        )
        .route(
            "/api/apps/v1/channels/{channel}/pins",
            get(pins).post(add_pin),
        )
        .route(
            "/api/apps/v1/channels/{channel}/pins/{kind}/{id}",
            delete(remove_pin),
        )
        .route("/api/apps/v1/stars", get(stars).post(add_star))
        .route("/api/apps/v1/stars/{kind}/{id}", delete(remove_star))
        .route("/api/apps/v1/emojis", get(app_emojis).post(put_emoji))
        .route(
            "/api/apps/v1/emojis/upload",
            get(upload_named_emoji)
                .post(upload_emoji)
                .delete(remove_upload_named_emoji)
                .layer(axum::extract::DefaultBodyLimit::max(3 * 1024 * 1024)),
        )
        .route(
            "/api/apps/v1/emojis/{name}",
            get(emoji).delete(remove_emoji),
        )
        .route(
            "/api/apps/v1/workspace",
            get(workspace).patch(update_workspace),
        )
        .route("/api/apps/v1/usergroups", get(groups).post(create_group))
        .route("/api/apps/v1/usergroups/{id}", patch(update_group))
        .route(
            "/api/apps/v1/usergroups/{id}/members",
            get(group_members).put(set_group_members),
        )
        .route("/api/apps/v1/invite-requests", get(invites).post(invite))
        .route(
            "/api/apps/v1/reminders",
            get(reminders).post(create_reminder),
        )
        .route(
            "/api/apps/v1/reminders/{id}",
            patch(complete_reminder).delete(remove_reminder),
        )
        .route(
            "/api/apps/v1/messages/{id}/metadata",
            patch(metadata).delete(remove_metadata),
        )
        .route(
            "/api/apps/v1/assistant-sessions",
            get(sessions).post(create_session),
        )
        .route(
            "/api/apps/v1/assistant-sessions/{id}",
            patch(update_session),
        )
        .route(
            "/api/apps/v1/function-executions/{id}/complete",
            post(complete_function),
        )
        .route(
            "/api/apps/v1/user-connections/{user}",
            post(confirm_connection),
        )
        .route(
            "/api/apps/v1/files/{id}",
            get(file).patch(update_file).delete(delete_file),
        )
        .route("/api/apps/v1/files/{id}/shares", post(share_file))
        .route(
            "/api/apps/v1/files/{id}/shares/{channel}",
            delete(unshare_file),
        )
        .route("/api/apps/v1/files/{id}/public-link", post(public_file))
        .route("/api/public-files/{token}", get(public_download))
        .layer(middleware::map_response_with_state(
            state.clone(),
            super::no_store,
        ))
        .route(
            "/api/emoji-images/{id}",
            get(emoji_image).layer(middleware::map_response_with_state(
                state.clone(),
                |State(state): State<AppState>, response: axum::response::Response| async move {
                    state.host.emoji_image_cache_policy(response)
                },
            )),
        )
}
/// Presence as readers should see it: an expired activity deadline is away even before maintenance.
/// `presence` is already away while the manual override is away.
pub(crate) const LIVE_PRESENCE: &str = "CASE WHEN NOT u.is_deactivated AND e.presence='active' AND e.active_until>now() THEN 'active' ELSE 'away' END";
/// Status columns as readers should see them: an expired status is empty even before maintenance clears it.
const LIVE_STATUS: &str = "'status_text',CASE WHEN u.status_expires_at<=now() THEN '' ELSE u.status_text END,'status_emoji',CASE WHEN u.status_expires_at<=now() THEN '' ELSE u.status_emoji END,'status_expires_at',CASE WHEN u.status_expires_at<=now() THEN NULL ELSE u.status_expires_at END";
async fn own_profile(tx: &mut toasty::Transaction<'_>, user: &str) -> Result<Value, AppError> {
    one(tx,&format!("SELECT json_build_object('id',u.id,'profile_rev',u.profile_rev,'display_name',u.display_name,{LIVE_STATUS},'fields',u.profile_fields::jsonb,'guest_kind',u.guest_kind,'preferences',COALESCE(e.preferences,'{{}}')::jsonb,'presence',{LIVE_PRESENCE},'presence_override',COALESCE(e.presence_override,'auto'),'dnd_until',CASE WHEN e.dnd_until>now() THEN e.dnd_until END,'dnd_resumed_at',e.dnd_resumed_at,'time_zone',z.time_zone,'time_zone_automatic',COALESCE(z.automatic,true))::text FROM users u LEFT JOIN user_event_settings e ON e.user_id=u.id LEFT JOIN user_time_zones z ON z.user_id=u.id WHERE u.id=$1"),&[user]).await
}
async fn my_profile(
    State(s): State<AppState>,
    a: Actor,
    route: MatchedPath,
) -> Result<Json<Value>, AppError> {
    a.require("users:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let v = own_profile(&mut tx, &a.user.id).await?;
    Ok(Json(readable_own_profile(&a, app_api(&a, &route), v)))
}
/// Whether the App rules apply: an App's token, or the App API (`/api/apps/v1/*`) whoever calls it.
/// The handlers are shared with the routes for people, so the route decides too, not the caller
/// alone (docs/user-status.md).
fn app_api(a: &Actor, route: &MatchedPath) -> bool {
    a.principal.is_some() || route.as_str().starts_with("/api/apps/v1/")
}
/// The own profile as `a` may read it: under the App rules, the private settings need
/// `preferences:read` (a person's own sign-in on the App API has no scopes, so it gets none), and
/// the time zone is never there (people only).
/// GET and the 409 of a save from an older `base_rev` both answer through this.
fn readable_own_profile(a: &Actor, app: bool, mut v: Value) -> Value {
    without_time_zone(app, &mut v);
    if app
        && a.principal
            .as_ref()
            .is_none_or(|p| !p.scopes.iter().any(|s| s == "preferences:read"))
    {
        for key in [
            "preferences",
            "presence_override",
            "dnd_until",
            "dnd_resumed_at",
        ] {
            v.as_object_mut().unwrap().remove(key);
        }
    }
    v
}
async fn user_profile(
    State(s): State<AppState>,
    a: Actor,
    route: MatchedPath,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("users:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.visible_user(&mut tx, &id).await?;
    // The time zone is public to every signed-in person (the same value for all of them).
    let mut v=one(&mut tx,&format!("SELECT json_build_object('id',u.id,'user_name',u.user_name,'display_name',u.display_name,'avatar_url',u.avatar_url,{LIVE_STATUS},'fields',u.profile_fields::jsonb,'guest_kind',u.guest_kind,'presence',{LIVE_PRESENCE},'time_zone',z.time_zone)::text FROM users u LEFT JOIN user_event_settings e ON e.user_id=u.id LEFT JOIN user_time_zones z ON z.user_id=u.id WHERE u.id=$1"),&[&id]).await?;
    without_time_zone(app_api(&a, &route), &mut v);
    Ok(Json(v))
}
/// Time zones are for people signed in to zoo: under the App rules (`app_api`) they are left out.
fn without_time_zone(app: bool, v: &mut Value) {
    if app && let Some(v) = v.as_object_mut() {
        v.remove("time_zone");
        v.remove("time_zone_automatic");
    }
}
/// Longest IANA name the table accepts (`user_time_zones_time_zone_check`).
const TIME_ZONE_MAX: usize = 64;
/// An IANA time zone name known to the server's tzdb, as the tzdb spells it. Offsets written as
/// names (`+09:00`, `UTC+9`, `Etc/GMT-9`) and the zoneinfo directory's own files are rejected.
fn iana_time_zone(name: &str) -> Result<String, AppError> {
    let invalid = || AppError::BadRequest("time_zone must be an IANA time zone name".into());
    let lower = name.to_ascii_lowercase();
    let offset = lower
        .trim_start_matches("etc/")
        .trim_start_matches("gmt")
        .trim_start_matches("utc")
        .trim_start_matches("ut")
        .starts_with(['+', '-']);
    if name.is_empty()
        || name.len() > TIME_ZONE_MAX
        || offset
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'+'))
        || name.starts_with('/')
        || name.contains("//")
        || name
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('.'))
        || ["posix/", "right/"]
            .iter()
            .any(|dir| lower.starts_with(dir))
        || ["posixrules", "localtime", "factory"].contains(&lower.as_str())
    {
        return Err(invalid());
    }
    let db = jiff::tz::db();
    if db.is_definitively_empty() {
        // A missing tzdb is the server's fault, not the name's: clients try again later.
        return Err(AppError::Internal(anyhow::anyhow!("No time zone database")));
    }
    let zone = db.get(name).map_err(|_| invalid())?;
    Ok(zone.iana_name().unwrap_or(name).to_owned())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Profile {
    display_name: Option<String>,
    status_text: Option<String>,
    status_emoji: Option<String>,
    #[serde(default, deserialize_with = "present_value")]
    status_expires_at: Option<Value>,
    fields: Option<Value>,
    preferences: Option<Value>,
    presence: Option<String>,
    #[serde(default, deserialize_with = "present_value")]
    dnd_until: Option<Value>,
    /// The own IANA time zone. Alone it is an automatic detection, applied only in automatic mode.
    time_zone: Option<String>,
    /// Switches between automatic and manual; needs `time_zone` (the value to switch with).
    time_zone_automatic: Option<bool>,
    /// The `profile_rev` the client edited from. A different current revision means another save
    /// landed first: nothing is written and the answer is 409 `profile_conflict`.
    base_rev: Option<i64>,
}
fn present_value<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}
fn timestamp(v: &Value) -> Result<String, AppError> {
    if v.is_null() {
        return Ok(String::new());
    }
    let s = v
        .as_str()
        .ok_or_else(|| AppError::BadRequest("Expected an RFC3339 timestamp or null".into()))?;
    let t: jiff::Timestamp = s
        .parse()
        .map_err(|_| AppError::BadRequest("Invalid timestamp".into()))?;
    Ok(t.to_string())
}
async fn profile(
    State(s): State<AppState>,
    a: Actor,
    route: MatchedPath,
    Json(b): Json<Profile>,
) -> Result<Json<Value>, AppError> {
    let app = app_api(&a, &route);
    if b.display_name.is_some()
        || b.status_text.is_some()
        || b.status_emoji.is_some()
        || b.status_expires_at.is_some()
        || b.fields.is_some()
    {
        a.require("users:write")?;
    }
    if b.preferences.is_some() || b.presence.is_some() || b.dnd_until.is_some() {
        a.require("preferences:write")?;
    }
    // A conflict answers with the current profile, so `base_rev` needs the scope that GET needs.
    if b.base_rev.is_some() {
        a.require("users:read")?;
    }
    if let Some(name) = &b.display_name {
        s.host.validate_display_name(name)?;
    }
    for text in [&b.status_text, &b.status_emoji].into_iter().flatten() {
        events::text(text, 100)?;
    }
    if let Some(p) = &b.preferences {
        events::object(p)?;
    }
    if let Some(p) = &b.fields {
        events::object(p)?;
    }
    if b.presence
        .as_deref()
        .is_some_and(|v| !matches!(v, "auto" | "away"))
    {
        return Err(AppError::BadRequest("Presence must be auto or away".into()));
    }
    // Time zones belong to people signed in to zoo; Apps can neither read nor set them.
    if (b.time_zone.is_some() || b.time_zone_automatic.is_some()) && app {
        return Err(AppError::Forbidden(
            "Apps cannot change the time zone".into(),
        ));
    }
    if b.time_zone_automatic.is_some() && b.time_zone.is_none() {
        return Err(AppError::BadRequest(
            "time_zone_automatic needs the time_zone to switch with".into(),
        ));
    }
    let time_zone = b.time_zone.as_deref().map(iana_time_zone).transpose()?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let old = one(
        &mut tx,
        "SELECT row_to_json(u)::text FROM users u WHERE id=$1 FOR UPDATE",
        &[&a.user.id],
    )
    .await?;
    // Checked under the row lock, so a delayed save cannot overwrite a later one.
    if let Some(base) = b.base_rev
        && old["profile_rev"].as_i64() != Some(base)
    {
        let mut extra = serde_json::Map::new();
        let current = own_profile(&mut tx, &a.user.id).await?;
        extra.insert("profile".into(), readable_own_profile(&a, app, current));
        return Err(AppError::Coded {
            status: axum::http::StatusCode::CONFLICT,
            code: "profile_conflict",
            message: "profile_conflict".into(),
            extra,
        });
    }
    if old["is_bot"] == true && b.display_name.is_some() {
        return Err(AppError::Forbidden(
            "Manage a bot's display name through its App profile".into(),
        ));
    }
    if let Some(fields) = &b.fields {
        let definition = one(
            &mut tx,
            "SELECT profile_fields::text FROM workspace_settings WHERE id='workspace'",
            &[],
        )
        .await?;
        for (key, value) in fields.as_object().unwrap() {
            let d = definition
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["id"] == *key)
                .ok_or_else(|| AppError::BadRequest("Unknown profile field".into()))?;
            if !value.is_null()
                && !match d["type"].as_str() {
                    Some("text") => value.is_string(),
                    Some("number") => value.is_number(),
                    Some("boolean") => value.is_boolean(),
                    _ => false,
                }
            {
                return Err(AppError::BadRequest(
                    "Profile field value has the wrong type".into(),
                ));
            }
        }
    }
    let expires = b.status_expires_at.as_ref().map(timestamp).transpose()?;
    // Interactive clients offer only future expiries. Apps keep their existing contract.
    if !app
        && let Some(at) = expires.as_deref().filter(|at| !at.is_empty())
        && at
            .parse::<jiff::Timestamp>()
            .is_ok_and(|at| at <= jiff::Timestamp::now())
    {
        return Err(AppError::BadRequest(
            "Status expiry must be in the future".into(),
        ));
    }
    let writes_user = b.display_name.is_some()
        || b.status_text.is_some()
        || b.status_emoji.is_some()
        || b.status_expires_at.is_some()
        || b.fields.is_some();
    let v = if writes_user {
        let body = json!({"display_name":b.display_name,"status_text":b.status_text,"status_emoji":b.status_emoji,"status_expires_at":expires,"fields":b.fields});
        s.host
            .update_profile(&mut tx, &a.user.id, &body.to_string())
            .await?
            .ok_or_else(resource_not_found)?
    } else {
        // Settings-only changes must not touch users, which every roster Shape replicates.
        one(&mut tx,"SELECT json_build_object('id',id,'status_text',status_text,'status_emoji',status_emoji,'fields',profile_fields::jsonb)::text FROM users WHERE id=$1",&[&a.user.id]).await?
    };
    if b.preferences.is_some() || b.presence.is_some() || b.dnd_until.is_some() {
        let dnd = b.dnd_until.as_ref().map(timestamp).transpose()?;
        // A save that also wrote the user's columns already took its new `profile_rev`.
        let settings = json!({"preferences":b.preferences,"presence":b.presence,"dnd_until":dnd,"rev_taken":writes_user});
        s.host
            .update_event_preferences(&mut tx, &a.user.id, &settings.to_string())
            .await?;
    }
    // A setting, saved with the other fields: it does not touch `users` or move `profile_rev`.
    if let Some(zone) = &time_zone {
        s.host
            .update_time_zone(&mut tx, &a.user.id, zone, b.time_zone_automatic)
            .await?;
    }
    // Interactive clients get the saved state, including expiry and presence settings.
    let v = if !app {
        own_profile(&mut tx, &a.user.id).await?
    } else {
        v
    };
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Heartbeat {
    /// Seconds left until the device's 60-minute idle limit. Older clients omit it.
    remaining_seconds: Option<u32>,
}
/// How long one heartbeat keeps a device active without another one.
const HEARTBEAT_SECONDS: u32 = 90;
async fn heartbeat(
    State(s): State<AppState>,
    a: Actor,
    body: axum::body::Bytes,
) -> Result<Json<Value>, AppError> {
    a.require("users:write")?;
    let b: Heartbeat = if body.iter().all(u8::is_ascii_whitespace) {
        Heartbeat::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|_| AppError::BadRequest("Invalid heartbeat".into()))?
    };
    let seconds = match b.remaining_seconds {
        None => HEARTBEAT_SECONDS,
        Some(left @ 1..=3600) => left.min(HEARTBEAT_SECONDS),
        Some(_) => {
            return Err(AppError::BadRequest(
                "remaining_seconds must be between 1 and 3600".into(),
            ));
        }
    };
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let v = s
        .host
        .record_activity(&mut tx, &a.user.id, seconds)
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PresenceQuery {
    users: Vec<PresenceTarget>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PresenceTarget {
    user_id: String,
    /// A channel both users belong to. Guests must name one for each other user.
    #[serde(default)]
    channel_id: Option<String>,
}
/// Most users one presence query may name.
const PRESENCE_QUERY_LIMIT: usize = 100;
/// Effective presence of the users on screen. Interactive sessions only; Apps use the App Socket.
async fn presence_query(
    State(s): State<AppState>,
    a: Actor,
    Json(b): Json<PresenceQuery>,
) -> Result<Json<Value>, AppError> {
    if a.principal.is_some() {
        return Err(AppError::Forbidden(
            "Apps query presence through the App Socket".into(),
        ));
    }
    // The limit counts distinct users (a repeated user is asked once). The body size limit
    // bounds the list before deduplication.
    let mut seen = std::collections::HashSet::new();
    let targets: Vec<_> = b
        .users
        .into_iter()
        .filter(|t| seen.insert(t.user_id.clone()))
        .collect();
    if targets.len() > PRESENCE_QUERY_LIMIT {
        return Err(AppError::BadRequest(format!(
            "users must contain at most {PRESENCE_QUERY_LIMIT} distinct users"
        )));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    // Unknown and invisible users are both omitted so the answer does not reveal which is which.
    let rows=query(&mut tx,&format!("SELECT json_build_object('user_id',u.id,'presence',{LIVE_PRESENCE})::text FROM jsonb_to_recordset($1::jsonb) AS q(user_id text,channel_id text) JOIN users u ON u.id=q.user_id LEFT JOIN user_event_settings e ON e.user_id=u.id CROSS JOIN (SELECT is_guest FROM users WHERE id=$2) viewer WHERE NOT viewer.is_guest OR u.id=$2 OR EXISTS(SELECT 1 FROM channels c JOIN channel_user me ON me.user_id=$2 AND me.channel_id=c.id JOIN channel_user other ON other.user_id=u.id AND other.channel_id=c.id WHERE c.id=q.channel_id AND c.deleted_at IS NULL) ORDER BY u.id"),&[&json!(targets).to_string(),&a.user.id]).await?;
    Ok(Json(json!({ "users": rows })))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Guest {
    kind: String,
}
async fn guest_status(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<Guest>,
) -> Result<Json<Value>, AppError> {
    a.require("users:write")?;
    if !["none", "single", "multi", "deactivated"].contains(&b.kind.as_str()) {
        return Err(AppError::BadRequest("Invalid guest kind".into()));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.admin(&mut tx, &s).await?;
    if id == a.user.id && b.kind != "none" {
        return Err(AppError::BadRequest(
            "An administrator cannot restrict their own account".into(),
        ));
    }
    let v = s
        .host
        .set_guest_kind(&mut tx, &id, &b.kind)
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    topic: Option<String>,
    purpose: Option<String>,
    posting_policy: Option<String>,
}
async fn channel_settings(
    State(s): State<AppState>,
    a: Actor,
    Path(channel): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("channels:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.channel(&mut tx, &channel, false).await?;
    Ok(Json(one(&mut tx,"SELECT json_build_object('topic',topic,'purpose',description,'posting_policy',posting_policy)::text FROM channels WHERE id=$1",&[&channel]).await?))
}
async fn settings(
    State(s): State<AppState>,
    a: Actor,
    Path(channel): Path<String>,
    Json(b): Json<Settings>,
) -> Result<Json<Value>, AppError> {
    a.require("channels:manage")?;
    if let Some(t) = &b.topic {
        events::text(t, 250)?;
    }
    if let Some(p) = &b.purpose {
        s.host.validate_channel_description(Some(p))?;
    }
    if b.posting_policy
        .as_deref()
        .is_some_and(|p| !matches!(p, "members" | "managers"))
    {
        return Err(AppError::BadRequest("Invalid posting policy".into()));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.channel_manager(&mut tx, &s, &channel).await?;
    events::actor_context(&mut tx, &a.user.id).await?;
    let v = s
        .host
        .update_posting_details(
            &mut tx,
            &channel,
            &json!({"topic":b.topic,"purpose":b.purpose,"posting_policy":b.posting_policy})
                .to_string(),
        )
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
struct View {
    open: bool,
}
async fn view(
    State(s): State<AppState>,
    a: Actor,
    Path(channel): Path<String>,
    Json(b): Json<View>,
) -> Result<Json<Value>, AppError> {
    a.require("channels:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.channel(&mut tx, &channel, false).await?;
    let v = s
        .host
        .set_open(
            &mut tx,
            &a.user.id,
            &channel,
            if b.open { "true" } else { "false" },
        )
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn views(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("channels:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    Ok(Json(json!(query(&mut tx,"SELECT json_build_object('channel_id',v.channel_id,'open',is_open)::text FROM conversation_views v JOIN channel_user cu ON cu.channel_id=v.channel_id AND cu.user_id=v.user_id WHERE v.user_id=$1",&[&a.user.id]).await?)))
}
async fn clear_history(
    State(s): State<AppState>,
    a: Actor,
    Path(channel): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("channels:manage")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.channel_manager(&mut tx, &s, &channel).await?;
    events::actor_context(&mut tx, &a.user.id).await?;
    let v = s
        .host
        .clear_history(&mut tx, &channel)
        .await?
        .ok_or_else(resource_not_found)?;
    if v["deleted"].as_u64().unwrap_or(0) > 0 {
        events::emit(
            &mut tx,
            "channel.history_changed",
            json!({"channel_id":channel,"deleted":v["deleted"]}),
            Some(&a.user.id),
            Some(&channel),
            None,
            None,
        )
        .await?;
    }
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    item_type: String,
    item_id: String,
    channel_id: Option<String>,
}
async fn item_channel(
    tx: &mut toasty::Transaction<'_>,
    a: &Actor,
    item: &Item,
) -> Result<String, AppError> {
    let row=match item.item_type.as_str(){
 "message"=>one(tx,"SELECT json_build_object('channel',channel_id)::text FROM messages WHERE id=$1 AND deleted_at IS NULL",&[&item.item_id]).await?,
 "channel"=>json!({"channel":item.item_id}),
 "file"=>{let v=one(tx,"SELECT json_build_object('channel',COALESCE(NULLIF($2,''),channel_id))::text FROM app_files WHERE id=$1 AND completed AND deleted_at IS NULL",&[&item.item_id,item.channel_id.as_deref().unwrap_or("")]).await?;one(tx,"SELECT '{}'::text FROM app_file_shares WHERE file_id=$1 AND channel_id=$2",&[&item.item_id,v["channel"].as_str().unwrap()]).await?;v},
 _=>return Err(AppError::BadRequest("Invalid item type".into()))};
    let channel = row["channel"].as_str().unwrap().to_owned();
    if item.channel_id.as_ref().is_some_and(|id| id != &channel) {
        return Err(AppError::NotFound("Item not in channel".into()));
    }
    a.channel(tx, &channel, false).await?;
    Ok(channel)
}
async fn pins(
    State(s): State<AppState>,
    a: Actor,
    Path(channel): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("pins:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.channel(&mut tx, &channel, false).await?;
    Ok(Json(json!(query(&mut tx,"SELECT row_to_json(p)::text FROM channel_pins p WHERE channel_id=$1 ORDER BY created_at",&[&channel]).await?)))
}
async fn add_pin(
    State(s): State<AppState>,
    a: Actor,
    Path(channel): Path<String>,
    Json(mut b): Json<Item>,
) -> Result<Json<Value>, AppError> {
    a.require("pins:write")?;
    if b.item_type == "channel" {
        return Err(AppError::BadRequest("Pin a message or file".into()));
    }
    b.channel_id = Some(channel.clone());
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.channel(&mut tx, &channel, true).await?;
    item_channel(&mut tx, &a, &b).await?;
    s.host
        .pin_item(&mut tx, &channel, &b.item_type, &b.item_id, &a.user.id)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn remove_pin(
    State(s): State<AppState>,
    a: Actor,
    Path((channel, kind, id)): Path<(String, String, String)>,
) -> Result<Json<Value>, AppError> {
    a.require("pins:write")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.channel(&mut tx, &channel, true).await?;
    s.host.unpin_item(&mut tx, &channel, &kind, &id).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn stars(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("stars:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(
        &mut tx,
        "SELECT row_to_json(i)::text FROM saved_items i WHERE user_id=$1 ORDER BY created_at",
        &[&a.user.id],
    )
    .await?;
    let mut visible = Vec::new();
    for row in rows {
        if let Some(c) = row["channel_id"].as_str() {
            match a.channel(&mut tx, c, false).await {
                Ok(_) => {}
                // 暗号化チャンネル（#358）の項目も、見えないものとして読み飛ばす。
                Err(AppError::NotFound(_))
                | Err(AppError::Coded {
                    code: "E2EE_APPS_FORBIDDEN",
                    ..
                }) => continue,
                Err(e) => return Err(e),
            }
        }
        visible.push(row);
    }
    Ok(Json(json!(visible)))
}
async fn add_star(
    State(s): State<AppState>,
    a: Actor,
    Json(b): Json<Item>,
) -> Result<Json<Value>, AppError> {
    a.require("stars:write")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let channel = item_channel(&mut tx, &a, &b).await?;
    s.host
        .save_item(&mut tx, &a.user.id, &b.item_type, &b.item_id, &channel)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn remove_star(
    State(s): State<AppState>,
    a: Actor,
    Path((kind, id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    a.require("stars:write")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    s.host.unsave_item(&mut tx, &a.user.id, &kind, &id).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}

async fn emoji_shortcodes(
    State(s): State<AppState>,
    _user: AuthUser,
) -> Result<Json<Value>, AppError> {
    Ok(Json(s.host.emoji_shortcodes().await?))
}
async fn emoji_accounts(
    State(s): State<AppState>,
    _user: AuthUser,
) -> Result<Json<Value>, AppError> {
    Ok(Json(s.host.emoji_accounts().await?))
}

async fn emoji_service(
    State(s): State<AppState>,
    _user: AuthUser,
) -> Result<Json<Value>, AppError> {
    Ok(Json(json!({"url":s.host.emoji_service_origin()?})))
}

async fn emoji_catalog(s: &AppState) -> Result<Value, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    Ok(json!(s.host.list_displayed(&mut tx).await?))
}

async fn emojis(
    State(s): State<AppState>,
    a: Actor,
    headers: axum::http::HeaderMap,
) -> Result<axum::response::Response, AppError> {
    use axum::response::IntoResponse;
    a.require("emoji:read")?;
    let catalog = emoji_catalog(&s).await?;
    if a.principal.is_some() {
        return Ok(Json(catalog).into_response());
    }
    Ok(s.host.conditional_json(&headers, catalog.to_string()))
}

// Scoped app credentials can lose access independently of the representation.
async fn app_emojis(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("emoji:read")?;
    Ok(Json(emoji_catalog(&s).await?))
}

/// 共有カタログを今すぐ再検証する。既存の60秒ゲートが最短間隔になり、現在のETagを返す。
async fn sync_emojis(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("emoji:read")?;
    s.host.sync_emojis().await?;
    let body = emoji_catalog(&s).await?.to_string();
    Ok(Json(json!({ "etag": s.host.json_etag(body.as_bytes()) })))
}
// Static upload routes must retain GET/DELETE for the valid shortcode `upload`.
async fn upload_named_emoji(s: State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    emoji(s, a, Path("upload".to_owned())).await
}
async fn sync_named_emoji(s: State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    emoji(s, a, Path("sync".to_owned())).await
}
async fn remove_sync_named_emoji(s: State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    remove_emoji(s, a, Path("sync".to_owned())).await
}
async fn remove_upload_named_emoji(s: State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    remove_emoji(s, a, Path("upload".to_owned())).await
}
async fn emoji(
    State(s): State<AppState>,
    a: Actor,
    Path(name): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("emoji:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    Ok(Json(
        s.host
            .resolve_displayed(&mut tx, &name)
            .await?
            .ok_or_else(|| AppError::NotFound("Emoji not found".into()))?,
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Emoji {
    name: String,
    url: String,
    previous_name: Option<String>,
    #[serde(default)]
    category: String,
    #[serde(default)]
    aliases: Vec<String>,
}
async fn put_emoji(
    State(s): State<AppState>,
    a: Actor,
    Json(mut b): Json<Emoji>,
) -> Result<Json<Value>, AppError> {
    a.require("emoji:write")?;
    s.host.emoji_writable()?;
    if b.name.is_empty()
        || b.name.len() > 64
        || !b
            .name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
    {
        return Err(AppError::BadRequest("Invalid emoji name".into()));
    }
    if !s.host.is_managed_emoji(&b.url) {
        return Err(AppError::BadRequest(
            "Upload the emoji image to object storage first".into(),
        ));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    if events::guest(&mut tx, &a.user.id).await? {
        return Err(AppError::Forbidden(
            "Guests cannot manage workspace emojis".into(),
        ));
    }
    let previous = b.previous_name.as_deref().unwrap_or(&b.name);
    if previous != b.name && !b.aliases.iter().any(|a| a == previous) {
        b.aliases.push(previous.to_owned());
    }
    validate_emoji_metadata(&mut tx, &b.name, previous, &b.category, &b.aliases).await?;
    let existing = query(
        &mut tx,
        "SELECT row_to_json(e)::text FROM workspace_emojis e WHERE name=$1 FOR UPDATE",
        &[previous],
    )
    .await?;
    if let Some(old) = existing.first()
        && old["created_by"] != a.user.id
    {
        a.admin(&mut tx, &s).await?;
    }
    if b.previous_name.is_some() && existing.is_empty() {
        return Err(AppError::NotFound("Emoji not found".into()));
    }
    if previous != b.name {
        if !query(
            &mut tx,
            "SELECT '{}'::text FROM workspace_emojis WHERE name=$1",
            &[&b.name],
        )
        .await?
        .is_empty()
        {
            return Err(AppError::BadRequest("Emoji name already exists".into()));
        }
        s.host.rename_emoji(&mut tx, previous, &b.name).await?;
    }
    let v = s
        .host
        .save_existing_image(
            &mut tx,
            &b.name,
            &b.url,
            &a.user.id,
            &b.category,
            &json!(b.aliases).to_string(),
        )
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn remove_emoji(
    State(s): State<AppState>,
    a: Actor,
    Path(name): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("emoji:write")?;
    s.host.emoji_writable()?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    if events::guest(&mut tx, &a.user.id).await? {
        return Err(AppError::Forbidden(
            "Guests cannot manage workspace emojis".into(),
        ));
    }
    let e = one(
        &mut tx,
        "SELECT row_to_json(e)::text FROM workspace_emojis e WHERE name=$1 FOR UPDATE",
        &[&name],
    )
    .await?;
    if e["created_by"] != a.user.id {
        a.admin(&mut tx, &s).await?;
    }
    s.host.remove_emoji(&mut tx, &name).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn workspace(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("workspace:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    Ok(Json(one(&mut tx,"SELECT json_build_object('name',name,'preferences',preferences::jsonb,'profile_fields',profile_fields::jsonb)::text FROM workspace_settings WHERE id='workspace'",&[]).await?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Workspace {
    name: Option<String>,
    preferences: Option<Value>,
    profile_fields: Option<Value>,
}
async fn update_workspace(
    State(s): State<AppState>,
    a: Actor,
    Json(b): Json<Workspace>,
) -> Result<Json<Value>, AppError> {
    a.require("workspace:write")?;
    if let Some(n) = &b.name {
        events::text(n, 80)?;
        if n.trim().is_empty() {
            return Err(AppError::BadRequest("Workspace name is empty".into()));
        }
    }
    if let Some(p) = &b.preferences {
        events::object(p)?;
    }
    if let Some(fields) = &b.profile_fields {
        let fields = fields
            .as_array()
            .filter(|f| f.len() <= 50)
            .ok_or_else(|| AppError::BadRequest("Expected at most 50 profile fields".into()))?;
        let mut ids = std::collections::HashSet::new();
        for f in fields {
            let id = f["id"]
                .as_str()
                .ok_or_else(|| AppError::BadRequest("Profile field requires id".into()))?;
            let label = f["label"]
                .as_str()
                .ok_or_else(|| AppError::BadRequest("Profile field requires label".into()))?;
            events::text(id, 64)?;
            events::text(label, 100)?;
            if id.is_empty()
                || !ids.insert(id)
                || !matches!(f["type"].as_str(), Some("text" | "number" | "boolean"))
            {
                return Err(AppError::BadRequest(
                    "Invalid profile field definition".into(),
                ));
            }
        }
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.admin(&mut tx, &s).await?;
    let body = json!({"name":b.name,"preferences":b.preferences,"fields":b.profile_fields});
    let v = s
        .host
        .update_workspace(&mut tx, &body.to_string())
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn groups(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("usergroups:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    Ok(Json(json!(
        query(
            &mut tx,
            "SELECT row_to_json(g)::text FROM usergroups g ORDER BY name",
            &[]
        )
        .await?
    )))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Group {
    name: String,
    handle: String,
    #[serde(default)]
    description: String,
    #[serde(default = "yes")]
    active: bool,
}
fn yes() -> bool {
    true
}
impl Group {
    fn validate(&self) -> Result<(), AppError> {
        events::text(&self.name, 80)?;
        events::text(&self.description, 1000)?;
        if self.name.trim().is_empty()
            || self.handle.is_empty()
            || self.handle.len() > 80
            || !self
                .handle
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_-".contains(&c))
        {
            return Err(AppError::BadRequest(
                "Invalid usergroup name or handle".into(),
            ));
        }
        Ok(())
    }
}
async fn create_group(
    State(s): State<AppState>,
    a: Actor,
    Json(b): Json<Group>,
) -> Result<Json<Value>, AppError> {
    a.require("usergroups:write")?;
    b.validate()?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.admin(&mut tx, &s).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let v = s
        .host
        .create_group(
            &mut tx,
            &id,
            &b.name,
            &b.handle,
            &b.description,
            if b.active { "true" } else { "false" },
            &a.user.id,
        )
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn update_group(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<Group>,
) -> Result<Json<Value>, AppError> {
    a.require("usergroups:write")?;
    b.validate()?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.admin(&mut tx, &s).await?;
    let v = s
        .host
        .update_group(
            &mut tx,
            &id,
            &b.name,
            &b.handle,
            &b.description,
            if b.active { "true" } else { "false" },
        )
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn group_members(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("usergroups:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    one(
        &mut tx,
        "SELECT '{}'::text FROM usergroups WHERE id=$1",
        &[&id],
    )
    .await?;
    Ok(Json(json!(query(&mut tx,"SELECT json_build_object('user_id',user_id)::text FROM usergroup_members WHERE group_id=$1 ORDER BY user_id",&[&id]).await?)))
}
async fn set_group_members(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(users): Json<Vec<String>>,
) -> Result<Json<Value>, AppError> {
    a.require("usergroups:write")?;
    if users.len() > 1000
        || users.iter().collect::<std::collections::HashSet<_>>().len() != users.len()
    {
        return Err(AppError::BadRequest("At most 1000 unique members".into()));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.admin(&mut tx, &s).await?;
    one(
        &mut tx,
        "SELECT '{}'::text FROM usergroups WHERE id=$1 FOR UPDATE",
        &[&id],
    )
    .await?;
    for user in &users {
        one(
            &mut tx,
            "SELECT '{}'::text FROM users WHERE id=$1 AND NOT is_bot AND NOT is_deactivated",
            &[user],
        )
        .await?;
    }
    s.host.replace_group_members(&mut tx, &id, &users).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn invites(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("invites:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let admin = s
        .host
        .is_workspace_admin(&mut tx, &a.user.id, s.dev_auth_enabled)
        .await?;
    Ok(Json(json!(query(&mut tx,"SELECT row_to_json(i)::text FROM workspace_invite_requests i WHERE requested_by=$1 OR $2::boolean ORDER BY created_at DESC LIMIT 100",&[&a.user.id,if admin||a.principal.as_ref().is_some_and(|p|!p.delegated){"true"}else{"false"}]).await?)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invite {
    email: String,
    channel_id: Option<String>,
}
async fn invite(
    State(s): State<AppState>,
    a: Actor,
    Json(b): Json<Invite>,
) -> Result<Json<Value>, AppError> {
    a.require("invites:write")?;
    if b.email.len() > 254 || !b.email.contains('@') || b.email.chars().any(char::is_whitespace) {
        return Err(AppError::BadRequest("Invalid email".into()));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    if events::guest(&mut tx, &a.user.id).await? {
        return Err(AppError::Forbidden(
            "Guests cannot request invitations".into(),
        ));
    }
    if let Some(c) = &b.channel_id {
        a.channel(&mut tx, c, true).await?;
    }
    let id = uuid::Uuid::new_v4().to_string();
    let v = s
        .host
        .request_invite(
            &mut tx,
            &id,
            &b.email,
            &a.user.id,
            b.channel_id.as_deref().unwrap_or(""),
        )
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
struct Resolution {
    status: String,
}
async fn resolve_invite(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<Resolution>,
) -> Result<Json<Value>, AppError> {
    a.require("invites:write")?;
    if !matches!(b.status.as_str(), "approved" | "rejected") {
        return Err(AppError::BadRequest("Invalid resolution".into()));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    a.admin(&mut tx, &s).await?;
    let v = s
        .host
        .resolve_invite(&mut tx, &id, &b.status, &a.user.id)
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn reminders(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("reminders:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    Ok(Json(json!(query(&mut tx,"SELECT row_to_json(r)::text FROM user_reminders r WHERE user_id=$1 ORDER BY due_at LIMIT 500",&[&a.user.id]).await?)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reminder {
    content: String,
    due_at: String,
    channel_id: Option<String>,
}
async fn create_reminder(
    State(s): State<AppState>,
    a: Actor,
    Json(b): Json<Reminder>,
) -> Result<Json<Value>, AppError> {
    a.require("reminders:write")?;
    events::text(&b.content, 4000)?;
    if b.content.trim().is_empty() {
        return Err(AppError::BadRequest("Reminder is empty".into()));
    }
    let due = timestamp(&json!(b.due_at))?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    if let Some(c) = &b.channel_id {
        a.channel(&mut tx, c, false).await?;
    }
    let id = uuid::Uuid::new_v4().to_string();
    let v = s
        .host
        .schedule_reminder(
            &mut tx,
            &id,
            &a.user.id,
            b.channel_id.as_deref().unwrap_or(""),
            &b.content,
            &due,
        )
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn complete_reminder(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("reminders:write")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let v = s
        .host
        .complete_reminder(&mut tx, &id, &a.user.id)
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn remove_reminder(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("reminders:write")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    s.host.remove_reminder(&mut tx, &id, &a.user.id).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn metadata(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<Value>,
) -> Result<Json<Value>, AppError> {
    a.require("metadata:write")?;
    events::object(&b)?;
    message_metadata(s, a, id, Some(b)).await
}
async fn remove_metadata(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("metadata:write")?;
    message_metadata(s, a, id, None).await
}
async fn message_metadata(
    s: AppState,
    a: Actor,
    id: String,
    data: Option<Value>,
) -> Result<Json<Value>, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let m = s.host.message(&mut tx, id.as_str()).await?;
    a.channel(&mut tx, &m.channel_id, true).await?;
    if m.user_id != a.user.id || m.deleted {
        return Err(AppError::Forbidden(
            "Only the message author may change metadata".into(),
        ));
    }
    let v = s
        .host
        .set_metadata(
            &mut tx,
            &id,
            &data.map(|v| v.to_string()).unwrap_or_default(),
        )
        .await?
        .ok_or_else(resource_not_found)?;
    if let Some(p) = &a.principal {
        p.recheck_channel_write(&mut tx, &m.channel_id, &["metadata:write"])
            .await?;
    } else {
        a.channel(&mut tx, &m.channel_id, true).await?;
    }
    tx.commit().await?;
    Ok(Json(v))
}

async fn target_app(
    tx: &mut toasty::Transaction<'_>,
    a: &Actor,
    id: &str,
    channel: Option<&str>,
) -> Result<Value, AppError> {
    let v=one(tx,"SELECT json_build_object('id',i.id,'app_id',a.id,'bot',a.bot_user_id,'manifest',i.manifest::jsonb,'scopes',i.scopes::jsonb)::text FROM app_installations i JOIN apps a ON a.id=i.app_id WHERE a.id=$1 AND i.active AND a.status='installed' AND a.deleted_at IS NULL",&[id]).await?;
    if let Some(channel) = channel {
        a.channel(tx, channel, false).await?;
        one(
            tx,
            "SELECT '{}'::text FROM channel_user WHERE channel_id=$1 AND user_id=$2",
            &[channel, v["bot"].as_str().unwrap()],
        )
        .await?;
    }
    Ok(v)
}
async fn callback(
    tx: &mut toasty::Transaction<'_>,
    a: &Actor,
    installation: &str,
    kind: &str,
    channel: Option<&str>,
    mut data: Value,
) -> Result<(), AppError> {
    let trigger = secret("zoo_trigger_");
    let response = secret("zoo_response_");
    toasty::sql::statement("INSERT INTO app_ui(id,installation_id,user_id,channel_id,kind,expires_at) VALUES($1,$2,$3,NULLIF($4,''),'trigger',now()+interval '3 seconds')").bind(trigger.as_str()).bind(installation).bind(a.user.id.as_str()).bind(channel.unwrap_or("")).exec(tx).await?;
    toasty::sql::statement("INSERT INTO app_responses(token_hash,installation_id,user_id,channel_id,expires_at) VALUES($1,$2,$3,NULLIF($4,''),now()+interval '15 minutes')").bind(hash(&response)).bind(installation).bind(a.user.id.as_str()).bind(channel.unwrap_or("")).exec(tx).await?;
    data["trigger_id"] = json!(trigger);
    data["response_path"] = json!(format!("/api/app-responses/{response}"));
    data["user_id"] = json!(a.user.id);
    events::emit(
        tx,
        kind,
        data,
        Some(&a.user.id),
        channel,
        None,
        Some(installation),
    )
    .await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Session {
    app_id: Option<String>,
    user_id: String,
    channel_id: String,
    parent_id: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default = "empty_object")]
    context: Value,
}
fn empty_object() -> Value {
    json!({})
}
async fn create_session(
    State(s): State<AppState>,
    a: Actor,
    Json(b): Json<Session>,
) -> Result<Json<Value>, AppError> {
    a.require("assistant:write")?;
    events::text(&b.title, 200)?;
    events::object(&b.context)?;
    let app_id = if let Some(p) = &a.principal {
        if b.app_id.as_ref().is_some_and(|id| id != &p.app_id) {
            return Err(AppError::Forbidden("Use your own App".into()));
        }
        p.app_id.as_str()
    } else {
        b.app_id
            .as_deref()
            .ok_or_else(|| AppError::BadRequest("app_id required".into()))?
    };
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let app = target_app(&mut tx, &a, app_id, Some(&b.channel_id)).await?;
    if !app["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "assistant:write")
    {
        return Err(AppError::Forbidden(
            "App has no assistant capability".into(),
        ));
    }
    if a.principal.as_ref().is_none_or(|p| p.delegated) && b.user_id != a.user.id {
        return Err(AppError::Forbidden("Use your own session".into()));
    }
    one(
        &mut tx,
        "SELECT '{}'::text FROM channel_user WHERE channel_id=$1 AND user_id=$2",
        &[&b.channel_id, &b.user_id],
    )
    .await?;
    if let Some(parent) = &b.parent_id {
        one(&mut tx,"SELECT '{}'::text FROM messages WHERE id=$1 AND channel_id=$2 AND parent_id IS NULL AND deleted_at IS NULL",&[parent,&b.channel_id]).await?;
    }
    let id = uuid::Uuid::new_v4().to_string();
    let v = s
        .host
        .open_assistant_session(
            &mut tx,
            &id,
            app["id"].as_str().unwrap(),
            &b.user_id,
            &a.user.id,
            &b.channel_id,
            b.parent_id.as_deref().unwrap_or(""),
            &b.title,
            &b.context.to_string(),
        )
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
async fn sessions(State(s): State<AppState>, a: Actor) -> Result<Json<Value>, AppError> {
    a.require("assistant:write")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"SELECT json_build_object('id',s.id,'app_id',i.app_id,'user_id',s.user_id,'channel_id',s.channel_id,'parent_id',s.parent_id,'title',s.title,'context',s.context::jsonb,'state',s.state)::text FROM assistant_sessions s JOIN app_installations i ON i.id=s.installation_id WHERE (s.user_id=$1 OR i.id=NULLIF($2,'')) AND ($3='' OR i.app_id=$3) ORDER BY s.created_at DESC LIMIT 100",&[&a.user.id,a.principal.as_ref().filter(|p|!p.delegated).map(|p|p.installation_id.as_str()).unwrap_or(""),a.principal.as_ref().map(|p|p.app_id.as_str()).unwrap_or("")]).await?;
    let mut visible = Vec::new();
    for row in rows {
        match a
            .channel(&mut tx, row["channel_id"].as_str().unwrap(), false)
            .await
        {
            Ok(_) => visible.push(row),
            // 暗号化チャンネル（#358）の項目も、見えないものとして読み飛ばす。
            Err(AppError::NotFound(_))
            | Err(AppError::Coded {
                code: "E2EE_APPS_FORBIDDEN",
                ..
            }) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(Json(json!(visible)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SessionUpdate {
    title: Option<String>,
    context: Option<Value>,
    state: Option<String>,
}
async fn update_session(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<SessionUpdate>,
) -> Result<Json<Value>, AppError> {
    a.require("assistant:write")?;
    if let Some(title) = &b.title {
        events::text(title, 200)?;
    }
    if let Some(ctx) = &b.context {
        events::object(ctx)?;
    }
    if b.state.as_deref().is_some_and(|s| s != "stopped") {
        return Err(AppError::BadRequest("Sessions may only be stopped".into()));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let old = one(
        &mut tx,
        "SELECT row_to_json(s)::text FROM assistant_sessions s WHERE id=$1 FOR UPDATE",
        &[&id],
    )
    .await?;
    if a.principal
        .as_ref()
        .is_some_and(|p| old["installation_id"] != p.installation_id)
    {
        return Err(AppError::NotFound("Session not found".into()));
    }
    if old["user_id"] != a.user.id
        && !a
            .principal
            .as_ref()
            .is_some_and(|p| !p.delegated && old["installation_id"] == p.installation_id)
    {
        return Err(AppError::NotFound("Session not found".into()));
    }
    a.channel(&mut tx, old["channel_id"].as_str().unwrap(), false)
        .await?;
    let body = json!({"title":b.title,"context":b.context,"state":b.state});
    let v = s
        .host
        .update_assistant_session(&mut tx, &id, &body.to_string(), &a.user.id)
        .await?
        .ok_or_else(resource_not_found)?;
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Context {
    channel_id: Option<String>,
    context: Value,
}
async fn context(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<Context>,
) -> Result<Json<Value>, AppError> {
    a.require("assistant:write")?;
    events::object(&b.context)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let app = target_app(&mut tx, &a, &id, b.channel_id.as_deref()).await?;
    if !app["scopes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "assistant:write")
    {
        return Err(AppError::Forbidden(
            "App has no assistant capability".into(),
        ));
    }
    toasty::sql::statement("INSERT INTO app_view_contexts(installation_id,user_id,channel_id,context) VALUES($1,$2,NULLIF($3,''),$4) ON CONFLICT(installation_id,user_id) DO UPDATE SET channel_id=EXCLUDED.channel_id,context=EXCLUDED.context").bind(app["id"].as_str().unwrap()).bind(a.user.id).bind(b.channel_id.unwrap_or_default()).bind(b.context.to_string()).exec(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn connection(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("users:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let app = target_app(&mut tx, &a, &id, None).await?;
    let rows=query(&mut tx,"SELECT json_build_object('state',state)::text FROM app_user_connections WHERE installation_id=$1 AND user_id=$2",&[app["id"].as_str().unwrap(),&a.user.id]).await?;
    Ok(Json(
        rows.into_iter()
            .next()
            .unwrap_or_else(|| json!({"state":"disconnected"})),
    ))
}
#[derive(Deserialize)]
struct Connection {
    connect: bool,
    channel_id: Option<String>,
}
async fn request_connection(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<Connection>,
) -> Result<Json<Value>, AppError> {
    a.require("users:write")?;
    if a.principal.as_ref().is_some_and(|p| !p.delegated) {
        return Err(AppError::Forbidden(
            "A human user must request their connection".into(),
        ));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let app = target_app(&mut tx, &a, &id, b.channel_id.as_deref()).await?;
    if app["manifest"]["user_connections"] != true {
        return Err(AppError::BadRequest(
            "App does not offer user connections".into(),
        ));
    }
    let requested = if b.connect {
        "requested"
    } else {
        "disconnected"
    };
    let old=query(&mut tx,"SELECT to_json(state)::text FROM app_user_connections WHERE installation_id=$1 AND user_id=$2 FOR UPDATE",&[app["id"].as_str().unwrap(),&a.user.id]).await?;
    let changed = old.first().is_none_or(|v| v.as_str() != Some(requested));
    toasty::sql::statement("INSERT INTO app_user_connections VALUES($1,$2,$3) ON CONFLICT(installation_id,user_id) DO UPDATE SET state=EXCLUDED.state").bind(app["id"].as_str().unwrap()).bind(a.user.id.as_str()).bind(requested).exec(&mut tx).await?;
    if changed {
        callback(
            &mut tx,
            &a,
            app["id"].as_str().unwrap(),
            "user.connection_requested",
            b.channel_id.as_deref(),
            json!({"subtype":if b.connect{"connect"}else{"disconnect"}}),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"state":requested})))
}
#[derive(Deserialize)]
struct ConfirmConnection {
    connected: bool,
}
async fn confirm_connection(
    State(s): State<AppState>,
    p: Principal,
    Path(user): Path<String>,
    Json(b): Json<ConfirmConnection>,
) -> Result<Json<Value>, AppError> {
    p.require("users:write")?;
    if p.delegated {
        return Err(AppError::Forbidden(
            "Use a bot token to confirm external connections".into(),
        ));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let v=one(&mut tx,"UPDATE app_user_connections SET state=$3 WHERE installation_id=$1 AND user_id=$2 AND ($3='disconnected' OR state IN('requested','connected')) RETURNING json_build_object('state',state)::text",&[&p.installation_id,&user,if b.connected{"connected"}else{"disconnected"}]).await?;
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Function {
    channel_id: Option<String>,
    #[serde(default = "empty_object")]
    inputs: Value,
    id: Option<String>,
}
async fn function(
    State(s): State<AppState>,
    a: Actor,
    Path((id, name)): Path<(String, String)>,
    Json(b): Json<Function>,
) -> Result<Json<Value>, AppError> {
    a.require("functions:execute")?;
    events::object(&b.inputs)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let app = target_app(&mut tx, &a, &id, b.channel_id.as_deref()).await?;
    if !app["manifest"]["functions"]
        .as_array()
        .is_some_and(|f| f.iter().any(|f| f == &name))
    {
        return Err(AppError::NotFound("Function not registered".into()));
    }
    let execution = b.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    uuid::Uuid::parse_str(&execution)
        .map_err(|_| AppError::BadRequest("Invalid execution id".into()))?;
    let rows = query(
        &mut tx,
        "SELECT row_to_json(e)::text FROM app_function_executions e WHERE id=$1 FOR UPDATE",
        &[&execution],
    )
    .await?;
    if let Some(old) = rows.first() {
        if old["installation_id"] != app["id"]
            || old["actor_id"] != a.user.id
            || old["name"] != name
            || old["inputs"].as_str() != Some(&b.inputs.to_string())
            || old["channel_id"].as_str() != b.channel_id.as_deref()
        {
            return Err(AppError::Conflict("Execution id already used".into()));
        }
        return Ok(Json(old.clone()));
    }
    let v=one(&mut tx,"INSERT INTO app_function_executions(id,installation_id,actor_id,channel_id,name,inputs) VALUES($1,$2,$3,NULLIF($4,''),$5,$6) RETURNING row_to_json(app_function_executions)::text",&[&execution,app["id"].as_str().unwrap(),&a.user.id,b.channel_id.as_deref().unwrap_or(""),&name,&b.inputs.to_string()]).await?;
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FunctionResult {
    outputs: Option<Value>,
    error: Option<String>,
}
async fn complete_function(
    State(s): State<AppState>,
    p: Principal,
    Path(id): Path<String>,
    Json(b): Json<FunctionResult>,
) -> Result<Json<Value>, AppError> {
    p.require("functions:execute")?;
    if let Some(v) = &b.outputs {
        events::object(v)?;
    }
    if let Some(e) = &b.error {
        events::text(e, 2000)?;
    }
    if b.outputs.is_some() == b.error.is_some() {
        return Err(AppError::BadRequest("Supply outputs or error".into()));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let old=one(&mut tx,"SELECT row_to_json(e)::text FROM app_function_executions e WHERE id=$1 AND installation_id=$2 FOR UPDATE",&[&id,&p.installation_id]).await?;
    if let Some(c) = old["channel_id"].as_str() {
        p.channel(&mut tx, c, false).await?;
    }
    let outputs = b.outputs.map(|v| v.to_string()).unwrap_or_default();
    let error = b.error.unwrap_or_default();
    if old["state"] != "pending" {
        if old["outputs"].as_str().unwrap_or("") != outputs
            || old["error"].as_str().unwrap_or("") != error
        {
            return Err(AppError::Conflict(
                "Function result already recorded".into(),
            ));
        }
        return Ok(Json(old));
    }
    let v=one(&mut tx,"UPDATE app_function_executions SET outputs=NULLIF($2,''),error=NULLIF($3,''),state=CASE WHEN $3='' THEN 'completed' ELSE 'failed' END WHERE id=$1 RETURNING row_to_json(app_function_executions)::text",&[&id,&outputs,&error]).await?;
    tx.commit().await?;
    Ok(Json(v))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entity {
    kind: String,
    url: String,
    message_id: String,
    channel_id: String,
    cursor: Option<String>,
    thread_root_id: Option<String>,
    limit: Option<u32>,
}
async fn entity(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<Entity>,
) -> Result<Json<Value>, AppError> {
    a.require("links:write")?;
    if !matches!(b.kind.as_str(), "details" | "comments")
        || b.limit.is_some_and(|n| n == 0 || n > 100)
    {
        return Err(AppError::BadRequest("Invalid entity request".into()));
    }
    if let Some(c) = &b.cursor {
        events::text(c, 2000)?;
    }
    if let Some(c) = &b.thread_root_id {
        events::text(c, 200)?;
    }
    validate_https(&b.url)?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let app = target_app(&mut tx, &a, &id, Some(&b.channel_id)).await?;
    one(&mut tx,"SELECT '{}'::text FROM app_link_unfurls u JOIN messages m ON m.id=u.message_id WHERE u.installation_id=$1 AND u.message_id=$2 AND u.url=$3 AND m.channel_id=$4 AND m.deleted_at IS NULL",&[app["id"].as_str().unwrap(),&b.message_id,&b.url,&b.channel_id]).await?;
    callback(&mut tx,&a,app["id"].as_str().unwrap(),if b.kind=="details"{"entity.details_requested"}else{"entity.comments_requested"},Some(&b.channel_id),json!({"url":b.url,"message_id":b.message_id,"cursor":b.cursor,"limit":b.limit.unwrap_or(100),"thread_root_id":b.thread_root_id})).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}

fn file_public_data(row: &Value, channel: &str) -> Value {
    json!({"id":row["id"],"name":row["name"],"description":row["description"],"content_type":row["content_type"],"size_bytes":row["size_bytes"],"channel_id":channel,"public":!row["public_token_hash"].is_null()})
}
async fn readable_file(
    tx: &mut toasty::Transaction<'_>,
    a: &Actor,
    id: &str,
) -> Result<(Value, String), AppError> {
    let f=one(tx,"SELECT row_to_json(f)::text FROM app_files f WHERE id=$1 AND completed AND deleted_at IS NULL",&[id]).await?;
    let shares=query(tx,"SELECT json_build_object('channel',channel_id)::text FROM app_file_shares WHERE file_id=$1 ORDER BY channel_id",&[id]).await?;
    for share in shares {
        let c = share["channel"].as_str().unwrap();
        match a.channel(tx, c, false).await {
            Ok(_) => return Ok((f, c.to_owned())),
            // 暗号化チャンネル（#358）の項目も、見えないものとして読み飛ばす。
            Err(AppError::NotFound(_))
            | Err(AppError::Coded {
                code: "E2EE_APPS_FORBIDDEN",
                ..
            }) => {}
            Err(e) => return Err(e),
        }
    }
    Err(AppError::NotFound("File not found".into()))
}
async fn writable_file(
    tx: &mut toasty::Transaction<'_>,
    a: &Actor,
    s: &AppState,
    id: &str,
) -> Result<Value, AppError> {
    let (f, c) = readable_file(tx, a, id).await?;
    a.channel(tx, &c, true).await?;
    if f["user_id"] != a.user.id
        && !a
            .principal
            .as_ref()
            .is_some_and(|p| !p.delegated && f["installation_id"] == p.installation_id)
    {
        a.admin(tx, s).await?;
    }
    one(
        tx,
        "SELECT '{}'::text FROM app_files WHERE id=$1 FOR UPDATE",
        &[id],
    )
    .await?;
    Ok(f)
}
async fn file(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("files:read")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let (f, c) = readable_file(&mut tx, &a, &id).await?;
    Ok(Json(file_public_data(&f, &c)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileUpdate {
    name: Option<String>,
    description: Option<String>,
}
async fn update_file(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<FileUpdate>,
) -> Result<Json<Value>, AppError> {
    a.require("files:write")?;
    if let Some(name) = &b.name {
        events::text(name, 255)?;
        if name.trim().is_empty() {
            return Err(AppError::BadRequest("File name is empty".into()));
        }
    }
    if let Some(desc) = &b.description {
        events::text(desc, 4000)?;
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let old = writable_file(&mut tx, &a, &s, &id).await?;
    let v=one(&mut tx,"UPDATE app_files SET name=COALESCE($2::jsonb->>'name',name),description=COALESCE($2::jsonb->>'description',description) WHERE id=$1 RETURNING row_to_json(app_files)::text",&[&id,&json!({"name":b.name,"description":b.description}).to_string()]).await?;
    tx.commit().await?;
    Ok(Json(file_public_data(
        &v,
        old["channel_id"].as_str().unwrap(),
    )))
}
async fn delete_file(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    a.require("files:write")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    writable_file(&mut tx, &a, &s, &id).await?;
    toasty::sql::statement(
        "UPDATE app_files SET deleted_at=now(),public_token_hash=NULL WHERE id=$1",
    )
    .bind(id)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize)]
struct FileShare {
    channel_id: String,
}
async fn share_file(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<FileShare>,
) -> Result<Json<Value>, AppError> {
    a.require("files:share")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    writable_file(&mut tx, &a, &s, &id).await?;
    a.channel(&mut tx, &b.channel_id, true).await?;
    toasty::sql::statement("INSERT INTO app_file_shares VALUES($1,$2,$3) ON CONFLICT DO NOTHING")
        .bind(id)
        .bind(b.channel_id)
        .bind(a.user.id)
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
async fn unshare_file(
    State(s): State<AppState>,
    a: Actor,
    Path((id, channel)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    a.require("files:share")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    writable_file(&mut tx, &a, &s, &id).await?;
    a.channel(&mut tx, &channel, true).await?;
    if one(
        &mut tx,
        "SELECT json_build_object('count',count(*))::text FROM app_file_shares WHERE file_id=$1",
        &[&id],
    )
    .await?["count"]
        .as_u64()
        .unwrap_or(0)
        <= 1
    {
        return Err(AppError::BadRequest(
            "Delete the file instead of removing its last share".into(),
        ));
    }
    toasty::sql::statement("DELETE FROM app_file_shares WHERE file_id=$1 AND channel_id=$2")
        .bind(id)
        .bind(channel)
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize)]
struct FilePublic {
    public: bool,
}
async fn public_file(
    State(s): State<AppState>,
    a: Actor,
    Path(id): Path<String>,
    Json(b): Json<FilePublic>,
) -> Result<Json<Value>, AppError> {
    a.require("files:share")?;
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    writable_file(&mut tx, &a, &s, &id).await?;
    let token = if b.public {
        secret("zoo_file_")
    } else {
        String::new()
    };
    let digest = if b.public {
        hash(&token)
    } else {
        String::new()
    };
    toasty::sql::statement("UPDATE app_files SET public_token_hash=NULLIF($2,'') WHERE id=$1")
        .bind(id)
        .bind(digest)
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    Ok(Json(
        json!({"public":b.public,"path":if b.public{Some(format!("/api/public-files/{token}"))}else{None}}),
    ))
}
async fn public_download(
    State(s): State<AppState>,
    Path(token): Path<String>,
) -> Result<axum::response::Redirect, AppError> {
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    let f=one(&mut tx,"SELECT row_to_json(f)::text FROM app_files f WHERE public_token_hash=$1 AND completed AND deleted_at IS NULL AND EXISTS(SELECT 1 FROM app_installations i JOIN apps a ON a.id=i.app_id WHERE i.id=f.installation_id AND i.active AND a.status='installed' AND a.deleted_at IS NULL)",&[&hash(&token)]).await?;
    let value = super::files::signed_download(&f)?.0;
    Ok(axum::response::Redirect::temporary(
        value["url"].as_str().unwrap(),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmojiUpload {
    name: String,
    previous_name: Option<String>,
    #[serde(default)]
    category: String,
    #[serde(default)]
    aliases: Vec<String>,
    content_type: String,
    data: String,
}
async fn upload_emoji(
    State(s): State<AppState>,
    a: Actor,
    Json(mut b): Json<EmojiUpload>,
) -> Result<Json<Value>, AppError> {
    use base64::Engine;
    a.require("emoji:write")?;
    s.host.emoji_writable()?;
    if b.name.is_empty()
        || b.name.len() > 64
        || !b
            .name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
    {
        return Err(AppError::BadRequest("Invalid emoji name".into()));
    }
    if !matches!(
        b.content_type.as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) {
        return Err(AppError::BadRequest("Unsupported emoji image".into()));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&b.data)
        .map_err(|_| AppError::BadRequest("Invalid image data".into()))?;
    if bytes.is_empty()
        || bytes.len() > 2 * 1024 * 1024
        || bytes.len() as u64 > s.host.max_file_size()
    {
        return Err(AppError::BadRequest(
            "Emoji image must be between 1 byte and 2 MiB".into(),
        ));
    }
    // Only passive raster formats are accepted, including animated GIF/WebP; no square crop.
    let valid = match b.content_type.as_str() {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    if !valid {
        return Err(AppError::BadRequest(
            "Image format does not match content type".into(),
        ));
    }
    let mut db = s.db.clone();
    let mut tx = db.transaction().await?;
    if events::guest(&mut tx, &a.user.id).await? {
        return Err(AppError::Forbidden(
            "Guests cannot manage workspace emojis".into(),
        ));
    }
    let previous = b.previous_name.as_deref().unwrap_or(&b.name);
    if previous != b.name && !b.aliases.iter().any(|a| a == previous) {
        b.aliases.push(previous.to_owned());
    }
    validate_emoji_metadata(&mut tx, &b.name, previous, &b.category, &b.aliases).await?;
    let old = query(
        &mut tx,
        "SELECT row_to_json(e)::text FROM workspace_emojis e WHERE name=$1",
        &[previous],
    )
    .await?;
    if b.previous_name.is_some() && old.is_empty() {
        return Err(AppError::NotFound("Emoji not found".into()));
    }
    if old.first().is_some_and(|e| e["created_by"] != a.user.id) {
        a.admin(&mut tx, &s).await?;
    }
    if previous != b.name
        && !query(
            &mut tx,
            "SELECT '{}'::text FROM workspace_emojis WHERE name=$1",
            &[&b.name],
        )
        .await?
        .is_empty()
    {
        return Err(AppError::BadRequest("Emoji name already exists".into()));
    }
    let image = s.host.upload_emoji(&b.content_type, bytes).await?;
    let result = async {
        // Recheck the
        // mutable ownership/name conditions after the S3 upload and row lock.
        let current = query(
            &mut tx,
            "SELECT row_to_json(e)::text FROM workspace_emojis e WHERE name=$1 FOR UPDATE",
            &[previous],
        )
        .await?;
        if b.previous_name.is_some() && current.is_empty() {
            return Err(AppError::NotFound("Emoji not found".into()));
        }
        if current
            .first()
            .is_some_and(|e| e["created_by"] != a.user.id)
        {
            a.admin(&mut tx, &s).await?;
        }
        if previous != b.name
            && !query(
                &mut tx,
                "SELECT '{}'::text FROM workspace_emojis WHERE name=$1",
                &[&b.name],
            )
            .await?
            .is_empty()
        {
            return Err(AppError::BadRequest("Emoji name already exists".into()));
        }

        if previous != b.name {
            s.host.rename_emoji(&mut tx, previous, &b.name).await?;
        }
        let value = image
            .save(
                &mut tx,
                &b.name,
                &a.user.id,
                &b.category,
                &json!(b.aliases).to_string(),
            )
            .await?
            .ok_or_else(resource_not_found)?;
        tx.commit().await?;
        Ok::<_, AppError>(value)
    }
    .await;
    if result.is_err() {
        image.discard().await;
    }
    result.map(Json)
}
async fn emoji_image(
    State(s): State<AppState>,
    Path(id): Path<String>,
    request: axum::extract::Request,
) -> Result<axum::response::Response, AppError> {
    s.host.emoji_image(id, request).await
}

async fn validate_emoji_metadata(
    tx: &mut toasty::Transaction<'_>,
    name: &str,
    previous: &str,
    category: &str,
    aliases: &[String],
) -> Result<(), AppError> {
    if category.chars().count() > 100
        || category.chars().any(char::is_control)
        || aliases.len() > 32
        || aliases.iter().any(|a| {
            a.is_empty()
                || a.trim() != a
                || a.chars().count() > 100
                || a.chars().any(char::is_control)
                || a.contains(':')
        })
    {
        return Err(AppError::BadRequest(
            "Invalid emoji category or aliases".into(),
        ));
    }
    // Serialize registry edits so names and aliases cannot race each other.
    query(tx,"SELECT '{}'::text FROM (SELECT pg_advisory_xact_lock(hashtextextended('workspace-emojis',0))) locked",&[]).await?;
    let existing = query(
        tx,
        "SELECT row_to_json(e)::text FROM workspace_emojis e WHERE name<>$1 AND name<>$2",
        &[previous, name],
    )
    .await?;
    for e in existing {
        let other = e["name"].as_str().unwrap_or("");
        let other_aliases = e["aliases"].as_array();
        if aliases.iter().any(|a| a == other)
            || other_aliases.is_some_and(|values| {
                values
                    .iter()
                    .any(|v| v == name || aliases.iter().any(|a| v == a.as_str()))
            })
        {
            return Err(AppError::BadRequest(
                "Emoji name or alias already exists".into(),
            ));
        }
    }
    Ok(())
}

fn resource_not_found() -> AppError {
    AppError::NotFound("App resource not found".into())
}
