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
use zoobot::store::{Flushed, REFRESH_TOKEN_TTL_SECONDS, Refreshed, Seeded, Store};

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

/// 再承認を待つ App の更新（403 `APP_PENDING_APPROVAL`）は拒否として記録しない（`rejected_at` を付けない）。
/// 承認の後、同じ更新トークンで交換できる。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_refresh_awaiting_approval_keeps_the_credentials_for_after_the_approval() {
    let (store, _) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    let pending = Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(403).set_body_json(
            json!({"error": "The app is awaiting approval", "code": "APP_PENDING_APPROVAL"}),
        ))
        .expect(2)
        .mount_as_scoped(&server)
        .await;
    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    for _ in 0..2 {
        let error = store.refresh(&stale, &exchange).await.unwrap_err();
        assert_eq!(error.status(), Some(403));
        assert_eq!(
            error.api().and_then(|api| api.code()),
            Some("APP_PENDING_APPROVAL")
        );
        let stored = store.load().await.unwrap().unwrap();
        assert!(!stored.rejected);
        assert_eq!(stored.credentials.refresh_token, "zoo_rt_boot1");
    }
    drop(pending);
    // 承認された。同じ更新トークンで交換でき、新しい資格情報を保存する。
    mount_token(&server, "zoo_rt_boot1", Duration::ZERO, 1).await;
    let (credentials, _) = store.refresh(&stale, &exchange).await.unwrap();
    assert_eq!(credentials.refresh_token, "zoo_rt_new");
    let stored = store.load().await.unwrap().unwrap();
    assert!(!stored.rejected);
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_new");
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

fn token(refresh: &str, access_out: &str, refresh_out: &str) -> Mock {
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .and(body_partial_json(
            json!({"grant_type": "refresh_token", "refresh_token": refresh}),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(
            json!({"access_token": access_out, "refresh_token": refresh_out, "expires_in": 3600}),
        ))
}

/// Zoo での交換に成功した後に保存できなくても、新しい資格情報を返して使い続け、DB が直ったら保存する。
/// その間に別のプロセスが DB の古い（使用済みの）更新トークンを送って記録した `rejected_at` も上書きする。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn an_exchange_that_cannot_be_saved_keeps_the_new_credentials_and_saves_them_later() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    // 資格情報の書き換えだけを失敗させる（`rejected_at` の記録は通す）。
    sqlx::query(
        "CREATE FUNCTION zoobot_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         IF NEW.access_token IS DISTINCT FROM OLD.access_token THEN RAISE EXCEPTION 'injected'; END IF; \
         RETURN NEW; END $$",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER zoobot_test_fail BEFORE UPDATE ON zoobot_credentials \
         FOR EACH ROW EXECUTE FUNCTION zoobot_test_fail()",
    )
    .execute(&pool)
    .await
    .unwrap();

    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    token("zoo_rt_boot1", "zoo_at_new", "zoo_rt_new")
        .up_to_n_times(1)
        .expect(1)
        .mount(&server)
        .await;
    token("zoo_rt_new", "zoo_at_newer", "zoo_rt_newer")
        .up_to_n_times(1)
        .expect(1)
        .mount(&server)
        .await;
    // 使用済みの更新トークンは拒む。
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error": "consumed"})))
        .mount(&server)
        .await;

    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let (credentials, outcome) = store.refresh(&stale, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    assert_eq!(credentials.access_token, "zoo_at_new");
    assert_eq!(credentials.refresh_token, "zoo_rt_new");
    assert_eq!(store.unsaved_credentials().await, Some(credentials.clone()));
    assert_eq!(
        store
            .load()
            .await
            .unwrap()
            .unwrap()
            .credentials
            .refresh_token,
        "zoo_rt_boot1"
    );

    // 別のプロセスが DB の古い更新トークンで更新しようとして拒まれ、`rejected_at` を記録する。
    let other = Store::connect(&url, Cipher::new(common::key()))
        .await
        .unwrap();
    let error = other.refresh(&stale, &exchange).await.unwrap_err();
    assert_eq!(error.status(), Some(401));
    assert!(store.load().await.unwrap().unwrap().rejected);

    // DB が使えないままでも、メモリの資格情報で次の更新を続ける。
    assert!(store.flush_unsaved().await.is_err());
    let (newer, outcome) = store.refresh(&credentials, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    assert_eq!(newer.refresh_token, "zoo_rt_newer");

    // DB が直ったら保存し、別のプロセスが記録した `rejected_at` も消す。
    sqlx::query("DROP TRIGGER zoobot_test_fail ON zoobot_credentials")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Saved);
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.access_token, newer.access_token);
    assert_eq!(stored.credentials.refresh_token, newer.refresh_token);
    assert!(!stored.rejected);
    assert_eq!(store.unsaved_credentials().await, None);
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Nothing);
    server.verify().await;
}

