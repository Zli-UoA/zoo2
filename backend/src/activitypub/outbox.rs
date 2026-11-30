//! Bounded, on-demand history discovery for remote profile views.
use super::*;
use futures_util::{StreamExt, stream};
use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::Instant,
};

const MAX_PAGES: usize = 2;
const MAX_NOTES: usize = 24;
const MAX_COLLECTION_BYTES: usize = 512 * 1024;
const MAX_COOLDOWN_ENTRIES: usize = 512;
const COOLDOWN: Duration = Duration::from_secs(300);
const DEADLINE: Duration = Duration::from_secs(25);
static ACTIVE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static RECENT: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Mutex::default);

type PendingCursor = (String, String);
static PENDING_CURSOR: LazyLock<Mutex<HashMap<String, PendingCursor>>> =
    LazyLock::new(Mutex::default);

pub(super) fn schedule(state: AppState, user: String, actor: &str, outbox: Option<Value>) {
    let Ok(slot) = ACTIVE.try_acquire() else {
        return;
    };
    if !claim(format!("actor:{actor}")) {
        return;
    }

    let actor = actor.to_owned();
    tokio::spawn(async move {
        let _slot = slot;
        if let Ok(Err(error)) =
            tokio::time::timeout(DEADLINE, backfill(&state, &user, &actor, outbox)).await
        {
            tracing::debug!(%error, "ActivityPub outbox unavailable");
        }
    });
}

fn claim(key: String) -> bool {
    let mut recent = RECENT.lock().expect("outbox cooldown lock");
    let now = Instant::now();
    if recent
        .get(&key)
        .is_some_and(|started| now.duration_since(*started) < COOLDOWN)
    {
        return false;
    }
    if recent.len() == MAX_COOLDOWN_ENTRIES
        && let Some(oldest) = recent.iter().min_by_key(|(_, started)| *started)
    {
        let oldest = oldest.0.clone();
        recent.remove(&oldest);
    }
    recent.insert(key, now);
    true
}

pub(crate) fn schedule_visible_recheck(state: AppState, user: String, rows: &[Value]) {
    let Ok(slot) = ACTIVE.try_acquire() else {
        return;
    };
    let ids: Vec<_> = {
        let recent = RECENT.lock().expect("outbox cooldown lock");
        rows.iter()
            .filter(|row| {
                row["remote"] == true
                    && matches!(row["visibility"].as_str(), Some("public" | "unlisted"))
            })
            .filter_map(|row| row["id"].as_str())
            .filter(|id| recheck_age(id, &recent).is_some())
            .collect()
    };
    if ids.is_empty() {
        return;
    }
    let ids = json!(ids).to_string();
    tokio::spawn(async move {
        let _slot = slot;
        if let Ok(Err(error)) = tokio::time::timeout(DEADLINE, async {
            let posts = select_rechecks(cached_visible_notes(&state, &ids).await?, MAX_NOTES);
            recheck_cached(&state, &user, &posts, 4).await;
            Ok::<_, AppError>(())
        })
        .await
        {
            tracing::debug!(%error, "ActivityPub visible Note recheck failed");
        }
    });
}

async fn cached_visible_notes(state: &AppState, ids: &str) -> Result<Vec<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let posts = query(&mut tx, "
        SELECT json_build_object('id',p.id,'actor',p.actor_id,'row_version',p.row_version)::text
        FROM jsonb_array_elements_text($1::jsonb) WITH ORDINALITY ids(id,position)
        CROSS JOIN LATERAL (
            SELECT p.*,p.xmin::text AS row_version FROM apub_remote_posts p WHERE p.id=ids.id AND p.origin_verified
                AND p.visibility IN ('public','unlisted') AND p.deleted_at IS NULL AND NOT p.audience_hidden OFFSET 0
        ) p
        JOIN apub_actors a ON a.id=p.actor_id AND NOT a.blocked ORDER BY ids.position", &[ids]).await?;
    tx.commit().await?;
    Ok(posts)
}

