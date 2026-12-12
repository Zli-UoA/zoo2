//! テストの共通部分: テストごとの DB と、開発用の認証（X-Dev-User）で backend を操作する小さなクライアント。
#![allow(dead_code)]

use serde_json::{Value, json};
use sqlx::Connection as _;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::time::Duration;
use zoobot::{Config, config};

pub const KEY: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";

/// `ZOOBOT_TEST_DATABASE_URL` のサーバーに、テスト専用の DB を作って URL を返す。
pub async fn fresh_database() -> String {
    let admin = std::env::var("ZOOBOT_TEST_DATABASE_URL")
        .expect("set ZOOBOT_TEST_DATABASE_URL (see apps/zoobot/README.md)");
    let name = format!("zoobot_test_{}", uuid::Uuid::new_v4().simple());
    let mut connection = sqlx::PgConnection::connect(&admin).await.unwrap();
    // 名前は UUID の 16 進だけで作るので、埋め込んでよい。
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE {name}")))
        .execute(&mut connection)
        .await
        .unwrap();
    let (base, query) = match admin.split_once('?') {
        Some((base, query)) => (base, format!("?{query}")),
        None => (admin.as_str(), String::new()),
    };
    let base = base.rsplit_once('/').map_or(base, |(base, _)| base);
    format!("{base}/{name}{query}")
}

pub fn config(zoo_url: &str, database_url: &str, bootstrap: Option<(&str, &str)>) -> Config {
    let mut env = HashMap::from([
        (config::ZOO_URL.to_owned(), zoo_url.to_owned()),
        (config::DATABASE_URL.to_owned(), database_url.to_owned()),
        (config::TOKEN_ENCRYPTION_KEY.to_owned(), KEY.to_owned()),
        (config::HTTP_ADDR.to_owned(), "127.0.0.1:0".to_owned()),
        (config::SHUTDOWN_GRACE_SECONDS.to_owned(), "5".to_owned()),
        (config::CREDENTIAL_CHECK_SECONDS.to_owned(), "1".to_owned()),
    ]);
    if let Some((access, refresh)) = bootstrap {
        env.insert(config::BOOTSTRAP_ACCESS_TOKEN.to_owned(), access.to_owned());
        env.insert(
            config::BOOTSTRAP_REFRESH_TOKEN.to_owned(),
            refresh.to_owned(),
        );
    }
    Config::from_map(&env).unwrap()
}

pub fn key() -> [u8; 32] {
    [1; 32]
}

/// `/healthz` の `status` が `want` になるまで待つ。
pub async fn wait_for_status(addr: SocketAddr, want: &str) {
    let client = reqwest::Client::new();
    let mut last = String::new();
    for _ in 0..300 {
        if let Ok(response) = client.get(format!("http://{addr}/healthz")).send().await
            && let Ok(body) = response.json::<Value>().await
        {
            last = body["status"].as_str().unwrap_or_default().to_owned();
            if last == want {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("zoobot did not reach {want} (last: {last})");
}

pub async fn metrics(addr: SocketAddr) -> String {
    reqwest::get(format!("http://{addr}/metrics"))
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
}

/// `name{labels} value` の値。系列が無ければ None（名前・ラベルまで完全に一致するものだけを見る）。
#[allow(dead_code)]
pub fn metric_value(text: &str, series: &str) -> Option<f64> {
    text.lines()
        .filter(|line| !line.starts_with('#'))
        .find_map(|line| {
            let (name, value) = line.rsplit_once(' ')?;
            (name == series).then(|| value.parse().ok())?
        })
}

/// `name{labels} value` の値（無ければ 0）。
pub fn metric(text: &str, series: &str) -> f64 {
    text.lines()
        .find_map(|line| line.strip_prefix(series)?.trim().parse().ok())
        .unwrap_or(0.0)
}

/// 開発用の認証（X-Dev-User）で backend の API を呼ぶ。
pub struct Zoo {
    pub base: String,
    http: reqwest::Client,
}

pub const ADMIN: &str = "00000000-0000-0000-0000-000000000001";

impl Zoo {
    pub fn from_env() -> Self {
        let base = std::env::var("ZOOBOT_IT_ZOO_URL")
            .expect("set ZOOBOT_IT_ZOO_URL to a backend with DEV_AUTH_ENABLED=true (see apps/zoobot/README.md)");
        Self {
            base: base.trim_end_matches('/').to_owned(),
            http: reqwest::Client::new(),
        }
    }

    pub async fn call(&self, method: &str, path: &str, actor: &str, body: Value) -> (u16, Value) {
        let mut request = self
            .http
            .request(method.parse().unwrap(), format!("{}{path}", self.base));
        request = if actor.starts_with("zoo_at_") {
            request.bearer_auth(actor)
        } else {
            request.header("x-dev-user", actor)
        };
        if !body.is_null() {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        let status = response.status().as_u16();
        let body = response.json().await.unwrap_or(Value::Null);
        (status, body)
    }

    pub async fn ok(&self, method: &str, path: &str, actor: &str, body: Value) -> Value {
        let (status, body) = self.call(method, path, actor, body).await;
        assert!(
            (200..300).contains(&status),
            "{method} {path}: {status} {body}"
        );
        body
    }

    pub async fn user(&self, id: &str) {
        let name = format!("zoobot_it_{}", uuid::Uuid::new_v4().simple());
        let (status, body) = self
            .call(
                "POST",
                "/api/users",
                id,
                json!({"id": id, "user_name": name, "display_name": "zoobot IT"}),
            )
            .await;
        assert!(status == 200 || status == 409, "{status} {body}");
    }
}

/// 承認済みの App と、その Bot が入った公開チャンネル。
pub struct Installed {
    pub app_id: String,
    pub owner: String,
    pub channel: String,
    pub access_token: String,
    pub refresh_token: String,
}

pub async fn install_app(zoo: &Zoo) -> Installed {
    let owner = uuid::Uuid::new_v4().to_string();
    zoo.user(&owner).await;
    zoo.user(ADMIN).await;
    let manifest = json!({
        "scopes": ["messages:read", "messages:write"],
        "events": ["message.created"],
        "transport": "websocket",
    });
    let app = zoo
        .ok(
            "POST",
            "/api/apps",
            &owner,
            json!({"name": "zoobot IT", "manifest": manifest}),
        )
        .await;
    let app_id = app["id"].as_str().unwrap().to_owned();
    let action = |a: &str| format!("/api/apps/{app_id}/actions/{a}");
    zoo.ok("POST", &action("submit"), &owner, Value::Null).await;
    zoo.ok("POST", &action("install"), ADMIN, json!({"revision": 1}))
        .await;
    let token = zoo.ok("POST", &action("token"), &owner, Value::Null).await;
    let channel = uuid::Uuid::new_v4().to_string();
    zoo.ok(
        "POST",
        "/api/channels",
        &owner,
        json!({"id": channel, "channel_name": format!("zoobot_it_{}", uuid::Uuid::new_v4().simple()), "is_private": false}),
    )
    .await;
    zoo.ok(
        "POST",
        &format!("/api/apps/{app_id}/channels/{channel}"),
        &owner,
        Value::Null,
    )
    .await;
    Installed {
        app_id,
        owner,
        channel,
        access_token: token["access_token"].as_str().unwrap().to_owned(),
        refresh_token: token["refresh_token"].as_str().unwrap().to_owned(),
    }
}
