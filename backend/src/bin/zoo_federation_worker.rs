//! ActivityPub 配送とリモート画像の BlurHash 生成。公開 API は提供しない。
use axum::{Router, http::StatusCode, routing::get};
use std::time::Duration;
use tokio::task::{AbortHandle, JoinHandle};

// Actor lookup and POST each have a 5s DNS and 15s HTTP budget. Allow time for ACK.
const DRAIN: Duration = Duration::from_secs(45);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let telemetry = backend::telemetry::init("zoo-federation-worker", "backend=info,info");
    let result = run().await;
    telemetry.shutdown().await;
    result
}

fn probes(worker: AbortHandle) -> Router {
    Router::new()
        .route(
            "/healthz",
            get(move || {
                let stopped = worker.is_finished();
                async move {
                    if stopped {
                        (StatusCode::SERVICE_UNAVAILABLE, "worker stopped")
                    } else {
                        (StatusCode::OK, "ok")
                    }
                }
            }),
        )
        .route(
            "/metrics",
            get(backend::telemetry::prometheus_metrics_handler),
        )
}

async fn run() -> anyhow::Result<()> {
    let url = backend::config::database_url_from_env();
    backend::activitypub::base_url()?;
    let host = std::env::var("FEDERATION_WORKER_HOST").unwrap_or_else(|_| "0.0.0.0".into());
    let port = std::env::var("FEDERATION_WORKER_PORT")
        .unwrap_or_else(|_| "8083".into())
        .parse::<std::num::NonZeroU16>()?;
    let listener = tokio::net::TcpListener::bind((host.as_str(), port.get())).await?;
    let db = backend::db::init_db(&url).await?;
    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let terminate = term.recv();
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    let (stop, rx) = tokio::sync::watch::channel(false);
    let bridge = async {
        let Some(path) = backend::activitypub::bridge::socket_path()? else {
            return std::future::pending::<anyhow::Result<()>>().await;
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
            axum::serve(listener, backend::activitypub::bridge::router(db.clone())).await?;
            Ok(())
        }
        #[cfg(not(unix))]
        anyhow::bail!("FEDERATION_WORKER_SOCKET requires Unix")
    };
    let worker = tokio::spawn(backend::activitypub::worker_until(db.clone(), rx));
    let app = probes(worker.abort_handle());
    let result = tokio::select! {
        result = axum::serve(listener, app) => result.map_err(anyhow::Error::from),
        result = bridge => result,
        result = tokio::signal::ctrl_c() => result.map_err(anyhow::Error::from),
        _ = terminate => Ok(()),
    };
    stop.send_replace(true);
    drain(worker, DRAIN).await?;
    result?;
    tracing::info!("zoo-federation-worker stopped");
    Ok(())
}

async fn drain(mut worker: JoinHandle<()>, limit: Duration) -> anyhow::Result<()> {
    match tokio::time::timeout(limit, &mut worker).await {
        Ok(result) => result?,
        Err(_) => {
            worker.abort();
            tracing::warn!("Federation drain timed out; unfinished leases will expire");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    #[tokio::test]
    async fn probe_tracks_loop_lifetime() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let worker = tokio::spawn(async move { rx.await.unwrap() });
        let app = probes(worker.abort_handle());
        let request = || {
            axum::http::Request::get("/healthz")
                .body(axum::body::Body::empty())
                .unwrap()
        };
        assert_eq!(
            app.clone().oneshot(request()).await.unwrap().status(),
            StatusCode::OK
        );
        tx.send(()).unwrap();
        worker.await.unwrap();
        assert_eq!(
            app.oneshot(request()).await.unwrap().status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[tokio::test(start_paused = true)]
    async fn drain_aborts_a_stalled_worker() {
        let worker = tokio::spawn(std::future::pending::<()>());
        let handle = worker.abort_handle();
        drain(worker, DRAIN).await.unwrap();
        tokio::task::yield_now().await;
        assert!(handle.is_finished());
    }
}
