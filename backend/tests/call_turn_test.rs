//! 通話の TURN（Cloudflare Realtime TURN、docs/calls.md）。Cloudflare の API は wiremock で置き換える。

use std::time::Duration;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{
    call_turn::{CallTurn, CallTurnConfig},
    config::Config,
    db::init_db,
    routes::create_router,
    state::AppState,
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{bearer_token, body_json, method, path},
};

const KEY_ID: &str = "turnkey123";
const TOKEN: &str = "turn-api-token";

fn turn_config(server: &MockServer) -> CallTurnConfig {
    let base = server.uri();
    CallTurnConfig::from_lookup(|name| match name {
        "CF_TURN_KEY_ID" => Some(KEY_ID.into()),
        "CF_TURN_API_TOKEN" => Some(TOKEN.into()),
        "CF_TURN_API_BASE" => Some(base.clone()),
        _ => None,
    })
    .unwrap()
    .unwrap()
}

fn cloudflare_response() -> Value {
    json!({
        "iceServers": [
            {"urls": ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"]},
            {
                "urls": [
                    "turn:turn.cloudflare.com:3478?transport=udp",
                    "turn:turn.cloudflare.com:53?transport=udp",
                    "turn:turn.cloudflare.com:3478?transport=tcp",
                    "turns:turn.cloudflare.com:443?transport=tcp"
                ],
                "username": "user",
                "credential": "secret"
            }
        ]
    })
}

fn expected_servers() -> Value {
    json!([
        {"urls": ["stun:stun.cloudflare.com:3478"]},
        {
            "urls": [
                "turn:turn.cloudflare.com:3478?transport=udp",
                "turn:turn.cloudflare.com:3478?transport=tcp",
                "turns:turn.cloudflare.com:443?transport=tcp"
            ],
            "username": "user",
            "credential": "secret"
        }
    ])
}

async fn mount_generate(
    server: &MockServer,
    template: ResponseTemplate,
    expect: impl Into<wiremock::Times>,
) {
    Mock::given(method("POST"))
        .and(path(format!(
            "/turn/keys/{KEY_ID}/credentials/generate-ice-servers"
        )))
        .and(bearer_token(TOKEN))
        .and(body_json(json!({"ttl": 86400})))
        .respond_with(template)
        .expect(expect)
        .mount(server)
        .await;
}

#[tokio::test]
async fn credentials_are_cached_and_filtered() {
    let server = MockServer::start().await;
    mount_generate(
        &server,
        ResponseTemplate::new(201).set_body_json(cloudflare_response()),
        1,
    )
    .await;
    let turn = CallTurn::new(turn_config(&server));
    assert_eq!(turn.ice_servers().await, Some(expected_servers()));
    // 2 回目は手持ちを使い、Cloudflare を呼ばない（expect(1)）。
    assert_eq!(turn.ice_servers().await, Some(expected_servers()));
}

#[tokio::test]
async fn failure_falls_back_and_backs_off() {
    let server = MockServer::start().await;
    mount_generate(&server, ResponseTemplate::new(500), 1).await;
    let turn = CallTurn::new(turn_config(&server));
    assert_eq!(turn.ice_servers().await, None);
    // 失敗の直後は、入室のたびに Cloudflare を待たない（expect(1)）。
    assert_eq!(turn.ice_servers().await, None);
}

#[tokio::test]
async fn slow_cloudflare_does_not_block_join() {
    let server = MockServer::start().await;
    mount_generate(
        &server,
        ResponseTemplate::new(201)
            .set_body_json(cloudflare_response())
            .set_delay(Duration::from_secs(3)),
        1,
    )
    .await;
    let turn = CallTurn::new(turn_config(&server));
    let started = std::time::Instant::now();
    assert_eq!(turn.ice_servers().await, None);
    assert!(started.elapsed() < Duration::from_millis(2500));
    // 待つのをやめても、発行は取り消されずに裏で続く。作り終えたら、次の入室からは TURN を配る（expect(1)）。
    tokio::time::sleep(Duration::from_millis(3500)).await;
    assert_eq!(turn.ice_servers().await, Some(expected_servers()));
}

#[tokio::test]
async fn concurrent_joins_share_one_request() {
    let server = MockServer::start().await;
    mount_generate(
        &server,
        ResponseTemplate::new(201)
            .set_body_json(cloudflare_response())
            .set_delay(Duration::from_millis(300)),
        1,
    )
    .await;
    let turn = CallTurn::new(turn_config(&server));
    let joins: Vec<_> = (0..5)
        .map(|_| {
            let turn = turn.clone();
            tokio::spawn(async move { turn.ice_servers().await })
        })
        .collect();
    for join in joins {
        assert_eq!(join.await.unwrap(), Some(expected_servers()));
    }
}

#[tokio::test]
async fn concurrent_joins_share_one_failure() {
    let server = MockServer::start().await;
    mount_generate(
        &server,
        ResponseTemplate::new(500).set_delay(Duration::from_millis(300)),
        1,
    )
    .await;
    let turn = CallTurn::new(turn_config(&server));
    let joins: Vec<_> = (0..5)
        .map(|_| {
            let turn = turn.clone();
            tokio::spawn(async move { turn.ice_servers().await })
        })
        .collect();
    for join in joins {
        assert_eq!(join.await.unwrap(), None);
    }
    // 失敗の直後も、待機の間は発行しない（expect(1)）。
    assert_eq!(turn.ice_servers().await, None);
}

#[tokio::test]
async fn refresh_starts_before_credentials_stop_being_handed_out() {
    let server = MockServer::start().await;
    mount_generate(
        &server,
        ResponseTemplate::new(201).set_body_json(cloudflare_response()),
        2..,
    )
    .await;
    // 配れるのは作ってから 1 秒まで。作り直しは、その半分（0.5 秒）を過ぎたら裏で始める。
    let turn = CallTurn::new(turn_config(&server)).with_ttl(
        Duration::from_secs(86400),
        Duration::from_secs(86400) - Duration::from_secs(1),
    );
    assert!(turn.ice_servers().await.is_some());
    tokio::time::sleep(Duration::from_millis(600)).await;
    // 手持ちを待たずに配り、裏で作り直す。
    let started = std::time::Instant::now();
    assert!(turn.ice_servers().await.is_some());
    assert!(started.elapsed() < Duration::from_millis(100));
    // 初めの認証情報が配れなくなる時刻を過ぎても、作り直したものを待たずに配る。
    tokio::time::sleep(Duration::from_millis(600)).await;
    let started = std::time::Instant::now();
    assert!(turn.ice_servers().await.is_some());
    assert!(started.elapsed() < Duration::from_millis(100));
}

#[tokio::test]
async fn turn_without_credentials_is_not_handed_out() {
    let server = MockServer::start().await;
    mount_generate(
        &server,
        ResponseTemplate::new(201).set_body_json(json!({
            "iceServers": [
                {"urls": ["stun:stun.cloudflare.com:3478"]},
                {"urls": ["turn:turn.cloudflare.com:3478?transport=udp"]}
            ]
        })),
        1,
    )
    .await;
    let turn = CallTurn::new(turn_config(&server));
    assert_eq!(turn.ice_servers().await, None);
}

#[tokio::test]
async fn expiring_credentials_are_not_handed_out() {
    let server = MockServer::start().await;
    mount_generate(
        &server,
        ResponseTemplate::new(201).set_body_json(cloudflare_response()),
        2,
    )
    .await;
    // 配れるのは作ってから 0.5 秒（= ttl - min_remaining）まで。それを過ぎたら作り直す。
    let turn = CallTurn::new(turn_config(&server)).with_ttl(
        Duration::from_secs(86400),
        Duration::from_secs(86400) - Duration::from_millis(500),
    );
    assert!(turn.ice_servers().await.is_some());
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(turn.ice_servers().await.is_some());
}

/// `AppState::new` は TURN を環境変数から読まない。`.env`（`setup` が読む）に TURN の設定があっても、
/// TURN を使うほかのテストが、本物の Cloudflare に発行を頼まないため。
#[tokio::test]
async fn app_state_new_does_not_enable_turn_from_env() -> anyhow::Result<()> {
    let (config, db) = setup().await?;
    assert!(
        AppState::new(db.clone(), config.clone())
            .call_turn
            .is_none()
    );
    assert!(
        AppState::with_call_sfu_config(db, config, None)
            .call_turn
            .is_none()
    );
    Ok(())
}

/// TURN の設定を最初から渡して `AppState` を作り、LISTEN の接続を待つ（`.env` の TURN の設定で、
/// 本物の Cloudflare に発行を頼まないため）。
async fn turn_state(
    db: &toasty::Db,
    config: Config,
    server: &MockServer,
) -> anyhow::Result<AppState> {
    let state = AppState::with_call_configs(db.clone(), config, None, Some(turn_config(server)));
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while !state.call_registry.is_listening() {
        anyhow::ensure!(
            std::time::Instant::now() < deadline,
            "LISTEN connection was not ready"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Ok(state)
}

async fn setup() -> anyhow::Result<(Config, toasty::Db)> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.webrtc_ice_servers_json = r#"[{"urls":["stun:stun.example.com:3478"]}]"#.into();
    let db = init_db(&config.database_url).await?;
    Ok((config, db))
}

async fn create_channel(db: &mut toasty::Db, user: &str, channel: &str) -> anyhow::Result<()> {
    let mut tx = db.transaction().await?;
    toasty::sql::statement("INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $1)")
        .bind(user)
        .exec(&mut tx)
        .await?;
    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $1, $2, false)",
    )
    .bind(channel)
    .bind(user)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// SSE で入室し、最初の `room_state` の `ice_servers` を返す。
async fn room_ice_servers(app: &Router, user: &str, channel: &str) -> anyhow::Result<Value> {
    let session = uuid::Uuid::new_v4();
    let req = Request::builder()
        .method("GET")
        .uri(format!(
            "/api/channels/{channel}/call/stream?session_id={session}"
        ))
        .header("X-Dev-User", user)
        .body(Body::empty())?;
    let res = app.clone().oneshot(req).await?;
    assert_eq!(res.status(), StatusCode::OK);
    let mut stream = res.into_body().into_data_stream();
    let mut buf = String::new();
    loop {
        let chunk = tokio::time::timeout(Duration::from_secs(5), stream.next())
            .await?
            .expect("room_state")?;
        buf.push_str(&String::from_utf8(chunk.to_vec())?);
        let found = buf.split("\n\n").find_map(|ev| {
            let is_room = ev.lines().any(|l| l.trim() == "event: room_state");
            ev.lines()
                .find_map(|l| l.strip_prefix("data:"))
                .filter(|_| is_room)
                .map(|d| d.trim().to_string())
        });
        if let Some(d) = found {
            let room: Value = serde_json::from_str(&d)?;
            return Ok(room["ice_servers"].clone());
        }
    }
}

async fn call_status_ice_servers(app: &Router, user: &str, channel: &str) -> anyhow::Result<Value> {
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/channels/{channel}/call"))
        .header("X-Dev-User", user)
        .body(Body::empty())?;
    let res = app.clone().oneshot(req).await?;
    assert_eq!(res.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await?)?;
    Ok(body["ice_servers"].clone())
}

#[tokio::test]
async fn room_state_carries_turn_only_to_joined_users() -> anyhow::Result<()> {
    let (config, mut db) = setup().await?;
    let server = MockServer::start().await;
    mount_generate(
        &server,
        ResponseTemplate::new(201).set_body_json(cloudflare_response()),
        1,
    )
    .await;
    let app = create_router(turn_state(&db, config, &server).await?);

    let user = uuid::Uuid::new_v4().to_string();
    let channel = uuid::Uuid::new_v4().to_string();
    create_channel(&mut db, &user, &channel).await?;

    // 入室した人には、設定の ICE に TURN を足して配る。
    let mut expected = vec![json!({"urls": ["stun:stun.example.com:3478"]})];
    expected.extend(expected_servers().as_array().unwrap().iter().cloned());
    assert_eq!(
        room_ice_servers(&app, &user, &channel).await?,
        Value::Array(expected)
    );
    // 入室していなくても読める通話の状態には、TURN を入れない（設定の STUN だけ）。
    assert_eq!(
        call_status_ice_servers(&app, &user, &channel).await?,
        json!([{"urls": ["stun:stun.example.com:3478"]}])
    );
    Ok(())
}

#[tokio::test]
async fn room_state_falls_back_to_stun_when_cloudflare_fails() -> anyhow::Result<()> {
    let (config, mut db) = setup().await?;
    let server = MockServer::start().await;
    mount_generate(&server, ResponseTemplate::new(401), 1..).await;
    let app = create_router(turn_state(&db, config, &server).await?);

    let user = uuid::Uuid::new_v4().to_string();
    let channel = uuid::Uuid::new_v4().to_string();
    create_channel(&mut db, &user, &channel).await?;

    assert_eq!(
        room_ice_servers(&app, &user, &channel).await?,
        json!([{"urls": ["stun:stun.example.com:3478"]}])
    );
    Ok(())
}
