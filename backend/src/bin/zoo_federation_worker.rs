//! ActivityPub 配送とリモート画像の BlurHash 生成。HTTP 受信口は API に残す。
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let telemetry = backend::telemetry::init("zoo-federation-worker", "backend=info,info");
    let url = backend::config::database_url_from_env();
    backend::activitypub::base_url()?;
    let db = backend::db::init_db(&url).await?;
    backend::activitypub::worker(db).await;
    telemetry.shutdown().await;
    Ok(())
}
