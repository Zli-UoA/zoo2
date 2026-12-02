//! Approval and Like side effects share a transaction with their durable delivery and notification.
use super::*;
use crate::auth::AuthUser;
use axum::{
    Json, Router,
    extract::{Query, State},
    routing::{get, post},
};
use serde::Deserialize;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/activitypub/follows/respond", post(respond))
        .route("/api/activitypub/reactions", post(like).delete(unlike))
        .route("/api/activitypub/notifications", get(notifications))
        .route(
            "/api/activitypub/notifications/entries",
            post(notification_entries),
        )
        .route("/api/activitypub/notifications/read", post(read))
}

pub(crate) use crate::notifications::create_federated_notification as notify;

fn activity_id() -> Result<String, AppError> {
    Ok(format!(
        "{}/api/activitypub/activities/{}",
        base_url()?,
        uuid::Uuid::new_v4()
    ))
}
#[derive(Deserialize)]
struct Decision {
    actor: String,
    activity_id: String,
    accept: bool,
}
async fn respond(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<Decision>,
) -> Result<Json<Value>, AppError> {
    keys(&state, &user.id).await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let pending=one(&mut tx,"SELECT row_to_json(f)::text FROM apub_follows f WHERE user_id=$1 AND actor_id=$2 AND direction='incoming' AND activity_id=$3 AND NOT accepted FOR UPDATE", &[&user.id,&body.actor,&body.activity_id]).await?;
    let original: Value = pending["activity_json"].as_str().map(serde_json::from_str).transpose().map_err(internal)?
        .unwrap_or(json!({"type":"Follow","id":body.activity_id,"actor":body.actor,"object":actor_id(&user.id)?}));
    let response = json!({"@context":CONTEXT,"type":if body.accept{"Accept"}else{"Reject"},"id":activity_id()?,"actor":actor_id(&user.id)?,"object":original,"to":[body.actor]});
    queue(&mut tx, &user.id, &body.actor, &response).await?;
    if body.accept {
        toasty::sql::statement("UPDATE apub_follows SET accepted=true WHERE user_id=$1 AND actor_id=$2 AND direction='incoming'").bind(user.id.as_str()).bind(body.actor.as_str()).exec(&mut tx).await?;
    } else {
        toasty::sql::statement(
            "DELETE FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='incoming'",
        )
        .bind(user.id.as_str())
        .bind(body.actor.as_str())
        .exec(&mut tx)
        .await?;
    }
    toasty::sql::statement("UPDATE federated_notifications SET is_read=true WHERE user_id=$1 AND activity_id=$2 AND kind='follow_request'").bind(user.id).bind(body.activity_id).exec(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Deserialize)]
