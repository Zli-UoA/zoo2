//! Private account preferences. Never expose words on shared user or channel Shapes.
use crate::{Error, rows};
use serde::{Deserialize, Serialize};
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
