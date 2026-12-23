use std::{fs, process::Command};

#[test]
fn dedicated_workers_resolve_dotenv_before_opening_the_listener() -> anyhow::Result<()> {
    let parent = std::env::temp_dir().join(format!("zoo-worker-mode-{}", uuid::Uuid::new_v4()));
    let child = parent.join("backend");
    fs::create_dir_all(&child)?;

    let result = (|| -> anyhow::Result<()> {
        fs::write(
            parent.join(".env"),
            "ACTIVITYPUB_BASE_URL=https://zoo.example.test\nSLACK_WORKER_PORT=invalid\nFEDERATION_WORKER_PORT=invalid\n",
        )?;
        for (exe, expected) in [
            (
                env!("CARGO_BIN_EXE_zoo_slack_worker"),
                "SLACK_WORKER_PORT is not a valid port",
            ),
            (env!("CARGO_BIN_EXE_zoo_federation_worker"), "invalid digit"),
        ] {
            let output = Command::new(exe).env_clear().current_dir(&child).output()?;
            assert!(!output.status.success());
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(error.contains(expected), "{error}");
        }
        Ok(())
    })();
    fs::remove_dir_all(parent)?;
    result
}
