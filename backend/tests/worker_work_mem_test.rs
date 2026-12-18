//! 実際の起動経路で検査を外した場合、待ち受けを開始してしまう。
use std::time::Duration;
use tokio::{process::Command, time::timeout};

#[tokio::test]
async fn workers_refuse_a_larger_session_work_mem_before_delivery() -> anyhow::Result<()> {
    let mut url = reqwest::Url::parse(&backend::config::database_url_from_env())?;
    url.query_pairs_mut()
        .append_pair("options", "-c work_mem=16MB");
    for (bin, host, port) in [
        (
            env!("CARGO_BIN_EXE_zoo_dispatcher"),
            "DISPATCHER_HOST",
            "DISPATCHER_PORT",
        ),
        (
            env!("CARGO_BIN_EXE_zoo_slack_worker"),
            "SLACK_WORKER_HOST",
            "SLACK_WORKER_PORT",
        ),
    ] {
        let addr = std::net::TcpListener::bind("127.0.0.1:0")?.local_addr()?;
        let output = timeout(
            Duration::from_secs(10),
            Command::new(bin)
                .env_clear()
                .env(host, "127.0.0.1")
                .env(port, addr.port().to_string())
                .env("DATABASE_URL", url.as_str())
                .env("WORKER_EXPECTED_WORK_MEM_KB", "4096")
                .env("LOG_FORMAT", "json")
                .kill_on_drop(true)
                .output(),
        )
        .await??;
        assert!(!output.status.success());
        let logs = String::from_utf8_lossy(&output.stdout);
        assert!(logs.contains("Delivery pool work_mem mismatch"));
        assert!(logs.contains("\"work_mem\":\"16MB\""));
        assert!(!logs.contains("listening"));
        for stream in [output.stdout, output.stderr] {
            assert!(!String::from_utf8_lossy(&stream).contains(url.as_str()));
        }
    }
    Ok(())
}
