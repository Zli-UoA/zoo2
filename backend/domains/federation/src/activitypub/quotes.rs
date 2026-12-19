//! One-level, origin-verified quote cards delivered with the Home page, without per-card APIs.
use super::*;

type QuoteFlights =
    std::collections::HashMap<(String, String), std::sync::Weak<tokio::sync::Mutex<()>>>;
static FLIGHTS: std::sync::LazyLock<tokio::sync::Mutex<QuoteFlights>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(QuoteFlights::new()));
static RESOLUTIONS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

testable! {
fn spawn_resolution_task(
    task: impl std::future::Future<Output = ()> + Send + 'static,
) -> Option<tokio::task::JoinHandle<()>> {
    let permit = RESOLUTIONS.try_acquire().ok()?;
    Some(tokio::spawn(async move {
        let _permit = permit;
        task.await;
    }))
}
}

testable! {
async fn schedule(state: Context, user: String, activity: Value) -> Result<(), AppError> {
    match activity["type"].as_str() {
        Some("Create" | "Update") if emoji::note_quote_uri(&activity["object"]).is_some() => {}
        Some("Announce") => {}
        _ => return Ok(()),
    }
    // Ordinary Announce activities and cached/local originals must not occupy
    // the scarce network slots. This preparation performs database reads only.
    let Some(uri) = eligible_target(&state, &user, &activity).await? else {
        return Ok(());
    };
    let Some(flight) = claim_quote(&uri, &user).await else {
        return Ok(());
    };
    let task = async move {
        let _flight = flight;
        let result =
            tokio::time::timeout(Duration::from_secs(20), resolve(&state, &user, &uri)).await;
        match result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::debug!(%error, "Quoted Note could not be resolved"),
            Err(_) => tracing::debug!("Quote resolution timed out"),
        }
    };
    if spawn_resolution_task(task).is_none() {
        tracing::debug!("Quote resolution capacity reached; keeping the original link");
    }
    Ok(())
}
}

testable! {
async fn claim_quote(uri: &str, user: &str) -> Option<tokio::sync::OwnedMutexGuard<()>> {
    let mutex = {
        let mut flights = FLIGHTS.lock().await;
        flights.retain(|_, weak| weak.strong_count() > 0);
        let entry = flights
            .entry((uri.to_owned(), user.to_owned()))
            .or_default();
        if let Some(mutex) = entry.upgrade() {
            mutex
        } else {
            let mutex = std::sync::Arc::new(tokio::sync::Mutex::new(()));
            *entry = std::sync::Arc::downgrade(&mutex);
            mutex
        }
    };
    mutex.try_lock_owned().ok()
}
}

testable! {
async fn eligible_target(
    state: &Context,
    user: &str,
    activity: &Value,
) -> Result<Option<String>, AppError> {
    let announce = activity["type"] == "Announce";
    let id = match activity["type"].as_str() {
        Some("Create" | "Update") => string(&activity["object"], "id")?,
        Some("Announce") => activity["object"]
            .as_str()
            .or_else(|| activity["object"]["id"].as_str())
            .ok_or_else(|| AppError::BadRequest("Missing Announce object".into()))?,
        _ => return Ok(None),
    };
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    // Only a stored post delivered to this recipient may authorize a quote fetch.
    let accepted = query(&mut tx, "SELECT json_build_object('quote_uri',p.quote_uri)::text FROM apub_remote_posts p JOIN apub_actors a ON a.id=p.actor_id WHERE p.id=$1 AND p.quote_uri IS NOT NULL AND p.deleted_at IS NULL AND NOT a.blocked AND (($5::boolean AND EXISTS(SELECT 1 FROM apub_reposts r JOIN apub_repost_recipients rr ON rr.activity_id=r.activity_id WHERE r.post_id=p.id AND r.activity_id=$4 AND rr.user_id=$2)) OR (NOT $5::boolean AND p.actor_id=$3 AND EXISTS(SELECT 1 FROM apub_remote_recipients WHERE post_id=p.id AND user_id=$2)))", &[id,user,string(activity,"actor")?,string(activity,"id")?,if announce {"true"} else {"false"}]).await?;
    let Some(row) = accepted.first() else {
        return Ok(None);
    };
    let Some(uri) = emoji::note_quote_uri(&json!({"quoteUri":row["quote_uri"]})) else {
        return Ok(None);
    };
    if !announce && emoji::note_quote_uri(&activity["object"]).as_ref() != Some(&uri) {
        return Ok(None);
    }
    let uri = uri.as_str();
    if uri == id || uri.starts_with(&format!("{}/api/activitypub/notes/", base_url()?)) {
        return Ok(None);
    }
    if known_original(&mut tx, user, uri).await? {
        return Ok(None);
    }
    Ok(Some(uri.to_owned()))
}
}

const REMOTE_QUOTE: &str = include_str!("remote_quote.sql");

testable! {
async fn known_original(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    uri: &str,
) -> Result<bool, AppError> {
    let sql = format!(
        "SELECT '{{}}'::text WHERE EXISTS(
           SELECT 1 FROM (VALUES ($1::text,$2::text)) target(id,user_id)
           CROSS JOIN LATERAL ({REMOTE_QUOTE}) original
         ) OR EXISTS(SELECT 1 FROM apub_remote_tombstones WHERE id=$1)"
    );
    Ok(!query(tx, &sql, &[uri, user]).await?.is_empty())
}
}