struct Reaction {
    post_id: String,
    reaction: Option<String>,
    emoji_id: Option<String>,
}
// Resolve exclusively through the same audience checks as Home, including guest restrictions.
pub(crate) async fn target(state: &AppState, user: &AuthUser, id: &str) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let guest = crate::apps::events::guest(&mut tx, &user.id).await?;
    one(&mut tx,"SELECT json_build_object('id',p.id,'author',p.user_id,'apub',p.apub,'visibility',p.visibility,'remote',false,'channel_id',p.channel_id)::text FROM home_posts p LEFT JOIN channels c ON c.id=p.channel_id WHERE p.id=$1 AND p.deleted_at IS NULL AND (p.visibility IN ('local','public') OR p.user_id=$2 OR p.reply_user_id=$2) AND (p.channel_id IS NULL OR NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL) AND (NOT $3::boolean OR p.user_id=$2 OR p.reply_user_id=$2 OR EXISTS(SELECT 1 FROM channel_user WHERE channel_id=p.channel_id AND user_id=$2)) UNION ALL SELECT json_build_object('id',p.id,'author',p.actor_id,'apub',true,'visibility',p.visibility,'remote',true)::text FROM apub_remote_posts p JOIN apub_actors a ON a.id=p.actor_id WHERE p.id=$1 AND p.deleted_at IS NULL AND NOT a.blocked AND NOT p.audience_hidden AND ((p.origin_verified AND p.visibility='public') OR (EXISTS(SELECT 1 FROM apub_remote_recipients WHERE post_id=p.id AND user_id=$2) AND (EXISTS(SELECT 1 FROM apub_follows WHERE user_id=$2 AND actor_id=p.actor_id AND direction='outgoing' AND accepted) OR EXISTS(SELECT 1 FROM home_posts parent WHERE parent.id=p.parent_id AND parent.user_id=$2))) OR (p.visibility IN ('public','unlisted') AND EXISTS(SELECT 1 FROM apub_reposts r WHERE r.post_id=p.id AND ((r.user_id IS NOT NULL AND r.visibility IN ('public','local') AND (NOT $3::boolean OR r.user_id=$2)) OR (r.user_id IS NULL AND EXISTS(SELECT 1 FROM apub_repost_recipients WHERE activity_id=r.activity_id AND user_id=$2) AND EXISTS(SELECT 1 FROM apub_follows WHERE user_id=$2 AND actor_id=r.actor_id AND direction='outgoing' AND accepted))))))", &[id,&user.id,if guest{"true"}else{"false"}]).await
}
pub(super) async fn undo_reaction(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    row: &Value,
) -> Result<(), AppError> {
    let activity: Value = serde_json::from_str(string(row, "activity_json")?).map_err(internal)?;
    if activity["actor"]
        .as_str()
        .is_some_and(|v| v.starts_with("https://") || v.starts_with("http://"))
    {
        let author = activity["to"][0]
            .as_str()
            .ok_or_else(|| AppError::BadRequest("Missing reaction recipient".into()))?;
        queue(tx,user,author,&json!({"@context":CONTEXT,"id":activity_id()?,"type":"Undo","actor":activity["actor"],"object":activity,"to":[author]})).await?;
    }
    toasty::sql::statement(
        "UPDATE federated_notifications SET is_read=true WHERE activity_id=$1 AND kind='like'",
    )
    .bind(string(row, "activity_id")?)
    .exec(tx)
    .await?;
    Ok(())
}
async fn like(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<Reaction>,
) -> Result<Json<Value>, AppError> {
    let target = target(&state, &user, &body.post_id).await?;
    if target["channel_id"].is_string() {
        let mut reaction = body.reaction.as_deref().unwrap_or("❤️").to_owned();
        let mut remote_emoji = false;
        if reaction.starts_with(':')
            && let Some(image) = &body.emoji_id
        {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            let registered = emoji::workspace_options(&mut tx).await?;
            if !registered
                .iter()
                .any(|e| workspace_reaction_matches(e, image, &reaction))
            {
                let received = emoji::received_options(&mut tx, &body.post_id).await?;
                if !received
                    .iter()
                    .any(|e| e["image_id"] == image.as_str() && e["name"] == reaction)
                {
                    return Err(AppError::BadRequest(
                        "Unknown or unavailable custom emoji".into(),
                    ));
                }
                if let Some(local) = registered.iter().find(|e| e["image_id"] == image.as_str()) {
                    reaction = string(local, "name")?.to_owned();
                } else {
                    reaction = emoji::channel_reaction_key(image, &reaction).ok_or_else(|| {
                        AppError::BadRequest("Unknown or unavailable custom emoji".into())
                    })?;
                    remote_emoji = true;
                }
            }
        }
        let _ = crate::routes::messages::add_reaction_with_validated_remote_emoji(
            State(state),
            user,
            axum::extract::Path(body.post_id),
            crate::routes::messages::AddReactionRequest {
                id: None,
                emoji: reaction,
            },
            remote_emoji,
        )
        .await?;
        return Ok(Json(json!({"ok":true})));
    }
    let remote = target["remote"] == true;
    let actor = if remote {
        keys(&state, &user.id).await?;
        actor_id(&user.id)?
    } else {
        format!("local:{}", user.id)
    };
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let requested = body.reaction.as_deref().unwrap_or("❤️");
    // An explicit image ID identifies a custom/received image even when its
    // name happens to match a Kitchen shortcode.
    let mut selected = if body.emoji_id.is_none() {
        super::kitchen::emoji(requested)
    } else {
        None
    };
    if selected.is_none() && requested.starts_with(':') {
        selected = emoji::workspace_options(&mut tx)
            .await?
            .into_iter()
            .find(|e| {
                (e["name"] == requested
                    || e["aliases"].as_array().is_some_and(|aliases| {
                        aliases
                            .iter()
                            .any(|a| a.as_str() == Some(requested.trim_matches(':')))
                    }))
                    && body
                        .emoji_id
                        .as_ref()
                        .is_none_or(|id| e["image_id"] == id.as_str())
            });
        if selected.is_none()
            && let Some(image_id) = body.emoji_id.as_ref()
        {
            selected = emoji::received_options(&mut tx, &body.post_id)
                .await?
                .into_iter()
                .find(|e| e["name"] == requested && e["image_id"] == image_id.as_str());
        }
        if selected.is_none() {
            return Err(AppError::BadRequest(
                "Unknown or unavailable custom emoji".into(),
            ));
        }
    }
    let normalized = if let Some(e) = &selected {
        string(e, "name")?.to_owned()
    } else {
        emojis::get(requested)
            .filter(|_| requested.chars().count() <= 32)
            .ok_or_else(|| AppError::BadRequest("Invalid emoji".into()))?
            .as_str()
            .to_owned()
    };
    query(&mut tx,"SELECT '{}'::text FROM (SELECT pg_advisory_xact_lock(hashtextextended($1||':'||$2,0))) locked",&[&user.id,&body.post_id]).await?;
    let old=query(&mut tx,"SELECT row_to_json(r)::text FROM apub_reactions r WHERE post_id=$1 AND user_id=$2 FOR UPDATE",&[&body.post_id,&user.id]).await?;
    if let Some(old) = old.first() {
        if old["reaction"] == normalized && old["emoji"] == json!(selected) {
            return Ok(Json(json!({"ok":true})));
        }
        undo_reaction(&mut tx, &user.id, old).await?;
        toasty::sql::statement("DELETE FROM apub_reactions WHERE post_id=$1 AND user_id=$2")
            .bind(body.post_id.as_str())
            .bind(user.id.as_str())
            .exec(&mut tx)
            .await?;
    }
    let id = if remote {
        activity_id()?
    } else {
        uuid::Uuid::new_v4().to_string()
    };
    let mut activity = json!({"@context":[CONTEXT,{"Emoji":"http://joinmastodon.org/ns#Emoji","_misskey_reaction":"https://misskey-hub.net/ns#_misskey_reaction"}],"id":id,"type":"Like","actor":actor,"object":body.post_id,"content":normalized,"_misskey_reaction":normalized,"to":[target["author"]]});
    if let Some(e) = &selected {
        let mut tag = emoji::as_tag(e);
        if remote && let Some(name) = emoji::forwarded_reaction_name(e) {
            activity["content"] = json!(name);
            activity["_misskey_reaction"] = json!(name);
            tag["name"] = json!(name);
        }
        activity["tag"] = json!([tag]);
    }
    toasty::sql::statement("INSERT INTO apub_reactions(post_id,actor_id,user_id,activity_id,activity_json,reaction,emoji) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)").bind(body.post_id.as_str()).bind(actor).bind(user.id.as_str()).bind(id.as_str()).bind(activity.to_string()).bind(normalized.as_str()).bind(json!(selected).to_string()).exec(&mut tx).await?;
    if remote {
        queue(&mut tx, &user.id, string(&target, "author")?, &activity).await?;
    } else if target["author"] != user.id {
        notify(
            &mut tx,
            string(&target, "author")?,
            activity["actor"].as_str().unwrap(),
            &id,
            "like",
            &body.post_id,
        )
        .await?;
        toasty::sql::statement(
            "UPDATE federated_notifications SET reaction=$2,emoji=$3::jsonb WHERE activity_id=$1",
        )
        .bind(id)
        .bind(normalized)
        .bind(json!(selected).to_string())
        .exec(&mut tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
fn workspace_reaction_matches(emoji: &Value, image_id: &str, reaction: &str) -> bool {
    emoji["image_id"] == image_id
        && (emoji["name"] == reaction
            || emoji["aliases"].as_array().is_some_and(|aliases| {
                aliases
                    .iter()
                    .any(|alias| alias.as_str() == Some(reaction.trim_matches(':')))
            }))
}

async fn owned_channel_reactions(
    tx: &mut toasty::Transaction<'_>,
    post_id: &str,
    user_id: &str,
) -> Result<Vec<String>, AppError> {
    let rows = query(
        tx,
        "SELECT to_json(emoji)::text FROM message_reactions WHERE message_id=$1 AND user_id=$2",
        &[post_id, user_id],
    )
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| row.as_str().map(str::to_owned))
        .collect())
}

async fn unlike(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<Reaction>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let linked = query(
        &mut tx,
        "SELECT '{}'::text FROM home_posts WHERE id=$1 AND channel_id IS NOT NULL",
        &[&body.post_id],
    )
    .await?;
    if !linked.is_empty() {
        let reactions = if let Some(reaction) = &body.reaction {
            if let Some(image_id) = body.emoji_id.as_deref()
                && let Some(key) = emoji::channel_reaction_key(image_id, reaction)
            {
                let registered = emoji::workspace_options(&mut tx).await?;
                if let Some(local) = registered
                    .iter()
                    .find(|e| workspace_reaction_matches(e, image_id, reaction))
                {
                    // Home merges remote keys into this workspace chip when the
                    // image is registered. Use the owned keys as stored.
                    let mut keys =
                        owned_channel_reactions(&mut tx, &body.post_id, &user.id).await?;
                    keys.retain(|key| {
                        emoji::channel_reaction_parts(key).is_some_and(|(id, _)| id == image_id)
                    });
                    keys.push(string(local, "name")?.to_owned());
                    keys
                } else {
                    vec![key]
                }
            } else {
                vec![reaction.clone()]
            }
        } else {
            owned_channel_reactions(&mut tx, &body.post_id, &user.id).await?
        };
        drop(tx);
        for reaction in reactions {
            let result = crate::routes::messages::delete_reaction(
                State(state.clone()),
                user.clone(),
                axum::extract::Path(body.post_id.clone()),
                axum::extract::Query(crate::routes::messages::DeleteReactionQuery {
                    emoji: reaction,
                }),
            )
            .await;
            if let Err(e) = result
                && !matches!(e, AppError::NotFound(_))
            {
                return Err(e);
            }
        }
        return Ok(Json(json!({"ok":true})));
    }
    drop(tx);
    // The owner can always retract their Like, even after unfollowing or a Note deletion.
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"DELETE FROM apub_reactions WHERE post_id=$1 AND user_id=$2 RETURNING row_to_json(apub_reactions)::text",&[&body.post_id,&user.id]).await?;
    for row in rows {
        undo_reaction(&mut tx, &user.id, &row).await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Default, Deserialize)]
