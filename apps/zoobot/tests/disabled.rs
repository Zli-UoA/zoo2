//! 接続の設定が無いときは、Zoo にも DB にも接続せず、ヘルスとメトリクスだけで動く。

mod common;

use std::collections::HashMap;
use tokio_util::sync::CancellationToken;
use zoobot::{Config, config};

#[tokio::test]
async fn serves_health_and_metrics_without_a_connection_and_stops_cleanly() {
    let config = Config::from_map(&HashMap::from([(
        config::HTTP_ADDR.to_owned(),
        "127.0.0.1:0".to_owned(),
    )]))
    .unwrap();
    let shutdown = CancellationToken::new();
    let running = zoobot::start(config, shutdown.clone()).await.unwrap();
    let addr = running.http_addr;
    common::wait_for_status(addr, "disabled").await;
    let metrics = common::metrics(addr).await;
    assert_eq!(
        common::metric_value(&metrics, "zoobot_state{state=\"disabled\"}"),
        Some(1.0)
    );
    // 系列が無いときも 0 と読まないように、値があることまで確かめる。
    assert_eq!(
        common::metric_value(&metrics, "zoobot_socket_connected"),
        Some(0.0)
    );
    shutdown.cancel();
    tokio::time::timeout(std::time::Duration::from_secs(5), running.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(
        reqwest::get(format!("http://{addr}/healthz"))
            .await
            .is_err()
    );
}
