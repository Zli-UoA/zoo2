use super::{local, with_host};
use crate::config::{Config, SlackBackfillConfig};

pub use citadel_slack::backfill_forwards::{Options, Report, ResumeChannel};

pub async fn run(db: &toasty::Db, config: &Config, options: &Options) -> anyhow::Result<Report> {
    run_with_settings(
        db,
        &SlackBackfillConfig {
            storage_scope: local::storage_scope(&config.s3),
            slack: config.slack.clone(),
            max_file_size: config.s3.max_file_size,
            environment: config.environment.clone(),
        },
        options,
    )
    .await
}

pub async fn run_with_settings(
    db: &toasty::Db,
    config: &SlackBackfillConfig,
    options: &Options,
) -> anyhow::Result<Report> {
    let settings = domain_settings(config);
    Box::pin(with_host(
        citadel_slack::backfill_forwards::run_with_settings(db, &settings, options),
    ))
    .await
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn slack_get_with_retry_skips_long_retry_after_without_sleeping() {
        crate::slack::test_support::run(async { citadel_slack::test_support::backfill_forwards_tests::slack_get_with_retry_skips_long_retry_after_without_sleeping().await }).await
    }

    #[tokio::test]
    async fn refresh_slack_privacy_uses_the_same_bounded_retry_then_observes_privacy() {
        crate::slack::test_support::run(async { citadel_slack::test_support::backfill_forwards_tests::refresh_slack_privacy_uses_the_same_bounded_retry_then_observes_privacy().await }).await
    }

    #[tokio::test]
    async fn refresh_slack_privacy_skips_a_long_retry_after_without_writing() {
        crate::slack::test_support::run(async { citadel_slack::test_support::backfill_forwards_tests::refresh_slack_privacy_skips_a_long_retry_after_without_writing().await }).await
    }

    #[tokio::test]
    async fn slack_get_with_retry_retries_short_retry_after_up_to_limit() {
        crate::slack::test_support::run(async { citadel_slack::test_support::backfill_forwards_tests::slack_get_with_retry_retries_short_retry_after_up_to_limit().await }).await
    }
}

pub fn validate_options(config: &SlackBackfillConfig, options: &Options) -> anyhow::Result<()> {
    citadel_slack::backfill_forwards::validate_options(&domain_settings(config), options)
}

fn domain_settings(config: &SlackBackfillConfig) -> citadel_slack::SlackBackfillConfig {
    citadel_slack::SlackBackfillConfig {
        storage_scope: config.storage_scope.clone(),
        slack: config.slack.clone(),
        max_file_size: config.max_file_size,
        environment: config.environment.clone(),
    }
}
