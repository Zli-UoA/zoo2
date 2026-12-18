use std::{future, time::Duration};

use axum::Router;

use super::{Descriptor, Mode, Workers, worker};
use crate::{
    config::{Config, SlackWorkerConfig},
    slack::{self, WorkerSource, WorkerState},
    state::AppState,
};

pub(super) const DESCRIPTOR: Descriptor = Descriptor {
    id: "slack",
    name: "Slack",
    queue_due_sql: citadel_slack::QUEUE_DUE_SQL,
    mode_env: "ZOO_INTEGRATION_SLACK_MODE",
    legacy_mode: |dedicated| {
        if dedicated || !slack::worker_enabled() {
            Mode::Dedicated
        } else {
            Mode::Embedded
        }
    },
    configure_api,
    routes: || {
        Router::new()
            .merge(slack::import::router())
            .merge(slack::link::router())
            .merge(slack::events::router())
            .merge(slack::api_import::router())
    },
    start_embedded: |state: &AppState, workers| {
        start(
            state.worker_state().into_owned(),
            workers,
            Duration::from_secs(10),
        );
    },
    configured: |config| config.slack.oauth_enabled(),
    enabled: |_| true,
};

fn configure_api(mode: Mode, config: &Config) -> anyhow::Result<()> {
    anyhow::ensure!(
        mode == Mode::Dedicated || !slack::local::configured(),
        "SLACK_WORKER_SOCKET requires dedicated Slack workers"
    );
    slack::local::init_client()?;
    tracing::info!(
        enabled = config.slack.events_enabled(),
        "Slack Events API receiver (POST /api/slack/events; SLACK_SIGNING_SECRET)"
    );
    Ok(())
}

fn start(state: WorkerState, workers: &mut Workers, limit: Duration) {
    workers.spawn(
        "slack-import",
        Some(limit),
        slack::worker::worker_until(state.clone(), workers.subscribe()),
    );
    workers.spawn("slack-sync", None, slack::sync::worker(state));
}

pub(super) async fn run_dedicated() -> anyhow::Result<()> {
    worker::run(&DESCRIPTOR, "zoo-slack-worker", async {
        let config = SlackWorkerConfig::from_env().map_err(anyhow::Error::msg)?;
        let host = std::env::var("SLACK_WORKER_HOST").unwrap_or_else(|_| "0.0.0.0".into());
        let port = match std::env::var("SLACK_WORKER_PORT") {
            Ok(value) if !value.trim().is_empty() => {
                value.trim().parse::<u16>().map_err(|error| {
                    anyhow::anyhow!("SLACK_WORKER_PORT is not a valid port: {error}")
                })?
            }
            _ => 8082,
        };
        anyhow::ensure!(port > 0, "SLACK_WORKER_PORT must not be 0");
        let bind_host = host.trim().trim_start_matches('[').trim_end_matches(']');
        let addr = tokio::net::lookup_host((bind_host, port))
            .await?
            .next()
            .ok_or_else(|| anyhow::anyhow!("SLACK_WORKER_HOST did not resolve"))?;
        let listener = tokio::net::TcpListener::bind(addr).await?;

        let db = slack::delivery_database(&config.database_url).await?;
        let state = WorkerState::new(db, config);
        #[cfg(unix)]
        slack::local::serve(state.clone()).await?;

        let mut workers = Workers::new();
        start(state, &mut workers, Duration::from_secs(15));
        Ok((listener, workers, future::pending()))
    })
    .await
}
