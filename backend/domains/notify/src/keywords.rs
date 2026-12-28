//! Private account preferences. Never expose words on shared user or channel Shapes.
use crate::{Error, rows};
use aho_corasick::AhoCorasick;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use toasty::db::Executor;

const MAX_KEYWORDS: usize = 10;
const MAX_LENGTH: usize = 64;

#[derive(Deserialize, Serialize)]
pub struct Keyword {
    pub keyword: String,
    pub in_app_only: bool,
}

pub enum Change {
    Add { in_app_only: bool },
    SetDelivery { in_app_only: bool },
    Remove,
}

const READ: &str = "SELECT keywords::text FROM user_notification_keywords WHERE user_id=$1";
const LOCK: &str = "SELECT '{}'::text FROM users WHERE id=$1 AND NOT is_deactivated AND NOT is_bot FOR NO KEY UPDATE";
const SAVE: &str = "INSERT INTO user_notification_keywords (user_id,keywords) VALUES ($1,$2::jsonb)
    ON CONFLICT (user_id) DO UPDATE SET keywords=EXCLUDED.keywords";
const DELETE: &str = "DELETE FROM user_notification_keywords WHERE user_id=$1";

// Keep the channel's eligible IDs on the outside of the join, even in a generic plan.
// Each lookup is unique. No scan of other accounts, messages or channels.
const CANDIDATES: &str = "SELECT json_build_object('user_id',ids.id,'keywords',k.keywords)::text
    FROM jsonb_array_elements_text($1::jsonb) AS ids(id)
    CROSS JOIN LATERAL (
        SELECT keywords FROM user_notification_keywords WHERE user_id=ids.id LIMIT 1
    ) k";

pub async fn list(db: &mut dyn Executor, user: &str) -> Result<Vec<Keyword>, Error> {
    match rows::query(db, READ, &[user]).await?.pop() {
        Some(value) => serde_json::from_value(value).map_err(|e| Error::Internal(e.into())),
        None => Ok(Vec::new()),
    }
}

/// Serialise edits for one account even when there is no preference row yet.
/// Read in a new statement after waiting so a concurrent add cannot be lost.
pub async fn update(
    db: &mut toasty::Db,
    user: &str,
    word: &str,
    change: Change,
) -> Result<Vec<Keyword>, Error> {
    let word = word.trim();
    if word.is_empty() || word.chars().count() > MAX_LENGTH || word.chars().any(char::is_control) {
        return Err(Error::BadRequest(
            "Expected a keyword of 1 to 64 characters".into(),
        ));
    }
    let mut tx = db.transaction().await?;
    rows::one(&mut tx, LOCK, &[user]).await?;
    let mut keywords = list(&mut tx, user).await?;
    let index = keywords.iter().position(|item| item.keyword == word);
    match (change, index) {
        (Change::Add { in_app_only }, None) => {
            if keywords.len() >= MAX_KEYWORDS {
                return Err(Error::BadRequest("At most 10 notification keywords".into()));
            }
            keywords.push(Keyword {
                keyword: word.to_owned(),
                in_app_only,
            });
        }
        (Change::SetDelivery { in_app_only }, Some(i))
            if keywords[i].in_app_only != in_app_only =>
        {
            keywords[i].in_app_only = in_app_only;
        }
        (Change::SetDelivery { .. }, None) => {
            return Err(Error::Conflict("Keyword no longer registered".into()));
        }
        (Change::Remove, Some(i)) => {
            keywords.remove(i);
        }
        _ => {
            tx.rollback().await?;
            return Ok(keywords);
        }
    }
    if keywords.is_empty() {
        toasty::sql::statement(DELETE)
            .bind(user)
            .exec(&mut tx)
            .await?;
    } else {
        toasty::sql::statement(SAVE)
            .bind(user)
            .bind(serde_json::json!(keywords).to_string())
            .exec(&mut tx)
            .await?;
    }
    tx.commit().await?;
    Ok(keywords)
}

#[derive(Deserialize)]
struct Subscription {
    user_id: String,
    keywords: Vec<Keyword>,
}

/// Return user ID -> in_app_only. Existing notifications are excluded by the caller.
pub(crate) async fn matching_recipients(
    tx: &mut toasty::Transaction<'_>,
    eligible: &[&str],
    content: &str,
) -> Result<HashMap<String, bool>, Error> {
    if eligible.is_empty() || content.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = serde_json::json!(eligible).to_string();
    let subscriptions = rows::query(tx, CANDIDATES, &[&ids]).await?;
    let mut by_word = HashMap::<String, Vec<(String, bool)>>::new();
    for row in subscriptions {
        let sub: Subscription =
            serde_json::from_value(row).map_err(|e| Error::Internal(e.into()))?;
        for item in sub.keywords {
            by_word
                .entry(item.keyword)
                .or_default()
                .push((sub.user_id.clone(), item.in_app_only));
        }
    }
    let mut recipients = HashMap::new();
    if by_word.is_empty() {
        return Ok(recipients);
    }

    // Scan once, including overlaps (e.g. Zoo and Zoo2). Drain each group only on
    // its first occurrence, even if a popular keyword appears many times.
    let (words, mut groups): (Vec<_>, Vec<_>) = by_word.into_iter().unzip();
    let matcher = AhoCorasick::new(&words).map_err(|e| Error::Internal(e.into()))?;
    for found in matcher.find_overlapping_iter(content) {
        for (user, in_app_only) in groups[found.pattern().as_usize()].drain(..) {
            *recipients.entry(user).or_insert(true) &= in_app_only;
        }
    }
    Ok(recipients)
}
