/// 既存配備は個別スイッチを維持し、専用配備では一括して停止する。
pub fn dedicated_delivery(mode: Option<&str>) -> anyhow::Result<bool> {
    match mode {
        None | Some("" | "embedded") => Ok(false),
        Some("dedicated") => Ok(true),
        _ => anyhow::bail!("ZOO_DELIVERY_MODE must be embedded or dedicated"),
    }
}
#[test]
fn delivery_mode_is_explicit() {
    assert!(!dedicated_delivery(None).unwrap());
    assert!(!dedicated_delivery(Some("embedded")).unwrap());
    assert!(dedicated_delivery(Some("dedicated")).unwrap());
    assert!(dedicated_delivery(Some("external")).is_err());
}

#[test]
fn slack_worker_production_credentials() {
    use crate::config::SlackWorkerConfig;
    // A child process isolates environment changes from concurrent API tests.
    if let Ok(case) = std::env::var("CITADEL_TEST_CASE") {
        let result = SlackWorkerConfig::from_env();
        if case == "valid" {
            let config = result.unwrap();
            assert!(config.slack.encryption_key().is_some());
            assert!(config.slack.client_secret.is_none());
            assert!(config.slack.signing_secret.is_none());
            assert!(!config.dev_auth_enabled);
        } else {
            assert!(result.is_err());
        }
        return;
    }
    for case in ["valid", "invalid_key", "invalid_storage"] {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child
            .env_clear()
            .current_dir(std::env::temp_dir())
            .args(["--exact", "roles::slack_worker_production_credentials"])
            .env("CITADEL_TEST_CASE", case)
            .env("ENVIRONMENT", "production")
            .env("S3_ENDPOINT", "https://storage.example")
            .env("S3_BUCKET", "test")
            .env("S3_ACCESS_KEY_ID", "dummy")
            .env("S3_SECRET_ACCESS_KEY", "dummy")
            .env("SLACK_CLIENT_SECRET", "unused")
            .env("SLACK_SIGNING_SECRET", "unused")
            .env(
                "SLACK_TOKEN_ENCRYPTION_KEY",
                "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            );
        if case == "invalid_key" {
            child.env("SLACK_TOKEN_ENCRYPTION_KEY", "invalid");
        }
        if case == "invalid_storage" {
            child.env("S3_BUCKET", "");
        }
        assert!(child.status().unwrap().success());
    }
}
