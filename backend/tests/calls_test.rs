use std::time::Duration;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{
    config::Config,
    db::{configured_max_pool_size, init_db, init_db_with_pool},
    routes::create_router,
    state::AppState,
};
use serde_json::Value;
use tower::ServiceExt;

async fn request(
    app: &Router,
    actor: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> anyhow::Result<(StatusCode, Value)> {
    let req = Request::builder()
        .method(method)
        .uri(path)
        .header("X-Dev-User", actor)
        .header("content-type", "application/json")
        .body(match body {
            Some(body) => Body::from(serde_json::to_vec(&body)?),
            None => Body::empty(),
        })?;
    let response = app.clone().oneshot(req).await?;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await?;
    let json_val = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    Ok((status, json_val))
}

#[tokio::test]
async fn test_calls_routes_authorization_and_lifecycle() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());

    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    let outsider = uuid::Uuid::new_v4().to_string();
    let public_ch = uuid::Uuid::new_v4().to_string();
    let private_ch = uuid::Uuid::new_v4().to_string();
    let archived_ch = uuid::Uuid::new_v4().to_string();

    let mut tx = db.transaction().await?;
    for (id, name) in [(&alice, "Alice"), (&bob, "Bob"), (&outsider, "Outsider")] {
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(id.as_str())
        .bind(name)
        .exec(&mut tx)
        .await?;
    }

    // Public channel
    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $1, $2, false)",
    )
    .bind(public_ch.as_str())
    .bind(alice.as_str())
    .exec(&mut tx)
    .await?;

    // Private channel (alice & bob members)
    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $1, $2, true)",
    )
    .bind(private_ch.as_str())
    .bind(alice.as_str())
    .exec(&mut tx)
    .await?;
    for member in [&alice, &bob] {
        toasty::sql::statement(
            "INSERT INTO channel_user (user_id, channel_id, joined_at) VALUES ($1, $2, CURRENT_TIMESTAMP)",
        )
        .bind(member.as_str())
        .bind(private_ch.as_str())
        .exec(&mut tx)
        .await?;
    }

    // Archived channel
    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private, archive_at) VALUES ($1, $1, $2, false, CURRENT_TIMESTAMP)",
    )
    .bind(archived_ch.as_str())
    .bind(alice.as_str())
    .exec(&mut tx)
    .await?;
    tx.commit().await?;

    // 1. Initial status: public channel call should be inactive
    let (status, body) = request(
        &app,
        &alice,
        "GET",
        &format!("/api/channels/{public_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["is_active"], false);
    assert_eq!(body["participant_count"], 0);
    assert_eq!(body["max_participants"], 6);
    assert!(body["ice_servers"].is_array());

    // 2. Private channel: outsider should get 404
    let (status, _) = request(
        &app,
        &outsider,
        "GET",
        &format!("/api/channels/{private_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 3. Member of private channel gets 200
    let (status, body) = request(
        &app,
        &alice,
        "GET",
        &format!("/api/channels/{private_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["is_active"], false);

    // 4. Archived channel: returns 403 Forbidden
    let (status, _) = request(
        &app,
        &alice,
        "GET",
        &format!("/api/channels/{archived_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 5. Active calls summary
    let (status, body) = request(&app, &alice, "GET", "/api/calls/active", None).await?;
    assert_eq!(status, StatusCode::OK);
    assert!(body.is_array());

    // 6. call_presence に直接セッションを登録して検証
    let session_alice = uuid::Uuid::new_v4();
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, $4, $5, false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(public_ch.clone())
    .bind(session_alice.to_string())
    .bind(alice.clone())
    .bind("Alice".to_string())
    .bind("Alice".to_string())
    .exec(&mut db)
    .await?;

    // GET /api/channels/{id}/call で参加者が取得でき、session_id が含まれないことを検証 ([P3])
    let (status, body) = request(
        &app,
        &alice,
        "GET",
        &format!("/api/channels/{public_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["is_active"], true);
    assert_eq!(body["participant_count"], 1);
    let p = &body["participants"][0];
    assert_eq!(p["user_id"], alice);
    assert!(p.get("session_id").is_none());

    // Active calls summary でも session_id が露出していないことを確認
    let (status, body) = request(&app, &alice, "GET", "/api/calls/active", None).await?;
    assert_eq!(status, StatusCode::OK);
    let first_ch = body
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["channel_id"] == public_ch)
        .expect("channel should be in active list");
    assert_eq!(first_ch["participant_count"], 1);
    let first_participant = &first_ch["participants"][0];
    assert_eq!(first_participant["user_id"], alice);
    assert!(first_participant.get("session_id").is_none());

    // 他人 (bob) の session_id を騙った signal 送信は拒否 (403 Forbidden)
    let (status, _) = request(
        &app,
        &bob,
        "POST",
        &format!("/api/channels/{public_ch}/call/signal"),
        Some(serde_json::json!({
            "session_id": session_alice,
            "target_session_id": session_alice,
            "signal": { "type": "offer", "sdp": "test" }
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // 他人 (bob) が他人の session_id を leave しようとすると拒否 (404 または 403)
    let (status, _) = request(
        &app,
        &bob,
        "POST",
        &format!("/api/channels/{public_ch}/call/leave"),
        Some(serde_json::json!({
            "session_id": session_alice
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 本人 (alice) による leave は成功 (200 OK)
    let (status, _) = request(
        &app,
        &alice,
        "POST",
        &format!("/api/channels/{public_ch}/call/leave"),
        Some(serde_json::json!({
            "session_id": session_alice
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    // ルームが空になったことを確認
    let (status, body) = request(
        &app,
        &alice,
        "GET",
        &format!("/api/channels/{public_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["is_active"], false);
    assert_eq!(body["participant_count"], 0);

    Ok(())
}

#[tokio::test]
async fn test_multi_instance_call_signaling_and_broadcast() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;

    // 2つの独立した AppState (マルチレプリカ相当) を生成
    let state_pod1 = AppState::new(db.clone(), config.clone());
    let state_pod2 = AppState::new(db.clone(), config.clone());
    let app_pod2 = create_router(state_pod2.clone());

    let user_a = uuid::Uuid::new_v4().to_string();
    let user_b = uuid::Uuid::new_v4().to_string();
    let channel_id = uuid::Uuid::new_v4().to_string();

    let mut tx = db.transaction().await?;
    for (id, name) in [(&user_a, "UserA"), (&user_b, "UserB")] {
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(id.as_str())
        .bind(name)
        .exec(&mut tx)
        .await?;
    }
    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $1, $2, false)",
    )
    .bind(channel_id.as_str())
    .bind(user_a.as_str())
    .exec(&mut tx)
    .await?;
    tx.commit().await?;

    // LISTEN コネクションの確立を少し待機
    tokio::time::sleep(Duration::from_millis(500)).await;

    // User A は Pod 1 に接続 (ローカルセッション登録 + DB プレゼンス登録)
    let session_a = uuid::Uuid::new_v4();
    let (tx_a, mut rx_a) = tokio::sync::mpsc::channel(256);
    state_pod1
        .call_registry
        .register_local_session(session_a, channel_id.clone(), user_a.clone(), tx_a)
        .await;

    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, $4, $5, false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(channel_id.clone())
    .bind(session_a.to_string())
    .bind(user_a.clone())
    .bind("UserA".to_string())
    .bind("UserA".to_string())
    .exec(&mut db)
    .await?;

    // User B は Pod 2 に接続 (ローカルセッション登録 + DB プレゼンス登録)
    let session_b = uuid::Uuid::new_v4();
    let (tx_b, _rx_b) = tokio::sync::mpsc::channel(256);
    state_pod2
        .call_registry
        .register_local_session(session_b, channel_id.clone(), user_b.clone(), tx_b)
        .await;

    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, $4, $5, false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(channel_id.clone())
    .bind(session_b.to_string())
    .bind(user_b.clone())
    .bind("UserB".to_string())
    .bind("UserB".to_string())
    .exec(&mut db)
    .await?;

    // User B が Pod 2 に POST /signal (宛先: User A) を送信
    let (status, resp_body) = request(
        &app_pod2,
        &user_b,
        "POST",
        &format!("/api/channels/{channel_id}/call/signal"),
        Some(serde_json::json!({
            "session_id": session_b,
            "target_session_id": session_a,
            "signal": { "type": "offer", "sdp": "v=0-multi-instance-test" }
        })),
    )
    .await?;

    assert_eq!(status, StatusCode::OK, "response body: {:?}", resp_body);

    // Pod 1 にいる User A の rx_a が、PostgreSQL LISTEN/NOTIFY 経由でシグナルを受信できることを検証！
    let received_event = tokio::time::timeout(Duration::from_secs(3), rx_a.recv())
        .await
        .expect("timeout waiting for distributed signal on Pod 1")
        .expect("rx_a stream closed");

    match received_event {
        citadel_calls::calls::CallServerEvent::Signal {
            from_session_id,
            signal,
        } => {
            assert_eq!(from_session_id, session_b);
            assert_eq!(signal["type"], "offer");
            assert_eq!(signal["sdp"], "v=0-multi-instance-test");
        }
        other => panic!("expected Signal event, got: {:?}", other.event_type()),
    }

    // User B が Pod 2 に POST /leave を送信
    let (status, _) = request(
        &app_pod2,
        &user_b,
        "POST",
        &format!("/api/channels/{channel_id}/call/leave"),
        Some(serde_json::json!({
            "session_id": session_b
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    // Pod 1 にいる User A に ParticipantLeft イベントが届くことを検証！
    let left_event = tokio::time::timeout(Duration::from_secs(3), rx_a.recv())
        .await
        .expect("timeout waiting for ParticipantLeft on Pod 1")
        .expect("rx_a stream closed");

    match left_event {
        citadel_calls::calls::CallServerEvent::ParticipantLeft {
            session_id,
            user_id,
        } => {
            assert_eq!(session_id, session_b);
            assert_eq!(user_id, user_b);
        }
        other => panic!(
            "expected ParticipantLeft event, got: {:?}",
            other.event_type()
        ),
    }

    Ok(())
}

#[tokio::test]
async fn test_session_id_global_uniqueness_and_channel_isolation() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());

    let user_1 = uuid::Uuid::new_v4().to_string();
    let user_2 = uuid::Uuid::new_v4().to_string();
    let ch_1 = uuid::Uuid::new_v4().to_string();
    let ch_2 = uuid::Uuid::new_v4().to_string();

    let mut tx = db.transaction().await?;
    for (id, name) in [(&user_1, "User1"), (&user_2, "User2")] {
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(id.as_str())
        .bind(name)
        .exec(&mut tx)
        .await?;
    }
    for ch in [&ch_1, &ch_2] {
        toasty::sql::statement(
            "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $1, $2, false)",
        )
        .bind(ch.as_str())
        .bind(user_1.as_str())
        .exec(&mut tx)
        .await?;
    }
    tx.commit().await?;

    let shared_session_id = uuid::Uuid::new_v4();

    // チャンネル 1 に session_id を登録
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, 'U1', 'U1', false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(ch_1.clone())
    .bind(shared_session_id.to_string())
    .bind(user_1.clone())
    .exec(&mut db)
    .await?;

    // 別チャンネル (チャンネル 2) で同じ session_id を登録しようとすると UNIQUE 制約違反で失敗することを確認 ([P1])
    let dup_res = toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, 'U2', 'U2', false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(ch_2.clone())
    .bind(shared_session_id.to_string())
    .bind(user_2.clone())
    .exec(&mut db)
    .await;

    assert!(
        dup_res.is_err(),
        "Duplicate session_id across channels must fail UNIQUE constraint"
    );

    // シグナルのチャンネル照合テスト ([P1]):
    // チャンネル 1 のセッション宛ての Signal イベントが、別チャンネルのセッションには配送されないことを検証
    let (tx1, mut rx1) = tokio::sync::mpsc::channel(256);
    let session_chan2 = uuid::Uuid::new_v4();
    state
        .call_registry
        .register_local_session(session_chan2, ch_2.clone(), user_2.clone(), tx1)
        .await;

    // チャンネル 1 宛ての Signal イベントを発行（target_session_id は session_chan2 を指定）
    let fake_event = citadel_calls::calls::CallDistributedEvent::Signal {
        channel_id: ch_1.clone(),
        target_session_id: session_chan2,
        from_session_id: shared_session_id,
        signal: serde_json::json!({ "type": "offer", "sdp": "fake" }),
    };
    let payload = serde_json::to_string(&fake_event).unwrap();
    state
        .call_registry
        .dispatch_distributed_event(&payload)
        .await;

    // チャンネルが一致しないため、rx1 にはイベントが配送されないことを確認
    let received = tokio::time::timeout(Duration::from_millis(200), rx1.recv()).await;
    assert!(
        received.is_err(),
        "Signal from different channel must not be delivered"
    );

    Ok(())
}

#[tokio::test]
async fn test_call_notify_payload_size_limit_and_active_calls_isolation() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());

    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    let private_ch = uuid::Uuid::new_v4().to_string();

    // ユーザーとプライベートチャンネル作成 (Alice のみ所属)
    let mut tx = db.transaction().await?;
    for (u, name) in [(&alice, "Alice"), (&bob, "Bob")] {
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(u.as_str())
        .bind(name)
        .exec(&mut tx)
        .await?;
    }
    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $1, $2, true)",
    )
    .bind(private_ch.as_str())
    .bind(alice.as_str())
    .exec(&mut tx)
    .await?;
    toasty::sql::statement(
        "INSERT INTO channel_user (channel_id, user_id, joined_at) VALUES ($1, $2, statement_timestamp())",
    )
    .bind(private_ch.as_str())
    .bind(alice.as_str())
    .exec(&mut tx)
    .await?;
    tx.commit().await?;

    // 1. ペイロードサイズ制限テスト ([P2]): 7500 バイト超のイベント送信が拒否されること
    let large_sdp = "a".repeat(8000);
    let large_event = citadel_calls::calls::CallDistributedEvent::Signal {
        channel_id: private_ch.clone(),
        target_session_id: uuid::Uuid::new_v4(),
        from_session_id: uuid::Uuid::new_v4(),
        signal: serde_json::json!({ "type": "offer", "sdp": large_sdp }),
    };
    let notify_res = citadel_calls::calls::CallRegistry::notify_event(&db, &large_event).await;
    assert!(
        notify_res.is_err(),
        "Payload exceeding MAX_NOTIFY_PAYLOAD_BYTES must return error"
    );

    // 2. プライベートチャンネルでの通話登録
    let session_alice = uuid::Uuid::new_v4();
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, 'Alice', 'Alice', false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(private_ch.clone())
    .bind(session_alice.to_string())
    .bind(alice.clone())
    .exec(&mut db)
    .await?;

    // Alice (メンバー) の list_active_calls: private_ch が含まれる ([P2] JOIN 認可検証)
    let (status, body) = request(&app, &alice, "GET", "/api/calls/active", None).await?;
    assert_eq!(status, StatusCode::OK);
    let list = body.as_array().expect("array expected");
    assert!(
        list.iter().any(|item| item["channel_id"] == private_ch),
        "Alice should see private channel call because she is a member"
    );

    // Bob (非メンバー) の list_active_calls: private_ch が含まれないこと
    let (status_bob, body_bob) = request(&app, &bob, "GET", "/api/calls/active", None).await?;
    assert_eq!(status_bob, StatusCode::OK);
    let list_bob = body_bob.as_array().expect("array expected");
    assert!(
        !list_bob.iter().any(|item| item["channel_id"] == private_ch),
        "Bob should not see private channel call because he is not a member"
    );

    Ok(())
}

#[tokio::test]
async fn test_local_session_overwrite_and_unauthorized_unregister_prevention() -> anyhow::Result<()>
{
    let registry = citadel_calls::calls::CallRegistry::default();
    let (tx1, _rx1) = tokio::sync::mpsc::channel(16);
    let (tx2, _rx2) = tokio::sync::mpsc::channel(16);

    let session_id = uuid::Uuid::new_v4();
    let channel_id = "chan-1".to_string();
    let alice = "alice".to_string();
    let mallory = "mallory".to_string();

    // 1. Alice がセッションを登録
    let reg1 = registry
        .try_register_local_session(session_id, channel_id.clone(), alice.clone(), tx1)
        .await;
    assert!(reg1.is_ok(), "Initial registration should succeed");

    // 2. Mallory が同一 session_id で仮登録を試行 -> Conflict で拒否され上書きされないこと ([P1])
    let reg2 = registry
        .try_register_local_session(session_id, channel_id.clone(), mallory.clone(), tx2)
        .await;
    assert!(
        reg2.is_err(),
        "Second registration with same session_id should fail with conflict"
    );

    // 3. Mallory が unregister_local_session_if_user を呼んでも Alice のセッションは削除されないこと ([P1])
    registry
        .unregister_local_session_if_user(&session_id, &mallory)
        .await;

    // 依然として session_id は Alice のものとして残っている（再登録は拒否される）
    let (tx3, _rx3) = tokio::sync::mpsc::channel(16);
    let reg3 = registry
        .try_register_local_session(session_id, channel_id.clone(), mallory.clone(), tx3)
        .await;
    assert!(
        reg3.is_err(),
        "Alice's session should still be registered and not deleted by Mallory"
    );

    // 4. 正当な登録者 Alice が解除すれば削除されること
    registry
        .unregister_local_session_if_user(&session_id, &alice)
        .await;
    let (tx4, _rx4) = tokio::sync::mpsc::channel(16);
    let reg4 = registry
        .try_register_local_session(session_id, channel_id, alice, tx4)
        .await;
    assert!(
        reg4.is_ok(),
        "After legitimate user unregisters, registration should succeed again"
    );

    Ok(())
}

#[tokio::test]
async fn test_guest_call_access_restrictions() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());

    let owner = uuid::Uuid::new_v4().to_string();
    let guest = uuid::Uuid::new_v4().to_string();
    let public_ch = uuid::Uuid::new_v4().to_string();

    let mut tx = db.transaction().await?;
    toasty::sql::statement(
        "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, 'Owner')",
    )
    .bind(owner.as_str())
    .exec(&mut tx)
    .await?;

    toasty::sql::statement(
        "INSERT INTO users (id, user_name, display_name, guest_kind) VALUES ($1, $1, 'Guest', 'multi')",
    )
    .bind(guest.as_str())
    .exec(&mut tx)
    .await?;

    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $1, $2, false)",
    )
    .bind(public_ch.as_str())
    .bind(owner.as_str())
    .exec(&mut tx)
    .await?;

    toasty::sql::statement(
        "INSERT INTO channel_user (channel_id, user_id, joined_at) VALUES ($1, $2, statement_timestamp())",
    )
    .bind(public_ch.as_str())
    .bind(owner.as_str())
    .exec(&mut tx)
    .await?;
    tx.commit().await?;

    // 公開チャンネルに通話セッションを配置
    let session_owner = uuid::Uuid::new_v4();
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, 'Owner', 'Owner', false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(public_ch.clone())
    .bind(session_owner.to_string())
    .bind(owner.clone())
    .exec(&mut db)
    .await?;

    // 1. 通常メンバー (Owner) は公開チャンネル通話を取得可能 (200 OK)
    let (status, _) = request(
        &app,
        &owner,
        "GET",
        &format!("/api/channels/{public_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    // 2. guest は未所属の公開チャンネル通話にアクセス不可 (404 Not Found) ([P1])
    let (status, _) = request(
        &app,
        &guest,
        "GET",
        &format!("/api/channels/{public_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "Guest not belonging to public channel must be rejected with 404"
    );

    // 3. guest のアクティブ通話一覧 (GET /api/calls/active) に未所属公開チャンネルが含まれないこと ([P1])
    let (status, body) = request(&app, &guest, "GET", "/api/calls/active", None).await?;
    assert_eq!(status, StatusCode::OK);
    let list = body.as_array().expect("array expected");
    assert!(
        !list.iter().any(|item| item["channel_id"] == public_ch),
        "Guest must not see calls in public channels they haven't joined"
    );

    // 4. guest が公開チャンネルに参加した後はアクセス可能になること
    toasty::sql::statement(
        "INSERT INTO channel_user (channel_id, user_id, joined_at) VALUES ($1, $2, statement_timestamp())",
    )
    .bind(public_ch.as_str())
    .bind(guest.as_str())
    .exec(&mut db)
    .await?;

    let (status, body) = request(
        &app,
        &guest,
        "GET",
        &format!("/api/channels/{public_ch}/call"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["is_active"], true);

    let (status, body) = request(&app, &guest, "GET", "/api/calls/active", None).await?;
    assert_eq!(status, StatusCode::OK);
    let list = body.as_array().expect("array expected");
    assert!(
        list.iter().any(|item| item["channel_id"] == public_ch),
        "Guest should see call after joining the channel"
    );

    Ok(())
}

#[tokio::test]
async fn test_call_stream_lifecycle_and_room_closure() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());

    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    let channel_id = uuid::Uuid::new_v4().to_string();

    let mut tx = db.transaction().await?;
    for (id, name) in [(&alice, "Alice"), (&bob, "Bob")] {
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(id.as_str())
        .bind(name)
        .exec(&mut tx)
        .await?;
    }
    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private) VALUES ($1, $1, $2, false)",
    )
    .bind(channel_id.as_str())
    .bind(alice.as_str())
    .exec(&mut tx)
    .await?;
    toasty::sql::statement(
        "INSERT INTO channel_user (channel_id, user_id, joined_at) VALUES ($1, $2, statement_timestamp())",
    )
    .bind(channel_id.as_str())
    .bind(alice.as_str())
    .exec(&mut tx)
    .await?;
    toasty::sql::statement(
        "INSERT INTO channel_user (channel_id, user_id, joined_at) VALUES ($1, $2, statement_timestamp())",
    )
    .bind(channel_id.as_str())
    .bind(bob.as_str())
    .exec(&mut tx)
    .await?;
    tx.commit().await?;

    let session_alice = uuid::Uuid::new_v4();

    // 1. LISTEN 停止中の 503 検証 ([P1], [P2])
    state.call_registry.set_listening(false);
    let stream_path = format!("/api/channels/{channel_id}/call/stream?session_id={session_alice}");
    let req_503 = Request::builder()
        .method("GET")
        .uri(&stream_path)
        .header("X-Dev-User", &alice)
        .body(Body::empty())?;
    let res_503 = app.clone().oneshot(req_503).await?;
    assert_eq!(res_503.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(res_503.headers()["cache-control"], "private, no-store");

    // 2. リスナー復帰と参加登録の結合検証
    state.call_registry.set_listening(true);
    state.call_registry.set_db(db.clone()).await;

    let req_200 = Request::builder()
        .method("GET")
        .uri(&stream_path)
        .header("X-Dev-User", &alice)
        .body(Body::empty())?;
    let _res_200 = app.clone().oneshot(req_200).await?;
    assert_eq!(_res_200.status(), StatusCode::OK);
    assert_eq!(_res_200.headers()["cache-control"], "private, no-store");

    // 3. Bob を別セッションとして登録
    let session_bob = uuid::Uuid::new_v4();
    let (tx_bob, mut rx_bob) = tokio::sync::mpsc::channel(256);
    state
        .call_registry
        .register_local_session(session_bob, channel_id.clone(), bob.clone(), tx_bob)
        .await;

    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, 'Bob', 'Bob', false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(channel_id.clone())
    .bind(session_bob.to_string())
    .bind(bob.clone())
    .exec(&mut db)
    .await?;

    // 4. Alice の退出 (POST /call/leave) による presence 削除 & ParticipantLeft 通知発行の検証 ([P3])
    let (status, _) = request(
        &app,
        &alice,
        "POST",
        &format!("/api/channels/{channel_id}/call/leave"),
        Some(serde_json::json!({ "session_id": session_alice })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    // Alice の presence が削除されていること
    let alice_rows = toasty::sql::query(
        "SELECT session_id::text FROM call_presence WHERE channel_id = $1 AND session_id = $2::uuid",
    )
    .bind(channel_id.clone())
    .bind(session_alice.to_string())
    .exec(&mut db)
    .await?;
    assert!(alice_rows.is_empty());

    // Bob のセッションに Alice の ParticipantLeft が届くこと
    let received = tokio::time::timeout(Duration::from_millis(500), async {
        while let Some(evt) = rx_bob.recv().await {
            if let citadel_calls::calls::CallServerEvent::ParticipantLeft { session_id, .. } = evt
                && session_id == session_alice
            {
                return true;
            }
        }
        false
    })
    .await;
    assert_eq!(received, Ok(true));

    // 5. close_room による全 presence 削除
    state.call_registry.close_room(&db, &channel_id).await?;

    let remaining =
        toasty::sql::query("SELECT session_id::text FROM call_presence WHERE channel_id = $1")
            .bind(channel_id.clone())
            .exec(&mut db)
            .await?;
    assert!(remaining.is_empty());

    // 6. キックによる presence 削除の検証
    let charlie = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, 'Charlie')",
    )
    .bind(charlie.as_str())
    .exec(&mut db)
    .await?;
    toasty::sql::statement(
        "INSERT INTO channel_user (channel_id, user_id, joined_at) VALUES ($1, $2, statement_timestamp())",
    )
    .bind(channel_id.as_str())
    .bind(charlie.as_str())
    .exec(&mut db)
    .await?;

    let session_charlie = uuid::Uuid::new_v4();
    let (tx_charlie, _rx_charlie) = tokio::sync::mpsc::channel(256);
    state
        .call_registry
        .register_local_session(
            session_charlie,
            channel_id.clone(),
            charlie.clone(),
            tx_charlie,
        )
        .await;
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, 'Charlie', 'Charlie', false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(channel_id.clone())
    .bind(session_charlie.to_string())
    .bind(charlie.clone())
    .exec(&mut db)
    .await?;

    let (status, _) = request(
        &app,
        &alice,
        "DELETE",
        &format!("/api/channels/{channel_id}/users/{charlie}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    let charlie_rows = toasty::sql::query(
        "SELECT session_id::text FROM call_presence WHERE channel_id = $1 AND user_id = $2",
    )
    .bind(channel_id.clone())
    .bind(charlie.clone())
    .exec(&mut db)
    .await?;
    assert!(charlie_rows.is_empty());

    Ok(())
}

// ---- 通話の招待 (docs/calls.md) ----

struct InviteWorld {
    app: Router,
    state: AppState,
    db: toasty::Db,
    alice: String,
    bob: String,
    carol: String,
    public_ch: String,
    private_ch: String,
    dm_ch: String,
}

async fn invite_world() -> anyhow::Result<InviteWorld> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // 競合テストは、ロックを持つ接続・待たされる要求・待ちを確かめる接続を同時に使う。
    let mut db = init_db_with_pool(&config.database_url, configured_max_pool_size().max(6)).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());
    let new_id = || uuid::Uuid::new_v4().to_string();
    let (alice, bob, carol) = (new_id(), new_id(), new_id());
    let (public_ch, private_ch, dm_ch) = (new_id(), new_id(), new_id());

    let mut tx = db.transaction().await?;
    for (id, name) in [(&alice, "Alice"), (&bob, "Bob"), (&carol, "Carol")] {
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(id.as_str())
        .bind(name)
        .exec(&mut tx)
        .await?;
    }
    for (ch, private, dm, members) in [
        (&public_ch, false, false, vec![&alice, &bob, &carol]),
        (&private_ch, true, false, vec![&alice, &bob]),
        (&dm_ch, true, true, vec![&alice, &bob]),
    ] {
        toasty::sql::statement(
            "INSERT INTO channels (id, channel_name, created_user_id, is_private, is_dm) VALUES ($1, $1, $2, $3, $4)",
        )
        .bind(ch.as_str())
        .bind(alice.as_str())
        .bind(private)
        .bind(dm)
        .exec(&mut tx)
        .await?;
        for member in members {
            toasty::sql::statement(
                "INSERT INTO channel_user (user_id, channel_id, joined_at) VALUES ($1, $2, CURRENT_TIMESTAMP)",
            )
            .bind(member.as_str())
            .bind(ch.as_str())
            .exec(&mut tx)
            .await?;
        }
    }
    tx.commit().await?;
    Ok(InviteWorld {
        app,
        state,
        db,
        alice,
        bob,
        carol,
        public_ch,
        private_ch,
        dm_ch,
    })
}

async fn put_presence(db: &mut toasty::Db, channel: &str, user: &str) -> anyhow::Result<()> {
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, gen_random_uuid(), $2, $2, $2, false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '10 minutes')",
    )
    .bind(channel)
    .bind(user)
    .exec(db)
    .await?;
    Ok(())
}

async fn invite_joined(db: &mut toasty::Db, id: &str) -> anyhow::Result<bool> {
    let rows = toasty::sql::query(
        "SELECT (joined_at IS NOT NULL)::text FROM call_invites WHERE id = $1::uuid",
    )
    .bind(id)
    .exec(db)
    .await?;
    Ok(matches!(
        rows.into_iter().next(),
        Some(toasty::stmt::Value::Record(r))
            if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true")
    ))
}

async fn invite_status(db: &mut toasty::Db, id: &str) -> anyhow::Result<String> {
    let rows = toasty::sql::query("SELECT status FROM call_invites WHERE id = $1::uuid")
        .bind(id)
        .exec(db)
        .await?;
    for row in rows {
        if let toasty::stmt::Value::Record(rec) = row
            && let Some(toasty::stmt::Value::String(status)) = rec.fields.into_iter().next()
        {
            return Ok(status);
        }
    }
    anyhow::bail!("invite {id} not found")
}

/// 定期処理（`sweep`）を走らせ、招待が `status` になるまで待つ。テストのプロセスには、各 `AppState` の
/// 定期処理も動いていて、同じ行を同時に処理中だと `SKIP LOCKED` で飛ばされることがあるため、何度か試す。
async fn sweep_until(db: &mut toasty::Db, id: &str, status: &str) -> anyhow::Result<()> {
    for _ in 0..30 {
        backend::routes::call_invites::sweep(db).await?;
        if invite_status(db, id).await? == status {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    anyhow::bail!("invite {id} did not become {status}")
}

/// ロックを持つトランザクションの接続の PID を返す（待っている問い合わせを、この PID に結び付けるため）。
async fn backend_pid(tx: &mut toasty::Transaction<'_>) -> anyhow::Result<String> {
    let rows = toasty::sql::query("SELECT pg_backend_pid()::text")
        .exec(tx)
        .await?;
    for row in rows {
        if let toasty::stmt::Value::Record(rec) = row
            && let Some(toasty::stmt::Value::String(pid)) = rec.fields.into_iter().next()
        {
            return Ok(pid);
        }
    }
    anyhow::bail!("pg_backend_pid returned no row")
}

/// `call_invites` の行ロックを待っている問い合わせが、`holder_pid` の接続に止められている状態になるまで
/// 待つ（`pg_blocking_pids`）。別のテストの待機とは、PID で区別する。
async fn wait_until_blocked_by(db: &mut toasty::Db, holder_pid: &str) -> anyhow::Result<()> {
    for _ in 0..50 {
        let rows = toasty::sql::query(
            "SELECT count(*)::text FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid()
               AND $1::int = ANY(pg_blocking_pids(pid)) AND query ILIKE '%call_invites%'",
        )
        .bind(holder_pid.to_string())
        .exec(&mut *db)
        .await?;
        let blocked = rows.into_iter().next().is_some_and(|row| {
            matches!(row, toasty::stmt::Value::Record(r)
                if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s != "0"))
        });
        if blocked {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    anyhow::bail!("no query is blocked by pid {holder_pid} on a call_invites row lock")
}

async fn invite(
    w: &InviteWorld,
    actor: &str,
    channel: &str,
    users: &[&str],
) -> anyhow::Result<(StatusCode, Value)> {
    request(
        &w.app,
        actor,
        "POST",
        &format!("/api/channels/{channel}/call/invites"),
        Some(serde_json::json!({ "user_ids": users })),
    )
    .await
}

#[tokio::test]
async fn test_call_invite_encrypted_channel_permissions() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol, channel) = (
        w.alice.clone(),
        w.bob.clone(),
        w.carol.clone(),
        w.private_ch.clone(),
    );
    toasty::sql::statement("UPDATE channels SET encrypted=true WHERE id=$1")
        .bind(channel.as_str())
        .exec(&mut w.db)
        .await?;
    put_presence(&mut w.db, &channel, &alice).await?;
    let (status, body) = invite(&w, &alice, &channel, &[&bob]).await?;
    assert_eq!(status, StatusCode::OK);
    let path = format!(
        "/api/call-invites/{}",
        body["invites"][0]["id"].as_str().unwrap()
    );
    let (status, body) = request(&w.app, &bob, "GET", &path, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["pending"], true);
    let (_, body) = request(&w.app, &carol, "GET", &path, None).await?;
    assert_eq!(body["pending"], false);
    toasty::sql::statement("DELETE FROM channel_user WHERE channel_id=$1 AND user_id=$2")
        .bind(channel.as_str())
        .bind(bob.as_str())
        .exec(&mut w.db)
        .await?;
    let (_, body) = request(&w.app, &bob, "GET", &path, None).await?;
    assert_eq!(body["pending"], false);
    Ok(())
}

#[tokio::test]
async fn test_call_invite_lifecycle_and_permissions() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol) = (w.alice.clone(), w.bob.clone(), w.carol.clone());
    let (public_ch, private_ch, dm_ch) =
        (w.public_ch.clone(), w.private_ch.clone(), w.dm_ch.clone());

    // 通話に入っていない人は呼べない
    let (status, _) = invite(&w, &alice, &public_ch, &[&bob]).await?;
    assert_eq!(status, StatusCode::FORBIDDEN);

    put_presence(&mut w.db, &public_ch, &alice).await?;
    put_presence(&mut w.db, &private_ch, &alice).await?;
    put_presence(&mut w.db, &dm_ch, &alice).await?;

    // 呼ぶ: 二重には呼べない（2 回目は作られない）
    let (status, body) = invite(&w, &alice, &public_ch, &[&bob]).await?;
    assert_eq!(status, StatusCode::OK);
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(body["invites"][0]["invitee_id"], bob.as_str());
    let pending_path = format!("/api/call-invites/{id}");
    let (status, state) = request(&w.app, &bob, "GET", &pending_path, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state["pending"], true);
    let (_, state) = request(&w.app, &carol, "GET", &pending_path, None).await?;
    assert_eq!(state["pending"], false);
    let (status, body) = invite(&w, &alice, &public_ch, &[&bob]).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["invites"].as_array().unwrap().len(), 0);

    // 自分だけ・空・DM は 400
    for (ch, users) in [
        (&public_ch, vec![alice.as_str()]),
        (&public_ch, vec![]),
        (&dm_ch, vec![bob.as_str()]),
    ] {
        let (status, _) = invite(&w, &alice, ch, &users).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    // 見られないチャンネルの相手と、存在しない人は 404
    let (status, _) = invite(&w, &alice, &private_ch, &[&carol]).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = invite(&w, &alice, &public_ch, &["nobody"]).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // 他人の招待には応答できず、呼んだ人も応答できない。取り消しは呼んだ人だけ
    for (actor, action) in [
        (&carol, "accept"),
        (&alice, "accept"),
        (&alice, "decline"),
        (&bob, "cancel"),
        (&carol, "cancel"),
    ] {
        let (status, _) = request(
            &w.app,
            actor,
            "POST",
            &format!("/api/call-invites/{id}/{action}"),
            None,
        )
        .await?;
        assert_eq!(status, StatusCode::NOT_FOUND, "{action}");
    }
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        "/api/call-invites/not-a-uuid/accept",
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 拒否したら declined。もう一度は 409
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/call-invites/{id}/decline"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(invite_status(&mut w.db, &id).await?, "declined");
    let (_, state) = request(&w.app, &bob, "GET", &pending_path, None).await?;
    assert_eq!(state["pending"], false);
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/call-invites/{id}/decline"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);

    // 呼び直して、呼んだ人が取り消す
    let (_, body) = invite(&w, &alice, &public_ch, &[&bob]).await?;
    let id2 = body["invites"][0]["id"].as_str().unwrap().to_string();
    let (status, _) = request(
        &w.app,
        &alice,
        "POST",
        &format!("/api/call-invites/{id2}/cancel"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(invite_status(&mut w.db, &id2).await?, "cancelled");

    // 呼び直して応答する。チャンネルの ID が返る。期限の過ぎた招待には応答できない
    let (_, body) = invite(&w, &alice, &public_ch, &[&bob]).await?;
    let id3 = body["invites"][0]["id"].as_str().unwrap().to_string();
    let (status, body) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/call-invites/{id3}/accept"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["channel_id"], public_ch.as_str());
    assert_eq!(invite_status(&mut w.db, &id3).await?, "accepted");

    // 応答してまだ入室していない間は、同じ人を呼び直せない（席の保持）。保持の時間が過ぎたら呼び直せる
    let (_, body) = invite(&w, &alice, &public_ch, &[&bob]).await?;
    assert_eq!(body["invites"].as_array().unwrap().len(), 0);
    toasty::sql::statement("UPDATE call_invites SET responded_at = statement_timestamp() - interval '2 minutes' WHERE id = $1::uuid")
        .bind(id3.as_str())
        .exec(&mut w.db)
        .await?;
    let (_, body) = invite(&w, &alice, &public_ch, &[&bob]).await?;
    let id4 = body["invites"][0]["id"].as_str().unwrap().to_string();
    toasty::sql::statement("UPDATE call_invites SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1::uuid")
        .bind(id4.as_str())
        .exec(&mut w.db)
        .await?;
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/call-invites/{id4}/accept"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);
    Ok(())
}

#[tokio::test]
async fn test_missed_call_recording_skips_a_channel_deleted_after_expiry() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let channel = &w.public_ch;
    put_presence(&mut w.db, channel, &w.alice).await?;
    let (status, body) = invite(&w, &w.alice, channel, &[&w.bob]).await?;
    assert!(status.is_success());
    let invite_id = body["invites"][0]["id"].as_str().unwrap();

    // Hold the expiry transaction at the point where it hands the batch to Notify.
    let mut expiry = w.db.transaction().await?;
    let updated = toasty::sql::statement(
        "UPDATE call_invites SET status='missed', responded_at=statement_timestamp(),
             expires_at=statement_timestamp() - interval '1 second' WHERE id=$1::uuid",
    )
    .bind(invite_id)
    .exec(&mut expiry)
    .await?;
    assert_eq!(updated, 1);
    let (status, _) = request(
        &w.app,
        &w.alice,
        "DELETE",
        &format!("/api/channels/{channel}"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    let notification_id = uuid::Uuid::new_v4().to_string();
    let notified = citadel_notify::record_missed_calls(
        &mut expiry,
        &[citadel_notify::MissedCall {
            id: &notification_id,
            user_id: &w.bob,
            actor_id: &w.alice,
            channel_id: channel,
        }],
    )
    .await?;
    expiry.commit().await?;

    assert_eq!(invite_status(&mut w.db, invite_id).await?, "missed");
    assert!(
        notified.is_empty(),
        "deleted channel created notification {notified:?}"
    );
    let rows = toasty::sql::query("SELECT id FROM notification_events WHERE id=$1")
        .bind(notification_id.as_str())
        .exec(&mut w.db)
        .await?;
    assert!(rows.is_empty());
    Ok(())
}

#[tokio::test]
async fn test_expired_call_invite_becomes_missed_call_notification() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();

    // 期限の前は、定期処理が触らない
    backend::routes::call_invites::sweep(&mut w.db).await?;
    assert_eq!(invite_status(&mut w.db, &id).await?, "pending");

    toasty::sql::statement("UPDATE call_invites SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1::uuid")
        .bind(id.as_str())
        .exec(&mut w.db)
        .await?;
    // 何回走らせても、不在着信は 1 件だけ
    sweep_until(&mut w.db, &id, "missed").await?;
    backend::routes::call_invites::sweep(&mut w.db).await?;

    let rows = toasty::sql::query(
        "SELECT json_build_object('id', id, 'actor_id', actor_id, 'is_read', is_read,
            'message_id', message_id, 'message_deleted', message_deleted, 'source', source)::text
         FROM notification_events WHERE user_id = $1 AND notification_type = 'missed_call'",
    )
    .bind(bob.as_str())
    .exec(&mut w.db)
    .await?;
    assert_eq!(rows.len(), 1);
    let toasty::stmt::Value::Record(rec) = rows.into_iter().next().unwrap() else {
        panic!("record")
    };
    let Some(toasty::stmt::Value::String(json)) = rec.fields.into_iter().next() else {
        panic!("json")
    };
    let n: Value = serde_json::from_str(&json)?;
    assert_eq!(n["actor_id"], alice.as_str());
    assert_eq!(n["is_read"], false);
    assert_eq!(n["source"], "channel");
    assert!(n["message_id"].is_null());
    // Electric の shape の where (`message_deleted = false`) に残る
    assert_eq!(n["message_deleted"], false);
    let notification_id = n["id"].as_str().unwrap().to_string();

    // コンテキスト取得と既読化も、メッセージなしで通る
    let (status, ctx) = request(
        &w.app,
        &bob,
        "GET",
        &format!("/api/notifications/{notification_id}/context"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert!(ctx["message"].is_null());
    let (status, _) = request(
        &w.app,
        &bob,
        "PATCH",
        &format!("/api/notifications/{notification_id}/read"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn test_call_invite_cancelled_when_room_empties() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    let session = uuid::Uuid::new_v4();
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, 'Alice', 'Alice', false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '30 seconds')",
    )
    .bind(w.public_ch.as_str())
    .bind(session.to_string())
    .bind(alice.as_str())
    .exec(&mut w.db)
    .await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();

    let (status, _) = request(
        &w.app,
        &alice,
        "POST",
        &format!("/api/channels/{}/call/leave", w.public_ch),
        Some(serde_json::json!({ "session_id": session })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(invite_status(&mut w.db, &id).await?, "cancelled");
    Ok(())
}

/// 退出せずに落ちて presence の期限が切れたときは、定期処理（チャンネルを指定しない取り消し）が招待を取り消す。
#[tokio::test]
async fn test_sweep_cancels_invites_of_room_whose_presence_expired() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();

    // 部屋に人がいるあいだは取り消さない
    backend::routes::call_invites::sweep(&mut w.db).await?;
    assert_eq!(invite_status(&mut w.db, &id).await?, "pending");

    toasty::sql::statement(
        "UPDATE call_presence SET expires_at = statement_timestamp() - interval '1 second' WHERE channel_id = $1",
    )
    .bind(w.public_ch.as_str())
    .exec(&mut w.db)
    .await?;
    backend::routes::call_invites::sweep(&mut w.db).await?;
    assert_eq!(invite_status(&mut w.db, &id).await?, "cancelled");
    Ok(())
}

/// 期限を過ぎて不在着信の処理を待っている招待は、部屋が空でも取り消さない（`missed` にして通知を残す）。
#[tokio::test]
async fn test_expired_invite_of_empty_room_is_left_for_the_missed_call() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();

    // 並列のテストやバックグラウンドの定期処理の `sweep`（`FOR UPDATE ... SKIP LOCKED`）が、この招待を
    // 先に `missed` にしないように、別の接続で `FOR KEY SHARE` のロックを持っておく。
    // 取り消しの UPDATE（キーの列を変えない）はこのロックと競合しないので、待たずに走る。
    let mut guard_db = w.state.db.clone();
    let mut guard_tx = guard_db.transaction().await?;
    toasty::sql::query("SELECT id::text FROM call_invites WHERE id = $1::uuid FOR KEY SHARE")
        .bind(id.as_str())
        .exec(&mut guard_tx)
        .await?;

    toasty::sql::statement("UPDATE call_invites SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1::uuid")
        .bind(id.as_str())
        .exec(&mut w.db)
        .await?;
    toasty::sql::statement(
        "UPDATE call_presence SET expires_at = statement_timestamp() - interval '1 second' WHERE channel_id = $1",
    )
    .bind(w.public_ch.as_str())
    .exec(&mut w.db)
    .await?;
    // 不在着信の処理より先に取り消しが走っても（1 回の上限を超えて残った行など）、取り消さない。
    backend::routes::call_invites::cancel_orphaned(&mut w.db, &w.public_ch.clone()).await;
    assert_eq!(invite_status(&mut w.db, &id).await?, "pending");

    // ロックを外すと、`sweep` の不在着信の処理が `missed` にする。
    guard_tx.commit().await?;
    sweep_until(&mut w.db, &id, "missed").await?;
    Ok(())
}

#[tokio::test]
async fn test_dm_call_rings_the_other_member_and_join_accepts() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    w.state.call_registry.set_listening(true);

    let open = |actor: &str, session: uuid::Uuid| {
        let req = Request::builder()
            .method("GET")
            .uri(format!(
                "/api/channels/{}/call/stream?session_id={session}",
                w.dm_ch
            ))
            .header("X-Dev-User", actor.to_string())
            .body(Body::empty());
        let app = w.app.clone();
        async move { anyhow::Ok(app.oneshot(req?).await?) }
    };

    // 空の部屋に最初に入ると、相手を呼ぶ（SSE の応答は、開いたままにしておく）
    let alice_stream = open(&alice, uuid::Uuid::new_v4()).await?;
    assert_eq!(alice_stream.status(), StatusCode::OK);
    let rows = toasty::sql::query(
        "SELECT id::text, status FROM call_invites WHERE channel_id = $1 AND invitee_id = $2 AND inviter_id = $3",
    )
    .bind(w.dm_ch.as_str())
    .bind(bob.as_str())
    .bind(alice.as_str())
    .exec(&mut w.db)
    .await?;
    assert_eq!(rows.len(), 1);
    let toasty::stmt::Value::Record(rec) = rows.into_iter().next().unwrap() else {
        panic!("record")
    };
    let mut fields = rec.fields.into_iter();
    let Some(toasty::stmt::Value::String(id)) = fields.next() else {
        panic!("id")
    };
    assert_eq!(invite_status(&mut w.db, &id).await?, "pending");

    // 相手が入ったら応答済み。2 人目の入室では、新しく呼ばない
    let bob_stream = open(&bob, uuid::Uuid::new_v4()).await?;
    assert_eq!(bob_stream.status(), StatusCode::OK);
    assert_eq!(invite_status(&mut w.db, &id).await?, "accepted");
    let count = toasty::sql::query("SELECT 1 FROM call_invites WHERE channel_id = $1")
        .bind(w.dm_ch.as_str())
        .exec(&mut w.db)
        .await?
        .len();
    assert_eq!(count, 1);
    drop((alice_stream, bob_stream));
    Ok(())
}

#[tokio::test]
async fn test_explicit_dm_accept_returns_channel_and_join_is_recorded() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let channel = w.dm_ch.clone();
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    put_presence(&mut w.db, &channel, &alice).await?;
    let created =
        backend::routes::call_invites::create_dm_invites(&mut w.db, None, &channel, &alice).await?;
    assert_eq!(created.len(), 1);
    let id = &created[0].id;
    let path = format!("/api/call-invites/{id}/accept");

    let (status, result) = request(&w.app, &bob, "POST", &path, None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        result,
        serde_json::json!({"ok": true, "channel_id": channel})
    );
    assert_eq!(invite_status(&mut w.db, id).await?, "accepted");
    assert!(!invite_joined(&mut w.db, id).await?);
    assert_eq!(
        request(&w.app, &bob, "POST", &path, None).await?.0,
        StatusCode::CONFLICT
    );

    w.state.call_registry.set_listening(true);
    let join = Request::builder()
        .uri(format!(
            "/api/channels/{channel}/call/stream?session_id={}",
            uuid::Uuid::new_v4()
        ))
        .header("X-Dev-User", bob)
        .body(Body::empty())?;
    let stream = w.app.clone().oneshot(join).await?;
    assert_eq!(stream.status(), StatusCode::OK);
    assert!(invite_joined(&mut w.db, id).await?);
    Ok(())
}

#[tokio::test]
async fn test_call_invites_never_exceed_the_room_capacity() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol) = (w.alice.clone(), w.bob.clone(), w.carol.clone());
    // 在室 5 人（定員 6）。空きは 1 つだけ
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    for i in 0..4 {
        let filler = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(filler.as_str())
        .bind(format!("Filler{i}"))
        .exec(&mut w.db)
        .await?;
        put_presence(&mut w.db, &w.public_ch.clone(), &filler).await?;
    }
    let (status, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob, &carol]).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["invites"].as_array().unwrap().len(), 1);
    // 満室なら、新しくは呼ばない
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&carol, &bob]).await?;
    assert_eq!(body["invites"].as_array().unwrap().len(), 0);
    Ok(())
}

#[tokio::test]
async fn test_call_invite_rejects_bots_and_deactivated_users() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol) = (w.alice.clone(), w.bob.clone(), w.carol.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    toasty::sql::statement("UPDATE users SET is_bot = true WHERE id = $1")
        .bind(bob.as_str())
        .exec(&mut w.db)
        .await?;
    toasty::sql::statement("UPDATE users SET is_deactivated = true WHERE id = $1")
        .bind(carol.as_str())
        .exec(&mut w.db)
        .await?;
    for target in [&bob, &carol] {
        let (status, _) = invite(&w, &alice, &w.public_ch.clone(), &[target]).await?;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    Ok(())
}

#[tokio::test]
async fn test_dm_rings_even_when_a_stale_session_of_the_caller_remains() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    w.state.call_registry.set_listening(true);
    // 切断に気づく前の、自分の古いセッション
    put_presence(&mut w.db, &w.dm_ch.clone(), &alice).await?;
    let response = w
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(format!(
                    "/api/channels/{}/call/stream?session_id={}",
                    w.dm_ch,
                    uuid::Uuid::new_v4()
                ))
                .header("X-Dev-User", alice.as_str())
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let rows = toasty::sql::query(
        "SELECT 1 FROM call_invites WHERE channel_id = $1 AND invitee_id = $2 AND status = 'pending'",
    )
    .bind(w.dm_ch.as_str())
    .bind(bob.as_str())
    .exec(&mut w.db)
    .await?;
    assert_eq!(rows.len(), 1);
    drop(response);
    Ok(())
}

#[tokio::test]
async fn test_sweep_accepts_an_invite_for_someone_already_in_the_room() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();
    // 呼び出しと入室が同時に起きて、入室済みの人に pending が残った状態
    put_presence(&mut w.db, &w.public_ch.clone(), &bob).await?;
    sweep_until(&mut w.db, &id, "accepted").await?;
    Ok(())
}

#[tokio::test]
async fn test_group_dm_auto_invite_stops_at_the_room_capacity() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let alice = w.alice.clone();
    let group = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(
        "INSERT INTO channels (id, channel_name, created_user_id, is_private, is_dm) VALUES ($1, $1, $2, true, true)",
    )
    .bind(group.as_str())
    .bind(alice.as_str())
    .exec(&mut w.db)
    .await?;
    let mut members = vec![alice.clone()];
    for i in 0..8 {
        let id = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(id.as_str())
        .bind(format!("Member{i}"))
        .exec(&mut w.db)
        .await?;
        members.push(id);
    }
    for member in &members {
        toasty::sql::statement(
            "INSERT INTO channel_user (user_id, channel_id, joined_at) VALUES ($1, $2, CURRENT_TIMESTAMP)",
        )
        .bind(member.as_str())
        .bind(group.as_str())
        .exec(&mut w.db)
        .await?;
    }
    put_presence(&mut w.db, &group, &alice).await?;
    // alice が入室済み。残りの空きは 5 つ（定員 6）。9 人のグループ DM でも、呼ぶのは 5 人まで
    let created =
        backend::routes::call_invites::create_dm_invites(&mut w.db, None, &group, &alice).await?;
    assert_eq!(created.len(), 5);
    Ok(())
}

#[tokio::test]
async fn test_concurrent_invites_share_the_remaining_slots() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol) = (w.alice.clone(), w.bob.clone(), w.carol.clone());
    // 在室 5 人。空きは 1 つだけ
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    for i in 0..4 {
        let filler = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(filler.as_str())
        .bind(format!("Filler{i}"))
        .exec(&mut w.db)
        .await?;
        put_presence(&mut w.db, &w.public_ch.clone(), &filler).await?;
    }
    let channel = w.public_ch.clone();
    let (bob_ids, carol_ids) = ([bob.as_str()], [carol.as_str()]);
    let (first, second) = tokio::join!(
        invite(&w, &alice, &channel, &bob_ids),
        invite(&w, &alice, &channel, &carol_ids),
    );
    let total: usize = [first?, second?]
        .iter()
        .map(|(status, body)| {
            assert_eq!(*status, StatusCode::OK);
            body["invites"].as_array().unwrap().len()
        })
        .sum();
    assert_eq!(total, 1);
    Ok(())
}