/// 鍵を変えて読めなくなった行は、bootstrap があれば置き換える（DB の手作業を要らなくする）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn replaces_credentials_that_the_current_key_cannot_decrypt() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let rotated = Store::connect(&url, Cipher::new([9; 32])).await.unwrap();
    let Err(error) = rotated.load().await else {
        panic!("a different key cannot decrypt the stored credentials");
    };
    assert!(error.needs_operator());
    assert_eq!(
        rotated.seed(&bootstrap(2)).await.unwrap(),
        Seeded::ReplacedUnreadable
    );
    let stored = rotated.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.access_token, "zoo_at_boot2");
    assert!(!stored.rejected);
}

/// DB に保存できていない資格情報を Zoo が拒んだら、以後は Zoo に送り直さず、DB が直ったら拒否を記録する。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_rejected_unsaved_credential_is_not_retried_and_is_recorded_later() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    // 行の書き換えをすべて失敗させる（DB の障害）。
    sqlx::query(
        "CREATE FUNCTION zoobot_test_fail_all() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         RAISE EXCEPTION 'injected'; END $$",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER zoobot_test_fail_all BEFORE UPDATE ON zoobot_credentials \
         FOR EACH ROW EXECUTE FUNCTION zoobot_test_fail_all()",
    )
    .execute(&pool)
    .await
    .unwrap();

    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    token("zoo_rt_boot1", "zoo_at_new", "zoo_rt_new")
        .up_to_n_times(1)
        .expect(1)
        .mount(&server)
        .await;
    // App の無効化などで、メモリの更新トークンを拒む（1 回だけ送られる）。
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error": "disabled"})))
        .expect(1)
        .mount(&server)
        .await;

    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let (credentials, outcome) = store.refresh(&stale, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    let error = store.refresh(&credentials, &exchange).await.unwrap_err();
    assert_eq!(error.status(), Some(401));
    assert!(store.unsaved_rejected().await);
    assert_eq!(store.unsaved_credentials().await, None);
    // 拒まれた後は、Zoo に送らずに 401 を返す。
    let again = store.refresh(&credentials, &exchange).await.unwrap_err();
    assert_eq!(again.status(), Some(401));

    sqlx::query("DROP TRIGGER zoobot_test_fail_all ON zoobot_credentials")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Saved);
    let stored = store.load().await.unwrap().unwrap();
    assert!(stored.rejected);
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_new");
    assert!(!store.unsaved_rejected().await);
    server.verify().await;
}