struct NotificationPage {
    before: Option<String>,
    #[serde(skip)]
    entries: Vec<String>,
}
#[derive(Deserialize)]
struct NotificationEntries {
    entries: Vec<String>,
}
async fn notification_entries(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<NotificationEntries>,
) -> Result<Json<Value>, AppError> {
    if body.entries.is_empty()
        || body.entries.len() > 100
        || body
            .entries
            .iter()
            .any(|id| id.is_empty() || id.len() > 2048 || id.contains('\0'))
    {
        return Err(AppError::BadRequest("Invalid notification entries".into()));
    }
    notifications(
        State(state),
        user,
        Query(NotificationPage {
            before: None,
            entries: body.entries,
        }),
    )
    .await
}
async fn notifications(
    State(state): State<AppState>,
    user: AuthUser,
    Query(page): Query<NotificationPage>,
) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    toasty::sql::statement("SET LOCAL jit=off")
        .exec(&mut tx)
        .await?;
    let mut rows = query(
        &mut tx,
        include_str!("notification_page.sql"),
        &[
            &user.id,
            page.before.as_deref().unwrap_or(""),
            &json!(page.entries).to_string(),
        ],
    )
    .await?;
    let more = rows.len() > 100;
    rows.truncate(100);
    let next_cursor = if more {
        rows.last()
            .and_then(|v| v["id"].as_str())
            .map(str::to_owned)
    } else {
        None
    };
    let count=one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM federated_notifications WHERE user_id=$1 AND NOT is_read",&[&user.id]).await?;
    remember_display_emojis(&mut tx, &rows).await?;
    tx.commit().await?;
    Ok(Json(
        json!({"items":rows,"unread_count":count["count"],"next_cursor":next_cursor}),
    ))
}
#[derive(Deserialize)]
struct Read {
    id: Option<String>,
    ids: Option<Vec<String>>,
}
async fn read(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<Read>,
) -> Result<Json<Value>, AppError> {
    if body.id.is_some() && body.ids.is_some()
        || body.ids.as_ref().is_some_and(|ids| ids.len() > 500)
    {
        return Err(AppError::BadRequest(
            "Invalid notification selection".into(),
        ));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let selected = body
        .ids
        .or_else(|| body.id.filter(|id| !id.is_empty()).map(|id| vec![id]));
    crate::notifications::mark_read(
        &mut tx,
        &user.id,
        selected.as_deref(),
        Some("activitypub"),
        None,
    )
    .await?;
    tx.commit().await?;
    Ok(Json(json!({"ok":true})))
}
