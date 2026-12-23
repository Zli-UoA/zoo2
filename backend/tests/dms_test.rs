#[path = "support/test_db.rs"]
mod test_db;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use tower::ServiceExt;

use backend::{
    auth::DEFAULT_DEV_USER_ID, config::Config, db::init_db_with_pool, routes::create_router,
    state::AppState,
};

async fn setup_app() -> anyhow::Result<(axum::Router, AppState)> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();

    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // 競合テストは blocker のトランザクションで 1 接続を保持したまま API 要求を出す。
    // 環境の DB_MAX_POOL_SIZE=1 で止まらないよう、この suite 固有のプール上限を使う。
    let db = init_db_with_pool(&config.database_url, 4).await?;
    let state = AppState::new(db.clone(), config);
    let app = create_router(state.clone());
    Ok((app, state))
}

async fn create_test_user(state: &AppState, id: &str, name: &str) -> anyhow::Result<()> {
    // API で作成すると既定チャンネルへ自動参加する。既定チャンネルがある環境では
    // 全員が追加の共有チャンネルを持つことになり、'single' ゲストへの遷移 (23514) や
    // DM の許可判定の前提が壊れるため、直接行を挿入して参加させない。
    let mut db = state.db.clone();
    toasty::sql::statement("INSERT INTO users (id, user_name, display_name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(format!("{}_{}", name, uuid::Uuid::new_v4().simple()))
        .bind(name)
        .exec(&mut db)
        .await?;
    Ok(())
}

#[tokio::test]
async fn test_direct_message_1on1_flow() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;

    let alice_id = uuid::Uuid::new_v4().to_string();
    let bob_id = uuid::Uuid::new_v4().to_string();

    create_test_user(&state, &alice_id, "alice").await?;
    create_test_user(&state, &bob_id, "bob").await?;

    // 1. Alice が Bob との 1対1 DM を作成
    let dm_payload = json!({
        "target_user_ids": [&bob_id],
    });
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&dm_payload)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let json: Value = serde_json::from_slice(&body)?;
    let channel_id = json["data"]["id"].as_str().unwrap().to_string();
    let channel_name = json["data"]["channel_name"].as_str().unwrap().to_string();

    assert_eq!(json["data"]["is_dm"], true);
    assert_eq!(json["data"]["is_private"], true);
    assert!(json["txid"].is_string());

    // チャンネル名が dm:<min_uuid>:<max_uuid> 形式であること
    let (min_u, max_u) = if alice_id < bob_id {
        (&alice_id, &bob_id)
    } else {
        (&bob_id, &alice_id)
    };
    assert_eq!(channel_name, format!("dm:{min_u}:{max_u}"));

    // 2. Bob が Alice との DM を取得 (既存取得・冪等性)
    let dm_payload_bob = json!({
        "target_user_ids": [&alice_id],
    });
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &bob_id)
        .body(Body::from(serde_json::to_vec(&dm_payload_bob)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let json: Value = serde_json::from_slice(&body)?;
    assert_eq!(json["data"]["id"], channel_id);
    // 既に所属中のため WAL 書込なし -> txid: null
    assert!(json["txid"].is_null());

    // 3. Alice が再度呼んでも同一チャンネルかつ txid: null
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&dm_payload)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let json: Value = serde_json::from_slice(&body)?;
    assert_eq!(json["data"]["id"], channel_id);
    assert!(json["txid"].is_null());

    Ok(())
}

