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

struct Descriptor {
    id: &'static str,
    name: &'static str,
    queue_due_sql: &'static str,
    production: Mode,
    socket_configured: fn() -> bool,
    configure_api: fn(Mode, &Config) -> anyhow::Result<()>,
    routes: fn(&AppState) -> Router<AppState>,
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
    pub fn for_api(role: crate::roles::ApiRole) -> Self {
        use crate::roles::ApiRole;
        Self(REGISTRY.each_ref().map(|entry| match role {
            ApiRole::Preview => Mode::Off,
            _ if (entry.socket_configured)() => Mode::Dedicated,
            ApiRole::Production => entry.production,
            ApiRole::Local => Mode::Embedded,
        }))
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

pub(crate) fn router(modes: Modes, state: &AppState) -> Router<AppState> {
    REGISTRY.iter().fold(
        Router::new()
            .route("/api/integrations/status", get(status))
            .layer(Extension(modes)),
        |router, entry| router.merge((entry.routes)(state)),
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
    use crate::roles::ApiRole;

    #[test]
    fn api_workers_follow_the_launch_role() {
        // The default roles assume no worker sockets. Other tests may use them concurrently.
        const CHILD: &str = "ZOO_TEST_API_ROLES_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "integrations::tests::api_workers_follow_the_launch_role",
                ])
                .env_clear()
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        let modes = |environment, args: &[String]| {
            Modes::for_api(ApiRole::resolve(environment, args).unwrap())
                .entries()
                .map(|(entry, mode)| (entry.id, mode))
                .collect::<std::collections::HashMap<_, _>>()
        };
        let prod = modes("production", &[]);
        assert_eq!(prod["activitypub"], Mode::Embedded);
        assert_eq!(prod["slack"], Mode::Dedicated);
        assert!(modes("development", &[]).values().all(|m| *m == Mode::Off));
        let local = ["--local".to_owned()];
        assert!(
            modes("development", &local)
                .values()
                .all(|m| *m == Mode::Embedded)
        );
        assert!(ApiRole::resolve("production", &local).is_err());
    }
}