async fn backfill(
    state: &AppState,
    user: &str,
    actor: &str,
    outbox: Option<Value>,
) -> Result<(), AppError> {
    let public = cached_public_notes(state, actor).await?;
    let pending_limit = if public.is_empty() {
        MAX_NOTES
    } else {
        MAX_NOTES / 2
    };
    let pending = cached_pending_notes(state, actor, pending_limit).await?;
    let public = select_rechecks(public, MAX_NOTES - pending.len());
    let versions = pending
        .iter()
        .chain(&public)
        .filter_map(|post| {
            Some((
                post["id"].as_str()?.to_owned(),
                post["row_version"].as_str()?.to_owned(),
            ))
        })
        .collect();

    // Reserve one lane each for recovery and deletion checks. A slow Actor,
    // collection page or batch of new Notes must not stall either lane.
    let crawl_concurrency = 4 - usize::from(!pending.is_empty()) - usize::from(!public.is_empty());
    let (result, _, _) = tokio::join!(
        crawl(state, user, actor, outbox, &versions, crawl_concurrency),
        recheck_cached(state, user, &pending, 1),
        recheck_cached(state, user, &public, 1),
    );
    result
}

fn recheck_age(id: &str, recent: &HashMap<String, Instant>) -> Option<Option<Instant>> {
    let last = recent.get(&format!("note:{id}")).copied();
    last.is_none_or(|started| started.elapsed() >= COOLDOWN)
        .then_some(last)
}

fn select_rechecks(posts: Vec<Value>, limit: usize) -> Vec<Value> {
    let recent = RECENT.lock().expect("outbox cooldown lock");
    let mut candidates: Vec<_> = posts
        .into_iter()
        .filter_map(|post| recheck_age(post["id"].as_str()?, &recent).map(|last| (last, post)))
        .collect();
    candidates.sort_by_key(|(last, _)| *last);
    candidates
        .into_iter()
        .take(limit)
        .map(|(_, post)| post)
        .collect()
}

async fn crawl(
    state: &AppState,
    user: &str,
    actor: &str,
    outbox: Option<Value>,
    versions: &HashMap<String, String>,
    concurrency: usize,
) -> Result<(), AppError> {
    let outbox = match outbox {
        Some(outbox) => outbox,
        None => {
            let (mut doc, _) = load_remote_actor(state, Some(user), actor, true).await?;
            let outbox = doc["outbox"].take();
            if !outbox.is_null() {
                save_remote_actor(state, &doc).await?;
            }
            outbox
        }
    };
    let Some(outbox) = link_url(&outbox).filter(|url| same_origin(url, actor)) else {
        return Ok(());
    };
    let mut page =
        transport::fetch_json_limit(state, Some(user), outbox, MAX_COLLECTION_BYTES).await?;
    let mut seen_pages = HashSet::from([outbox.to_owned()]);
    let mut seen_sources = HashSet::new();
    for index in 0..MAX_PAGES {
        // A collection can contain items directly or point to its first page.
        if index == 0
            && let Some(first) = page.get("first")
        {
            page = read_page(state, user, actor, first.clone(), &mut seen_pages)
                .await?
                .unwrap_or(page);
        }
        let remaining = MAX_NOTES - seen_sources.len();
        let notes = page["orderedItems"]
            .as_array()
            .or_else(|| page["items"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|entry| note_id(entry, actor))
            .filter(|id| seen_sources.insert((*id).to_owned()))
            .take(remaining)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        stream::iter(notes)
            .for_each_concurrent(concurrency, |id| async move {
                if let Err(error) = import_note(state, user, actor, &id, versions).await {
                    tracing::debug!(%error, "ActivityPub outbox Note skipped");
                }
            })
            .await;
        if seen_sources.len() >= MAX_NOTES || index + 1 == MAX_PAGES {
            break;
        }
        let Some(next) =
            read_page(state, user, actor, page["next"].clone(), &mut seen_pages).await?
        else {
            break;
        };
        page = next;
    }
    Ok(())
}

async fn read_page(
    state: &AppState,
    user: &str,
    actor: &str,
    link: Value,
    seen: &mut HashSet<String>,
) -> Result<Option<Value>, AppError> {
    if let Some(url) = link_url(&link) {
        if !same_origin(url, actor) || !seen.insert(url.to_owned()) {
            return Ok(None);
        }
        if !link["orderedItems"].is_array() && !link["items"].is_array() {
            return transport::fetch_json_limit(state, Some(user), url, MAX_COLLECTION_BYTES)
                .await
                .map(Some);
        }
    }
    Ok(link.is_object().then_some(link))
}

fn link_url(value: &Value) -> Option<&str> {
    value
        .as_str()
        .or_else(|| value["href"].as_str())
        .or_else(|| value["id"].as_str())
}

fn note_id<'a>(entry: &'a Value, actor: &str) -> Option<&'a str> {
    let note = match entry["type"].as_str() {
        Some("Create") if entry["actor"] == actor => &entry["object"],
        Some("Note") | None => entry,
        _ => return None,
    };
    note.as_str()
        .or_else(|| note["id"].as_str())
        .filter(|url| url.len() <= 2048 && same_origin(url, actor))
}