#[tokio::test]
async fn test_direct_message_leave_and_reopen() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;

    let alice_id = uuid::Uuid::new_v4().to_string();
    let bob_id = uuid::Uuid::new_v4().to_string();

    create_test_user(&state, &alice_id, "alice").await?;
    create_test_user(&state, &bob_id, "bob").await?;

    // 1. Alice が Bob との 1対1 DM を作成 (Alice が created_user_id)
    let dm_payload = json!({
        "target_user_ids": [&bob_id],
    });
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&dm_payload)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let json: Value = serde_json::from_slice(&body)?;
    let channel_id = json["data"]["id"].as_str().unwrap().to_string();

    // 2. 作成者 Alice が DM から退出 -> DM では作成者であっても退出可能 (200 OK)
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/leave"))
        .header("X-Dev-User", &alice_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    // 3. 退出した Alice はチャンネル情報取得で 404 (存在隠蔽)
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/channels/{channel_id}"))
        .header("X-Dev-User", &alice_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // Bob は所属したままなので 200 OK
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/channels/{channel_id}"))
        .header("X-Dev-User", &bob_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    // 4. Alice が再度 Bob との DM をリクエスト (再オープン・Alice 復帰)
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&dm_payload)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let json: Value = serde_json::from_slice(&body)?;
    assert_eq!(json["data"]["id"], channel_id);
    // channel_user への INSERT が発生したため有効な txid が返却される
    assert!(json["txid"].is_string());

    // 復帰した Alice は再度チャンネル情報取得可能
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/channels/{channel_id}"))
        .header("X-Dev-User", &alice_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    // 5. [P2 指摘事項の検証] 今度は Bob が DM から退出
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/leave"))
        .header("X-Dev-User", &bob_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    // Bob は退出したので 404
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/channels/{channel_id}"))
        .header("X-Dev-User", &bob_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // 6. Alice（現在所属中）が Bob との DM を開き直す (POST /api/dms)
    // -> Alice 単独ではなく、退出済みの相手 Bob も channel_user に復帰させて有効な txid を返す
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&dm_payload)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let json: Value = serde_json::from_slice(&body)?;
    assert_eq!(json["data"]["id"], channel_id);
    // Bob の再追加が発生したため有効な txid が返却される
    assert!(json["txid"].is_string());

    // 復帰した Bob も再度チャンネル情報取得可能
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/channels/{channel_id}"))
        .header("X-Dev-User", &bob_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    // 7. Alice が送信したメッセージが Bob からも閲覧可能であることを確認
    let msg_req = Request::builder()
        .method("POST")
        .uri("/api/messages")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "channel_id": channel_id,
            "content": "Hello Bob, welcome back!",
        }))?))?;
    let resp = app.clone().oneshot(msg_req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let list_req = Request::builder()
        .method("GET")
        .uri(format!("/api/messages?channel_id={channel_id}"))
        .header("X-Dev-User", &bob_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(list_req).await?;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let msgs: Value = serde_json::from_slice(&body)?;
    assert_eq!(msgs.as_array().unwrap().len(), 1);

    Ok(())
}

#[tokio::test]
async fn reopening_plain_dm_waits_for_users_before_locking_channel() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    // 競合テストは blocker のトランザクションで 1 接続を保持したまま API 要求を出す。
    let db = backend::db::init_db_with_pool(&config.database_url, 4).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());
    let actor = uuid::Uuid::new_v4().to_string();
    let target = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &actor, "lock_order_actor").await?;
    create_test_user(&state, &target, "lock_order_target").await?;

    let create = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(
            json!({"target_user_ids": [&target]}).to_string(),
        ))?;
    let response = app.clone().oneshot(create).await?;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await?;
    let channel_id = serde_json::from_slice::<Value>(&body)?["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Single-channel guests can reopen a DM only when they share a channel.
    // Keep this API precondition true so this test reaches the DB lock-order path.
    let shared_channel = uuid::Uuid::new_v4().to_string();
    let create_shared = Request::builder()
        .method("POST")
        .uri("/api/channels")
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(
            json!({
                "id": shared_channel,
                "channel_name": format!("dm_lock_shared_{}", uuid::Uuid::new_v4().simple()),
                "is_private": false
            })
            .to_string(),
        ))?;
    assert_eq!(
        app.clone().oneshot(create_shared).await?.status(),
        StatusCode::OK
    );
    let add_target = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{shared_channel}/users"))
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(json!({"user_id": target}).to_string()))?;
    assert_eq!(
        app.clone().oneshot(add_target).await?.status(),
        StatusCode::OK
    );

    for user in [&actor, &target] {
        let mut user_db = db.clone();
        toasty::sql::statement("UPDATE users SET guest_kind = 'single' WHERE id = $1")
            .bind(user.as_str())
            .exec(&mut user_db)
            .await?;
        let leave = Request::builder()
            .method("POST")
            .uri(format!("/api/channels/{channel_id}/leave"))
            .header("X-Dev-User", user)
            .body(Body::empty())?;
        assert_eq!(app.clone().oneshot(leave).await?.status(), StatusCode::OK);
    }

    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one(
            "SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE",
            &[&target],
        )
        .await?;

    let reopen_app = app.clone();
    let reopen_actor = actor.clone();
    let reopen_target = target.clone();
    let mut reopen = tokio::spawn(async move {
        let request = Request::builder()
            .method("POST")
            .uri("/api/dms")
            .header("content-type", "application/json")
            .header("X-Dev-User", reopen_actor)
            .body(Body::from(
                json!({"target_user_ids": [reopen_target]}).to_string(),
            ))
            .unwrap();
        reopen_app.oneshot(request).await.unwrap()
    });

    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let waiting_for_user = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let waiting = observer
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid)))",
                    &[&blocker_pid],
                )
                .await?
                .get::<_, bool>(0);
            if waiting {
                break Ok::<(), anyhow::Error>(());
            }
            if reopen.is_finished() {
                break Err(anyhow::anyhow!("DM reactivation completed without waiting for the blocked users row"));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    if matches!(&waiting_for_user, Err(_) | Ok(Err(_))) {
        reopen.abort();
        blocker.rollback().await?;
        anyhow::bail!(
            "DM reactivation did not wait for the blocked users row: {waiting_for_user:?}"
        );
    }
    waiting_for_user??;

    // The real route must be waiting for users without retaining channels KEY SHARE.
    // A concurrent FOR UPDATE NOWAIT succeeds only when the lock order is correct.
    if let Err(err) = observer
        .query_one(
            "SELECT id FROM channels WHERE id = $1 FOR UPDATE NOWAIT",
            &[&channel_id],
        )
        .await
    {
        reopen.abort();
        blocker.rollback().await?;
        anyhow::bail!("DM reactivation retained a channel lock while waiting for users: {err}");
    }
    blocker.commit().await?;
    let response = tokio::time::timeout(std::time::Duration::from_secs(10), &mut reopen).await??;
    assert_eq!(response.status(), StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn reopening_plain_dm_does_not_deadlock_with_concurrent_e2ee_conversion() -> anyhow::Result<()>
{
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    // 競合テストは blocker のトランザクションで 1 接続を保持したまま API 要求を出す。
    let db = backend::db::init_db_with_pool(&config.database_url, 4).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());
    let actor = uuid::Uuid::new_v4().to_string();
    let target = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &actor, "reopen_convert_actor").await?;
    create_test_user(&state, &target, "reopen_convert_target").await?;

    // Single-channel guests may reopen this DM because they share this channel.
    let shared_channel = uuid::Uuid::new_v4().to_string();
    let create_shared = Request::builder()
        .method("POST")
        .uri("/api/channels")
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(
            json!({
                "id": shared_channel,
                "channel_name": format!("reopen_convert_shared_{}", uuid::Uuid::new_v4().simple()),
                "is_private": false
            })
            .to_string(),
        ))?;
    assert_eq!(
        app.clone().oneshot(create_shared).await?.status(),
        StatusCode::OK
    );
    let add_target = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{shared_channel}/users"))
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(json!({"user_id": target}).to_string()))?;
    assert_eq!(
        app.clone().oneshot(add_target).await?.status(),
        StatusCode::OK
    );

    let create_dm = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(
            json!({"target_user_ids": [&target]}).to_string(),
        ))?;
    let response = app.clone().oneshot(create_dm).await?;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await?;
    let channel_id = serde_json::from_slice::<Value>(&body)?["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    for user in [&actor, &target] {
        let mut user_db = db.clone();
        toasty::sql::statement("UPDATE users SET guest_kind = 'single' WHERE id = $1")
            .bind(user.as_str())
            .exec(&mut user_db)
            .await?;
    }

    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one("SELECT pg_advisory_xact_lock(3, hashtext($1))", &[&actor])
        .await?;

    // Conversion reads both current members and locks their users before it
    // waits for the member advisory lock. The actor then leaves while conversion
    // is paused, making that membership snapshot stale.
    let convert_app = app.clone();
    let convert_target = target.clone();
    let convert_path = format!("/api/channels/{channel_id}/encrypt");
    let mut convert = tokio::spawn(async move {
        let request = Request::builder()
            .method("POST")
            .uri(convert_path)
            .header("X-Dev-User", convert_target)
            .body(Body::empty())
            .unwrap();
        convert_app.oneshot(request).await.unwrap()
    });

    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let conversion_pid = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let pid: Option<i32> = observer.query_one(
                "SELECT (SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%pg_advisory_xact_lock(3%' AND $1 = ANY(pg_blocking_pids(pid)) LIMIT 1)",
                &[&blocker_pid],
            ).await?.get(0);
            if let Some(pid) = pid { break Ok::<i32, anyhow::Error>(pid); }
            if convert.is_finished() {
                break Err(anyhow::anyhow!("conversion did not wait for the held member advisory lock"));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }).await??;

    let leave = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/leave"))
        .header("X-Dev-User", &actor)
        .body(Body::empty())?;
    let leave_response = match tokio::time::timeout(
        std::time::Duration::from_secs(5),
        app.clone().oneshot(leave),
    )
    .await
    {
        Ok(res) => res?,
        Err(_) => {
            convert.abort();
            let _ = blocker.rollback().await;
            anyhow::bail!("leave request timed out while waiting during DM conversion");
        }
    };
    assert_eq!(leave_response.status(), StatusCode::OK);

    let reopen_app = app.clone();
    let reopen_actor = actor.clone();
    let reopen_target = target.clone();
    let mut reopen = tokio::spawn(async move {
        let request = Request::builder()
            .method("POST")
            .uri("/api/dms")
            .header("content-type", "application/json")
            .header("X-Dev-User", reopen_actor)
            .body(Body::from(
                json!({"target_user_ids": [reopen_target]}).to_string(),
            ))
            .unwrap();
        reopen_app.oneshot(request).await.unwrap()
    });

    // Confirm the API is actually contending with conversion before releasing
    // the advisory lock; old ordering makes the wait-for cycle reproducible.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let waiting: bool = observer.query_one(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid)))",
                &[&conversion_pid],
            ).await?.get(0);
            if waiting { break Ok::<(), anyhow::Error>(()); }
            if reopen.is_finished() {
                break Err(anyhow::anyhow!("DM reactivation did not contend with conversion-held user locks"));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }).await??;

    blocker.commit().await?;
    let results = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        tokio::join!(&mut convert, &mut reopen)
    })
    .await;
    if results.is_err() {
        convert.abort();
        reopen.abort();
        anyhow::bail!("DM reactivation and E2EE conversion did not finish");
    }
    let (convert_result, reopen_result) = results?;
    let convert_response = convert_result?;
    let reopen_response = reopen_result?;
    assert_eq!(convert_response.status(), StatusCode::OK);
    assert_eq!(reopen_response.status(), StatusCode::OK);
    let body = to_bytes(reopen_response.into_body(), usize::MAX).await?;
    let reopened = serde_json::from_slice::<Value>(&body)?;
    let reopened_id = reopened["data"]["id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("DM response lacks channel ID"))?;
    let reopened_encrypted = reopened["data"]["encrypted"]
        .as_bool()
        .ok_or_else(|| anyhow::anyhow!("DM response lacks encrypted flag"))?;
    let reopened_name = reopened["data"]["channel_name"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("DM response lacks channel name"))?;
    assert_eq!(
        reopened_id, channel_id,
        "a plaintext DM request must not split into a second DM channel"
    );
    if reopened_encrypted {
        assert!(
            reopened_name.starts_with("edm:"),
            "an encrypted DM response must use the edm: prefix"
        );
    } else {
        // convert の 1 回目がメンバー変化でロールバックし、2 回目より先に reopen が確定した場合は
        // 切替前の同一チャンネル（dm:）を返し、その直後に convert が同じチャンネルを暗号化する。
        assert!(
            reopened_name.starts_with("dm:"),
            "a plaintext DM response before conversion must use the dm: prefix"
        );
    }
    let original_encrypted: bool = observer
        .query_one(
            "SELECT encrypted FROM channels WHERE id = $1",
            &[&channel_id],
        )
        .await?
        .get(0);
    assert!(original_encrypted);
    let row = observer
        .query_one(
            "SELECT c.encrypted, (SELECT count(*) FROM channel_user cu WHERE cu.channel_id = c.id AND cu.user_id IN ($2, $3)) FROM channels c WHERE c.id = $1 AND c.deleted_at IS NULL",
            &[&reopened_id, &actor, &target],
        )
        .await?;
    let members: i64 = row.get(1);
    assert_eq!(members, 2, "both users must belong to the returned DM");
    Ok(())
}

