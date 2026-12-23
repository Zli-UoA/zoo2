use super::*;
use serde::Deserialize;

pub enum NoteDocument {
    Note(Value),
    Tombstone(Value),
}

#[derive(Default, Deserialize)]
pub struct Page {
    page: Option<bool>,
    pub before: Option<String>,
}

#[derive(Deserialize)]
pub struct Resource {
    resource: String,
}

#[derive(Deserialize)]
pub struct FollowRequest {
    actor: String,
}

#[derive(Deserialize)]
pub struct Search {
    q: String,
}

pub async fn actor_key(state: &Context, user: &str) -> Result<Value, AppError> {
    if state.ports.bridge_enabled() {
        return bridge_json(state.ports, BridgeCommand::ActorKey(user.to_owned())).await;
    }
    keys(state, user).await
}

pub async fn webfinger(state: Context, q: Resource) -> Result<Value, AppError> {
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
    Ok(
        json!({"subject":q.resource,"links":[{"rel":"self","type":CONTENT_TYPE,"href":actor_id(string(&u,"id")?)?},{"rel":"http://webfinger.net/rel/profile-page","type":"text/html","href":public_profile::page_url(&base,string(&u,"id")?)}]}),
    )
}

pub async fn note(state: Context, id: String) -> Result<NoteDocument, AppError> {
    base_url()?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let post=one(&mut tx,"SELECT row_to_json(p)::text FROM home_posts p WHERE id=$1 AND apub AND visibility IN ('public','unlisted') AND (p.channel_id IS NULL OR EXISTS(SELECT 1 FROM channels c WHERE c.id=p.channel_id AND NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL))",&[&id]).await?;
    if !post["deleted_at"].is_null() {
        return Ok(NoteDocument::Tombstone(
            json!({"@context":CONTEXT,"type":"Tombstone","id":format!("{}/api/activitypub/notes/{id}",base_url()?)}),
        ));
    }
    Ok(NoteDocument::Note(note_value(
        state.ports,
        &with_workspace_emojis(state.ports, &mut tx, &post).await?,
    )?))
}

pub async fn outbox(state: Context, id: String, page: Page) -> Result<Value, AppError> {
    actors::local_user(&state, &id).await?;
    let url = format!("{}/outbox", actor_id(&id)?);
    if page.page != Some(true) {
        return Ok(
            json!({"@context":CONTEXT,"type":"OrderedCollection","id":url,"first":format!("{url}?page=true")}),
        );
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let mut rows=query(&mut tx,"SELECT row_to_json(p)::text FROM home_posts p WHERE user_id=$1 AND apub AND visibility='public' AND deleted_at IS NULL AND (p.channel_id IS NULL OR EXISTS(SELECT 1 FROM channels c WHERE c.id=p.channel_id AND NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL)) AND ($2='' OR (created_at,id)<(SELECT created_at,id FROM home_posts WHERE id=$2)) ORDER BY created_at DESC,id DESC LIMIT 50",&[&id,page.before.as_deref().unwrap_or("")]).await?;
    decorate_workspace_posts(state.ports, &mut tx, &mut rows).await?;
    let mut items = vec![];
    for p in &rows {
        let note = note_value(state.ports, p)?;
        items.push(json!({"type":"Create","id":format!("{}#create",string(&note,"id")?),"actor":actor_id(&id)?,"published":p["created_at"],"to":note["to"],"cc":note["cc"],"object":note}));
    }
    let mut result = json!({"@context":CONTEXT,"type":"OrderedCollectionPage","id":format!("{url}?page=true{}",page.before.as_ref().map(|s|format!("&before={}",percent_encoding::utf8_percent_encode(s,percent_encoding::NON_ALPHANUMERIC))).unwrap_or_default()),"partOf":url,"orderedItems":items});
    if rows.len() == 50
        && let Some(last) = rows.last()
    {
        result["next"] = json!(format!("{url}?page=true&before={}", string(last, "id")?));
    }
    Ok(result)
}

pub async fn collection(
    state: &Context,
    user: &str,
    direction: &str,
    name: &str,
) -> Result<Value, AppError> {
    actors::local_user(state, user).await?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let count=one(&mut tx,"SELECT json_build_object('count',count(*))::text FROM apub_follows WHERE user_id=$1 AND direction=$2 AND accepted",&[user,direction]).await?;
    // Do not expose follower identities. Collection URL remains the addressing target.
    Ok(
        json!({"@context":CONTEXT,"id":format!("{}/{name}",actor_id(user)?),"type":"OrderedCollection","totalItems":count["count"]}),
    )
}

pub async fn follows(state: Context, user: &str) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    Ok(json!(query(&mut tx,"SELECT json_build_object('actor_id',f.actor_id,'activity_id',f.activity_id,'accepted',f.accepted,'direction',f.direction,'user_name',a.user_name,'display_name',a.display_name)::text FROM apub_follows f JOIN apub_actors a ON a.id=f.actor_id WHERE f.user_id=$1 ORDER BY a.user_name LIMIT 500",&[user]).await?))
}

