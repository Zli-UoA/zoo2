//! Zoo federation: durable delivery, signed inboxes, local channel-linked posts.
#![cfg_attr(
    not(feature = "test-support"),
    doc = r#"
Production callers use the public-key and worker operations. Key rows and
delivery claims are internal to the domain.

```compile_fail
use citadel_federation::activitypub::generate_key;
```

```compile_fail
use citadel_federation::activitypub::local_keys;
```

```compile_fail
use citadel_federation::activitypub::delivery_repository;
```

```compile_fail
use citadel_federation::claim_delivery;
```

```compile_fail
use citadel_federation::complete_delivery;
```
"#
)]

// Cross-crate fixtures can exercise existing internal operations without
// making those operations entry points in the deployed API.
macro_rules! testable {
    (#[$attribute:meta] $keyword:ident $($item:tt)*) => {
        testable!(@ [#[$attribute]] $keyword $($item)*);
    };
    ($keyword:ident $($item:tt)*) => {
        testable!(@ [] $keyword $($item)*);
    };
    (@ [$($attribute:tt)*] $($item:tt)*) => {
        #[cfg(feature = "test-support")]
        $($attribute)*
        #[doc(hidden)]
        pub $($item)*

        #[cfg(not(feature = "test-support"))]
        $($attribute)*
        pub(crate) $($item)*
    };
}
pub mod channel_reactions;
pub mod emoji;
pub mod emoji_cache;
pub mod inbox;
pub mod instance_colors;
pub mod interactions;
pub mod kitchen;
pub mod note_identity;
pub mod outbox;
pub const REMOTE_PUBLIC_AUDIENCE: &str =
    "p.origin_verified AND p.visibility='public' AND NOT p.audience_hidden";
pub mod actors;
pub mod documents;
pub mod profile;
pub mod public_profile;
pub mod quotes;
pub mod remote_counts;
pub mod reposts;
pub mod transport;
use crate::Error as AppError;
use rows::{one, query};
mod ports;
mod rows;
pub use ports::*;
use serde_json::{Value, json};
use std::time::Duration;
pub const PUBLIC: &str = "https://www.w3.org/ns/activitystreams#Public";
pub const CONTEXT: &str = "https://www.w3.org/ns/activitystreams";
pub const CONTENT_TYPE: &str = "application/activity+json";
fn internal(e: impl Into<anyhow::Error>) -> AppError {
    AppError::Internal(e.into())
}
fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str, AppError> {
    v[key]
        .as_str()
        .ok_or_else(|| AppError::BadRequest(format!("Missing or invalid {key}")))
}
pub fn base_url() -> Result<String, AppError> {
    let raw = std::env::var("ACTIVITYPUB_BASE_URL")
        .map_err(|_| AppError::NotFound("Federation is not configured".into()))?;
    if raw.is_empty() {
        return Err(AppError::NotFound("Federation is not configured".into()));
    }
    let url = reqwest::Url::parse(&raw).map_err(internal)?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || (url.scheme() == "http"
            && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
    {
        return Err(AppError::BadRequest("ACTIVITYPUB_BASE_URL must be a canonical HTTPS origin (HTTP loopback only for development)".into()));
    }
    if url.scheme() == "http" && std::env::var("ENVIRONMENT").as_deref() == Ok("production") {
        return Err(AppError::BadRequest(
            "Federation requires HTTPS in production".into(),
        ));
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}
pub fn actor_id(user: &str) -> Result<String, AppError> {
    Ok(format!("{}/api/activitypub/users/{user}", base_url()?))
}
pub async fn keys(state: &Context, user: &str) -> Result<Value, AppError> {
    if state.ports.bridge_enabled() {
        return bridge_json(state.ports, BridgeCommand::PublicKey(user.to_owned())).await;
    }
    local_public_key(&state.db, user).await
}

pub async fn local_public_key(db: &toasty::Db, user: &str) -> Result<Value, AppError> {
    let key = local_keys(db, user).await?;
    Ok(json!({"public_key":string(&key,"public_key")?}))
}

testable! {
async fn local_keys(db: &toasty::Db, user: &str) -> Result<Value, AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    query(&mut tx,"SELECT '{}'::text FROM (SELECT pg_advisory_xact_lock(hashtextextended('apub-key:' || $1,0))) locked",&[user]).await?;
    let found = query(
        &mut tx,
        "SELECT row_to_json(k)::text FROM apub_keys k WHERE user_id=$1",
        &[user],
    )
    .await?;
    if let Some(key) = found.into_iter().next() {
        return Ok(key);
    }
    let key = generate_key(&mut tx, user).await?;
    tx.commit().await?;
    Ok(key)
}
}

testable! {
async fn generate_key(tx: &mut toasty::Transaction<'_>, user: &str) -> Result<Value, AppError> {
    let (private, public) = tokio::task::spawn_blocking(|| -> Result<_, AppError> {
        let rsa = openssl::rsa::Rsa::generate(2048).map_err(internal)?;
        let key = openssl::pkey::PKey::from_rsa(rsa).map_err(internal)?;
        Ok((
            String::from_utf8(key.private_key_to_pem_pkcs8().map_err(internal)?)
                .map_err(internal)?,
            String::from_utf8(key.public_key_to_pem().map_err(internal)?).map_err(internal)?,
        ))
    })
    .await
    .map_err(internal)??;
    toasty::sql::statement("INSERT INTO apub_keys(user_id,private_key,public_key) VALUES($1,$2,$3) ON CONFLICT DO NOTHING").bind(user).bind(private).bind(public).exec(&mut *tx).await?;
    one(
        tx,
        "SELECT row_to_json(k)::text FROM apub_keys k WHERE user_id=$1",
        &[user],
    )
    .await
}
}
pub fn note_value(ports: &dyn Core, post: &Value) -> Result<Value, AppError> {
    let id = string(post, "id")?;
    let author = actor_id(string(post, "user_id")?)?;
    let followers = format!("{author}/followers");
    let visibility = string(post, "visibility")?;
    let (to, mut cc) = match visibility {
        "public" => (vec![PUBLIC], vec![followers.as_str()]),
        "unlisted" => (vec![followers.as_str()], vec![PUBLIC]),
        "followers" => (vec![followers.as_str()], vec![]),
        _ => return Err(AppError::NotFound("Local post".into())),
    };
    let mut tags = Vec::new();
    if let Some(recipient) = post["reply_actor"].as_str() {
        if !cc.contains(&recipient) {
            cc.push(recipient);
        }
        tags.push(json!({"type":"Mention","href":recipient,"name":recipient}));
    }
    let content = html_escape::encode_safe(string(post, "content")?).replace('\n', "<br>");
    let mut note = json!({"@context":[CONTEXT,{"_misskey_content":"https://misskey-hub.net/ns#_misskey_content","blurhash":"http://joinmastodon.org/ns#blurhash","sensitive":"as:sensitive"}],"source":{"content":post["content"],"mediaType":"text/x.misskeymarkdown"},"_misskey_content":post["content"],"type":"Note","id":format!("{}/api/activitypub/notes/{id}",base_url()?),"attributedTo":author,"published":post["created_at"],"updated":post["updated_at"],"content":content,"mediaType":"text/html","likes":format!("{}/api/activitypub/notes/{id}/likes",base_url()?),"to":to,"cc":cc});
    let media_base = base_url()?;
    let attachments = post["media"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|item| {
            let url = item["url"].as_str().map(|url| {
                if url.starts_with("/api/home/images/") {
                    format!("{media_base}{url}")
                } else {
                    url.to_owned()
                }
            });
            let mut attachment = json!({"type":"Document","mediaType":item["media_type"],"name":item["description"].as_str().or(item["name"].as_str()),"url":url});
            attachment["sensitive"] = json!(item["is_sensitive"] == true);
            for key in ["width", "height", "blurhash"] {
                if !item[key].is_null() {
                    attachment[key] = item[key].clone();
                }
            }
            attachment
        })
        .collect::<Vec<_>>();
    note["sensitive"] = json!(
        post["sensitive"] == true
            || post["media"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["is_sensitive"] == true))
    );
    if !attachments.is_empty() {
        note["attachment"] = json!(attachments);
    }
    if let Some(parent) = post["parent_uri"].as_str() {
        note["inReplyTo"] = json!(parent);
    }
    let mut emojis = post["emojis"].as_array().cloned().unwrap_or_default();
    for kitchen in kitchen::content_emojis(ports, string(post, "content")?) {
        if !emojis.iter().any(|e| e["name"] == kitchen["name"]) {
            emojis.push(kitchen);
        }
    }
    if post["emojis"].is_array() || !emojis.is_empty() {
        tags.extend(emojis.iter().map(emoji::as_tag));
        note["@context"] = json!([CONTEXT,{"Emoji":"http://joinmastodon.org/ns#Emoji","_misskey_content":"https://misskey-hub.net/ns#_misskey_content","blurhash":"http://joinmastodon.org/ns#blurhash","sensitive":"as:sensitive"}]);
    }
    if !tags.is_empty() || post["emojis"].is_array() {
        note["tag"] = json!(tags);
    }
    if let Some(uri) = post["quote_uri"].as_str() {
        let source = quotes::fallback_text(string(post, "content")?, uri);
        note["source"]["content"] = json!(source);
        note["_misskey_content"] = json!(source);
        let href = html_escape::encode_double_quoted_attribute(uri);
        let label = html_escape::encode_text(uri);
        note["content"] = json!(format!(
            r#"{content}<br><br>RE: <a href="{href}">{label}</a>"#
        ));
        note["quoteUrl"] = json!(uri);
        note["_misskey_quote"] = json!(uri);
        note["@context"][1]["quoteUrl"] = json!("as:quoteUrl");
        note["@context"][1]["_misskey_quote"] = json!("https://misskey-hub.net/ns#_misskey_quote");
    }
    Ok(note)
}

testable! {
async fn with_workspace_emojis(
    ports: &dyn Media,
    tx: &mut toasty::Transaction<'_>,
    post: &Value,
) -> Result<Value, AppError> {
    let mut posts = vec![post.clone()];
    decorate_workspace_posts(ports, tx, &mut posts).await?;
    Ok(posts.remove(0))
}
}

// One option/attachment lookup per page, including anonymous profiles/outboxes.
async fn decorate_workspace_posts(
    ports: &dyn Media,
    tx: &mut toasty::Transaction<'_>,
    posts: &mut [Value],
) -> Result<(), AppError> {
    if posts.is_empty() {
        return Ok(());
    }
    let options = emoji::workspace_options(ports, tx).await?;
    for post in posts.iter_mut() {
        let content = string(post, "content")?;
        post["emojis"] = json!(emoji::workspace_emojis_in_text(&options, content));
    }
    if posts.iter().any(|post| post["channel_id"].is_string()) {
        ports.decorate_images(tx, posts).await?;
    }
    Ok(())
}
testable! {
fn delivery_activity(ports: &dyn Core, payload: &Value) -> Result<Value, AppError> {
    if payload.get("zoo_post").is_none() {
        return Ok(payload.clone());
    }
    let p = &payload["zoo_post"];
    let mut note = note_value(ports, p)?;
    if payload["type"] == "Delete" {
        note = json!({"id":note["id"],"type":"Tombstone"});
    }
    let audience = note_value(ports, p)?;
    Ok(
        json!({"@context":CONTEXT,"id":format!("{}/api/activitypub/activities/{}",base_url()?,string(payload,"activity_id")?),"type":payload["type"],"actor":actor_id(string(p,"user_id")?)?,"object":note,"to":audience["to"],"cc":audience["cc"]}),
    )
}
}
testable! {
async fn queue(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    actor: &str,
    payload: &Value,
) -> Result<(), AppError> {
    toasty::sql::statement(
        "INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES($1,$2,$3,$4)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user)
    .bind(actor)
    .bind(payload.to_string())
    .exec(tx)
    .await?;
    Ok(())
}
}
fn same_origin(a: &str, b: &str) -> bool {
    match (reqwest::Url::parse(a), reqwest::Url::parse(b)) {
        (Ok(a), Ok(b)) => a.origin() == b.origin(),
        _ => false,
    }
}
testable! {
async fn load_remote_actor(
    state: &Context,
    user: Option<&str>,
    id: &str,
    force: bool,
) -> Result<(Value, bool), AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let rows=query(&mut tx,"SELECT row_to_json(a)::text FROM apub_actors a WHERE id=$1 AND fetched_at>now()-interval '5 minutes'",&[id]).await?;
    if !force && let Some(a) = rows.into_iter().next() {
        if a["blocked"] == true {
            return Err(AppError::Forbidden("Actor is blocked".into()));
        }
        return Ok((a, false));
    }
    drop(tx);
    if same_origin(id, &base_url()?) {
        return Err(AppError::BadRequest("Use a remote actor".into()));
    }
    let doc = transport::fetch_json(state, user, id).await?;
    if string(&doc, "id")? != id
        || !matches!(
            doc["type"].as_str(),
            Some("Person" | "Service" | "Application" | "Group")
        )
        || doc["publicKey"]["owner"] != id
    {
        return Err(AppError::BadRequest(
            "Remote actor identity mismatch".into(),
        ));
    }
    let key = &doc["publicKey"];
    let key_id = string(key, "id")?;
    let pem = string(key, "publicKeyPem")?;
    let rsa = openssl::pkey::PKey::public_key_from_pem(pem.as_bytes()).and_then(|k| k.rsa());
    if !same_origin(key_id, id)
        || pem.len() > 16384
        || !rsa.is_ok_and(|k| (2048..=8192).contains(&(k.size() * 8)))
    {
        return Err(AppError::BadRequest("Invalid actor public key".into()));
    }
    let inbox = string(&doc, "inbox")?;
    if !same_origin(inbox, id) {
        return Err(AppError::BadRequest(
            "Actor inbox must share its origin".into(),
        ));
    }
    // Inbox URLs are validated again at delivery time, including DNS pinning.
    let username = doc["preferredUsername"].as_str().unwrap_or(id);
    let display = doc["name"].as_str().unwrap_or(username);
    let followers = string(&doc, "followers")?;
    if !same_origin(followers, id) {
        return Err(AppError::BadRequest("Invalid followers collection".into()));
    }
    Ok((
        json!({"id":id,"inbox":inbox,"outbox":doc["outbox"],"followers_url":followers,"user_name":username,"display_name":display,"key_id":key_id,"public_key":pem,"emojis":emoji::tags(&doc["tag"]),"avatar":emoji::avatar(&doc["icon"]),"summary":emoji::plain_content(doc["summary"].as_str().unwrap_or("")).chars().take(1000).collect::<String>()}),
        true,
    ))
}
}
testable! {
async fn save_remote_actor(state: &Context, candidate: &Value) -> Result<Value, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let actor_emojis = candidate["emojis"].as_array().cloned().unwrap_or_default();
    emoji::remember(&mut tx, &actor_emojis).await?;
    if candidate["avatar"].is_object() {
        emoji::remember(&mut tx, &[candidate["avatar"].clone()]).await?;
    }
    let actor=one(&mut tx,"INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key,emojis,avatar,summary) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10) ON CONFLICT(id) DO UPDATE SET inbox=EXCLUDED.inbox,followers_url=EXCLUDED.followers_url,user_name=EXCLUDED.user_name,display_name=EXCLUDED.display_name,key_id=EXCLUDED.key_id,public_key=EXCLUDED.public_key,emojis=EXCLUDED.emojis,avatar=EXCLUDED.avatar,summary=EXCLUDED.summary,fetched_at=now() RETURNING row_to_json(apub_actors)::text",&[string(candidate,"id")?,string(candidate,"inbox")?,string(candidate,"followers_url")?,string(candidate,"user_name")?,string(candidate,"display_name")?,string(candidate,"key_id")?,string(candidate,"public_key")?,&json!(actor_emojis).to_string(),&candidate["avatar"].to_string(),candidate["summary"].as_str().unwrap_or("")]).await?;
    if actor["blocked"] == true {
        return Err(AppError::Forbidden("Actor is blocked".into()));
    }
    tx.commit().await?;
    Ok(actor)
}
}
async fn remote_actor(
    state: &Context,
    user: Option<&str>,
    id: &str,
    force: bool,
) -> Result<Value, AppError> {
    let (candidate, fetched) = load_remote_actor(state, user, id, force).await?;
    if fetched {
        save_remote_actor(state, &candidate).await
    } else {
        Ok(candidate)
    }
}
pub async fn remember_display_emojis(
    tx: &mut toasty::Transaction<'_>,
    items: &[Value],
) -> Result<(), AppError> {
    let mut emojis = vec![];
    for item in items {
        for key in ["emojis", "actor_emojis", "media"] {
            if let Some(values) = item[key].as_array() {
                emojis.extend(values.iter().filter(|v| v["image_id"].is_string()).cloned());
            }
        }
        if item["avatar"].is_object() {
            emojis.push(item["avatar"].clone());
        }
        if item["emoji"].is_object() {
            emojis.push(item["emoji"].clone());
        }
        if let Some(reactions) = item["reactions"].as_array() {
            for reaction in reactions {
                if reaction["emoji"].is_object() {
                    emojis.push(reaction["emoji"].clone());
                }
            }
        }
    }
    emojis.retain(|emoji| emoji["local"] != true);
    // Tags are already normalized and authorized by the containing feed/notification query.
    // Multiple rows may refer to the same URL; avoid PostgreSQL updating it twice in one insert.
    emojis.sort_by_key(|v| v["image_id"].as_str().unwrap_or("").to_owned());
    emojis.dedup_by(|a, b| a["image_id"] == b["image_id"]);
    if !emojis.is_empty() {
        emoji::remember(tx, &emojis).await?;
    }
    Ok(())
}
pub async fn worker(state: Context) {
    let (_stop, rx) = tokio::sync::watch::channel(false);
    worker_until(state, rx).await;
}

pub async fn worker_until(state: Context, stop: tokio::sync::watch::Receiver<bool>) {
    if base_url().is_err() {
        return;
    }
    // All five loops share one task. A panic ends the task observed by /healthz.
    let blurhash_workers = futures_util::future::join_all((0..4).map(|_| {
        run_queue("blurhash", stop.clone(), || {
            emoji::complete_next_media_blurhash(&state, Some(&stop))
        })
    }));
    let delivery = run_queue("delivery", stop.clone(), || {
        deliver_unless_stopping(&state, Some(&stop))
    });
    tokio::join!(delivery, blurhash_workers);
}

testable! {
async fn run_queue<F: Future<Output = Result<bool, AppError>>>(
    queue: &str,
    mut stop: tokio::sync::watch::Receiver<bool>,
    mut step: impl FnMut() -> F,
) {
    while !*stop.borrow() {
        // Never race a leased operation against shutdown. Its result must be recorded.
        let delay = match step().await {
            Ok(true) => continue,
            Ok(false) => 2,
            Err(error) => {
                tracing::warn!(%error, queue, "ActivityPub worker failed");
                5
            }
        };
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(delay)) => {},
            _ = stop.changed() => break,
        }
    }
}
}
/// Materialize a pending profile change in the local database.
pub async fn queue_next_actor_update(state: &Context) -> Result<bool, AppError> {
    if base_url().is_err() {
        return Ok(false);
    }
    profile::queue_next_update(state, None).await
}

