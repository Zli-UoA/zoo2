//! 実際の backend（開発用の認証）と zoobot の DB に対する統合テスト。
//!
//! SDK（crates/zoo-app-sdk）はモックの Zoo でしか試していないので、ここで実際の backend との結合
//! （トークンの発行・更新の単回使用・WebSocket のチケット・配信と ACK・無効化）を確かめる。
//! `ZOOBOT_IT_ZOO_URL` と `ZOOBOT_TEST_DATABASE_URL` が要るので `#[ignore]` にしている。
//! 環境の作り方は apps/zoobot/README.md の「検証」を参照。

mod common;

use common::{Zoo, install_app, metric, metrics, wait_for_status};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use zoo_app_sdk::{Credentials, ZooApp};
use zoobot::config::Bootstrap;
use zoobot::crypto::Cipher;
use zoobot::store::{Refreshed, Store};

async fn wait_until<F, Fut>(what: &str, mut check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..300 {
        if check().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("timed out waiting for {what}");
}

/// DB のアクセストークンを、Zoo が受け付けない値に差し替える（1 時間の期限切れの代わり）。
async fn expire_access_token(database_url: &str) {
    let pool = sqlx::PgPool::connect(database_url).await.unwrap();
    let sealed = Cipher::new(common::key()).encrypt("access", "zoo_at_expired");
    sqlx::query("UPDATE zoobot_credentials SET access_token = $1")
        .bind(sealed)
        .execute(&pool)
        .await
        .unwrap();
}

async fn stored(database_url: &str) -> zoobot::store::Stored {
    Store::connect(database_url, Cipher::new(common::key()))
        .await
        .unwrap()
        .load()
        .await
        .unwrap()
        .unwrap()
}

async fn post_as_human(zoo: &Zoo, owner: &str, channel: &str, content: &str) {
    zoo.ok(
        "POST",
        "/api/messages",
        owner,
        json!({"channel_id": channel, "content": content}),
    )
    .await;
}

async fn acked(addr: std::net::SocketAddr) -> f64 {
    metric(
        &metrics(addr).await,
        "zoobot_events_total{result=\"acked\",type=\"message.created\"}",
    )
}

#[tokio::test]
#[ignore = "needs ZOOBOT_IT_ZOO_URL and ZOOBOT_TEST_DATABASE_URL"]
async fn receives_and_acknowledges_events_and_refreshes_after_a_restart() {
    let zoo = Zoo::from_env();
    let app = install_app(&zoo).await;
    let database = common::fresh_database().await;
    let bootstrap = Some((app.access_token.as_str(), app.refresh_token.as_str()));

    let shutdown = CancellationToken::new();
    let running = zoobot::start(
        common::config(&zoo.base, &database, bootstrap),
        shutdown.clone(),
    )
    .await
    .unwrap();
    let addr = running.http_addr;
    wait_for_status(addr, "connected").await;

    post_as_human(&zoo, &app.owner, &app.channel, "hello zoobot").await;
    wait_until("the event to be acknowledged", || async {
        acked(addr).await >= 1.0
    })
    .await;
    // Zoo の側でも ACK 済み（滞留なし）になっている。
    wait_until("Zoo to record the ACK", || async {
        let (_, body) = zoo
            .call(
                "GET",
                &format!("/api/apps/{}/metrics?hours=1", app.app_id),
                &app.owner,
                Value::Null,
            )
            .await;
        body["totals"]["delivered"].as_u64() >= Some(1) && body["totals"]["pending"] == 0
    })
    .await;
    let text = metrics(addr).await;
    assert!(metric(&text, "zoobot_event_ack_delay_seconds_count") >= 1.0);
    assert!(metric(&text, "zoobot_last_ack_timestamp_seconds") > 0.0);
    assert_eq!(metric(&text, "zoobot_socket_connected"), 1.0);
    assert_eq!(metric(&text, "zoobot_credentials_valid"), 1.0);
    assert!(metric(&text, "zoobot_credential_refresh_expires_timestamp_seconds") > 0.0);

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(10), running.wait())
        .await
        .unwrap()
        .unwrap();

    // アクセストークンが切れた状態で起動し直すと、DB の更新トークンで更新して保存する。
    expire_access_token(&database).await;
    let shutdown = CancellationToken::new();
    let running = zoobot::start(
        common::config(&zoo.base, &database, bootstrap),
        shutdown.clone(),
    )
    .await
    .unwrap();
    let addr = running.http_addr;
    wait_for_status(addr, "connected").await;
    let text = metrics(addr).await;
    assert_eq!(
        metric(
            &text,
            "zoobot_credential_refreshes_total{result=\"refreshed\"}"
        ),
        1.0
    );
    let refreshed = stored(&database).await;
    assert_ne!(refreshed.credentials.refresh_token, app.refresh_token);
    // 更新トークンは単回使用（元の値は Zoo が拒む）で、保存した新しい値は使える。
    let (status, _) = zoo
        .call(
            "POST",
            "/api/apps/oauth/token",
            &app.owner,
            json!({"grant_type": "refresh_token", "refresh_token": app.refresh_token}),
        )
        .await;
    assert_eq!(status, 401);
    let (status, _) = zoo
        .call(
            "GET",
            "/api/apps/v1/auth",
            &refreshed.credentials.access_token,
            Value::Null,
        )
        .await;
    assert_eq!(status, 200);

    post_as_human(&zoo, &app.owner, &app.channel, "hello again").await;
    wait_until("the event after the restart", || async {
        acked(addr).await >= 1.0
    })
    .await;
    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(10), running.wait())
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
#[ignore = "needs ZOOBOT_IT_ZOO_URL and ZOOBOT_TEST_DATABASE_URL"]
async fn two_processes_share_the_single_use_refresh_token_through_the_row_lock() {
    let zoo = Zoo::from_env();
    let app = install_app(&zoo).await;
    let database = common::fresh_database().await;
    let first = Store::connect(&database, Cipher::new(common::key()))
        .await
        .unwrap();
    first.migrate().await.unwrap();
    first
        .seed(&Bootstrap {
            access_token: app.access_token.clone(),
            refresh_token: app.refresh_token.clone(),
        })
        .await
        .unwrap();
    expire_access_token(&database).await;
    let second = Store::connect(&database, Cipher::new(common::key()))
        .await
        .unwrap();

    let exchanged = Arc::new(AtomicUsize::new(0));
    let client = |store: Store| {
        let exchanged = exchanged.clone();
        ZooApp::builder(
            zoo.base.clone(),
            Credentials::new("zoo_at_expired", "unused"),
        )
        .refresh_with(move |stale, exchange| {
            let store = store.clone();
            let exchanged = exchanged.clone();
            async move {
                let (credentials, outcome) = store.refresh(&stale, &exchange).await?;
                if outcome == Refreshed::Exchanged {
                    exchanged.fetch_add(1, Ordering::SeqCst);
                }
                Ok(credentials)
            }
        })
        .build()
        .unwrap()
    };
    let (a, b) = (client(first), client(second));
    // 2 つのプロセスが同時に 401 を受けても、Zoo での交換は 1 回で、両方が同じ新しい資格情報を使う。
    // 行ロックが無ければ、後から交換した方は使用済みの更新トークンで 401 になる。
    let (left, right) = tokio::join!(a.auth(), b.auth());
    left.unwrap();
    right.unwrap();
    assert_eq!(exchanged.load(Ordering::SeqCst), 1);
    assert_eq!(a.credentials().access_token, b.credentials().access_token);
    assert_eq!(a.credentials().refresh_token, b.credentials().refresh_token);
    assert_eq!(
        stored(&database).await.credentials.access_token,
        a.credentials().access_token
    );
}