#[tokio::test]
async fn reopening_encrypted_dm_serializes_with_encrypted_note_rejection() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    // 競合テストは blocker のトランザクションで 1 接続を保持したまま API 要求を出す。
    let db = backend::db::init_db_with_pool(&config.database_url, 4).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());
    let actor = uuid::Uuid::new_v4().to_string();
    let target = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &actor, "reopen_encrypted_actor").await?;
    create_test_user(&state, &target, "reopen_encrypted_target").await?;

    let shared_channel = uuid::Uuid::new_v4().to_string();
    let create_channel = Request::builder()
        .method("POST")
        .uri("/api/channels")
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(
            json!({
                "id": shared_channel,
                "channel_name": format!("reopen_encrypted_notes_{}", uuid::Uuid::new_v4().simple()),
                "is_private": false
            })
            .to_string(),
        ))?;
    assert_eq!(
        app.clone().oneshot(create_channel).await?.status(),
        StatusCode::OK
    );
    let add_target = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{shared_channel}/users"))
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(json!({"user_id": target}).to_string()))?;
    assert_eq!(
        app.clone().oneshot(add_target).await?.status(),
        StatusCode::OK
    );

    let dm_payload = json!({"target_user_ids": [&target], "encrypted": true});
    let create = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(dm_payload.to_string()))?;
    let response = app.clone().oneshot(create).await?;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await?;
    let channel_id = serde_json::from_slice::<Value>(&body)?["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    for user in [&actor, &target] {
        let mut guest_db = db.clone();
        toasty::sql::statement("UPDATE users SET guest_kind = 'single' WHERE id = $1")
            .bind(user.as_str())
            .exec(&mut guest_db)
            .await?;
        let leave = Request::builder()
            .method("POST")
            .uri(format!("/api/channels/{channel_id}/leave"))
            .header("X-Dev-User", user)
            .body(Body::empty())?;
        assert_eq!(app.clone().oneshot(leave).await?.status(), StatusCode::OK);
    }

    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one(
            "SELECT id FROM channels WHERE id = $1 FOR UPDATE",
            &[&channel_id],
        )
        .await?;

    let note_app = app.clone();
    let note_path = format!("/api/channels/{channel_id}/notes");
    let note_actor = target.clone();
    let note = tokio::spawn(async move {
        let request = Request::builder()
            .method("POST")
            .uri(note_path)
            .header("content-type", "application/json")
            .header("X-Dev-User", note_actor)
            .body(Body::from(
                json!({"title":"encrypted","content":"body"}).to_string(),
            ))
            .unwrap();
        note_app.clone().oneshot(request).await.unwrap()
    });
    let (observer, observer_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(observer_driver);
    let note_pid: i32 = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            if let Some(row) = observer
                .query_opt(
                    "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%channels%' AND query LIKE '%FOR SHARE%' AND $1 = ANY(pg_blocking_pids(pid)) LIMIT 1",
                    &[&blocker_pid],
                )
                .await?
            {
                return Ok::<i32, anyhow::Error>(row.get(0));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .map_err(|_| anyhow::anyhow!("encrypted note request did not wait for the channel lock"))??;

    let reopen_app = app.clone();
    let reopen_actor = actor.clone();
    let reopen_payload = dm_payload.clone();
    let mut reopen = tokio::spawn(async move {
        let request = Request::builder()
            .method("POST")
            .uri("/api/dms")
            .header("content-type", "application/json")
            .header("X-Dev-User", reopen_actor)
            .body(Body::from(reopen_payload.to_string()))
            .unwrap();
        reopen_app.clone().oneshot(request).await.unwrap()
    });
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let waiters = observer
                .query(
                    "SELECT query, $1 = ANY(pg_blocking_pids(pid)) FROM pg_stat_activity WHERE wait_event_type = 'Lock'",
                    &[&note_pid],
                )
                .await?
                .into_iter()
                .map(|row| (row.get::<_, String>(0), row.get::<_, bool>(1)))
                .collect::<Vec<_>>();
            if waiters
                .iter()
                .any(|(query, blocked_by_note)| *blocked_by_note && query.contains("users") && query.contains("NO KEY UPDATE"))
            {
                break;
            }
            if reopen.is_finished() {
                let response = (&mut reopen).await?;
                let status = response.status();
                let body = to_bytes(response.into_body(), usize::MAX).await?;
                anyhow::bail!("DM reactivation ended early with status {status} and body {} while note authorization held locks: {waiters:?}", String::from_utf8_lossy(&body));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        Ok::<(), anyhow::Error>(())
    })
    .await
    .map_err(|_| anyhow::anyhow!("DM reactivation did not wait for the users row held by note authorization"))??;

    blocker.commit().await?;
    let (reopen_response, note_response) =
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::join!(reopen, note)
        })
        .await?;
    assert_eq!(reopen_response?.status(), StatusCode::OK);
    assert_eq!(note_response?.status(), StatusCode::NOT_FOUND);
    let note_request = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/notes"))
        .header("content-type", "application/json")
        .header("X-Dev-User", &target)
        .body(Body::from(
            json!({"title":"encrypted","content":"body"}).to_string(),
        ))?;
    assert_eq!(
        app.clone().oneshot(note_request).await?.status(),
        StatusCode::BAD_REQUEST,
        "encrypted notes are rejected after acquiring users then channels locks"
    );
    Ok(())
}