async fn import_note(
    state: &AppState,
    user: &str,
    actor: &str,
    id: &str,
    versions: &HashMap<String, String>,
) -> Result<(), AppError> {
    if !claim(format!("note:{id}")) {
        return Ok(());
    }
    let response = transport::request(state, Some(user), reqwest::Method::GET, id, None).await?;
    if response.status() == reqwest::StatusCode::GONE {
        if let Some(version) = versions.get(id) {
            retire_cached(state, actor, id, version).await?;
        }
        return Ok(());
    }
    let document = transport::read_json(response, 256 * 1024).await?;
    if document["type"] == "Create" {
        if let Some(object) = referenced_note(&document, actor, id) {
            if claim(format!("note:{object}")) {
                recheck_note(
                    state,
                    user,
                    actor,
                    object,
                    versions.get(object).map(String::as_str),
                )
                .await?;
            }
        }
        return Ok(());
    }
    observe_note(state, user, actor, id, &document).await
}

async fn recheck_note(
    state: &AppState,
    user: &str,
    actor: &str,
    id: &str,
    version: Option<&str>,
) -> Result<(), AppError> {
    let response = transport::request(state, Some(user), reqwest::Method::GET, id, None).await?;
    if response.status() == reqwest::StatusCode::GONE {
        if let Some(version) = version {
            retire_cached(state, actor, id, version).await?;
        }
        return Ok(());
    }
    let note = transport::read_json(response, 256 * 1024).await?;
    observe_note(state, user, actor, id, &note).await
}

fn referenced_note<'a>(activity: &'a Value, actor: &str, id: &str) -> Option<&'a str> {
    (activity["type"] == "Create" && activity["id"] == id)
        .then(|| note_id(activity, actor))
        .flatten()
        .filter(|object| *object != id)
}