#[tokio::test]
#[ignore = "needs ZOOBOT_IT_ZOO_URL and ZOOBOT_TEST_DATABASE_URL"]
async fn reports_invalid_credentials_when_the_app_is_disabled() {
    let zoo = Zoo::from_env();
    let app = install_app(&zoo).await;
    let database = common::fresh_database().await;
    let shutdown = CancellationToken::new();
    let running = zoobot::start(
        common::config(
            &zoo.base,
            &database,
            Some((&app.access_token, &app.refresh_token)),
        ),
        shutdown.clone(),
    )
    .await
    .unwrap();
    let addr = running.http_addr;
    wait_for_status(addr, "connected").await;

    // 無効化はトークンを失効させる。定期確認（テストでは 1 秒）の 401 → 更新 → 401（拒否）で検知する。
    zoo.ok(
        "POST",
        &format!("/api/apps/{}/actions/disable", app.app_id),
        &app.owner,
        Value::Null,
    )
    .await;
    wait_for_status(addr, "credentials_invalid").await;
    let text = metrics(addr).await;
    assert_eq!(metric(&text, "zoobot_credentials_valid"), 0.0);
    assert_eq!(metric(&text, "zoobot_socket_connected"), 0.0);
    assert!(stored(&database).await.rejected);

    shutdown.cancel();
    tokio::time::timeout(Duration::from_secs(10), running.wait())
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
#[ignore = "needs ZOOBOT_IT_ZOO_URL and ZOOBOT_TEST_DATABASE_URL"]
async fn replaces_rejected_credentials_with_a_new_bootstrap_token() {
    let zoo = Zoo::from_env();
    let app = install_app(&zoo).await;
    let database = common::fresh_database().await;
    let shutdown = CancellationToken::new();
    let running = zoobot::start(
        common::config(
            &zoo.base,
            &database,
            Some((&app.access_token, &app.refresh_token)),
        ),
        shutdown.clone(),
    )
    .await
    .unwrap();
    wait_for_status(running.http_addr, "connected").await;
    shutdown.cancel();
    running.wait().await.unwrap();

    // DB の更新トークンを、zoobot の外で使ってしまう（漏れた・別の手順で使った）。DB の資格情報は失効する。
    let lost = stored(&database).await;
    zoo.ok(
        "POST",
        "/api/apps/oauth/token",
        &app.owner,
        json!({"grant_type": "refresh_token", "refresh_token": lost.credentials.refresh_token}),
    )
    .await;
    // 管理者が新しいトークンを発行して Secret を差し替え、起動し直す。
    let token = zoo
        .ok(
            "POST",
            &format!("/api/apps/{}/actions/token", app.app_id),
            &app.owner,
            Value::Null,
        )
        .await;
    let (access, refresh) = (
        token["access_token"].as_str().unwrap(),
        token["refresh_token"].as_str().unwrap(),
    );
    let shutdown = CancellationToken::new();
    let running = zoobot::start(
        common::config(&zoo.base, &database, Some((access, refresh))),
        shutdown.clone(),
    )
    .await
    .unwrap();
    wait_for_status(running.http_addr, "connected").await;
    let current = stored(&database).await;
    assert!(!current.rejected);
    assert_eq!(
        current.bootstrap_fingerprint,
        Cipher::new(common::key()).fingerprint(refresh)
    );
    shutdown.cancel();
    running.wait().await.unwrap();
}