#[tokio::test]
async fn test_group_dm_flow() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;

    let alice_id = uuid::Uuid::new_v4().to_string();
    let bob_id = uuid::Uuid::new_v4().to_string();
    let charlie_id = uuid::Uuid::new_v4().to_string();

    create_test_user(&state, &alice_id, "alice").await?;
    create_test_user(&state, &bob_id, "bob").await?;
    create_test_user(&state, &charlie_id, "charlie").await?;

    // 1. Alice が Bob, Charlie とのグループ DM を作成
    let dm_payload = json!({
        "target_user_ids": [&bob_id, &charlie_id],
    });
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&dm_payload)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let json: Value = serde_json::from_slice(&body)?;
    let channel_id = json["data"]["id"].as_str().unwrap().to_string();
    let channel_name = json["data"]["channel_name"].as_str().unwrap().to_string();

    assert_eq!(json["data"]["is_dm"], true);
    assert_eq!(json["data"]["is_private"], true);
    assert!(channel_name.starts_with("dm:group:"));
    assert!(json["txid"].is_string());

    // 2. 参加者全員がチャンネル取得可能
    for uid in [&alice_id, &bob_id, &charlie_id] {
        let req = Request::builder()
            .method("GET")
            .uri(format!("/api/channels/{channel_id}"))
            .header("X-Dev-User", uid)
            .body(Body::empty())?;
        let resp = app.clone().oneshot(req).await?;
        assert_eq!(resp.status(), StatusCode::OK);
    }

    Ok(())
}

#[tokio::test]
async fn test_dm_validation_errors() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;

    let alice_id = uuid::Uuid::new_v4().to_string();
    let bob_id = uuid::Uuid::new_v4().to_string();

    create_test_user(&state, &alice_id, "alice").await?;
    create_test_user(&state, &bob_id, "bob").await?;

    // 1. target_user_ids が空
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "target_user_ids": []
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // 2. グループの target_user_ids に自身が含まれている（自分だけの指定はメモ用の DM として許す）
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "target_user_ids": [&alice_id, &bob_id]
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // 3. target_user_ids に重複がある
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "target_user_ids": [&bob_id, &bob_id]
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // 4. target_user_ids が 9 人を超える (自身含め最大 10 人)
    let too_many_users: Vec<String> = (0..10).map(|_| uuid::Uuid::new_v4().to_string()).collect();
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "target_user_ids": too_many_users
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // 5. 存在しないユーザーを指定
    let non_existent_user = uuid::Uuid::new_v4().to_string();
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "target_user_ids": [non_existent_user]
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // 6. 不正な UUID
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "target_user_ids": ["invalid-uuid"]
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

    // 7. 既存チャンネルと重複する ID を指定した場合は 409 Conflict が返る (500 に置き換わらないことの検証)
    let duplicate_channel_id = uuid::Uuid::new_v4().to_string();
    let create_ch_req = Request::builder()
        .method("POST")
        .uri("/api/channels")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "id": &duplicate_channel_id,
            "channel_name": format!("ch-{}", uuid::Uuid::new_v4().simple()),
        }))?))?;
    let resp = app.clone().oneshot(create_ch_req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    let charlie_id = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &charlie_id, "charlie").await?;

    let dm_dup_req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "id": &duplicate_channel_id,
            "target_user_ids": [&charlie_id]
        }))?))?;
    let resp = app.clone().oneshot(dm_dup_req).await?;
    assert_eq!(resp.status(), StatusCode::CONFLICT);

    Ok(())
}

