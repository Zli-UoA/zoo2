use std::{future::Future, time::Duration};

use axum::{Router, http::StatusCode, routing::get};
use tokio::{
    net::TcpListener,
    sync::watch,
    task::{AbortHandle, JoinHandle},
};

use super::{Descriptor, Mode, configured_mode};
use crate::telemetry;

struct Task {
    id: &'static str,
    handle: JoinHandle<()>,
    drain: Option<Duration>,
}

pub struct Workers {
    stop: watch::Sender<bool>,
    tasks: Vec<Task>,
}

impl Workers {
    pub(super) fn new() -> Self {
        Self {
            stop: watch::channel(false).0,
            tasks: Vec::new(),
        }
    }

    pub fn stop_signal(&self) -> watch::Sender<bool> {
        self.stop.clone()
    }

    pub(super) fn subscribe(&self) -> watch::Receiver<bool> {
        self.stop.subscribe()
    }

    pub(super) fn spawn(
        &mut self,
        id: &'static str,
        drain: Option<Duration>,
        task: impl Future<Output = ()> + Send + 'static,
    ) {
        self.tasks.push(Task {
            id,
            handle: tokio::spawn(task),
            drain,
        });
    }

    pub async fn finish(mut self) -> anyhow::Result<()> {
        self.stop.send_replace(true);
        for task in &self.tasks {
            if task.drain.is_none() {
                task.handle.abort();
            }
        }
        let results = futures_util::future::join_all(self.tasks.iter_mut().map(|task| async {
            let result = match task.drain {
                Some(limit) => match tokio::time::timeout(limit, &mut task.handle).await {
                    Ok(result) => result,
                    Err(_) => {
                        task.handle.abort();
                        tracing::warn!(worker = task.id, "Integration worker drain timed out; unfinished leases will expire");
                        return Ok(());
                    }
                },
                None => (&mut task.handle).await,
            };
            match result {
                Err(error) if task.drain.is_some() || error.is_panic() => {
                    tracing::warn!(worker = task.id, %error, "Integration worker stopped unexpectedly");
                    Err(anyhow::Error::new(error).context(task.id))
                }
                _ => Ok(()),
            }
        })).await;
        results.into_iter().collect::<anyhow::Result<()>>()
    }
}

impl Drop for Workers {
    fn drop(&mut self) {
        self.stop.send_replace(true);
        for task in &self.tasks {
            task.handle.abort();
        }
    }
}

fn probes(tasks: Vec<AbortHandle>) -> Router {
    Router::new()
        .route(
            "/healthz",
            get(move || {
                let stopped = tasks.iter().any(AbortHandle::is_finished);
                async move {
                    if stopped {
                        (StatusCode::SERVICE_UNAVAILABLE, "worker stopped")
                    } else {
                        (StatusCode::OK, "ok")
                    }
                }
            }),
        )
        .route("/metrics", get(telemetry::prometheus_metrics_handler))
        .layer(axum::middleware::from_fn(
            telemetry::http_telemetry_middleware,
        ))
}

pub(super) async fn run<B>(
    entry: &Descriptor,
    service: &'static str,
    initialize: impl Future<Output = anyhow::Result<(TcpListener, Workers, B)>>,
) -> anyhow::Result<()>
where
    B: Future<Output = anyhow::Result<()>>,
{
    let telemetry = telemetry::init(service, "backend=info,info");
    let result = async {
        // The dedicated executable is itself the legacy opt-in. An explicit
        // mode must agree before the listener or DB is opened.
        crate::config::load_dotenv();
        if let Some(mode) = configured_mode(entry.mode_env)? {
            anyhow::ensure!(
                mode == Mode::Dedicated,
                "{} must be dedicated to start {service}",
                entry.mode_env
            );
        }
        let (listener, workers, bridge) = initialize.await?;
        let app = probes(
            workers
                .tasks
                .iter()
                .map(|task| task.handle.abort_handle())
                .collect(),
        );
        tracing::info!(addr = %listener.local_addr()?, service, "Integration worker listening");
        let result = tokio::select! {
            result = axum::serve(listener, app) => result.map_err(anyhow::Error::from),
            result = bridge => result,
            () = shutdown_signal() => Ok(()),
        };
        let drained = workers.finish().await;
        result.and(drained)
    }
    .await;
    telemetry.shutdown().await;
    result
}

pub async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install signal handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = terminate => {} }
    tracing::info!("Shutdown signal received");
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    #[tokio::test]
    async fn probe_tracks_all_loop_lifetimes() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let worker = tokio::spawn(async move { rx.await.unwrap() });
        let other = tokio::spawn(std::future::pending::<()>());
        let app = probes(vec![other.abort_handle(), worker.abort_handle()]);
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
        other.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn drain_aborts_a_stalled_worker() {
        let mut workers = Workers::new();
        workers.spawn("test", Some(Duration::from_secs(5)), std::future::pending());
        let handle = workers.tasks[0].handle.abort_handle();
        workers.finish().await.unwrap();
        tokio::task::yield_now().await;
        assert!(handle.is_finished());
    }
    #[tokio::test(start_paused = true)]
    async fn shutdown_reports_panic_after_draining_other_tasks() {
        let mut workers = Workers::new();
        workers.spawn("federation", Some(Duration::from_secs(5)), async {
            panic!("worker panic");
        });
        let mut stop = workers.subscribe();
        let (drained, mut finished) = tokio::sync::oneshot::channel();
        workers.spawn("other", Some(Duration::from_secs(5)), async move {
            stop.wait_for(|stopping| *stopping).await.unwrap();
            tokio::time::sleep(Duration::from_secs(1)).await;
            drained.send(()).unwrap();
        });
        let error = workers.finish().await.unwrap_err();
        assert!(
            error
                .downcast_ref::<tokio::task::JoinError>()
                .unwrap()
                .is_panic()
        );
        assert_eq!(error.to_string(), "federation");
        finished.try_recv().unwrap();
    }
}
