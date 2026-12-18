use std::{fs, process::Command};

#[test]
fn dedicated_workers_resolve_dotenv_before_opening_the_listener() -> anyhow::Result<()> {
    let parent = std::env::temp_dir().join(format!("zoo-worker-mode-{}", uuid::Uuid::new_v4()));
    let child = parent.join("backend");
    fs::create_dir_all(&child)?;

    let workers = [
        (
            env!("CARGO_BIN_EXE_zoo_slack_worker"),
            "ZOO_INTEGRATION_SLACK_MODE",
            "off",
            "SLACK_WORKER_PORT=invalid",
            "SLACK_WORKER_PORT is not a valid port",
        ),
        (
            env!("CARGO_BIN_EXE_zoo_federation_worker"),
            "ZOO_INTEGRATION_ACTIVITYPUB_MODE",
            "embedded",
            "FEDERATION_WORKER_PORT=invalid",
            "invalid digit",
        ),
    ];

    let result = (|| -> anyhow::Result<()> {
        for (exe, mode, parent_value, invalid_bind, bind_error) in workers {
            fs::write(
                child.join(".env"),
                format!("ACTIVITYPUB_BASE_URL=https://zoo.example.test\n{invalid_bind}\n"),
            )?;
            let rejection = format!("{mode} must be dedicated");
            let invalid_mode = format!("{mode} must be embedded, dedicated, or off");
            for (setting, inherited, expected) in [
                (format!("{mode}={parent_value}"), None, rejection.as_str()),
                (
                    format!("{mode}={parent_value}"),
                    Some("dedicated"),
                    bind_error,
                ),
                (format!("{mode}="), None, bind_error),
                (String::new(), None, bind_error),
                (format!("{mode}=typo"), None, invalid_mode.as_str()),
            ] {
                fs::write(parent.join(".env"), format!("{setting}\n"))?;
                let mut cmd = Command::new(exe);
                cmd.env_clear().current_dir(&child);
                if let Some(value) = inherited {
                    cmd.env(mode, value);
                }
                let output = cmd.output()?;
                let error = String::from_utf8_lossy(&output.stderr);
                assert!(!output.status.success());
                assert!(error.contains(expected), "{mode} with {setting:?}: {error}");
            }
        }
        Ok(())
    })();
    fs::remove_dir_all(parent)?;
    result
}