#[tokio::test]
async fn test_dm_access_control_and_privacy() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;

    let alice_id = uuid::Uuid::new_v4().to_string();
    let bob_id = uuid::Uuid::new_v4().to_string();
    let charlie_id = uuid::Uuid::new_v4().to_string();
    let admin_id = DEFAULT_DEV_USER_ID; // 開発環境の特権管理者

    create_test_user(&state, &alice_id, "alice").await?;
    create_test_user(&state, &bob_id, "bob").await?;
    create_test_user(&state, &charlie_id, "charlie").await?;
    // Dev Auth の要求自体は users 行なしでも通るが、メンバー追加は作成者の users 行を
    // ロックして無効化を再確認するため、実在する管理者の行を与える（再実行に備えて冪等）。
    let mut db = state.db.clone();
    toasty::sql::statement(
        "INSERT INTO users (id, user_name, display_name) VALUES ($1, $2, 'Admin') \
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(admin_id)
    .bind(format!("admin_{}", uuid::Uuid::new_v4().simple()))
    .exec(&mut db)
    .await?;

    // Alice と Bob の DM を作成
    let dm_payload = json!({
        "target_user_ids": [&bob_id],
    });
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&dm_payload)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let json: Value = serde_json::from_slice(&body)?;
    let channel_id = json["data"]["id"].as_str().unwrap().to_string();

    // Alice がメッセージを投稿
    let msg_payload = json!({
        "channel_id": &channel_id,
        "content": "Secret message between Alice and Bob",
    });
    let req = Request::builder()
        .method("POST")
        .uri("/api/messages")
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&msg_payload)?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);
    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    let msg_json: Value = serde_json::from_slice(&body)?;
    let message_id = msg_json["data"]["id"].as_str().unwrap().to_string();

    // 1. ワークスペース管理者 Admin (非参加) による存在隠蔽検証 (すべて 404 Not Found)
    // - チャンネル閲覧
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/channels/{channel_id}"))
        .header("X-Dev-User", admin_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // - チャンネル更新試行
    let req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/channels/{channel_id}"))
        .header("content-type", "application/json")
        .header("X-Dev-User", admin_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "channel_name": "renamed-by-admin"
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // - チャンネル削除試行
    let req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/channels/{channel_id}"))
        .header("X-Dev-User", admin_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // - チャンネルアーカイブ試行
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/archive"))
        .header("X-Dev-User", admin_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // - メンバー追加試行
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/users"))
        .header("content-type", "application/json")
        .header("X-Dev-User", admin_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "user_id": admin_id
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // - メッセージ閲覧試行
    let req = Request::builder()
        .method("GET")
        .uri(format!("/api/messages?channel_id={channel_id}"))
        .header("X-Dev-User", admin_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // - メッセージ投稿試行
    let req = Request::builder()
        .method("POST")
        .uri("/api/messages")
        .header("content-type", "application/json")
        .header("X-Dev-User", admin_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "channel_id": &channel_id,
            "content": "Admin snooping"
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // - メッセージ削除試行
    let req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/messages/{message_id}"))
        .header("X-Dev-User", admin_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // 2. 参加者 (Alice) であっても DM に対して禁止されている操作 (すべて 403 Forbidden)
    // - 更新
    let req = Request::builder()
        .method("PATCH")
        .uri(format!("/api/channels/{channel_id}"))
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "description": "forbidden update"
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // - 削除
    let req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/channels/{channel_id}"))
        .header("X-Dev-User", &alice_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // - アーカイブ
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/archive"))
        .header("X-Dev-User", &alice_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // - メンバー追加
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/users"))
        .header("content-type", "application/json")
        .header("X-Dev-User", &alice_id)
        .body(Body::from(serde_json::to_vec(&json!({
            "user_id": &charlie_id
        }))?))?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // - メンバーキック
    let req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/channels/{channel_id}/users/{bob_id}"))
        .header("X-Dev-User", &alice_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // - 直接 join 試行 (非参加者 Charlie による -> 404 Not Found 存在隠蔽)
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/join"))
        .header("X-Dev-User", &charlie_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);

    // - 直接 join 試行 (参加者 Alice による -> 403 Forbidden)
    let req = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/join"))
        .header("X-Dev-User", &alice_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // 3. メッセージ削除制御
    // - Bob が Alice のメッセージを削除試行 -> 403 Forbidden (DM では投稿者本人のみ削除可能)
    let req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/messages/{message_id}"))
        .header("X-Dev-User", &bob_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::FORBIDDEN);

    // - Alice 本人が削除 -> 200 OK
    let req = Request::builder()
        .method("DELETE")
        .uri(format!("/api/messages/{message_id}"))
        .header("X-Dev-User", &alice_id)
        .body(Body::empty())?;
    let resp = app.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);

    Ok(())
}

#[tokio::test]
async fn test_concurrent_dm_creation() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;

    let alice_id = uuid::Uuid::new_v4().to_string();
    let bob_id = uuid::Uuid::new_v4().to_string();

    create_test_user(&state, &alice_id, "alice").await?;
    create_test_user(&state, &bob_id, "bob").await?;

    // Alice と Bob の双方が同時に POST /api/dms を送信する
    let app1 = app.clone();
    let a_id = alice_id.clone();
    let b_id = bob_id.clone();
    let handle1 = tokio::spawn(async move {
        let req = Request::builder()
            .method("POST")
            .uri("/api/dms")
            .header("content-type", "application/json")
            .header("X-Dev-User", &a_id)
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "target_user_ids": [&b_id],
                }))
                .unwrap(),
            ))
            .unwrap();
        app1.oneshot(req).await.unwrap()
    });

    let app2 = app.clone();
    let a_id2 = alice_id.clone();
    let b_id2 = bob_id.clone();
    let handle2 = tokio::spawn(async move {
        let req = Request::builder()
            .method("POST")
            .uri("/api/dms")
            .header("content-type", "application/json")
            .header("X-Dev-User", &b_id2)
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "target_user_ids": [&a_id2],
                }))
                .unwrap(),
            ))
            .unwrap();
        app2.oneshot(req).await.unwrap()
    });

    let (res1, res2) = tokio::join!(handle1, handle2);
    let resp1 = res1?;
    let resp2 = res2?;

    // どちらのリクエストも 409 や 500 にならず、200 OK で成功すること
    assert_eq!(resp1.status(), StatusCode::OK);
    assert_eq!(resp2.status(), StatusCode::OK);

    let body1 = to_bytes(resp1.into_body(), usize::MAX).await?;
    let json1: Value = serde_json::from_slice(&body1)?;
    let ch_id1 = json1["data"]["id"].as_str().unwrap();

    let body2 = to_bytes(resp2.into_body(), usize::MAX).await?;
    let json2: Value = serde_json::from_slice(&body2)?;
    let ch_id2 = json2["data"]["id"].as_str().unwrap();

    // 両者が取得したチャンネル ID が完全に同一であること
    assert_eq!(ch_id1, ch_id2);

    Ok(())
}

