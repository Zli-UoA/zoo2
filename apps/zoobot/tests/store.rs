//! zoobot の DB（実際の Postgres）とモックの Zoo に対する、資格情報の保存と更新の直列化のテスト。
//!
//! `ZOOBOT_TEST_DATABASE_URL` が要るので `#[ignore]` にしている。`cargo test -- --include-ignored` で実行する。

mod common;

use serde_json::json;
use sqlx::Row;
use std::time::Duration;
use wiremock::matchers::{body_partial_json, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};
use zoo_app_sdk::{Credentials, TokenExchange};
use zoobot::config::Bootstrap;
use zoobot::crypto::Cipher;
use zoobot::store::{Refreshed, Seeded, Store};

async fn store() -> (Store, String) {
    let url = common::fresh_database().await;
    let store = Store::connect(&url, Cipher::new(common::key()))
        .await
        .unwrap();
    store.migrate().await.unwrap();
    (store, url)
}

fn bootstrap(n: u32) -> Bootstrap {
    Bootstrap {
        access_token: format!("zoo_at_boot{n}"),
        refresh_token: format!("zoo_rt_boot{n}"),
    }
}

async fn exchange_for(server: &MockServer) -> TokenExchange {
    TokenExchange::new(&server.uri(), reqwest::Client::new())
}

async fn mount_token(server: &MockServer, refresh: &str, delay: Duration, times: u64) {
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .and(body_partial_json(
            json!({"grant_type": "refresh_token", "refresh_token": refresh}),
        ))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token": "zoo_at_new", "refresh_token": "zoo_rt_new", "expires_in": 3600}))
                .set_delay(delay),
        )
        .expect(times)
        .mount(server)
        .await;
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn migrations_are_idempotent_and_tolerate_newer_versions() {
    let (store, url) = store().await;
    store.migrate().await.unwrap();
    // 新しい版が適用したマイグレーション（この版は知らない）が DB にあっても起動できる（ロールバック）。
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(
        "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time) \
         VALUES (99991231000000, 'from a newer zoobot', true, '\\x00'::bytea, 0)",
    )
    .execute(&pool)
    .await
    .unwrap();
    store.migrate().await.unwrap();
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn uses_the_bootstrap_only_for_an_empty_or_rejected_database() {
    let (store, url) = store().await;
    assert!(store.load().await.unwrap().is_none());
    assert_eq!(store.seed(&bootstrap(1)).await.unwrap(), Seeded::Inserted);
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_boot1");
    assert!(!stored.rejected);
    // 同じ Secret（使用済み）では DB を使い続ける。別の値でも、DB が有効なうちは使わない。
    assert_eq!(store.seed(&bootstrap(1)).await.unwrap(), Seeded::SameSecret);
    assert_eq!(
        store.seed(&bootstrap(2)).await.unwrap(),
        Seeded::DifferentSecretIgnored
    );
    assert_eq!(
        store
            .load()
            .await
            .unwrap()
            .unwrap()
            .credentials
            .access_token,
        "zoo_at_boot1"
    );

    // Zoo が更新トークンを拒んだ後: 同じ Secret では使えるものが無く、別の Secret なら置き換える。
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query("UPDATE zoobot_credentials SET rejected_at = now()")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(store.seed(&bootstrap(1)).await.unwrap(), Seeded::Exhausted);
    assert_eq!(store.seed(&bootstrap(2)).await.unwrap(), Seeded::Replaced);
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.access_token, "zoo_at_boot2");
    assert!(!stored.rejected);

    // トークンは暗号化して置く。
    let row = sqlx::query("SELECT access_token, refresh_token FROM zoobot_credentials")
        .fetch_one(&pool)
        .await
        .unwrap();
    for column in ["access_token", "refresh_token"] {
        let raw: Vec<u8> = row.get(column);
        assert!(!String::from_utf8_lossy(&raw).contains("boot2"));
    }
    // 鍵が違えば読めない（黙って空の資格情報で動かない）。
    let other = Store::connect(&url, Cipher::new([9; 32])).await.unwrap();
    assert!(other.load().await.is_err());
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn concurrent_refreshes_from_two_processes_exchange_once() {
    let (first, url) = store().await;
    first.seed(&bootstrap(1)).await.unwrap();
    // 別のプロセスとして、別の接続プールを使う。
    let second = Store::connect(&url, Cipher::new(common::key()))
        .await
        .unwrap();
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    mount_token(&server, "zoo_rt_boot1", Duration::from_millis(300), 1).await;

    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let (a, b) = tokio::join!(
        first.refresh(&stale, &exchange),
        second.refresh(&stale, &exchange)
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    let mut outcomes = [a.1, b.1];
    outcomes.sort_by_key(|o| *o == Refreshed::Adopted);
    assert_eq!(outcomes, [Refreshed::Exchanged, Refreshed::Adopted]);
    assert_eq!(a.0.access_token, b.0.access_token);
    assert_eq!(a.0.refresh_token, "zoo_rt_new");
    server.verify().await;
    let stored = first.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.access_token, "zoo_at_new");
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_rejected_refresh_is_recorded_and_not_retried() {
    let (store, _) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(
            ResponseTemplate::new(401)
                .set_body_json(json!({"error": "Invalid or consumed OAuth grant"})),
        )
        .expect(1)
        .mount(&server)
        .await;
    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let error = store.refresh(&stale, &exchange).await.unwrap_err();
    assert_eq!(error.status(), Some(401));
    assert!(store.load().await.unwrap().unwrap().rejected);
    // 拒まれた後は Zoo に送らずに 401 を返す（SDK の接続を止めるため）。
    let again = store.refresh(&stale, &exchange).await.unwrap_err();
    assert_eq!(again.status(), Some(401));
    server.verify().await;
}

#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_failed_exchange_leaves_the_row_unchanged() {
    let (store, _) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&server)
        .await;
    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let error = store.refresh(&stale, &exchange).await.unwrap_err();
    assert_eq!(error.status(), Some(503));
    let stored = store.load().await.unwrap().unwrap();
    assert!(!stored.rejected);
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_boot1");
}
