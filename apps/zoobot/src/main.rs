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

    // 起動（DB の接続・マイグレーション）の途中の SIGTERM も受けられるように、先に登録する。
    let signals = match Signals::register() {
        Ok(signals) => signals,
        Err(error) => {
            tracing::error!(error = %error, "zoobot could not listen for stop signals");
            return ExitCode::FAILURE;
        }
    };
    let shutdown = CancellationToken::new();
    let signal = tokio::spawn(signals.wait(shutdown.clone()));
    let running = match zoobot::start(config, shutdown).await {
        Ok(running) => running,
        Err(error) => {
            tracing::error!(error = %error, "zoobot could not start");
            return ExitCode::FAILURE;
        }
    };
    tracing::info!(addr = %running.http_addr, "zoobot is serving /healthz and /metrics");
    let result = running.wait().await;
    // シグナルを待てなくなって停止したときは、正常な停止として扱わない。
    let signal_failed = if signal.is_finished() {
        matches!(signal.await, Ok(Err(())) | Err(_))
    } else {
        signal.abort();
        false
    };
    match result {
        Ok(()) if !signal_failed => {
            tracing::info!("zoobot stopped");
            ExitCode::SUCCESS
        }
        Ok(()) => ExitCode::FAILURE,
        Err(error) => {
            tracing::error!(error = %error, "zoobot failed");
            ExitCode::FAILURE
        }
    }
}

/// 停止のシグナル。SIGTERM（Kubernetes の停止）か Ctrl-C で停止を始める。
struct Signals {
    #[cfg(unix)]
    term: tokio::signal::unix::Signal,
}

impl Signals {
    fn register() -> std::io::Result<Self> {
        Ok(Self {
            #[cfg(unix)]
            term: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?,
        })
    }

    /// シグナルを受けたら停止を始める。Ctrl-C を待てなくなったら、記録して Err を返す（停止も始める）。
    #[cfg_attr(not(unix), allow(unused_mut))]
    async fn wait(mut self, shutdown: CancellationToken) -> Result<(), ()> {
        #[cfg(unix)]
        let received = tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = self.term.recv() => Ok(()),
        };
        #[cfg(not(unix))]
        let received = tokio::signal::ctrl_c().await;
        let result = match received {
            Ok(()) => {
                tracing::info!("zoobot is shutting down");
                Ok(())
            }
            Err(error) => {
                tracing::error!(error = %error, "zoobot could not wait for Ctrl-C; shutting down");
                Err(())
            }
        };
        shutdown.cancel();
        result
    }
}