#[tokio::test]
async fn test_concurrent_guest_transition_rejects_dm_creation() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;

    let alice_id = uuid::Uuid::new_v4().to_string();
    let bob_id = uuid::Uuid::new_v4().to_string();
    let carol_id = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &alice_id, "alice_guest_race").await?;
    create_test_user(&state, &bob_id, "bob_guest_race").await?;
    create_test_user(&state, &carol_id, "carol_guest_race").await?;

    for (label, target_ids) in [
        ("1on1", vec![bob_id.clone()]),
        ("group", vec![bob_id.clone(), carol_id.clone()]),
    ] {
        let mut db = state.db.clone();
        // 各ケースの最初に非ゲストへ戻す（1on1 の後に group を同じユーザーで試すため）
        toasty::sql::statement("UPDATE users SET guest_kind = 'none' WHERE id = $1")
            .bind(alice_id.as_str())
            .exec(&mut db)
            .await?;

        let mut blocker_db = state.db.clone();
        let mut blocker = blocker_db.transaction().await?;
        let pid_rows = crate::test_db::query(
            &mut blocker,
            "SELECT json_build_object('pid', pg_backend_pid())::text",
            &[],
        )
        .await?;
        let blocker_pid = pid_rows[0]["pid"].as_i64().unwrap() as i32;

        // users 行をロックしつつ、まだ未コミットのままゲストへ変更する
        toasty::sql::statement("UPDATE users SET guest_kind = 'multi' WHERE id = $1")
            .bind(alice_id.as_str())
            .exec(&mut blocker)
            .await?;

        let dm_id = uuid::Uuid::new_v4().to_string();
        let app_clone = app.clone();
        let actor = alice_id.clone();
        let dm_id_req = dm_id.clone();
        let targets = target_ids.clone();
        let mut handle = tokio::spawn(async move {
            let req = Request::builder()
                .method("POST")
                .uri("/api/dms")
                .header("content-type", "application/json")
                .header("X-Dev-User", &actor)
                .body(Body::from(
                    serde_json::to_vec(&json!({
                        "id": dm_id_req,
                        "target_user_ids": targets,
                    }))
                    .unwrap(),
                ))
                .unwrap();
            app_clone.oneshot(req).await.unwrap()
        });

        let mut waited = false;
        let blocker_str = blocker_pid.to_string();
        for _ in 0..100 {
            let mut wait_tx = db.transaction().await?;
            let rows = crate::test_db::query(
                &mut wait_tx,
                "SELECT json_build_object('pid', a.pid)::text
                 FROM pg_stat_activity a
                 WHERE a.wait_event_type = 'Lock'
                   AND $1::int = ANY(pg_blocking_pids(a.pid))
                 LIMIT 1",
                &[blocker_str.as_str()],
            )
            .await?;
            wait_tx.commit().await?;
            if !rows.is_empty() {
                waited = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(
            waited,
            "{label} DM request did not block on users row lock held by {blocker_pid}"
        );

        blocker.commit().await?;
        let resp = match tokio::time::timeout(std::time::Duration::from_secs(10), &mut handle).await
        {
            Ok(response) => response?,
            Err(_) => {
                // A JoinHandle drop does not stop the task; abort and reap it so the
                // fixture cleanup cannot race a request still waiting on another lock.
                handle.abort();
                let _ = handle.await;
                anyhow::bail!(
                    "{label} DM request timed out after the blocker committed; \
                     the response was still waiting after the users row lock was released"
                );
            }
        };
        assert_eq!(
            resp.status(),
            StatusCode::NOT_FOUND,
            "{label} DM must reject user who became guest while waiting on users lock"
        );

        let mut check_tx = db.transaction().await?;
        let created = crate::test_db::query(
            &mut check_tx,
            "SELECT json_build_object('id', id)::text FROM channels WHERE id = $1",
            &[dm_id.as_str()],
        )
        .await?;
        check_tx.commit().await?;
        assert!(
            created.is_empty(),
            "{label} DM channel {dm_id} must not be created after concurrent guest transition"
        );
    }

    Ok(())
}

#[tokio::test]
async fn test_concurrent_deactivation_rejects_dm_creation() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;

    let alice_id = uuid::Uuid::new_v4().to_string();
    let bob_id = uuid::Uuid::new_v4().to_string();
    let carol_id = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &alice_id, "alice_deactivated_race").await?;
    create_test_user(&state, &bob_id, "bob_deactivated_race").await?;
    create_test_user(&state, &carol_id, "carol_deactivated_race").await?;

    for (label, target_ids) in [
        ("1on1", vec![bob_id.clone()]),
        ("group", vec![bob_id.clone(), carol_id.clone()]),
    ] {
        let mut db = state.db.clone();
        // 各ケースの最初に有効へ戻す（1on1 の後に group を同じユーザーで試すため）。
        toasty::sql::statement("UPDATE users SET guest_kind = 'none' WHERE id = $1")
            .bind(alice_id.as_str())
            .exec(&mut db)
            .await?;

        // users 行をロックしつつ、まだ未コミットのまま無効化する。認証時の検査は
        // この時点では通るため、users ロックの待ち後に再確認しないと作成が通ってしまう。
        let mut blocker_db = state.db.clone();
        let mut blocker = blocker_db.transaction().await?;
        let pid_rows = crate::test_db::query(
            &mut blocker,
            "SELECT json_build_object('pid', pg_backend_pid())::text",
            &[],
        )
        .await?;
        let blocker_pid = pid_rows[0]["pid"].as_i64().unwrap() as i32;

        toasty::sql::statement("UPDATE users SET guest_kind = 'deactivated' WHERE id = $1")
            .bind(alice_id.as_str())
            .exec(&mut blocker)
            .await?;

        let dm_id = uuid::Uuid::new_v4().to_string();
        let app_clone = app.clone();
        let actor = alice_id.clone();
        let dm_id_req = dm_id.clone();
        let targets = target_ids.clone();
        let handle = tokio::spawn(async move {
            let req = Request::builder()
                .method("POST")
                .uri("/api/dms")
                .header("content-type", "application/json")
                .header("X-Dev-User", &actor)
                .body(Body::from(
                    serde_json::to_vec(&json!({
                        "id": dm_id_req,
                        "target_user_ids": targets,
                    }))
                    .unwrap(),
                ))
                .unwrap();
            app_clone.oneshot(req).await.unwrap()
        });

        let mut waited = false;
        let blocker_str = blocker_pid.to_string();
        for _ in 0..400 {
            // blocker のロックを待つ前に応答してしまったら並行性の前提が崩れている。
            if handle.is_finished() {
                anyhow::bail!(
                    "{label} DM request returned before blocking on the users row lock held by {blocker_pid}"
                );
            }
            let mut wait_tx = db.transaction().await?;
            let rows = crate::test_db::query(
                &mut wait_tx,
                "SELECT json_build_object('pid', a.pid)::text
                 FROM pg_stat_activity a
                 WHERE a.wait_event_type = 'Lock'
                   AND $1::int = ANY(pg_blocking_pids(a.pid))
                 LIMIT 1",
                &[blocker_str.as_str()],
            )
            .await?;
            wait_tx.commit().await?;
            if !rows.is_empty() {
                waited = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(
            waited,
            "{label} DM request did not block on users row lock held by {blocker_pid}"
        );

        // 待ちのあいだに無効化を確定させる。
        blocker.commit().await?;
        let resp = tokio::time::timeout(std::time::Duration::from_secs(15), handle)
            .await
            .map_err(|_| {
                anyhow::anyhow!("{label} DM request never finished after the blocker committed")
            })??;
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "{label} DM must reject user who was deactivated while waiting on users lock"
        );
        let body = to_bytes(resp.into_body(), usize::MAX).await?;
        let json: Value = serde_json::from_slice(&body)?;
        assert_eq!(
            json["error"], "Account is deactivated",
            "{label} deactivation must match the auth-time error"
        );

        let mut check_tx = db.transaction().await?;
        let created = crate::test_db::query(
            &mut check_tx,
            "SELECT json_build_object('id', id)::text FROM channels WHERE id = $1",
            &[dm_id.as_str()],
        )
        .await?;
        check_tx.commit().await?;
        assert!(
            created.is_empty(),
            "{label} DM channel {dm_id} must not be created after concurrent deactivation"
        );
    }

    Ok(())
}

