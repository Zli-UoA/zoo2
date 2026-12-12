use std::process::ExitCode;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;
use zoobot::Config;

#[tokio::main]
async fn main() -> ExitCode {
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("zoobot: invalid configuration: {error}");
            return ExitCode::FAILURE;
        }
    };
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    if config.json_logs {
        tracing_subscriber::fmt()
            .json()
            .with_env_filter(filter)
            .init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }

    let shutdown = CancellationToken::new();
    tokio::spawn(signal(shutdown.clone()));
    let running = match zoobot::start(config, shutdown).await {
        Ok(running) => running,
        Err(error) => {
            tracing::error!(error = %error, "zoobot could not start");
            return ExitCode::FAILURE;
        }
    };
    tracing::info!(addr = %running.http_addr, "zoobot is serving /healthz and /metrics");
    match running.wait().await {
        Ok(()) => {
            tracing::info!("zoobot stopped");
            ExitCode::SUCCESS
        }
        Err(error) => {
            tracing::error!(error = %error, "zoobot failed");
            ExitCode::FAILURE
        }
    }
}

/// SIGTERM（Kubernetes の停止）か Ctrl-C で停止を始める。
async fn signal(shutdown: CancellationToken) {
    let ctrl_c = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM handler");
        tokio::select! {
            _ = ctrl_c => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = ctrl_c.await;
    tracing::info!("zoobot is shutting down");
    shutdown.cancel();
}