#[tokio::test]
async fn test_expired_invite_for_someone_already_in_the_room_is_not_missed() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();
    // 期限が来たのと同時に入室した（参加の処理が、まだ招待を更新していない）
    put_presence(&mut w.db, &w.public_ch.clone(), &bob).await?;
    toasty::sql::statement("UPDATE call_invites SET expires_at = statement_timestamp() - interval '1 second' WHERE id = $1::uuid")
        .bind(id.as_str())
        .exec(&mut w.db)
        .await?;
    sweep_until(&mut w.db, &id, "accepted").await?;
    let missed = toasty::sql::query(
        "SELECT 1 FROM notification_events WHERE user_id = $1 AND notification_type = 'missed_call'",
    )
    .bind(bob.as_str())
    .exec(&mut w.db)
    .await?;
    assert!(missed.is_empty());
    Ok(())
}

#[tokio::test]
async fn test_pending_invite_keeps_a_seat_for_the_invitee() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol) = (w.alice.clone(), w.bob.clone(), w.carol.clone());
    w.state.call_registry.set_listening(true);
    // 在室 5 人（定員 6）。bob を呼ぶと、最後の席は bob のもの
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    for i in 0..4 {
        let filler = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(filler.as_str())
        .bind(format!("Filler{i}"))
        .exec(&mut w.db)
        .await?;
        put_presence(&mut w.db, &w.public_ch.clone(), &filler).await?;
    }
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    assert_eq!(body["invites"].as_array().unwrap().len(), 1);

    let open = |actor: &str| {
        let req = Request::builder()
            .method("GET")
            .uri(format!(
                "/api/channels/{}/call/stream?session_id={}",
                w.public_ch,
                uuid::Uuid::new_v4()
            ))
            .header("X-Dev-User", actor.to_string())
            .body(Body::empty());
        let app = w.app.clone();
        async move { anyhow::Ok(app.oneshot(req?).await?) }
    };
    // 呼ばれていない carol は、その席には入れない。呼ばれた bob は入れる
    let carol_response = open(&carol).await?;
    assert_eq!(carol_response.status(), StatusCode::CONFLICT);
    let bob_response = open(&bob).await?;
    assert_eq!(bob_response.status(), StatusCode::OK);
    drop((carol_response, bob_response));
    Ok(())
}

