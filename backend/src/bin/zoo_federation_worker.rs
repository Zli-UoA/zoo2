#[tokio::main]
async fn main() -> anyhow::Result<()> {
    backend::integrations::run_activitypub_worker().await
}