/// DB に保存済みの更新トークンを Zoo が拒み、拒否の記録だけが失敗しても、拒否をメモリに残して
/// 送り直さず、DB が直ったら同じ更新トークンの行に拒否を記録する。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_rejection_that_cannot_be_recorded_is_kept_in_memory() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    // 行の読み取りとロックは通し、書き換えだけを失敗させる。
    sqlx::query(
        "CREATE FUNCTION zoobot_test_fail_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         RAISE EXCEPTION 'injected'; END $$",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER zoobot_test_fail_reject BEFORE UPDATE ON zoobot_credentials \
         FOR EACH ROW EXECUTE FUNCTION zoobot_test_fail_reject()",
    )
    .execute(&pool)
    .await
    .unwrap();
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    Mock::given(method("POST"))
        .and(path("/api/apps/oauth/token"))
        .respond_with(ResponseTemplate::new(401).set_body_json(json!({"error": "disabled"})))
        .expect(1)
        .mount(&server)
        .await;

    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let error = store.refresh(&stale, &exchange).await.unwrap_err();
    assert_eq!(error.status(), Some(401));
    assert!(store.unsaved_rejected().await);
    assert!(!store.load().await.unwrap().unwrap().rejected);
    // 再接続のたびの更新でも、Zoo に送らずに 401 を返す。
    for _ in 0..2 {
        let again = store.refresh(&stale, &exchange).await.unwrap_err();
        assert_eq!(again.status(), Some(401));
    }

    sqlx::query("DROP TRIGGER zoobot_test_fail_reject ON zoobot_credentials")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Saved);
    let stored = store.load().await.unwrap().unwrap();
    assert!(stored.rejected);
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_boot1");
    server.verify().await;
}

/// 行ロックを待っている間に停止を始めた更新は、ロックが外れた後も Zoo での交換を始めない（更新トークンを
/// 使い切らない）。停止は、交換していない更新を待たない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_refresh_waiting_for_the_row_lock_does_not_exchange_after_stopping() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    mount_token(&server, "zoo_rt_boot1", Duration::ZERO, 0).await;
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM zoobot_credentials WHERE singleton FOR UPDATE")
        .execute(&mut *holder)
        .await
        .unwrap();

    let refreshing = {
        let store = store.clone();
        let exchange = exchange.clone();
        tokio::spawn(async move {
            let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
            store.refresh(&stale, &exchange).await
        })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !refreshing.is_finished(),
        "the refresh waits for the row lock"
    );
    store.stop_exchanges();
    tokio::time::timeout(Duration::from_secs(1), store.wait_for_exchange())
        .await
        .expect("stopping does not wait for a refresh that has not exchanged");
    holder.rollback().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), refreshing)
        .await
        .unwrap()
        .unwrap();
    assert!(result.is_err(), "the refresh gives up without exchanging");
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_boot1");
    assert!(!stored.rejected);
    server.verify().await;
}

/// `zoobot_credentials_unsaved` は、保存の経路（更新・接続の前の保存・保存のやり直し）によらず、
/// 保存できていない資格情報の有無に合わせて 1・0 になる。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn the_unsaved_gauge_follows_every_save_path() {
    let (store, url) = store().await;
    let gauge = prometheus::IntGauge::new("unsaved", "test").unwrap();
    let store = store.with_unsaved_gauge(gauge.clone());
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    sqlx::query(
        "CREATE FUNCTION zoobot_test_fail_gauge() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         RAISE EXCEPTION 'injected'; END $$",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "CREATE TRIGGER zoobot_test_fail_gauge BEFORE UPDATE ON zoobot_credentials \
         FOR EACH ROW EXECUTE FUNCTION zoobot_test_fail_gauge()",
    )
    .execute(&pool)
    .await
    .unwrap();
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    mount_token(&server, "zoo_rt_boot1", Duration::ZERO, 1).await;

    assert_eq!(gauge.get(), 0);
    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let (_, outcome) = store.refresh(&stale, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    assert_eq!(gauge.get(), 1);
    assert!(store.has_unsaved());
    // 保存に失敗している間は 1 のまま。
    assert!(store.flush_unsaved().await.is_err());
    assert_eq!(gauge.get(), 1);

    // DB が直った後、接続の前の保存（`flush_unsaved`）で保存できたら 0 に戻る。
    sqlx::query("DROP TRIGGER zoobot_test_fail_gauge ON zoobot_credentials")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Saved);
    assert_eq!(gauge.get(), 0);
    assert!(!store.has_unsaved());
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Nothing);
    assert_eq!(gauge.get(), 0);
    server.verify().await;
}