async fn observe_note(
    state: &AppState,
    user: &str,
    actor: &str,
    id: &str,
    note: &Value,
) -> Result<(), AppError> {
    if note["type"] != "Note"
        || note["id"] != id
        || inbox::object_id(&note["attributedTo"]) != Some(actor)
        || !same_origin(id, actor)
    {
        return Ok(());
    }
    if inbox::audience(note, "to").contains(&PUBLIC) {
        return reposts::store_public_note(state, user, id, note).await;
    }
    let unlisted = inbox::audience(note, "cc").contains(&PUBLIC);
    let published = string(note, "published")?
        .parse::<jiff::Timestamp>()
        .map_err(internal)?;
    let updated = match note.get("updated") {
        Some(value) if !value.is_null() => value
            .as_str()
            .ok_or_else(|| AppError::BadRequest("Invalid Note version".into()))?
            .parse::<jiff::Timestamp>()
            .map_err(internal)?,
        _ => published,
    };
    let future = jiff::Timestamp::now() + jiff::SignedDuration::from_secs(300);
    if published > future || updated > future {
        return Ok(());
    }
    let result = if unlisted {
        match reposts::refresh_unlisted_note(state, user, id, note).await {
            Ok(true) => return Ok(()),
            Ok(false) => Ok(()),
            Err(error) => Err(error),
        }
    } else {
        Ok(())
    };
    // Audience and version are valid even when this payload cannot be stored.
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    note_identity::lock(&mut tx, id).await?;
    query(&mut tx, "
        UPDATE apub_remote_posts SET
            origin_narrowed_at=CASE WHEN $4::boolean THEN origin_narrowed_at ELSE $3::timestamptz END,
            origin_unlisted_at=CASE WHEN $4::boolean THEN $3::timestamptz ELSE origin_unlisted_at END
        WHERE id=$1 AND actor_id=$2 AND origin_verified AND visibility IN ('public','unlisted') AND deleted_at IS NULL
            AND updated_at<=$3::timestamptz
            AND CASE WHEN $4::boolean THEN origin_unlisted_at IS NULL OR origin_unlisted_at<$3::timestamptz
                     ELSE origin_narrowed_at IS NULL OR origin_narrowed_at<$3::timestamptz END
        RETURNING '{}'::text", &[id,actor,&updated.to_string(), if unlisted {"true"} else {"false"}]).await?;
    tx.commit().await?;
    result
}

async fn cached_pending_notes(
    state: &AppState,
    actor: &str,
    limit: usize,
) -> Result<Vec<Value>, AppError> {
    let after = PENDING_CURSOR
        .lock()
        .expect("outbox pending cursor lock")
        .get(actor)
        .cloned();
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let mut posts = Vec::new();
    let start = ("-infinity", "");
    for (time, id) in after
        .as_ref()
        .map(|(time, id)| (time.as_str(), id.as_str()))
        .into_iter()
        .chain(std::iter::once(start))
    {
        posts = query(&mut tx,
            "SELECT json_build_object('id',id,'actor',actor_id,'row_version',xmin::text,'pending_at',origin_unlisted_at)::text
             FROM apub_remote_posts
             WHERE actor_id=$1 AND origin_verified AND deleted_at IS NULL AND audience_hidden
               AND (origin_narrowed_at IS NULL OR origin_narrowed_at<origin_unlisted_at)
               AND (origin_unlisted_at>updated_at AND visibility IN ('public','unlisted')
                 OR origin_unlisted_at=updated_at AND visibility='public')
               AND (origin_unlisted_at,id)>($3::timestamptz,$4)
             ORDER BY origin_unlisted_at,id LIMIT $2::integer",
            &[actor, &limit.to_string(), time, id],
        ).await?;
        if !posts.is_empty() {
            break;
        }
        PENDING_CURSOR
            .lock()
            .expect("outbox pending cursor lock")
            .remove(actor);
    }
    tx.commit().await?;
    Ok(posts)
}

fn advance_pending_cursor(actor: &str, time: &str, id: &str) {
    let mut cursors = PENDING_CURSOR.lock().expect("outbox pending cursor lock");
    if cursors.len() >= MAX_COOLDOWN_ENTRIES
        && !cursors.contains_key(actor)
        && let Some(key) = cursors.keys().next().cloned()
    {
        cursors.remove(&key);
    }
    cursors.insert(actor.to_owned(), (time.to_owned(), id.to_owned()));
}

async fn cached_public_notes(state: &AppState, actor: &str) -> Result<Vec<Value>, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let posts = query(
        &mut tx,
        "SELECT json_build_object('id',id,'actor',actor_id,'row_version',xmin::text)::text FROM apub_remote_posts
         WHERE actor_id=$1 AND origin_verified AND visibility='public' AND deleted_at IS NULL AND NOT audience_hidden
         ORDER BY published DESC,id DESC LIMIT $2::integer",
        &[actor, &MAX_NOTES.to_string()],
    )
    .await?;
    tx.commit().await?;
    Ok(posts)
}