pub async fn deliver_next(state: &Context) -> Result<bool, AppError> {
    deliver_unless_stopping(state, None).await
}

// The decision to commit is the handoff to the in-flight operation. A stop
// during pool or SQL lock waits must not leave a lease, attempt or queue edit.
// Once COMMIT starts, always await its result and drain the claimed work.
type Stop<'a> = Option<&'a tokio::sync::watch::Receiver<bool>>;

fn stopping(stop: Stop<'_>) -> bool {
    stop.is_some_and(|rx| *rx.borrow())
}

async fn commit_claim(tx: toasty::Transaction<'_>, stop: Stop<'_>) -> Result<bool, AppError> {
    if stopping(stop) {
        tx.rollback().await?;
        return Ok(false);
    }
    tx.commit().await?;
    Ok(true)
}

testable! {
async fn deliver_unless_stopping(state: &Context, stop: Stop<'_>) -> Result<bool, AppError> {
    if base_url().is_err() {
        return Ok(false);
    }
    profile::queue_next_update(state, stop).await?;
    if stopping(stop) {
        return Ok(false);
    }
    let Some(delivery) = claim_delivery(state, stop).await? else {
        return Ok(false);
    };
    let delivery = &delivery;
    let actor = string(delivery, "actor_id")?;
    let user = string(delivery, "user_id")?;
    let payload: Value = serde_json::from_str(string(delivery, "payload")?).map_err(internal)?;
    let result = async {
        let a = remote_actor(state, Some(user), actor, false).await?;
        let mut payload = payload.clone();
        if payload.get("zoo_post").is_some() {
            let mut db = state.db.clone();
            let mut tx = db.transaction().await?;
            payload["zoo_post"] =
                with_workspace_emojis(state.ports, &mut tx, &payload["zoo_post"]).await?;
        }
        let activity = delivery_activity(state.ports, &payload)?;
        transport::request(
            state,
            Some(user),
            reqwest::Method::POST,
            string(&a, "inbox")?,
            Some(&activity),
        )
        .await
    }
    .await;
    complete_delivery(state, delivery, result).await?;
    Ok(true)
}
}
#[cfg(feature = "test-support")]
pub mod delivery_repository;
#[cfg(not(feature = "test-support"))]
mod delivery_repository;
use delivery_repository::{claim_delivery, complete_delivery};
