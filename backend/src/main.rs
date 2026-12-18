use backend::slack::WorkerSource;
use std::net::SocketAddr;

use backend::{config::Config, db::init_db, routes::create_router, state::AppState};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let telemetry = backend::telemetry::init("zoo-backend", "backend=debug,tower_http=debug,info");

    // 設定読み込み
    let config = Config::from_env();
    let dedicated =
        backend::roles::dedicated_delivery(std::env::var("ZOO_DELIVERY_MODE").ok().as_deref())?;
    backend::activitypub::bridge::configure_api(dedicated)?;
    if let Err(err) = config.validate() {
        tracing::error!("Configuration validation error: {err}");
        anyhow::bail!("Configuration error: {err}");
    }

    tracing::info!(
        host = %config.host,
        port = %config.port,
        "Starting backend service"
    );

    backend::push::worker::validate_api()?;
    if std::env::var("ACTIVITYPUB_BASE_URL").is_ok_and(|v| !v.is_empty()) {
        backend::activitypub::base_url()?;
    }

    backend::emoji_service::service_url()?;
    let call_sfu = backend::call_sfu::CallSfuConfig::from_env().map_err(|e| anyhow::anyhow!(e))?;
    if let Some(sfu) = &call_sfu {
        tracing::info!(config = ?sfu, "Call SFU enabled");
    }

    // TURN は、ここで確かめた設定を AppState に渡したときだけ使う（`AppState::new` は環境変数から読まない）。
    let call_turn =
        backend::call_turn::CallTurnConfig::from_env().map_err(|e| anyhow::anyhow!(e))?;
    if let Some(turn) = &call_turn {
        tracing::info!(config = ?turn, "Call TURN enabled");
    }

    // データベース接続初期化 (Toasty ORM)
    let db = init_db(&config.database_url).await?;

    // アプリケーション状態構築
    let state = AppState::with_call_configs(db, config.clone(), call_sfu, call_turn);

    // 開発・ステージング環境の場合、S3 バケットの存在を確認し必要に応じて作成
    if config.environment != "production" {
        backend::storage::ensure_bucket_exists(&state.s3_client, &config.s3.bucket).await;
    }

    match tokio::time::timeout(
        std::time::Duration::from_secs(30),
        backend::storage::image_dimensions::backfill_emojis(&state),
    )
    .await
    {
        Ok(result) => result?,
        Err(_) => tracing::warn!("Emoji metadata backfill will resume at the next startup"),
    }

    backend::emoji_service::initialize(&state).await?;

    // ルーター構築
    let display_worker = tokio::spawn(backend::display_refresh::worker(state.clone()));
    let delivery_worker = tokio::spawn(backend::apps::delivery::worker_with(
        state.clone(),
        !dedicated && backend::apps::delivery::http_delivery_enabled(),
    ));
    let federation_worker =
        (!dedicated).then(|| tokio::spawn(backend::activitypub::worker(state.db.clone())));
    // Slack の取り込み・差分同期は、専用の zoo_slack_worker に任せているときは動かさない (SLACK_IMPORT_WORKER=false)。
    // 起動時に読むので、変えたら再起動する。戻すときは、この env を外して再起動する
    let slack_workers = !dedicated && backend::slack::worker_enabled();
    anyhow::ensure!(
        !slack_workers || !backend::slack::local::configured(),
        "Disable embedded Slack workers when using SLACK_WORKER_SOCKET"
    );
    backend::slack::local::init_client()?;
    if !slack_workers {
        tracing::info!(
            "Slack import and sync workers are disabled in this process (SLACK_IMPORT_WORKER)"
        );
    }
    // Slack の Events API の受信口 (#293)。Signing Secret の値はログに出さない
    tracing::info!(
        enabled = state.config.slack.events_enabled(),
        "Slack Events API receiver (POST /api/slack/events; SLACK_SIGNING_SECRET)"
    );
    // SIGTERM を受けたら、処理中の取り込みを手放す (attempts を消費せず、別の台がすぐに再開できる)
    let (slack_import_stop, slack_import_stop_rx) = tokio::sync::watch::channel(false);
    let slack_import_worker = slack_workers.then(|| {
        tokio::spawn(backend::slack::worker::worker_until(
            state.worker_state().into_owned(),
            slack_import_stop_rx,
        ))
    });
    let slack_sync_worker = slack_workers.then(|| {
        tokio::spawn(backend::slack::sync::worker(
            state.worker_state().into_owned(),
        ))
    });
    let home_image_worker = tokio::spawn(backend::routes::home_images::worker(state.clone()));
    let note_cleanup_worker = tokio::spawn(backend::routes::channel_notes::cleanup_worker(
        state.db.clone(),
    ));
    let emoji_worker = tokio::spawn(backend::emoji_service::worker(state.clone()));
    let thread_archive_worker = tokio::spawn(backend::routes::threads::worker(state.clone()));
    let e2ee_worker = tokio::spawn(backend::routes::e2ee::worker(state.clone()));
    let mcp_cleanup = tokio::spawn(backend::apps::mcp_oauth::cleanup(state.clone()));
    let app = create_router(state.clone());
    let (mcp_stop, mut mcp_stopped) = tokio::sync::watch::channel(false);
    let mcp_server = if let Some(port) = std::env::var("MCP_INTERNAL_PORT")
        .ok()
        .filter(|p| !p.is_empty())
    {
        let addr: SocketAddr = format!("{}:{port}", config.host).parse()?;
        anyhow::ensure!(
            addr.port() != 0 && addr.port() != config.port,
            "MCP_INTERNAL_PORT must be separate from the public API port"
        );
        let listener = tokio::net::TcpListener::bind(addr).await?;
        let router = backend::apps::api::mcp_router(state.clone());
        Some(tokio::spawn(async move {
            let serve = axum::serve(listener, router).with_graceful_shutdown(async move {
                let _ = mcp_stopped.wait_for(|stopped| *stopped).await;
            });
            if let Err(error) = serve.await {
                tracing::error!(%error, "MCP internal listener stopped");
            }
        }))
    } else {
        None
    };

    let (metrics_stop_tx, mut metrics_stop_rx) = tokio::sync::watch::channel(false);
    let metrics_server =
        if let Some(metrics_addr) = backend::telemetry::metrics_bind_from_env(9464).await? {
            Some(
                backend::telemetry::spawn_metrics_server(metrics_addr, async move {
                    while !*metrics_stop_rx.borrow_and_update() {
                        if metrics_stop_rx.changed().await.is_err() {
                            break;
                        }
                    }
                })
                .await?,
            )
        } else {
            tracing::info!("Metrics server disabled via METRICS_PORT");
            None
        };

    // サーバーバインド
    let addr: SocketAddr = format!("{}:{}", config.host, config.port).parse()?;
    tracing::info!("Server listening on http://{}", addr);

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        // 接続の終了を待つ間も、取り込みは先に手放す (待つ間に強制終了されると、attempts を消費する)
        let _ = slack_import_stop.send(true);
        let _ = mcp_stop.send(true);
    })
    .await?;

    let _ = metrics_stop_tx.send(true);
    display_worker.abort();
    emoji_worker.abort();
    e2ee_worker.abort();
    mcp_cleanup.abort();
    home_image_worker.abort();
    note_cleanup_worker.abort();
    if let Some(worker) = federation_worker {
        worker.abort();
    }
    delivery_worker.abort();
    // 手放す処理は、合図を受けた時点で始まっている。残りの猶予の中で、終わるのを待つ
    if let Some(worker) = slack_import_worker
        && tokio::time::timeout(std::time::Duration::from_secs(10), worker)
            .await
            .is_err()
    {
        tracing::warn!("Slack import worker did not stop in time");
    }
    if let Some(worker) = slack_sync_worker {
        worker.abort();
    }
    thread_archive_worker.abort();
    if let Some(handle) = mcp_server {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), handle).await;
    }
    if let Some(handle) = metrics_server
        && tokio::time::timeout(std::time::Duration::from_secs(5), handle)
            .await
            .is_err()
    {
        tracing::warn!("Metrics server did not stop in time");
    }
    tracing::info!("Server shut down gracefully");
    telemetry.shutdown().await;
    Ok(())
}

async fn shutdown_signal() {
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

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }

    tracing::info!("Shutdown signal received, starting graceful shutdown...");
}