async fn recheck_cached(state: &AppState, user: &str, posts: &[Value], concurrency: usize) {
    stream::iter(posts.iter().filter_map(|post| {
        let id = post["id"].as_str()?;
        let actor = post["actor"].as_str()?;
        let version = post["row_version"].as_str()?;
        same_origin(id, actor).then_some((id, actor, version, post["pending_at"].as_str()))
    }))
    .for_each_concurrent(concurrency, |(id, actor, version, pending_at)| async move {
        if !claim(format!("note:{id}")) {
            return;
        }
        if let Some(pending_at) = pending_at {
            advance_pending_cursor(actor, pending_at, id);
        }
        if let Err(error) = recheck_note(state, user, actor, id, Some(version)).await {
            tracing::debug!(%error, "ActivityPub cached Note recheck failed");
        }
    })
    .await;
}

async fn retire_cached(
    state: &AppState,
    actor: &str,
    id: &str,
    version: &str,
) -> Result<(), AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    note_identity::lock(&mut tx, id).await?;
    query(
        &mut tx,
        r#"
        WITH retired AS (
          UPDATE apub_remote_posts SET deleted_at=now()
          WHERE id=$1 AND actor_id=$2 AND origin_verified AND visibility IN ('public','unlisted') AND deleted_at IS NULL
            AND xmin::text=$3
          RETURNING id,actor_id
        )
        INSERT INTO apub_remote_tombstones(id,actor_id)
        SELECT id,actor_id FROM retired ON CONFLICT DO NOTHING RETURNING '{}'::text
    "#,
        &[id, actor, version],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a migrated PostgreSQL database"]
    async fn gone_recheck_retires_only_the_observed_version() -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
        let id = format!("{actor}/posts/1");
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'history','public','2026-01-01','2026-01-02',true)")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let state = AppState::new(db, config);
        let version = cached_public_notes(&state, &actor).await?[0]["row_version"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut writer = state.db.clone();
        toasty::sql::statement(
            "UPDATE apub_remote_posts SET content='edited',visibility='unlisted' WHERE id=$1",
        )
        .bind(id.as_str())
        .exec(&mut writer)
        .await?;
        retire_cached(&state, &actor, &id, &version).await?;
        let visible = cached_visible_notes(&state, &json!([id]).to_string()).await?;
        assert_eq!(visible.len(), 1);
        let current = string(&visible[0], "row_version")?;
        retire_cached(&state, &actor, &id, current).await?;
        assert!(
            cached_visible_notes(&state, &json!([id]).to_string())
                .await?
                .is_empty()
        );
        let mut db = state.db.clone();
        let mut tx = db.transaction().await?;
        one(
            &mut tx,
            "SELECT '{}'::text FROM apub_remote_tombstones WHERE id=$1 AND actor_id=$2",
            &[&id, &actor],
        )
        .await?;
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a migrated PostgreSQL database"]
    async fn nonpublic_origin_observation_hides_only_matching_current_note() -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
        let id = format!("{actor}/posts/1");
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'history','public','2026-01-01','2026-01-02',true)")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let state = AppState::new(db, config);
        let mut note = json!({"id":id,"type":"Note","attributedTo":actor,"published":"2026-01-01T00:00:00Z","to":[format!("{actor}/followers")]});
        observe_note(&state, "unused", &actor, &id, &note).await?;
        note["updated"] = json!("2026-01-02T00:00:00Z");
        note["id"] = json!(format!("{id}/wrong"));
        observe_note(&state, "unused", &actor, &id, &note).await?;
        assert_eq!(cached_public_notes(&state, &actor).await?.len(), 1);
        note["id"] = json!(id);
        observe_note(&state, "unused", &actor, &id, &note).await?;
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires a migrated PostgreSQL database"]
    async fn unlisted_refresh_preserves_receipts_and_rejects_delayed_inbox_update()
    -> anyhow::Result<()> {
        let config = crate::config::Config::from_env();
        let mut db = crate::db::init_db(&config.database_url).await?;
        let actor = format!("https://{}.test/actor", uuid::Uuid::new_v4());
        let id = format!("{actor}/posts/1");
        let user = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(user.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key) VALUES($1,$1,$1,'remote','Remote',$1,'dummy')")
            .bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_follows(user_id,actor_id,direction,activity_id,accepted) VALUES($1,$2,'outgoing',$2,true)")
            .bind(user.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified) VALUES($1,$2,'listed','public','2026-01-01','2026-01-01',true)")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        toasty::sql::statement("INSERT INTO apub_remote_recipients(post_id,user_id) VALUES($1,$2)")
            .bind(id.as_str())
            .bind(user.as_str())
            .exec(&mut db)
            .await?;
        toasty::sql::statement("INSERT INTO apub_quote_originals(id,actor_id,content,published,updated_at,emojis,media,superseded,superseded_by_public,observed_audience) SELECT id,actor_id,content,published,updated_at,'[]','[]',true,true,'public' FROM apub_remote_posts WHERE id=$1")
            .bind(id.as_str()).exec(&mut db).await?;
        let state = AppState::new(db.clone(), config);
        let mut note = json!({"id":id,"type":"Note","attributedTo":actor,"published":"2026-01-01T00:00:00Z","updated":"2026-01-01T00:00:00Z","cc":[PUBLIC],"content":"unlisted version"});
        note["attributedTo"] = json!({"id":actor});
        note["updated"] = json!("2026-01-03T00:00:00Z");
        let mut oversized = note.clone();
        oversized["content"] = json!("x".repeat(129 * 1024));
        assert!(matches!(
            observe_note(&state, &user, &actor, &id, &oversized).await,
            Err(AppError::BadRequest(_))
        ));
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        assert_eq!(
            cached_pending_notes(&state, &actor, MAX_NOTES).await?[0]["id"],
            id
        );
        let mut stale_unlisted = note.clone();
        stale_unlisted["updated"] = json!("2026-01-02T00:00:00Z");
        observe_note(&state, &user, &actor, &id, &stale_unlisted).await?;
        let remote_actor = json!({"id":actor,"followers_url":actor});
        let stale_update = json!({"id":format!("{actor}/updates/stale-unlisted"),"type":"Update","actor":actor,"object":stale_unlisted});
        inbox::receive_verified(&state, &user, &remote_actor, &stale_update).await?;
        assert_eq!(
            cached_pending_notes(&state, &actor, MAX_NOTES).await?[0]["id"],
            id
        );
        let later_pending = format!("{id}/later");
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at,origin_verified,origin_unlisted_at) VALUES($1,$2,'old','public','2026-01-01','2026-01-01',true,'2026-01-04')")
            .bind(later_pending.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let first_pending = cached_pending_notes(&state, &actor, 1).await?;
        assert_eq!(first_pending.len(), 1);
        assert_eq!(first_pending[0]["id"], id);
        assert_eq!(cached_pending_notes(&state, &actor, 1).await?[0]["id"], id);
        advance_pending_cursor(&actor, string(&first_pending[0], "pending_at")?, &id);
        assert_eq!(
            cached_pending_notes(&state, &actor, 1).await?[0]["id"],
            later_pending
        );
        let last_pending = cached_pending_notes(&state, &actor, 1).await?;
        advance_pending_cursor(
            &actor,
            string(&last_pending[0], "pending_at")?,
            &later_pending,
        );
        assert_eq!(cached_pending_notes(&state, &actor, 1).await?[0]["id"], id);
        observe_note(&state, &user, &actor, &id, &note).await?;
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        let snapshot = |version: &str, audience: &str| {
            json!({
                "id": id, "type": "Note", "attributedTo": actor, "published": "2026-01-01T00:00:00Z",
                "updated": version, "to": [audience], "content": "newer"
            })
        };
        {
            let mut tx = db.transaction().await?;
            let row = one(&mut tx, "SELECT json_build_object('content',p.content,'visibility',p.visibility,'hidden',r.post_deleted)::text FROM apub_remote_posts p JOIN apub_remote_recipients r ON r.post_id=p.id WHERE p.id=$1 AND r.user_id=$2", &[&id,&user]).await?;
            assert_eq!(row["content"], "unlisted version");
            assert_eq!(row["visibility"], "unlisted");
            assert_eq!(row["hidden"], false);
        }
        toasty::sql::statement("INSERT INTO apub_remote_posts(id,actor_id,content,visibility,published,updated_at)
            SELECT $1||'/unverified/'||n,$2,'unverified','unlisted','2026-01-01','2026-01-01' FROM generate_series(1,24) n")
            .bind(id.as_str()).bind(actor.as_str()).exec(&mut db).await?;
        let mut displayed: Vec<_> = (1..=24).map(|n| format!("{id}/unverified/{n}")).collect();
        displayed.push(id.clone());
        let eligible = cached_visible_notes(&state, &json!(displayed).to_string()).await?;
        assert_eq!(eligible.len(), 1);
        assert_eq!(select_rechecks(eligible, MAX_NOTES)[0]["id"], id);
        let mut old_public = snapshot("2026-01-01T00:00:00Z", PUBLIC);
        old_public["content"] = json!("listed");
        observe_note(&state, &user, &actor, &id, &old_public).await?;
        assert!(cached_public_notes(&state, &actor).await?.is_empty());
        let remote = json!({"id":actor,"followers_url":actor});
        let old_update = json!({"id":format!("{actor}/updates/old-public"),"type":"Update","actor":actor,"object":old_public});
        inbox::receive_verified(&state, &user, &remote, &old_update).await?;
        {
            let mut tx = db.transaction().await?;
            one(&mut tx, "SELECT '{}'::text FROM apub_remote_posts WHERE id=$1 AND visibility='unlisted' AND NOT audience_hidden", &[&id]).await?;
        }
        let mut edited = snapshot("2026-01-04T00:00:00Z", &actor);
        edited["cc"] = json!([PUBLIC]);
        let edit = json!({"id":format!("{actor}/updates/ordinary"),"type":"Update","actor":actor,"object":edited});
        inbox::receive_verified(&state, &user, &remote, &edit).await?;
        {
            let mut tx = db.transaction().await?;
            one(&mut tx, "SELECT '{}'::text FROM apub_remote_posts p JOIN apub_remote_recipients r ON r.post_id=p.id WHERE p.id=$1 AND r.user_id=$2 AND p.visibility='unlisted' AND p.content='newer' AND NOT r.post_deleted", &[&id,&user]).await?;
            assert!(
                reposts::remote_repost_target(&mut tx, &id, true)
                    .await?
                    .is_some()
            );
        }
        let coeval_private = snapshot("2026-01-04T00:00:00Z", &actor);
        let update = json!({"id":format!("{actor}/updates/coeval"),"type":"Update","actor":actor,"object":coeval_private});
        inbox::receive_verified(&state, &user, &remote, &update).await?;
        {
            let mut tx = db.transaction().await?;
            one(
                &mut tx,
                "SELECT '{}'::text FROM apub_remote_posts WHERE id=$1 AND audience_hidden",
                &[&id],
            )
            .await?;
        }
        let mut replay = snapshot("2026-01-04T00:00:00Z", &actor);
        replay["cc"] = json!([PUBLIC]);
        let update = json!({"id":format!("{actor}/updates/replay"),"type":"Update","actor":actor,"object":replay});
        inbox::receive_verified(&state, &user, &remote, &update).await?;
        {
            let mut tx = db.transaction().await?;
            one(
                &mut tx,
                "SELECT '{}'::text FROM apub_remote_posts WHERE id=$1 AND audience_hidden",
                &[&id],
            )
            .await?;
        }
        let private = snapshot("2026-01-06T00:00:00Z", &actor);
        observe_note(&state, &user, &actor, &id, &private).await?;
        let mut stale = snapshot("2026-01-05T00:00:00Z", &actor);
        stale["cc"] = json!([PUBLIC]);
        let activity = json!({"id":format!("{actor}/updates/old"),"type":"Update","actor":actor,"object":stale});
        inbox::receive_verified(
            &state,
            &user,
            &json!({"id":actor,"followers_url":actor}),
            &activity,
        )
        .await?;
        let mut tx = db.transaction().await?;
        let row = one(&mut tx, "SELECT json_build_object('body',p.content,'hidden',p.audience_hidden,'receipt_hidden',r.post_deleted)::text FROM apub_remote_posts p JOIN apub_remote_recipients r ON r.post_id=p.id WHERE p.id=$1 AND r.user_id=$2", &[&id,&user]).await?;
        assert_eq!(row["body"], "newer");
        assert_eq!(row["hidden"], true);
        assert_eq!(row["receipt_hidden"], true);
        Ok(())
    }

    #[test]
    fn rechecks_rotate_after_the_cooldown() {
        let prefix = uuid::Uuid::new_v4().to_string();
        let posts: Vec<_> = (0..24)
            .map(|n| json!({"id":format!("{prefix}/{n}")}))
            .collect();
        let first = select_rechecks(posts.clone(), 23);
        assert_eq!(first.len(), 23);
        // Simulate each previously selected ID becoming eligible again.
        {
            let mut recent = RECENT.lock().unwrap();
            for post in &first {
                let key = format!("note:{}", post["id"].as_str().unwrap());
                recent.insert(key, Instant::now() - COOLDOWN);
            }
        }
        let next = select_rechecks(posts.clone(), 23);
        assert_eq!(next.len(), 23);
        assert_eq!(next[0], posts[23]);
    }

    #[test]
    fn resolves_only_the_requested_create_and_its_own_origin() {
        let actor = "https://remote.example/users/alice";
        let activity = "https://remote.example/activities/1";
        let id = "https://remote.example/notes/1";
        let mut document = json!({"id":activity,"type":"Create","actor":actor,"object":id});
        assert_eq!(referenced_note(&document, actor, activity), Some(id));
        assert_eq!(referenced_note(&document, actor, id), None);
        document["object"] = json!("https://elsewhere.example/notes/1");
        assert_eq!(referenced_note(&document, actor, activity), None);
        document["actor"] = json!("https://remote.example/users/bob");
        document["object"] = json!(id);
        assert_eq!(referenced_note(&document, actor, activity), None);
    }

    #[test]
    fn selects_only_same_origin_note_candidates() {
        let actor = "https://remote.example/users/alice";
        let id = "https://remote.example/notes/1";
        assert_eq!(
            note_id(
                &json!({"type":"Create","actor":actor,"object":{"id":id}}),
                actor
            ),
            Some(id)
        );
        assert_eq!(note_id(&json!(id), actor), Some(id));
        assert_eq!(
            note_id(&json!({"type":"Announce","actor":actor,"object":id}), actor),
            None
        );
        assert_eq!(
            note_id(&json!({"type":"Create","actor":"other","object":id}), actor),
            None
        );
        assert_eq!(
            note_id(&json!("https://another.example/notes/1"), actor),
            None
        );
    }
}
