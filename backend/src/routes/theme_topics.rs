use std::collections::HashSet;

use axum::{Json, Router, extract::State, http::header, response::IntoResponse, routing::get};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{apps::one, auth::AuthUser, error::AppError, state::AppState};

const MAX_TOPICS: usize = 100;
const MAX_DISPLAY_NAME: usize = 80;
const READ: &str = "SELECT json_build_object('topics', theme_topics)::text \
    FROM workspace_settings WHERE id = 'workspace'";
const UPDATE: &str = "UPDATE workspace_settings SET theme_topics = $1::jsonb \
    WHERE id = 'workspace' RETURNING json_build_object('topics', theme_topics)::text";

pub fn router() -> Router<AppState> {
    Router::new().route("/api/workspace/theme-topics", get(list).patch(update))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ThemeTopic {
    prefix: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    topics: Vec<ThemeTopic>,
}

impl Registry {
    fn validate(&mut self) -> Result<(), AppError> {
        let mut prefixes = HashSet::new();
        if self.topics.len() > MAX_TOPICS {
            return Err(AppError::BadRequest(format!(
                "Expected at most {MAX_TOPICS} theme topics"
            )));
        }
        for topic in &mut self.topics {
            topic.prefix = topic.prefix.trim().to_owned();
            topic.name = topic.name.trim().to_owned();
            // Check that at least one valid channel name can use this prefix.
            if topic.prefix.is_empty() || !prefixes.insert(topic.prefix.clone()) {
                return Err(AppError::BadRequest(
                    "Theme topic prefixes must be nonempty and unique".into(),
                ));
            }
            crate::validation::validate_channel_name(&format!("{}-x", topic.prefix))?;
            if topic.name.is_empty()
                || topic.name.chars().count() > MAX_DISPLAY_NAME
                || topic.name.chars().any(char::is_control)
            {
                return Err(AppError::BadRequest(
                    "Invalid theme topic display name".into(),
                ));
            }
        }
        Ok(())
    }
}

async fn list(
    State(state): State<AppState>,
    _user: AuthUser,
) -> Result<impl IntoResponse, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(one(&mut tx, READ, &[]).await?),
    ))
}

async fn update(
    State(state): State<AppState>,
    user: AuthUser,
    Json(mut registry): Json<Registry>,
) -> Result<Json<Value>, AppError> {
    registry.validate()?;
    let topics =
        serde_json::to_string(&registry.topics).map_err(|e| AppError::Internal(e.into()))?;
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    if !crate::auth::rbac::is_workspace_admin(&mut tx, &user.id, state.config.dev_auth_enabled)
        .await?
    {
        return Err(AppError::Forbidden(
            "Workspace administrator required".into(),
        ));
    }
    let result = one(&mut tx, UPDATE, &[&topics]).await?;
    tx.commit().await?;
    Ok(Json(result))
}