/// 資格情報の書き換えだけを、`zoobot_test_switch` の値で失敗させる（同じトランザクションで切り替えられる）。
async fn fail_credential_writes(pool: &sqlx::PgPool) {
    for statement in [
        "CREATE TABLE zoobot_test_switch (fail boolean NOT NULL)",
        "INSERT INTO zoobot_test_switch VALUES (true)",
        "CREATE FUNCTION zoobot_test_switch_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
         IF NEW.access_token IS DISTINCT FROM OLD.access_token AND (SELECT fail FROM zoobot_test_switch) \
         THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$",
        "CREATE TRIGGER zoobot_test_switch_fail BEFORE UPDATE ON zoobot_credentials \
         FOR EACH ROW EXECUTE FUNCTION zoobot_test_switch_fail()",
    ] {
        sqlx::query(statement).execute(pool).await.unwrap();
    }
}

/// 障害を止めると同時に（同じトランザクションで）、行を `access`・`refresh` に書き換える。
async fn replace_row_and_recover(pool: &sqlx::PgPool, access: &str, refresh: &str) {
    let cipher = Cipher::new(common::key());
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("UPDATE zoobot_test_switch SET fail = false")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE zoobot_credentials SET access_token = $1, refresh_token = $2 WHERE singleton",
    )
    .bind(cipher.encrypt("access", access))
    .bind(cipher.encrypt("refresh", refresh))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// 後から保存した資格情報の `obtained_at` は、保存した時刻ではなく Zoo で交換した時刻にする
/// （更新トークンの期限の見込みを延ばさない）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_late_save_keeps_the_time_the_credentials_were_exchanged() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    fail_credential_writes(&pool).await;
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    mount_token(&server, "zoo_rt_boot1", Duration::ZERO, 1).await;

    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let (_, outcome) = store.refresh(&stale, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    let (_, expires_at) = store.unsaved_with_expiry().await.unwrap();
    let exchanged_at = expires_at - REFRESH_TOKEN_TTL_SECONDS;

    tokio::time::sleep(Duration::from_millis(2100)).await;
    sqlx::query("UPDATE zoobot_test_switch SET fail = false")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Saved);
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_new");
    assert_eq!(stored.obtained_at, exchanged_at);
    assert!(stored.obtained_at <= jiff::Timestamp::now().as_second() - 2);
    server.verify().await;
}

/// 保存のコミットが DB では成功していて（応答だけ失った）、行が新しい資格情報になっていれば、
/// 置き換えられた（`Superseded`）ではなく保存できたとして扱う。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_save_already_committed_counts_as_saved() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    fail_credential_writes(&pool).await;
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    mount_token(&server, "zoo_rt_boot1", Duration::ZERO, 1).await;

    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let (_, outcome) = store.refresh(&stale, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    replace_row_and_recover(&pool, "zoo_at_new", "zoo_rt_new").await;
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Saved);
    assert!(!store.has_unsaved());
    server.verify().await;
}

/// 交換の後の保存をやり直す間に、行が別の資格情報に置き換えられたら（bootstrap での置き換えなど）、
/// 交換した資格情報ではなく DB の値に従う。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_row_replaced_during_the_save_retries_is_adopted() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    fail_credential_writes(&pool).await;
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    mount_token(&server, "zoo_rt_boot1", Duration::ZERO, 1).await;

    let refreshing = {
        let store = store.clone();
        let exchange = exchange.clone();
        tokio::spawn(async move {
            let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
            store.refresh(&stale, &exchange).await
        })
    };
    // 交換を待ってから置き換える。更新が行ロックを持っている間は、置き換えは待たされる
    // （最初の保存が失敗して行ロックを放した後に入る）。
    tokio::time::timeout(Duration::from_secs(5), async {
        while server
            .received_requests()
            .await
            .unwrap_or_default()
            .is_empty()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    replace_row_and_recover(&pool, "zoo_at_other", "zoo_rt_other").await;

    let (credentials, outcome) = tokio::time::timeout(Duration::from_secs(10), refreshing)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(outcome, Refreshed::Adopted);
    assert_eq!(credentials.access_token, "zoo_at_other");
    assert_eq!(credentials.refresh_token, "zoo_rt_other");
    assert!(!store.has_unsaved());
    server.verify().await;
}

/// 停止の通知（`with_stop_token`）を受けた後は、`stop_exchanges` を待たずに交換を始めない。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_cancelled_stop_token_prevents_new_exchanges() {
    let (store, _url) = store().await;
    let stop = tokio_util::sync::CancellationToken::new();
    let store = store.with_stop_token(stop.clone());
    store.seed(&bootstrap(1)).await.unwrap();
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    mount_token(&server, "zoo_rt_boot1", Duration::ZERO, 0).await;

    stop.cancel();
    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    assert!(store.refresh(&stale, &exchange).await.is_err());
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_boot1");
    server.verify().await;
}

