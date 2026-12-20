use std::sync::Arc;
use tokio::{sync::Notify, task::JoinHandle};

pub use citadel_apps::delivery::{http_loop_with, refresh_queue_metrics, verify_endpoint};

pub async fn maintenance_loop(db: toasty::Db) {
    citadel_apps::delivery::maintenance_loop(db, super::ports::BackendPorts).await
}

pub fn listen_for_deliveries(database_url: String, wake: Arc<Notify>) -> JoinHandle<()> {
    listen_for_deliveries_with(database_url, wake, None)
}

pub fn listen_for_deliveries_with(
    database_url: String,
    wake: Arc<Notify>,
    ready: Option<Arc<Notify>>,
) -> JoinHandle<()> {
    citadel_apps::delivery::listen_for_deliveries(
        super::ports::BackendPorts,
        database_url,
        wake,
        ready,
    )
}