#[tokio::test]
async fn test_accepted_invite_keeps_its_seat_until_the_invitee_joins() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol) = (w.alice.clone(), w.bob.clone(), w.carol.clone());
    w.state.call_registry.set_listening(true);
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    for i in 0..4 {
        let filler = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(filler.as_str())
        .bind(format!("Filler{i}"))
        .exec(&mut w.db)
        .await?;
        put_presence(&mut w.db, &w.public_ch.clone(), &filler).await?;
    }
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();
    // Web の順序: 先に応答の API、そのあと入室（マイクの許可を待つ間は、まだ入室していない）
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/call-invites/{id}/accept"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    let open = |actor: &str| {
        let req = Request::builder()
            .method("GET")
            .uri(format!(
                "/api/channels/{}/call/stream?session_id={}",
                w.public_ch,
                uuid::Uuid::new_v4()
            ))
            .header("X-Dev-User", actor.to_string())
            .body(Body::empty());
        let app = w.app.clone();
        async move { anyhow::Ok(app.oneshot(req?).await?) }
    };
    // 応答済みで未入室の bob の席は、別の人に取られない
    let carol_response = open(&carol).await?;
    assert_eq!(carol_response.status(), StatusCode::CONFLICT);
    let bob_response = open(&bob).await?;
    assert_eq!(bob_response.status(), StatusCode::OK);
    drop((carol_response, bob_response));
    Ok(())
}

