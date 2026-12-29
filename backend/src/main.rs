use std::net::SocketAddr;

use backend::{
    config::Config, db::init_db, routes::create_router_with_integrations, state::AppState,
};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let telemetry = backend::telemetry::init("zoo-backend", "backend=debug,tower_http=debug,info");

    // 設定読み込み
    let config = Config::from_env();
    let role = backend::roles::ApiRole::resolve(
        &config.environment,
        &std::env::args().skip(1).collect::<Vec<_>>(),
    )?;
    let integrations = backend::integrations::Modes::for_api(role);
    if let Err(err) = config.validate() {
        tracing::error!("Configuration validation error: {err}");
        anyhow::bail!("Configuration error: {err}");
    }

    tracing::info!(
        ?role, host = %config.host,
        port = %config.port,
        "Starting backend service"
    );

    backend::push::worker::validate_api()?;
    integrations.configure_api(&config)?;
    let zeee = backend::routes::channel_notes::zeee::Client::from_env(&config, role)?;

    backend::storage::configure_https_proxy()?;
    backend::emoji_service::service_url()?;
    let call_sfu =
        citadel_calls::call_sfu::CallSfuConfig::from_env().map_err(|e| anyhow::anyhow!(e))?;
    if let Some(sfu) = &call_sfu {
        tracing::info!(config = ?sfu, "Call SFU enabled");
    }

    // TURN は、ここで確かめた設定を AppState に渡したときだけ使う（`AppState::new` は環境変数から読まない）。
    let call_turn =
        citadel_calls::call_turn::CallTurnConfig::from_env().map_err(|e| anyhow::anyhow!(e))?;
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
    let delivery_worker = tokio::spawn(backend::apps::delivery::maintenance_loop(state.db.clone()));
    let integration_workers = integrations.start_embedded(&state);
    let integration_stop = integration_workers.stop_signal();
    let home_image_worker = tokio::spawn(backend::routes::home_images::worker(state.clone()));
    let note_cleanup_worker = tokio::spawn(backend::routes::channel_notes::cleanup_worker(
        state.db.clone(),
    ));
    let emoji_worker = tokio::spawn(backend::emoji_service::worker(state.clone()));
    let thread_archive_worker = tokio::spawn(backend::routes::threads::worker(state.clone()));
    let e2ee_worker = tokio::spawn(backend::routes::e2ee::worker(state.clone()));
    let mcp_cleanup = tokio::spawn(backend::apps::mcp_oauth::cleanup(
        axum::extract::FromRef::from_ref(&state),
    ));
    let mut app = create_router_with_integrations(state.clone(), integrations);
    let zeee_worker = if let Some(client) = zeee {
        app = app.layer(axum::Extension(client.clone()));
        Some(tokio::spawn(client.run(state.db.clone())))
    } else {
        None
    };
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
        backend::integrations::shutdown_signal().await;
        // 接続の終了を待つ間も、取り込みは先に手放す (待つ間に強制終了されると、attempts を消費する)
        integration_stop.send_replace(true);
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
    if let Some(worker) = zeee_worker {
        worker.abort();
    }
    delivery_worker.abort();
    // A failed integration loop does not prevent shutdown of the API and its other tasks.
    let _ = integration_workers.finish().await;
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
