use std::time::Duration;

use super::{Descriptor, Mode, Workers, worker};
use crate::{
    activitypub,
    config::{Config, database_url_from_env},
    db::init_worker_db,
};

pub(super) const DESCRIPTOR: Descriptor = Descriptor {
    id: "activitypub",
    name: "ActivityPub",
    queue_due_sql: citadel_federation::QUEUE_DUE_SQL,
    production: Mode::Embedded,
    socket_configured: || {
        std::env::var_os("FEDERATION_WORKER_SOCKET").is_some()
            || std::env::var_os("FEDERATION_WORKER_URL").is_some()
    },
    configure_api,
    routes: |_| activitypub::router(),
    start_embedded: |state, workers| {
        workers.spawn("federation", None, activitypub::worker(state.db.clone()));
    },
    configured: |_| activitypub::base_url().is_ok(),
    enabled: |_| activitypub::base_url().is_ok(),
};

fn configure_api(mode: Mode, _: &Config) -> anyhow::Result<()> {
    activitypub::bridge::configure_api(mode == Mode::Dedicated)?;
    if std::env::var("ACTIVITYPUB_BASE_URL").is_ok_and(|value| !value.is_empty()) {
        activitypub::base_url()?;
    }
    Ok(())
}

pub(super) async fn run_dedicated() -> anyhow::Result<()> {
    worker::run("zoo-federation-worker", async {
        let url = database_url_from_env();
        activitypub::base_url()?;
        let host = std::env::var("FEDERATION_WORKER_HOST").unwrap_or_else(|_| "0.0.0.0".into());
        let port = std::env::var("FEDERATION_WORKER_PORT")
            .unwrap_or_else(|_| "8083".into())
            .parse::<std::num::NonZeroU16>()?;
        let listener = tokio::net::TcpListener::bind((host.as_str(), port.get())).await?;
        let socket = activitypub::bridge::socket_path()?;
        let tls = activitypub::bridge::tls::listener_from_env().await?;
        anyhow::ensure!(
            socket.is_none() || tls.is_none(),
            "configure one federation bridge transport"
        );
        let db = init_worker_db(&url, "zoo-federation-worker").await?;
        let mut workers = Workers::new();
        // Actor lookup and POST each have a 5s DNS and 15s HTTP budget.
        workers.spawn(
            "federation",
            Some(Duration::from_secs(45)),
            activitypub::worker_until(db.clone(), workers.subscribe()),
        );
        let bridge = serve_bridge(db, socket, tls, workers.subscribe());
        Ok((listener, workers, bridge))
    })
    .await
}

async fn serve_bridge(
    _db: toasty::Db,
    socket: Option<std::path::PathBuf>,
    tls: Option<activitypub::bridge::tls::Listener>,
    stop: tokio::sync::watch::Receiver<bool>,
) -> anyhow::Result<()> {
    if let Some(listener) = tls {
        axum::serve(
            listener,
            activitypub::bridge::router(_db.clone()).merge(crate::outbound_http::zap_router(_db)),
        )
        .with_graceful_shutdown(worker::wait_for_stop(stop))
        .await?;
        return Ok(());
    }
    let Some(path) = socket else {
        worker::wait_for_stop(stop).await;
        return Ok(());
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            anyhow::ensure!(meta.file_type().is_socket(), "expected a federation socket");
            match tokio::net::UnixStream::connect(&path).await {
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                    std::fs::remove_file(&path)?
                }
                _ => anyhow::bail!("federation socket already in use"),
            }
        }
        let listener = tokio::net::UnixListener::bind(path)?;
        axum::serve(listener, activitypub::bridge::router(_db))
            .with_graceful_shutdown(worker::wait_for_stop(stop))
            .await?;
        Ok(())
    }
    #[cfg(not(unix))]
    anyhow::bail!("FEDERATION_WORKER_SOCKET requires Unix")
}