#[tokio::test]
async fn test_seat_is_not_reserved_again_after_the_invitee_joined_and_left() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol) = (w.alice.clone(), w.bob.clone(), w.carol.clone());
    w.state.call_registry.set_listening(true);
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    for i in 0..4 {
        let filler = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(filler.as_str())
        .bind(format!("Filler{i}"))
        .exec(&mut w.db)
        .await?;
        put_presence(&mut w.db, &w.public_ch.clone(), &filler).await?;
    }
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/call-invites/{id}/accept"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    let bob_session = uuid::Uuid::new_v4();
    let stream = |actor: &str, session: uuid::Uuid| {
        let req = Request::builder()
            .method("GET")
            .uri(format!(
                "/api/channels/{}/call/stream?session_id={session}",
                w.public_ch
            ))
            .header("X-Dev-User", actor.to_string())
            .body(Body::empty());
        let app = w.app.clone();
        async move { anyhow::Ok(app.oneshot(req?).await?) }
    };
    // 応答済みの bob が入り、すぐ退出する（60 秒以内）
    let bob_response = stream(&bob, bob_session).await?;
    assert_eq!(bob_response.status(), StatusCode::OK);
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/channels/{}/call/leave", w.public_ch),
        Some(serde_json::json!({ "session_id": bob_session })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    drop(bob_response);
    // bob の席は使い終えている。空いた席には、別の人が入れる
    let carol_response = stream(&carol, uuid::Uuid::new_v4()).await?;
    assert_eq!(carol_response.status(), StatusCode::OK);
    drop(carol_response);
    Ok(())
}

