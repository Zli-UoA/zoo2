mod activitypub;
mod slack;
mod worker;

use axum::{
    Extension, Json, Router, extract::State, http::header, response::IntoResponse, routing::get,
};
use serde::Serialize;

use crate::{auth::AuthUser, config::Config, error::AppError, state::AppState};

pub use worker::{Workers, shutdown_signal};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Mode {
    #[default]
    Embedded,
    Dedicated,
    Off,
}

fn parse_mode(name: &str, value: &str) -> anyhow::Result<Mode> {
    match value {
        "embedded" => Ok(Mode::Embedded),
        "dedicated" => Ok(Mode::Dedicated),
        "off" => Ok(Mode::Off),
        _ => {
            tracing::warn!(variable = name, "Invalid integration worker mode");
            anyhow::bail!("{name} must be embedded, dedicated, or off")
        }
    }
}

fn configured_mode(name: &str) -> anyhow::Result<Option<Mode>> {
    match std::env::var(name) {
        Ok(value) if value.is_empty() => Ok(None),
        Ok(value) => parse_mode(name, &value).map(Some),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => anyhow::bail!("{name} must be valid Unicode"),
    }
}

struct Descriptor {
    id: &'static str,
    name: &'static str,
    queue_due_sql: &'static str,
    mode_env: &'static str,
    legacy_mode: fn(bool) -> Mode,
    configure_api: fn(Mode, &Config) -> anyhow::Result<()>,
    routes: fn() -> Router<AppState>,
    start_embedded: fn(&AppState, &mut Workers),
    // Whether the integration's protocol configuration is complete.
    configured: fn(&Config) -> bool,
    // Slack ZIP import works without Slack OAuth settings.
    enabled: fn(&Config) -> bool,
}

static REGISTRY: [Descriptor; 2] = [activitypub::DESCRIPTOR, slack::DESCRIPTOR];

#[derive(Clone, Copy)]
pub struct Modes([Mode; REGISTRY.len()]);

impl Default for Modes {
    fn default() -> Self {
        Self([Mode::Embedded; REGISTRY.len()])
    }
}

impl Modes {
    pub fn from_env(dedicated_delivery: bool) -> anyhow::Result<Self> {
        let mut modes = Self::default();
        for (entry, mode) in REGISTRY.iter().zip(&mut modes.0) {
            *mode = configured_mode(entry.mode_env)?
                .unwrap_or_else(|| (entry.legacy_mode)(dedicated_delivery));
        }
        Ok(modes)
    }

    fn entries(self) -> impl Iterator<Item = (&'static Descriptor, Mode)> {
        REGISTRY.iter().zip(self.0)
    }

    pub fn configure_api(self, config: &Config) -> anyhow::Result<()> {
        for (entry, mode) in self.entries() {
            (entry.configure_api)(mode, config)?;
        }
        Ok(())
    }

    pub fn start_embedded(self, state: &AppState) -> Workers {
        let mut workers = Workers::new();
        for (entry, mode) in self.entries() {
            if mode == Mode::Embedded {
                (entry.start_embedded)(state, &mut workers);
            }
        }
        workers
    }
}

pub(crate) fn router(modes: Modes) -> Router<AppState> {
    REGISTRY.iter().fold(
        Router::new()
            .route("/api/integrations/status", get(status))
            .layer(Extension(modes)),
        |router, entry| router.merge((entry.routes)()),
    )
}

#[derive(Serialize)]
struct Status {
    id: &'static str,
    name: &'static str,
    enabled: bool,
    configured: bool,
    worker_mode: Mode,
    queue: Option<Queue>,
}

#[derive(Serialize)]
struct Queue {
    due: u64,
    capped: bool,
}

async fn queue_status(mut db: toasty::Db, entry: &Descriptor) -> Result<Option<Queue>, AppError> {
    use std::time::Duration;

    let deadline = || AppError::Internal(anyhow::anyhow!("Integration queue status timed out"));
    let mut tx = tokio::time::timeout(Duration::from_millis(150), db.transaction())
        .await
        .map_err(|_| deadline())??;
    tokio::time::timeout(Duration::from_millis(300), async {
        // Limit server work even if the HTTP task or its connection is dropped.
        toasty::sql::statement("SET LOCAL statement_timeout = '100ms'")
            .exec(&mut tx)
            .await?;
        let value = crate::apps::one(&mut tx, entry.queue_due_sql, &[]).await;
        tx.rollback().await?;
        let value = value?;
        if value.is_null() {
            return Ok(None);
        }
        let count = value.as_u64().ok_or_else(|| {
            AppError::Internal(anyhow::anyhow!("Invalid integration queue count"))
        })?;
        Ok(Some(Queue {
            due: count.min(100),
            capped: count > 100,
        }))
    })
    .await
    .map_err(|_| deadline())?
}

async fn status(
    State(state): State<AppState>,
    Extension(modes): Extension<Modes>,
    user: AuthUser,
) -> Result<impl IntoResponse, AppError> {
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    if !crate::auth::rbac::is_workspace_admin(&mut tx, &user.id, state.config.dev_auth_enabled)
        .await?
    {
        return Err(AppError::Forbidden("Administrator required".into()));
    }
    drop(tx);

    let statuses = futures_util::future::join_all(modes.entries().map(|(entry, mode)| {
        let db = state.db.clone();
        let config = &state.config;
        async move {
            let queue = queue_status(db, entry).await.unwrap_or_else(|_| {
                tracing::warn!(
                    integration = entry.id,
                    "Integration queue status unavailable"
                );
                None
            });
            Status {
                id: entry.id,
                name: entry.name,
                enabled: (entry.enabled)(config),
                configured: (entry.configured)(config),
                worker_mode: mode,
                queue,
            }
        }
    }))
    .await;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(statuses)))
}

pub async fn run_activitypub_worker() -> anyhow::Result<()> {
    activitypub::run_dedicated().await
}

pub async fn run_slack_worker() -> anyhow::Result<()> {
    slack::run_dedicated().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_worker_modes_reject_typos_without_echoing_values() {
        assert!(parse_mode("MODE", "off").unwrap() == Mode::Off);
        assert!(parse_mode("MODE", "dedicated").unwrap() == Mode::Dedicated);
        assert_eq!(
            parse_mode("MODE", "invalid").unwrap_err().to_string(),
            "MODE must be embedded, dedicated, or off"
        );
    }
}