#[tokio::test]
async fn encrypted_dm_reentry_serializes_with_concurrent_member_leave() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    // 競合テストは blocker のトランザクションで 1 接続を保持したまま API 要求を出す。
    let db = backend::db::init_db_with_pool(&config.database_url, 4).await?;
    let state = AppState::new(db.clone(), config.clone());
    let app = create_router(state.clone());
    let actor = uuid::Uuid::new_v4().to_string();
    let target = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &actor, "leave_race_actor").await?;
    create_test_user(&state, &target, "leave_race_target").await?;

    let dm_payload = json!({"target_user_ids": [&target], "encrypted": true});
    let create = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", &actor)
        .body(Body::from(dm_payload.to_string()))?;
    let response = app.clone().oneshot(create).await?;
    assert_eq!(response.status(), StatusCode::OK);
    let body = to_bytes(response.into_body(), usize::MAX).await?;
    let channel_id = serde_json::from_slice::<Value>(&body)?["data"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // 退出 (leave_channel の channels FOR UPDATE) と暗号化 DM の再オープン
    // (メンバーロック後に取る channels FOR NO KEY UPDATE) を同じチャンネル行で
    // 直列化する。まず blocker の FOR UPDATE で止め、退出が待ち行列の先頭に並ん
    // だことを確認してから再オープンを出す。
    let (mut blocker_connection, blocker_driver) =
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls).await?;
    tokio::spawn(blocker_driver);
    let blocker_pid: i32 = blocker_connection
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let blocker = blocker_connection.transaction().await?;
    blocker
        .query_one(
            "SELECT id FROM channels WHERE id = $1 FOR UPDATE",
            &[&channel_id],
        )
        .await?;

    let leave = {
        let app = app.clone();
        let path = format!("/api/channels/{channel_id}/leave");
        let target = target.clone();
        tokio::spawn(async move {
            let request = Request::builder()
                .method("POST")
                .uri(path)
                .header("X-Dev-User", &target)
                .body(Body::empty())
                .unwrap();
            app.oneshot(request).await.unwrap()
        })
    };
    let (observer, observer_driver) = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        tokio_postgres::connect(&config.database_url, tokio_postgres::NoTls),
    )
    .await??;
    tokio::spawn(observer_driver);
    // 待ちの枝は先に並んだ要求 (soft blocker) を直接待つこともあるため、blocker か
    // らの再帰的な待ちの連鎖で探す。
    let chain = "WITH RECURSIVE chain AS ( \
         SELECT pid, COALESCE(query, '') AS query, 0 AS depth \
         FROM pg_stat_activity WHERE pid = $1 \
         UNION ALL \
         SELECT a.pid, COALESCE(a.query, ''), c.depth + 1 \
         FROM pg_stat_activity a \
         JOIN chain c ON c.depth < 8 AND c.pid = ANY(pg_blocking_pids(a.pid)) \
     ) SELECT query FROM chain WHERE depth > 0";
    // 退出が blocker の channels FOR UPDATE で待つまで確認する。待つ前に応答して
    // しまったら並行性の前提が崩れている。
    let leave_waiting = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let rows = observer.query(chain, &[&blocker_pid]).await?;
            let queries: Vec<String> = rows.iter().map(|row| row.get(0)).collect();
            let waiting = queries.iter().any(|query| {
                query.contains("channels")
                    && query.contains("FOR UPDATE")
                    && !query.contains("FOR NO KEY UPDATE")
            });
            if waiting {
                break Ok::<(), anyhow::Error>(());
            }
            if leave.is_finished() {
                break Err(anyhow::anyhow!(
                    "leave finished before waiting on the channel row: {queries:?}"
                ));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    // タイムアウト (Elapsed) だけでなく、待機ループ自体のエラー (leave の早期完了や
    // observer.query の失敗) も同じ診断・abort・ロールバック枝に流す。
    let leave_waiting = leave_waiting
        .map_err(anyhow::Error::from)
        .and_then(|inner| inner);
    if let Err(error) = leave_waiting {
        let sessions = match tokio::time::timeout(
            std::time::Duration::from_secs(3),
            observer.query(
                "SELECT format('%s|%s|%s|%s', pid, coalesce(wait_event_type, ''), query, pg_blocking_pids(pid)) \
                 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
                &[],
            ),
        )
        .await
        {
            Ok(Ok(rows)) => rows
                .iter()
                .map(|row| row.get::<_, String>(0))
                .collect::<Vec<_>>()
                .join("; "),
            Ok(Err(error)) => format!("session dump failed: {error}"),
            Err(_) => "session dump timed out after 3s".to_string(),
        };
        leave.abort();
        blocker.rollback().await?;
        anyhow::bail!(
            "leave never waited on the blocker's channel row: {error:?}; sessions: {sessions}"
        );
    }

    // 退出が待ち行列の先頭に並んだことを確認してから再オープンを出す。この順序で、
    // 再オープンの所属の読み取りは必ず退出の確定より後になる。
    let reopen = {
        let app = app.clone();
        let actor = actor.clone();
        let payload = dm_payload.clone();
        tokio::spawn(async move {
            let request = Request::builder()
                .method("POST")
                .uri("/api/dms")
                .header("content-type", "application/json")
                .header("X-Dev-User", &actor)
                .body(Body::from(payload.to_string()))
                .unwrap();
            app.oneshot(request).await.unwrap()
        })
    };
    // 再オープンも、blocker からの再帰的な待ちの連鎖の中でチャンネルの行
    // (FOR NO KEY UPDATE) を待つまで確認する。ロックなしで所属を読んでいたら、
    // blocker の解放を待たずに先へ進んでしまう。
    let reopen_waiting = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let rows = observer.query(chain, &[&blocker_pid]).await?;
            let queries: Vec<String> = rows.iter().map(|row| row.get(0)).collect();
            let waiting = queries
                .iter()
                .any(|query| query.contains("channels") && query.contains("FOR NO KEY UPDATE"));
            if waiting {
                break Ok::<(), anyhow::Error>(());
            }
            if leave.is_finished() || reopen.is_finished() {
                break Err(anyhow::anyhow!(
                    "leave/reopen finished before reopen waited on the channel row: {queries:?}"
                ));
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await;
    // タイムアウト (Elapsed) だけでなく、待機ループ自体のエラー (leave/reopen の
    // 早期完了や observer.query の失敗) も同じ診断・abort・ロールバック枝に流す。
    let reopen_waiting = reopen_waiting
        .map_err(anyhow::Error::from)
        .and_then(|inner| inner);
    if let Err(error) = reopen_waiting {
        let sessions = match tokio::time::timeout(
            std::time::Duration::from_secs(3),
            observer.query(
                "SELECT format('%s|%s|%s|%s', pid, coalesce(wait_event_type, ''), query, pg_blocking_pids(pid)) \
                 FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
                &[],
            ),
        )
        .await
        {
            Ok(Ok(rows)) => rows
                .iter()
                .map(|row| row.get::<_, String>(0))
                .collect::<Vec<_>>()
                .join("; "),
            Ok(Err(error)) => format!("session dump failed: {error}"),
            Err(_) => "session dump timed out after 3s".to_string(),
        };
        leave.abort();
        reopen.abort();
        blocker.rollback().await?;
        anyhow::bail!(
            "reopen never waited on the channel row behind leave: {error:?}; sessions: {sessions}"
        );
    }

    blocker.commit().await?;
    let (leave_response, reopen_response) =
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            tokio::join!(leave, reopen)
        })
        .await
        .map_err(|_| {
            // どちらかが止まったままの場合はロック順が崩れている（デッドロック）。
            anyhow::anyhow!("leave and reopen did not finish; the lock order deadlocked")
        })?;
    assert_eq!(
        leave_response?.status(),
        StatusCode::OK,
        "the concurrent leave must complete cleanly"
    );
    assert_eq!(
        reopen_response?.status(),
        StatusCode::OK,
        "the encrypted DM re-entry must complete cleanly"
    );

    // 退出が先に確定しているので、その後でチャンネルの行を取った再オープンは
    // 所属を読み直して抜けた target を戻す。修復の再オープンなしで、両者が
    // 所属に戻っていなければならない。
    let members: i64 = observer
        .query_one(
            "SELECT count(*) FROM channel_user cu JOIN channels c ON c.id = cu.channel_id \
             WHERE c.id = $1 AND cu.user_id IN ($2, $3) AND c.deleted_at IS NULL",
            &[&channel_id, &actor, &target],
        )
        .await?
        .get(0);
    assert_eq!(
        members, 2,
        "the serialized leave and reopen alone must restore both DM members"
    );
    Ok(())
}

async fn post_dm(
    app: &axum::Router,
    user: &str,
    payload: Value,
) -> anyhow::Result<(StatusCode, Value)> {
    let req = Request::builder()
        .method("POST")
        .uri("/api/dms")
        .header("content-type", "application/json")
        .header("X-Dev-User", user)
        .body(Body::from(payload.to_string()))?;
    let resp = app.clone().oneshot(req).await?;
    let status = resp.status();
    let body = to_bytes(resp.into_body(), usize::MAX).await?;
    Ok((status, serde_json::from_slice(&body)?))
}

