use super::*;
use crate::auth::AuthUser;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use serde::Deserialize;
fn response(value: Value) -> Response {
    ([(header::CONTENT_TYPE, CONTENT_TYPE)], Json(value)).into_response()
}
#[derive(Default, Deserialize)]
struct Page {
    page: Option<bool>,
    before: Option<String>,
}
#[derive(Deserialize)]
struct Resource {
    resource: String,
}
#[derive(Deserialize)]
struct FollowRequest {
    actor: String,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(interactions::router())
        .merge(profile::router())
        .merge(emoji::router())
        .merge(channel_reactions::router())
        .merge(reposts::router())
        .route("/.well-known/webfinger", get(webfinger))
        .route("/api/activitypub/users/{id}", get(actor))
        .route(
            "/api/activitypub/users/{id}/profile",
            get(public_profile::read),
        )
        .route("/api/activitypub/users/{id}/outbox", get(outbox))
        .route("/api/activitypub/users/{id}/followers", get(followers))
        .route("/api/activitypub/users/{id}/following", get(following))
        .route(
            "/api/activitypub/users/{id}/inbox",
            post(inbox::receive).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route("/api/activitypub/notes/{id}", get(note))
        .route("/api/activitypub/notes/{id}/likes", get(likes))
        .route(
            "/api/activitypub/follows",
            get(follows).post(follow).delete(unfollow),
        )
        .route("/api/activitypub/status", get(status))
        .route(
            "/api/activitypub/instance-colors",
            get(instance_colors::read),
        )
        .route("/api/activitypub/search", get(search))
}
pub(super) async fn local_user(state: &AppState, id: &str) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    local_user_in(&mut tx, id).await
}
pub(super) async fn local_user_in(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
) -> Result<Value, AppError> {
    one(tx,"SELECT json_build_object('id',u.id,'user_name',u.user_name,'display_name',COALESCE(p.display_name,u.display_name),'summary',COALESCE(p.summary,''),'avatar_url',u.avatar_url)::text FROM users u LEFT JOIN apub_profiles p ON p.user_id=u.id WHERE u.id=$1 AND NOT u.is_bot",&[id]).await
}
pub(super) async fn add_name_emojis(
    tx: &mut toasty::Transaction<'_>,
    account: &mut Value,
    include_summary: bool,
) -> Result<(), AppError> {
    let name = string(account, "display_name")?;
    let text = if include_summary {
        format!("{name}\n{}", string(account, "summary")?)
    } else {
        name.to_owned()
    };
    let emojis = emoji::workspace_name_emojis(tx, &text).await?;
    account["emojis"] = json!(emojis);
    Ok(())
}

async fn actor_key(state: &AppState, user: &str) -> Result<Value, AppError> {
    if bridge::enabled() {
        return bridge::json(bridge::Command::ActorKey(user.to_owned())).await;
    }
    keys(state, user).await
}