async fn resolve(state: &Context, user: &str, input: &str) -> Result<Value, AppError> {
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

pub async fn follow(state: Context, user: &str, body: FollowRequest) -> Result<Value, AppError> {
    base_url()?;
    keys(&state, user).await?;
    let remote = resolve(&state, user, &body.actor).await?;
    let remote_id = string(&remote, "id")?;
    let local = actor_id(user)?;
    let id = format!(
        "{}/api/activitypub/activities/{}",
        base_url()?,
        uuid::Uuid::new_v4()
    );
    let follow = json!({"@context":CONTEXT,"id":id,"type":"Follow","actor":local,"object":remote_id,"to":[remote_id]});
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let inserted=query(&mut tx,"INSERT INTO apub_follows(user_id,actor_id,direction,activity_id) VALUES($1,$2,'outgoing',$3) ON CONFLICT DO NOTHING RETURNING '{}'::text",&[user,remote_id,&id]).await?;
    if !inserted.is_empty() {
        queue(&mut tx, user, remote_id, &follow).await?;
    }
    tx.commit().await?;
    Ok(json!({"actor_id":remote_id}))
}

pub async fn unfollow(state: Context, user: &str, body: FollowRequest) -> Result<(), AppError> {
    let local = actor_id(user)?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"DELETE FROM apub_follows WHERE user_id=$1 AND actor_id=$2 AND direction='outgoing' RETURNING row_to_json(apub_follows)::text",&[user,&body.actor]).await?;
    if let Some(f) = rows.first() {
        queue(&mut tx,user,&body.actor,&json!({"@context":CONTEXT,"id":format!("{}/api/activitypub/activities/{}",base_url()?,uuid::Uuid::new_v4()),"type":"Undo","actor":local,"object":{"id":f["activity_id"],"type":"Follow","actor":local,"object":body.actor},"to":[body.actor]})).await?;
    }
    tx.commit().await?;
    Ok(())
}

pub async fn status(state: Context, user: &str) -> Result<Value, AppError> {
    let configured = base_url().is_ok();
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let counts=one(&mut tx,"SELECT json_build_object('pending',count(*) FILTER(WHERE delivered_at IS NULL AND NOT failed),'failed',count(*) FILTER(WHERE failed))::text FROM apub_deliveries WHERE user_id=$1",&[user]).await?;
    Ok(
        json!({"enabled":configured,"actor":if configured{Some(actor_id(user)?)}else{None},"delivery":counts}),
    )
}

pub async fn search(state: Context, user: &str, input: Search) -> Result<Vec<Value>, AppError> {
    let term = input.q.trim();
    if term.is_empty() || term.len() > 2048 {
        return Err(AppError::BadRequest("Invalid search".into()));
    }
    if term.starts_with("https://") || term.trim_start_matches('@').contains('@') {
        base_url()?;
        actor_key(&state, user).await?;
        let remote = resolve(&state, user, term).await?;
        return Ok(vec![
            json!({"id":remote["id"],"user_name":remote["user_name"],"display_name":remote["display_name"],"emojis":remote["emojis"],"avatar":remote["avatar"],"remote":true,"url":remote["id"]}),
        ]);
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows = query(&mut tx, "SELECT json_build_object('id',u.id,'user_name',u.user_name,'display_name',COALESCE(p.display_name,u.display_name),'created_at',u.created_at,'avatar_url',u.avatar_url,'remote',false)::text FROM users u LEFT JOIN apub_profiles p ON p.user_id=u.id WHERE NOT u.is_bot AND (strpos(lower(u.user_name),lower($1))>0 OR strpos(lower(COALESCE(p.display_name,u.display_name)),lower($1))>0) ORDER BY u.user_name LIMIT 30", &[term.trim_start_matches('@')]).await?;
    Ok(rows)
}

pub async fn likes(state: Context, id: String) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    one(&mut tx,"SELECT '{}'::text FROM home_posts WHERE id=$1 AND apub AND deleted_at IS NULL AND visibility IN ('public','unlisted')",&[&id]).await?;
    let count = one(
        &mut tx,
        "SELECT json_build_object('count',(SELECT count(*) FROM apub_reactions r WHERE r.post_id=$1 AND NOT EXISTS(SELECT 1 FROM apub_actors a WHERE a.id=r.actor_id AND a.blocked) AND (r.user_id IS NULL OR NOT EXISTS(SELECT 1 FROM home_posts WHERE id=$1 AND channel_id IS NOT NULL)))+(SELECT count(*) FROM message_reactions r JOIN home_posts p ON p.id=r.message_id WHERE p.id=$1 AND p.channel_id IS NOT NULL))::text",
        &[&id],
    )
    .await?;
    Ok(
        json!({"@context":CONTEXT,"id":format!("{}/api/activitypub/notes/{id}/likes",base_url()?),"type":"Collection","totalItems":count["count"]}),
    )
}