#[tokio::test]
async fn test_accept_on_join_records_the_join_whether_the_invite_was_pending_or_accepted()
-> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob, carol) = (w.alice.clone(), w.bob.clone(), w.carol.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob, &carol]).await?;
    assert_eq!(body["invites"].as_array().unwrap().len(), 2);
    let bob_invite = body["invites"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["invitee_id"] == bob.as_str())
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    // bob は先に応答している。carol は応答せずに入る
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/call-invites/{bob_invite}/accept"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    assert!(!invite_joined(&mut w.db, &bob_invite).await?);
    // 応答済みの bob の入室: 終わった招待としては返さない（応答のときに、通知は閉じている）が、入室を記録する
    let ended =
        backend::routes::call_invites::accept_on_join(&mut w.db, &w.public_ch.clone(), &bob)
            .await?;
    assert!(ended.is_empty());
    assert!(invite_joined(&mut w.db, &bob_invite).await?);
    // 応答していない carol の入室: 終わった招待として返し、入室を記録する
    let ended =
        backend::routes::call_invites::accept_on_join(&mut w.db, &w.public_ch.clone(), &carol)
            .await?;
    assert_eq!(ended.len(), 1);
    assert!(invite_joined(&mut w.db, &ended[0].id).await?);
    assert_eq!(invite_status(&mut w.db, &ended[0].id).await?, "accepted");
    // 2 回目は何もしない
    assert!(
        backend::routes::call_invites::accept_on_join(&mut w.db, &w.public_ch.clone(), &carol)
            .await?
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn test_join_racing_with_accept_still_records_the_join() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let alice = w.alice.clone();
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    // 応答と入室を別々の接続で同時に進めて、どちらが先でも入室が記録されることを、何度か確かめる
    for round in 0..15 {
        let invitee = uuid::Uuid::new_v4().to_string();
        toasty::sql::statement(
            "INSERT INTO users (id, user_name, display_name) VALUES ($1, $1, $2)",
        )
        .bind(invitee.as_str())
        .bind(format!("Racer{round}"))
        .exec(&mut w.db)
        .await?;
        let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&invitee]).await?;
        let id = body["invites"][0]["id"].as_str().unwrap().to_string();
        let channel = w.public_ch.clone();
        let mut join_db = w.state.db.clone();
        let accept_path = format!("/api/call-invites/{id}/accept");
        let (accept, join) = tokio::join!(
            request(&w.app, &invitee, "POST", &accept_path, None),
            backend::routes::call_invites::accept_on_join(&mut join_db, &channel, &invitee),
        );
        // 入室が先なら、応答は 409（すでに終わっている）。どちらでも、入室は記録される
        let status = accept?.0;
        assert!(
            status == StatusCode::OK || status == StatusCode::CONFLICT,
            "{status}"
        );
        join?;
        let rows = toasty::sql::query(
            "SELECT (joined_at IS NOT NULL)::text FROM call_invites WHERE id = $1::uuid",
        )
        .bind(id.as_str())
        .exec(&mut w.db)
        .await?;
        let joined = rows.into_iter().next().is_some_and(|row| {
            matches!(row, toasty::stmt::Value::Record(r)
                if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true"))
        });
        assert!(joined, "round {round}: joined_at was not recorded");
    }
    Ok(())
}