/// 保存のコミットが応答だけを失って行に入った後、DB が使えないままメモリでさらに交換しても、
/// DB が直ったら最新の資格情報を保存する（行の値を、置き換えられたものと取り違えない）。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn a_chain_of_unsaved_exchanges_is_saved_over_a_lost_commit() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    fail_credential_writes(&pool).await;
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    token("zoo_rt_boot1", "zoo_at_new", "zoo_rt_new")
        .up_to_n_times(1)
        .expect(1)
        .mount(&server)
        .await;
    token("zoo_rt_new", "zoo_at_newer", "zoo_rt_newer")
        .up_to_n_times(1)
        .expect(1)
        .mount(&server)
        .await;

    // R0 → R1 を交換したが、保存できなかった。
    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let (first, outcome) = store.refresh(&stale, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    // 実際には R1 のコミットが成功していた（応答だけ失った）ことにする。障害は続いている。
    replace_row_and_recover(&pool, "zoo_at_new", "zoo_rt_new").await;
    sqlx::query("UPDATE zoobot_test_switch SET fail = true")
        .execute(&pool)
        .await
        .unwrap();

    // DB が使えない（行ロックを待ちきれない）まま、R1 → R2 をメモリで交換する。
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM zoobot_credentials WHERE singleton FOR UPDATE")
        .execute(&mut *holder)
        .await
        .unwrap();
    let (second, outcome) = store.refresh(&first, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    assert_eq!(second.refresh_token, "zoo_rt_newer");
    holder.rollback().await.unwrap();

    // DB が直ったら、行の R1 に R2 を上書きする。
    sqlx::query("UPDATE zoobot_test_switch SET fail = false")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Saved);
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.access_token, "zoo_at_newer");
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_newer");
    assert!(!stored.rejected);
    server.verify().await;
}

/// 保存できないうちに行が別の資格情報（bootstrap での置き換えなど）になったら、保存せずに行を残す。
#[tokio::test]
#[ignore = "needs ZOOBOT_TEST_DATABASE_URL"]
async fn an_unsaved_credential_does_not_overwrite_a_replaced_row() {
    let (store, url) = store().await;
    store.seed(&bootstrap(1)).await.unwrap();
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    fail_credential_writes(&pool).await;
    let server = MockServer::start().await;
    let exchange = exchange_for(&server).await;
    mount_token(&server, "zoo_rt_boot1", Duration::ZERO, 1).await;

    let stale = Credentials::new("zoo_at_boot1", "zoo_rt_boot1");
    let (_, outcome) = store.refresh(&stale, &exchange).await.unwrap();
    assert_eq!(outcome, Refreshed::Unsaved);
    replace_row_and_recover(&pool, "zoo_at_other", "zoo_rt_other").await;
    assert_eq!(store.flush_unsaved().await.unwrap(), Flushed::Superseded);
    let stored = store.load().await.unwrap().unwrap();
    assert_eq!(stored.credentials.refresh_token, "zoo_rt_other");
    assert!(!store.has_unsaved());
    server.verify().await;
}