async fn actor(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(page): Query<Page>,
) -> Result<Response, AppError> {
    let base = base_url()?;
    let mut user = local_user(&state, &id).await?;
    if public_profile::prefers_html(&headers) {
        let mut url = public_profile::page_url(&base, &id);
        if let Some(before) = page.before.as_deref() {
            url.push_str(&format!(
                "?before={}",
                percent_encoding::utf8_percent_encode(before, percent_encoding::NON_ALPHANUMERIC)
            ));
        }
        return Ok((
            [
                (header::VARY, "Accept"),
                (header::CACHE_CONTROL, "no-cache"),
            ],
            Redirect::temporary(&url),
        )
            .into_response());
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    add_name_emojis(&mut tx, &mut user, false).await?;
    drop(tx);
    let key = actor_key(&state, &id).await?;
    let actor = actor_id(&id)?;
    let mut result = response(actor_value(&user, &key, &actor));
    result
        .headers_mut()
        .insert(header::VARY, "Accept".parse().unwrap());
    Ok(result)
}
pub(super) fn actor_value(user: &Value, key: &Value, actor: &str) -> Value {
    let profile_url = actor
        .rsplit_once("/api/activitypub/users/")
        .map(|(base, id)| public_profile::page_url(base, id))
        .unwrap_or_else(|| actor.to_owned());
    let mut value = json!({"@context":[CONTEXT,"https://w3id.org/security/v1",{"manuallyApprovesFollowers":"as:manuallyApprovesFollowers"}],"type":"Person","id":actor,"url":profile_url,"preferredUsername":user["user_name"],"name":user["display_name"],"summary":html_escape::encode_safe(user["summary"].as_str().unwrap_or("")).replace('\n', "<br>"),"inbox":format!("{actor}/inbox"),"outbox":format!("{actor}/outbox"),"followers":format!("{actor}/followers"),"following":format!("{actor}/following"),"manuallyApprovesFollowers":true,"publicKey":{"id":format!("{actor}#main-key"),"owner":actor,"publicKeyPem":key["public_key"]}});
    if let Some(emojis) = user["emojis"]
        .as_array()
        .filter(|emojis| !emojis.is_empty())
    {
        value["@context"]
            .as_array_mut()
            .unwrap()
            .push(json!({"Emoji":"http://joinmastodon.org/ns#Emoji"}));
        value["tag"] = json!(emojis.iter().map(emoji::as_tag).collect::<Vec<_>>());
    }
    value["icon"] = match user["avatar_url"].as_str().filter(|url| !url.is_empty()) {
        Some(url) => json!({"type":"Image","url":url}),
        None => Value::Null,
    };
    value
}

async fn webfinger(
    State(state): State<AppState>,
    Query(q): Query<Resource>,
) -> Result<Response, AppError> {
    let base = base_url()?;
    let url = reqwest::Url::parse(&base).map_err(internal)?;
    let account = q
        .resource
        .strip_prefix("acct:")
        .and_then(|s| s.rsplit_once('@'))
        .ok_or_else(|| AppError::BadRequest("Invalid acct resource".into()))?;
    if account.1 != url.authority() {
        return Err(AppError::NotFound("Account".into()));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let u = one(
        &mut tx,
        "SELECT json_build_object('id',id)::text FROM users WHERE user_name=$1 AND NOT is_bot",
        &[account.0],
    )
    .await?;
    Ok(([(header::CONTENT_TYPE,"application/jrd+json")],Json(json!({"subject":q.resource,"links":[{"rel":"self","type":CONTENT_TYPE,"href":actor_id(string(&u,"id")?)?},{"rel":"http://webfinger.net/rel/profile-page","type":"text/html","href":public_profile::page_url(&base,string(&u,"id")?)}]}))).into_response())
}
async fn note(State(state): State<AppState>, Path(id): Path<String>) -> Result<Response, AppError> {
    base_url()?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let post=one(&mut tx,"SELECT row_to_json(p)::text FROM home_posts p WHERE id=$1 AND apub AND visibility IN ('public','unlisted') AND (p.channel_id IS NULL OR EXISTS(SELECT 1 FROM channels c WHERE c.id=p.channel_id AND NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL))",&[&id]).await?;
    if !post["deleted_at"].is_null() {
        return Ok((StatusCode::GONE,response(json!({"@context":CONTEXT,"type":"Tombstone","id":format!("{}/api/activitypub/notes/{id}",base_url()?)}))).into_response());
    }
    Ok(response(note_value(
        &with_workspace_emojis(&mut tx, &post).await?,
    )?))
}
async fn outbox(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(page): Query<Page>,
) -> Result<Response, AppError> {
    local_user(&state, &id).await?;
    let url = format!("{}/outbox", actor_id(&id)?);
    if page.page != Some(true) {
        return Ok(response(
            json!({"@context":CONTEXT,"type":"OrderedCollection","id":url,"first":format!("{url}?page=true")}),
        ));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let mut rows=query(&mut tx,"SELECT row_to_json(p)::text FROM home_posts p WHERE user_id=$1 AND apub AND visibility='public' AND deleted_at IS NULL AND (p.channel_id IS NULL OR EXISTS(SELECT 1 FROM channels c WHERE c.id=p.channel_id AND NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL)) AND ($2='' OR (created_at,id)<(SELECT created_at,id FROM home_posts WHERE id=$2)) ORDER BY created_at DESC,id DESC LIMIT 50",&[&id,page.before.as_deref().unwrap_or("")]).await?;
    decorate_workspace_posts(&mut tx, &mut rows).await?;
    let mut items = vec![];
    for p in &rows {
        let note = note_value(p)?;
        items.push(json!({"type":"Create","id":format!("{}#create",string(&note,"id")?),"actor":actor_id(&id)?,"published":p["created_at"],"to":note["to"],"cc":note["cc"],"object":note}));
    }
    let mut result = json!({"@context":CONTEXT,"type":"OrderedCollectionPage","id":format!("{url}?page=true{}",page.before.as_ref().map(|s|format!("&before={}",percent_encoding::utf8_percent_encode(s,percent_encoding::NON_ALPHANUMERIC))).unwrap_or_default()),"partOf":url,"orderedItems":items});
    if rows.len() == 50 {
        result["next"] = json!(format!(
            "{url}?page=true&before={}",
            string(rows.last().unwrap(), "id")?
        ));
    }
    Ok(response(result))
}
async fn followers(
    State(s): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    collection(&s, &id, "incoming", "followers").await
}
async fn following(
    State(s): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    collection(&s, &id, "outgoing", "following").await
}
async fn collection(
    state: &AppState,
    user: &str,
    direction: &str,
    name: &str,
) -> Result<Response, AppError> {
    local_user(state, user).await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let count=one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM apub_follows WHERE user_id=$1 AND direction=$2 AND accepted",&[user,direction]).await?;
    // Do not expose follower identities. Collection URL remains the addressing target.
    Ok(response(
        json!({"@context":CONTEXT,"id":format!("{}/{name}",actor_id(user)?),"type":"OrderedCollection","totalItems":count["count"]}),
    ))
}
async fn follows(State(state): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    Ok(Json(json!(query(&mut tx,"SELECT json_build_object('actor_id',f.actor_id,'activity_id',f.activity_id,'accepted',f.accepted,'direction',f.direction,'user_name',a.user_name,'display_name',a.display_name)::text FROM apub_follows f JOIN apub_actors a ON a.id=f.actor_id WHERE f.user_id=$1 ORDER BY a.user_name LIMIT 500",&[&user.id]).await?)))
}
async fn resolve(state: &AppState, user: &str, input: &str) -> Result<Value, AppError> {
    if input.len() > 2048 || input.contains('\0') {
        return Err(AppError::BadRequest("Invalid account length".into()));
    }
    let id = if input.starts_with("https://") {
        input.to_owned()
    } else {
        let (name, host) = input
            .trim_start_matches('@')
            .rsplit_once('@')
            .ok_or_else(|| {
                AppError::BadRequest("Enter @user@server or an actor HTTPS URL".into())
            })?;
        if name.is_empty() || name.len() > 200 || host.contains(['/', ':', '?', '#']) {
            return Err(AppError::BadRequest("Invalid remote account".into()));
        }
        let resource = format!("acct:{name}@{host}");
        let encoded =
            percent_encoding::utf8_percent_encode(&resource, percent_encoding::NON_ALPHANUMERIC);
        let doc = transport::fetch_json(
            state,
            Some(user),
            &format!("https://{host}/.well-known/webfinger?resource={encoded}"),
        )
        .await?;
        doc["links"].as_array().and_then(|links|links.iter().find(|v|v["rel"]=="self" && matches!(v["type"].as_str(),Some("application/activity+json"|"application/ld+json; profile=\"https://www.w3.org/ns/activitystreams\"")))).and_then(|v|v["href"].as_str()).ok_or_else(||AppError::BadGateway("No ActivityPub actor found".into()))?.to_owned()
    };
    remote_actor(state, Some(user), &id, false).await
}
async fn follow(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<FollowRequest>,
) -> Result<Json<Value>, AppError> {
    base_url()?;
    keys(&state, &user.id).await?;
    let remote = resolve(&state, &user.id, &body.actor).await?;
    let remote_id = string(&remote, "id")?;
    let local = actor_id(&user.id)?;
    let id = format!(
        "{}/api/activitypub/activities/{}",
        base_url()?,
        uuid::Uuid::new_v4()
    );
    let follow = json!({"@context":CONTEXT,"id":id,"type":"Follow","actor":local,"object":remote_id,"to":[remote_id]});
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let inserted=query(&mut tx,"INSERT INTO apub_follows(user_id,actor_id,direction,activity_id) VALUES($1,$2,'outgoing',$3) ON CONFLICT DO NOTHING RETURNING '{}'::text",&[&user.id,remote_id,&id]).await?;
    if !inserted.is_empty() {
        queue(&mut tx, &user.id, remote_id, &follow).await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"actor_id":remote_id})))
}
async fn unfollow(
    State(state): State<AppState>,
    user: AuthUser,
    Json(body): Json<FollowRequest>,
) -> Result<StatusCode, AppError> {
    let local = actor_id(&user.id)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"DELETE FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='outgoing' RETURNING row_to_json(apub_follows)::text",&[&user.id,&body.actor]).await?;
    if let Some(f) = rows.first() {
        queue(&mut tx,&user.id,&body.actor,&json!({"@context":CONTEXT,"id":format!("{}/api/activitypub/activities/{}",base_url()?,uuid::Uuid::new_v4()),"type":"Undo","actor":local,"object":{"id":f["activity_id"],"type":"Follow","actor":local,"object":body.actor},"to":[body.actor]})).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
async fn status(State(state): State<AppState>, user: AuthUser) -> Result<Json<Value>, AppError> {
    let configured = base_url().is_ok();
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let counts=one(&mut tx,"SELECT json_build_object('pending',count(*) FILTER(WHERE delivered_at IS NULL AND NOT failed),'failed',count(*) FILTER(WHERE failed))::text FROM apub_deliveries WHERE user_id=$1",&[&user.id]).await?;
    Ok(Json(
        json!({"enabled":configured,"actor":if configured{Some(actor_id(&user.id)?)}else{None},"delivery":counts}),
    ))
}

#[derive(Deserialize)]
struct Search {
    q: String,
}
async fn search(
    State(state): State<AppState>,
    user: AuthUser,
    Query(input): Query<Search>,
) -> Result<Json<Vec<Value>>, AppError> {
    let term = input.q.trim();
    if term.is_empty() || term.len() > 2048 {
        return Err(AppError::BadRequest("Invalid search".into()));
    }
    if term.starts_with("https://") || term.trim_start_matches('@').contains('@') {
        base_url()?;
        actor_key(&state, &user.id).await?;
        let remote = resolve(&state, &user.id, term).await?;
        return Ok(Json(vec![
            json!({"id":remote["id"],"user_name":remote["user_name"],"display_name":remote["display_name"],"emojis":remote["emojis"],"avatar":remote["avatar"],"remote":true,"url":remote["id"]}),
        ]));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(&mut tx, "SELECT json_build_object('id',u.id,'user_name',u.user_name,'display_name',COALESCE(p.display_name,u.display_name),'created_at',u.created_at,'avatar_url',u.avatar_url,'remote',false)::text FROM users u LEFT JOIN apub_profiles p ON p.user_id=u.id WHERE NOT u.is_bot AND (strpos(lower(u.user_name),lower($1))>0 OR strpos(lower(COALESCE(p.display_name,u.display_name)),lower($1))>0) ORDER BY u.user_name LIMIT 30", &[term.trim_start_matches('@')]).await?;
    Ok(Json(rows))
}

async fn likes(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Response, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    one(&mut tx,"SELECT '{}'::text FROM home_posts WHERE id=$1 AND apub AND deleted_at IS NULL AND visibility IN ('public','unlisted')",&[&id]).await?;
    let count = one(
        &mut tx,
        "SELECT json_build_object('count',(SELECT count(*) FROM apub_reactions r WHERE r.post_id=$1 AND NOT EXISTS(SELECT 1 FROM apub_actors a WHERE a.id=r.actor_id AND a.blocked) AND (r.user_id IS NULL OR NOT EXISTS(SELECT 1 FROM home_posts WHERE id=$1 AND channel_id IS NOT NULL)))+(SELECT count(*) FROM message_reactions r JOIN home_posts p ON p.id=r.message_id WHERE p.id=$1 AND p.channel_id IS NOT NULL))::text",
        &[&id],
    )
    .await?;
    Ok(response(
        json!({"@context":CONTEXT,"id":format!("{}/api/activitypub/notes/{id}/likes",base_url()?),"type":"Collection","totalItems":count["count"]}),
    ))
}