#[tokio::test]
async fn test_sweep_records_the_join_of_an_accepted_invitee_who_is_in_the_room()
-> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();
    let (status, _) = request(
        &w.app,
        &bob,
        "POST",
        &format!("/api/call-invites/{id}/accept"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    // 入室の記録の更新が失敗した状態（入室していて、joined_at が空のまま）
    put_presence(&mut w.db, &w.public_ch.clone(), &bob).await?;
    for _ in 0..30 {
        backend::routes::call_invites::sweep(&mut w.db).await?;
        let rows = toasty::sql::query(
            "SELECT (joined_at IS NOT NULL)::text FROM call_invites WHERE id = $1::uuid",
        )
        .bind(id.as_str())
        .exec(&mut w.db)
        .await?;
        let joined = rows.into_iter().next().is_some_and(|row| {
            matches!(row, toasty::stmt::Value::Record(r)
                if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true"))
        });
        if joined {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    anyhow::bail!("sweep did not record the join")
}

#[tokio::test]
async fn test_join_waits_for_a_concurrent_accept_and_then_records_the_join() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (alice, bob) = (w.alice.clone(), w.bob.clone());
    put_presence(&mut w.db, &w.public_ch.clone(), &alice).await?;
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&bob]).await?;
    let id = body["invites"][0]["id"].as_str().unwrap().to_string();

    // 応答の更新が、招待の行のロックを持っている間に、入室を始める（入室は、ロックを待つ）
    let mut accept_db = w.state.db.clone();
    let mut accept_tx = accept_db.transaction().await?;
    toasty::sql::statement(
        "UPDATE call_invites SET status = 'accepted', responded_at = statement_timestamp()
         WHERE id = $1::uuid",
    )
    .bind(id.as_str())
    .exec(&mut accept_tx)
    .await?;
    let accept_pid = backend_pid(&mut accept_tx).await?;
    let (mut join_db, channel, invitee) = (w.state.db.clone(), w.public_ch.clone(), bob.clone());
    let join = tokio::spawn(async move {
        backend::routes::call_invites::accept_on_join(&mut join_db, &channel, &invitee).await
    });
    wait_until_blocked_by(&mut w.db, &accept_pid).await?;
    assert!(!join.is_finished(), "the join should wait for the row lock");

    // 応答が確定すると、入室は、応答済みの招待として入室を記録する（応答の通知は、すでに閉じている）
    accept_tx.commit().await?;
    let ended = join.await??;
    assert!(ended.is_empty());
    assert_eq!(invite_status(&mut w.db, &id).await?, "accepted");
    let rows = toasty::sql::query(
        "SELECT (joined_at IS NOT NULL)::text FROM call_invites WHERE id = $1::uuid",
    )
    .bind(id.as_str())
    .exec(&mut w.db)
    .await?;
    let joined = rows.into_iter().next().is_some_and(|row| {
        matches!(row, toasty::stmt::Value::Record(r)
            if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true"))
    });
    assert!(joined);

    // 入室が先の順序（別の人で）: 入室が招待の行のロックを持っている間に、応答が待つ。
    // 入室が確定すると、応答は「すでに終わっている」（409）になり、入室は記録されている
    let carol = w.carol.clone();
    let (_, body) = invite(&w, &alice, &w.public_ch.clone(), &[&carol]).await?;
    let carol_invite = body["invites"][0]["id"].as_str().unwrap().to_string();
    let mut join_db = w.state.db.clone();
    let mut join_tx = join_db.transaction().await?;
    toasty::sql::statement(
        "UPDATE call_invites SET status = 'accepted', responded_at = statement_timestamp(),
                joined_at = statement_timestamp()
         WHERE id = $1::uuid",
    )
    .bind(carol_invite.as_str())
    .exec(&mut join_tx)
    .await?;
    let join_pid = backend_pid(&mut join_tx).await?;
    let (app, accept_path) = (
        w.app.clone(),
        format!("/api/call-invites/{carol_invite}/accept"),
    );
    let carol_id = carol.clone();
    let accept =
        tokio::spawn(async move { request(&app, &carol_id, "POST", &accept_path, None).await });
    wait_until_blocked_by(&mut w.db, &join_pid).await?;
    assert!(
        !accept.is_finished(),
        "the accept should wait for the row lock"
    );
    join_tx.commit().await?;
    let (status, _) = accept.await??;
    assert_eq!(status, StatusCode::CONFLICT);
    let rows = toasty::sql::query(
        "SELECT (joined_at IS NOT NULL)::text FROM call_invites WHERE id = $1::uuid",
    )
    .bind(carol_invite.as_str())
    .exec(&mut w.db)
    .await?;
    let joined = rows.into_iter().next().is_some_and(|row| {
        matches!(row, toasty::stmt::Value::Record(r)
            if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true"))
    });
    assert!(joined);
    Ok(())
}

/// 入室がチャンネル行をロックして在室を数えている間の heartbeat は、そのロックを待つ。待っている間に期限が
/// 切れた参加者は、入室のコミット後の heartbeat で在室に戻らない（入室が期限切れと数えた人が戻り、定員を
/// 超えることを防ぐ）。
#[tokio::test]
async fn test_heartbeat_waits_for_a_join_and_does_not_revive_an_expired_session()
-> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let (channel, bob) = (w.public_ch.clone(), w.bob.clone());
    let session = uuid::Uuid::new_v4();
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at
         ) VALUES ($1, $2::uuid, $3, $3, $3, false, '2026-01-01T00:00:00Z', statement_timestamp() + interval '10 minutes')",
    )
    .bind(channel.as_str())
    .bind(session.to_string())
    .bind(bob.as_str())
    .exec(&mut w.db)
    .await?;

    // 入室と同じく、チャンネル行を FOR UPDATE でロックしたトランザクション
    let mut join_db = w.state.db.clone();
    let mut join_tx = join_db.transaction().await?;
    let holder_pid = backend_pid(&mut join_tx).await?;
    toasty::sql::query("SELECT 1 FROM channels WHERE id = $1 FOR UPDATE")
        .bind(channel.as_str())
        .exec(&mut join_tx)
        .await?;
    let heartbeat = {
        let app = w.app.clone();
        let path = format!("/api/channels/{channel}/call/heartbeat");
        tokio::spawn(async move {
            request(
                &app,
                &bob,
                "POST",
                &path,
                Some(serde_json::json!({"session_id": session})),
            )
            .await
        })
    };
    // heartbeat がチャンネル行のロックを待っていることを確かめる
    let mut blocked = false;
    for _ in 0..100 {
        let rows = toasty::sql::query(
            "SELECT count(*)::text FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid()
               AND $1::int = ANY(pg_blocking_pids(pid)) AND query ILIKE '%FROM channels%'",
        )
        .bind(holder_pid.clone())
        .exec(&mut w.db)
        .await?;
        blocked = rows.into_iter().next().is_some_and(|row| {
            matches!(row, toasty::stmt::Value::Record(r)
                if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s != "0"))
        });
        if blocked {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(blocked, "heartbeat did not wait on the join's channel lock");
    // 待っている間（heartbeat が始まったあと）に期限が切れる。入室は、この人を期限切れと数えてコミットする。
    // 期限は今の時刻にする（過去にすると、heartbeat の開始時刻で期限を見る誤りでも 404 になって通ってしまう）。
    toasty::sql::statement(
        "UPDATE call_presence SET expires_at = clock_timestamp()
         WHERE session_id = $1::uuid",
    )
    .bind(session.to_string())
    .exec(&mut w.db)
    .await?;
    join_tx.commit().await?;
    let (status, _) = heartbeat.await??;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "an expired session came back"
    );
    let rows = toasty::sql::query(
        "SELECT (expires_at > clock_timestamp())::text FROM call_presence WHERE session_id = $1::uuid",
    )
    .bind(session.to_string())
    .exec(&mut w.db)
    .await?;
    let alive = rows.into_iter().next().is_some_and(|row| {
        matches!(row, toasty::stmt::Value::Record(r)
            if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true"))
    });
    assert!(!alive);
    toasty::sql::statement("DELETE FROM call_presence WHERE session_id = $1::uuid")
        .bind(session.to_string())
        .exec(&mut w.db)
        .await?;
    Ok(())
}

/// SFU が無効なら、部屋の行に以前の mode = 'sfu' が残っていても、状態の更新は入室と同じく mesh と見て、
/// 映像の状態を false に丸めない。
#[tokio::test]
async fn test_update_state_keeps_video_when_sfu_is_disabled() -> anyhow::Result<()> {
    let mut w = invite_world().await?;
    let app = create_router(AppState::with_call_sfu_config(
        w.db.clone(),
        w.state.config.clone(),
        None,
    ));
    let (channel, bob) = (w.public_ch.clone(), w.bob.clone());
    let session = uuid::Uuid::new_v4();
    toasty::sql::statement(
        "INSERT INTO call_rooms (channel_id, mode) VALUES ($1, 'sfu')
         ON CONFLICT (channel_id) DO UPDATE SET mode = 'sfu'",
    )
    .bind(channel.as_str())
    .exec(&mut w.db)
    .await?;
    toasty::sql::statement(
        "INSERT INTO call_presence (
            channel_id, session_id, user_id, user_name, display_name, is_muted, joined_at, expires_at,
            video_capable
         ) VALUES ($1, $2::uuid, $3, $3, $3, false, '2026-01-01T00:00:00Z',
                   statement_timestamp() + interval '10 minutes', true)",
    )
    .bind(channel.as_str())
    .bind(session.to_string())
    .bind(bob.as_str())
    .exec(&mut w.db)
    .await?;
    let (status, _) = request(
        &app,
        &bob,
        "POST",
        &format!("/api/channels/{channel}/call/state"),
        Some(serde_json::json!({
            "session_id": session, "is_muted": false, "is_video_on": true, "is_screen_sharing": true
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let rows = toasty::sql::query(
        "SELECT (is_video_on AND is_screen_sharing)::text FROM call_presence WHERE session_id = $1::uuid",
    )
    .bind(session.to_string())
    .exec(&mut w.db)
    .await?;
    let on = rows.into_iter().next().is_some_and(|row| {
        matches!(row, toasty::stmt::Value::Record(r)
            if matches!(r.fields.first(), Some(toasty::stmt::Value::String(s)) if s == "true"))
    });
    assert!(on, "video was cleared by a leftover SFU room row");
    toasty::sql::statement("DELETE FROM call_presence WHERE session_id = $1::uuid")
        .bind(session.to_string())
        .exec(&mut w.db)
        .await?;
    toasty::sql::statement("DELETE FROM call_rooms WHERE channel_id = $1")
        .bind(channel.as_str())
        .exec(&mut w.db)
        .await?;
    Ok(())
}
