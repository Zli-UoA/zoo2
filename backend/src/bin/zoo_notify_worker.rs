//! 端末への Push 配送。公開 API は提供しない。
use axum::{Router, http::StatusCode, routing::get};
use std::time::Duration;
use tokio::task::{AbortHandle, JoinHandle};

// Stop claiming and drain active deliveries.
const DRAIN: Duration = Duration::from_secs(45);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let telemetry = backend::telemetry::init("zoo-notify-worker", "backend=info,info");
    let result = run().await;
    telemetry.shutdown().await;
    result
}

fn probes(worker: AbortHandle) -> Router {
    Router::new().route(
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
}

async fn run() -> anyhow::Result<()> {
    // Do not fall back to the Core connection or load API credentials from .env.
    let url = std::env::var("DATABASE_URL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("worker DATABASE_URL is required"))?;
    backend::push::worker::validate_worker()?;
    let host = std::env::var("NOTIFY_WORKER_HOST").unwrap_or_else(|_| "0.0.0.0".into());
    let port = std::env::var("NOTIFY_WORKER_PORT")
        .unwrap_or_else(|_| "8084".into())
        .parse::<std::num::NonZeroU16>()?;
    let listener = tokio::net::TcpListener::bind((host.as_str(), port.get())).await?;
    let db = backend::db::init_worker_db(&url, "zoo-notify-worker").await?;
    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let terminate = term.recv();
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    let (stop, rx) = tokio::sync::watch::channel(false);
    let worker = tokio::spawn(backend::push::worker::worker_until(db.clone(), url, rx));
    let app = probes(worker.abort_handle()).route(
        "/metrics",
        get(move || backend::push::worker::metrics(db.clone())),
    );
    let result = tokio::select! {
        result = axum::serve(listener, app) => result,
        result = tokio::signal::ctrl_c() => result,
        _ = terminate => Ok(()),
    };
    stop.send_replace(true);
    drain(worker, DRAIN).await?;
    result?;
    tracing::info!("zoo-notify-worker stopped");
    Ok(())
}

async fn drain(mut worker: JoinHandle<()>, limit: Duration) -> anyhow::Result<()> {
    match tokio::time::timeout(limit, &mut worker).await {
        Ok(result) => result?,
        Err(_) => {
            worker.abort();
            tracing::warn!("Notify drain timed out; in-flight sends may be lost");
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
