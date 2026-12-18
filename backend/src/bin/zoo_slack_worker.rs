#[tokio::main]
async fn main() -> anyhow::Result<()> {
    backend::integrations::run_slack_worker().await
}