testable! {
async fn resolve(state: &Context, user: &str, uri: &str) -> Result<(), AppError> {
    let mut db = state.db.clone();
    // A concurrent signer may already have saved a public original.
    let mut tx = db.transaction().await?;
    if known_original(&mut tx, user, uri).await? {
        return Ok(());
    }
    drop(tx);
    // Fetch with this recipient's actor signature. Nested quotes stay unresolved.
    let note = transport::fetch_json_with_retry(state, Some(user), uri).await?;
    reposts::store_quoted_note(state, user, uri, &note).await
}
}

pub fn valid_quote_uri(uri: &str) -> bool {
    emoji::note_quote_uri(&json!({"quoteUrl": uri})).is_some()
}

/// A portable link for readers without structured quote support. Only used for output.
pub(super) fn fallback_text(comment: &str, uri: &str) -> String {
    format!("{comment}\n\nRE: <{uri}>")
}

pub async fn decorate(
    ports: &dyn Ports,
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    posts: &mut [Value],
) -> Result<(), AppError> {
    let ids: Vec<&str> = posts
        .iter()
        .flat_map(|p| [p["id"].as_str(), p["parent"]["id"].as_str()])
        .flatten()
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let base = base_url().unwrap_or_default();
    let sql = r#"WITH refs AS (
      SELECT p.id,p.quote_uri
      FROM (SELECT DISTINCT jsonb_array_elements_text($1::jsonb) AS id) ids
      CROSS JOIN LATERAL (
        SELECT id,quote_uri FROM apub_remote_posts WHERE id=ids.id AND quote_uri IS NOT NULL
        UNION ALL SELECT id,quote_uri FROM home_posts WHERE id=ids.id AND quote_uri IS NOT NULL OFFSET 0
      ) p
    ) SELECT json_build_object('id',r.id,'uri',r.quote_uri,'local',starts_with(r.quote_uri,$2 || '/api/activitypub/notes/'),'post',COALESCE(remote.post,local.post))::text FROM refs r
    LEFT JOIN LATERAL (
      SELECT json_build_object('id',p.id,'content',p.content,'user_name',p.user_name || '@' || split_part(p.actor_id,'/',3),'display_name',p.display_name,'created_at',p.published,'emojis',p.emojis,'actor_emojis',p.actor_emojis,'avatar',p.avatar,'media',p.media,'remote',true,'user_id',p.actor_id) AS post
      FROM (VALUES (r.quote_uri,$3::text)) target(id,user_id)
      CROSS JOIN LATERAL (/* remote_quote */ LIMIT 1) p
      OFFSET 0
    ) remote ON true
    LEFT JOIN LATERAL (
      SELECT json_build_object('id',p.id,'content',p.content,'user_name',u.user_name,'display_name',COALESCE(profile.display_name,u.display_name),'created_at',p.created_at,'emojis',COALESCE((SELECT jsonb_agg(jsonb_build_object('name',':'||e.key||':','url',e.value->>'url','image_id',COALESCE(e.value->>'image_id',''),'local',true)) FROM jsonb_each(message_content_emojis(p.content)) e),'[]'::jsonb),'avatar_url',u.avatar_url,'media',p.media,'channel_id',p.channel_id,'remote',false,'user_id',p.user_id) AS post
      FROM home_posts p JOIN users u ON u.id=p.user_id LEFT JOIN apub_profiles profile ON profile.user_id=u.id LEFT JOIN channels c ON c.id=p.channel_id
      WHERE p.id=CASE WHEN starts_with(r.quote_uri,$2 || '/api/activitypub/notes/') THEN substr(r.quote_uri,length($2 || '/api/activitypub/notes/')+1) END AND p.apub AND p.visibility IN ('public','unlisted') AND (/* local_detail_audience */)
      OFFSET 0
    ) local ON true"#.replace("/* remote_quote */", REMOTE_QUOTE)
       .replace("/* local_detail_audience */", &include_str!("../../../../src/routes/home_local_audience.sql")
           .replace("$1", "$3").replace("p.id=$6", "true"));
    let guest = ports.is_guest(tx, user).await?;
    let quotes = query(
        tx,
        &sql,
        &[
            &json!(ids).to_string(),
            &base,
            user,
            if guest { "true" } else { "false" },
        ],
    )
    .await?;
    if quotes.is_empty() {
        return Ok(());
    }
    let originals: std::collections::HashMap<String, Value> = quotes
        .iter()
        .filter_map(|q| q.get("post").filter(|p| p.is_object()))
        .filter_map(|p| Some((p["id"].as_str()?.to_owned(), p.clone())))
        .collect();
    let mut originals: Vec<Value> = originals.into_values().collect();
    if !originals.is_empty() {
        ports.decorate_images(tx, &mut originals).await?;
        remember_display_emojis(tx, &originals).await?;
    }
    let originals: std::collections::HashMap<String, Value> = originals
        .into_iter()
        .filter_map(|p| Some((p["id"].as_str()?.to_owned(), p)))
        .collect();
    let quotes: std::collections::HashMap<String, Value> = quotes
        .into_iter()
        .filter_map(|mut q| {
            let id = q["id"].as_str()?.to_owned();
            q.as_object_mut()?.remove("id");
            if let Some(post) = q["post"]["id"].as_str().and_then(|id| originals.get(id)) {
                q["post"] = post.clone();
            }
            Some((id, q))
        })
        .collect();
    for row in posts {
        if let Some(quote) = row["id"].as_str().and_then(|id| quotes.get(id)) {
            row["quote"] = quote.clone();
        }
        if let Some(quote) = row["parent"]["id"].as_str().and_then(|id| quotes.get(id)) {
            row["parent"]["quote"] = quote.clone();
        }
    }
    Ok(())
}