/// 自分自身との DM（メモ用）は 1 人 1 つで、メンバーは自分だけ。退出しても同じチャンネルに戻れる。
#[tokio::test]
async fn test_self_dm_is_unique_and_reopens() -> anyhow::Result<()> {
    let (app, state) = setup_app().await?;
    let alice = uuid::Uuid::new_v4().to_string();
    let bob = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &alice, "alice_self").await?;
    create_test_user(&state, &bob, "bob_self").await?;

    let payload = json!({"target_user_ids": [&alice]});
    let (status, first) = post_dm(&app, &alice, payload.clone()).await?;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["data"]["is_dm"], true);
    assert_eq!(first["data"]["channel_name"], format!("dm:{alice}:{alice}"));
    let channel_id = first["data"]["id"].as_str().unwrap().to_string();

    // 2 回目は同じチャンネル（重複しない）。
    let (status, second) = post_dm(&app, &alice, payload.clone()).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(second["data"]["id"], channel_id);
    assert!(second["txid"].is_null());

    // 他のユーザーのセルフ DM は別のチャンネル。
    let (status, other) = post_dm(&app, &bob, json!({"target_user_ids": [&bob]})).await?;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(other["data"]["id"], channel_id);

    // メンバーは自分 1 人だけ。
    let mut db = state.db.clone();
    let rows = toasty::sql::query("SELECT user_id FROM channel_user WHERE channel_id = $1")
        .bind(channel_id.clone())
        .exec(&mut db)
        .await?;
    assert_eq!(rows.len(), 1);

    // 退出しても、作り直さず同じチャンネルへ戻る。
    let leave = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{channel_id}/leave"))
        .header("X-Dev-User", &alice)
        .body(Body::empty())?;
    assert_eq!(app.clone().oneshot(leave).await?.status(), StatusCode::OK);
    let (status, reopened) = post_dm(&app, &alice, payload).await?;
    assert_eq!(status, StatusCode::OK, "{reopened}");
    assert_eq!(reopened["data"]["id"], channel_id);
    let rows = toasty::sql::query("SELECT user_id FROM channel_user WHERE channel_id = $1")
        .bind(channel_id)
        .exec(&mut db)
        .await?;
    assert_eq!(rows.len(), 1);

    // 自分を含むグループは、従来どおり作れない。
    let (status, _) = post_dm(&app, &alice, json!({"target_user_ids": [&alice, &bob]})).await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    Ok(())
}

/// 暗号化したセルフ DM は既存の平文セルフ DM をそのまま暗号化に切り替え、平文要求でも同じチャンネルを返す。
#[tokio::test]
async fn test_self_dm_unifies_plaintext_and_encrypted() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    let db = backend::db::init_db_with_pool(&config.database_url, 4).await?;
    let state = AppState::new(db.clone(), config);
    let app = create_router(state.clone());
    let alice = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &alice, "alice_self_e2ee").await?;

    let (status, plain) = post_dm(&app, &alice, json!({"target_user_ids": [&alice]})).await?;
    assert_eq!(status, StatusCode::OK, "{plain}");
    let plain_id = plain["data"]["id"].as_str().unwrap().to_string();

    let enc_payload = json!({"target_user_ids": [&alice], "encrypted": true});
    let (status, enc) = post_dm(&app, &alice, enc_payload.clone()).await?;
    assert_eq!(status, StatusCode::OK, "{enc}");
    assert_eq!(enc["data"]["encrypted"], true);
    assert_eq!(enc["data"]["channel_name"], format!("edm:{alice}:{alice}"));
    assert_eq!(enc["data"]["id"], plain_id);
    assert_eq!(enc["data"]["membership_epoch"], 1);

    let (status, again) = post_dm(&app, &alice, enc_payload).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["data"]["id"], plain_id);

    // 暗号化済みのセルフ DM に対して平文を求めても、新しい平文 DM は作らず同じ暗号化 DM を返す。
    let (status, plain_after) = post_dm(&app, &alice, json!({"target_user_ids": [&alice]})).await?;
    assert_eq!(status, StatusCode::OK, "{plain_after}");
    assert_eq!(plain_after["data"]["id"], plain_id);
    assert_eq!(plain_after["data"]["encrypted"], true);

    // 退出したあと平文で開き直しても、元の暗号化セルフ DM に戻り epoch が増える。
    let leave = Request::builder()
        .method("POST")
        .uri(format!("/api/channels/{plain_id}/leave"))
        .header("X-Dev-User", &alice)
        .body(Body::empty())?;
    assert_eq!(app.clone().oneshot(leave).await?.status(), StatusCode::OK);
    let (status, reopened) = post_dm(&app, &alice, json!({"target_user_ids": [&alice]})).await?;
    assert_eq!(status, StatusCode::OK, "{reopened}");
    assert_eq!(reopened["data"]["id"], plain_id);
    assert_eq!(reopened["data"]["encrypted"], true);
    assert_eq!(reopened["data"]["membership_epoch"], 3);
    Ok(())
}

/// Slack 連携移行などで DM 名の 2 人と異なる実メンバーが `channel_user` にいる場合でも、
/// 実メンバー全員をロックし直して安全に暗号化へ切り替えられる。
#[tokio::test]
async fn test_encrypting_dm_locks_actual_migrated_members() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    dotenvy::from_filename("../.env").ok();
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.e2ee_encrypted_channels_enabled = true;
    let mut db = backend::db::init_db_with_pool(&config.database_url, 4).await?;
    let state = AppState::new(db.clone(), config);
    let app = create_router(state.clone());

    let alice = uuid::Uuid::new_v4().to_string();
    let placeholder = uuid::Uuid::new_v4().to_string();
    let migrated = uuid::Uuid::new_v4().to_string();
    create_test_user(&state, &alice, "alice_slack_dm").await?;
    create_test_user(&state, &placeholder, "placeholder_slack_dm").await?;
    create_test_user(&state, &migrated, "migrated_slack_dm").await?;

    let (status, plain) = post_dm(&app, &alice, json!({"target_user_ids": [&placeholder]})).await?;
    assert_eq!(status, StatusCode::OK, "{plain}");
    let channel_id = plain["data"]["id"].as_str().unwrap().to_string();

    // Slack 連携移行後を模擬し、dm:{alice}:{placeholder} の所属を placeholder から migrated へ移す。
    toasty::sql::statement("DELETE FROM channel_user WHERE channel_id = $1 AND user_id = $2")
        .bind(channel_id.as_str())
        .bind(placeholder.as_str())
        .exec(&mut db)
        .await?;
    toasty::sql::statement(
        "INSERT INTO channel_user (channel_id, user_id, joined_at) VALUES ($1, $2, NOW())",
    )
    .bind(channel_id.as_str())
    .bind(migrated.as_str())
    .exec(&mut db)
    .await?;

    let (status, enc) = post_dm(
        &app,
        &alice,
        json!({"target_user_ids": [&placeholder], "encrypted": true}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{enc}");
    assert_eq!(enc["data"]["id"], channel_id);
    assert_eq!(enc["data"]["encrypted"], true);
    assert_eq!(enc["data"]["membership_epoch"], 1);
    Ok(())
}
