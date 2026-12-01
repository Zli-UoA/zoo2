use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use backend::{
    config::Config,
    db::init_db,
    models::{PushSubscription, now_utc_millis},
    routes::create_router,
    state::AppState,
};
use serde_json::json;
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
async fn push_routes_require_auth_and_unsubscribe_only_the_owner() -> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let mut secured = config.clone();
    secured.dev_auth_enabled = false;
    let secured_app = create_router(AppState::new(db.clone(), secured));
    let app = create_router(AppState::new(db.clone(), config));
    let alice = Uuid::new_v4().to_string();
    let bob = Uuid::new_v4().to_string();
    for user in [&alice, &bob] {
        let response = app.clone().oneshot(Request::builder().method("POST").uri("/api/users")
            .header("content-type", "application/json")
            .body(Body::from(json!({"id":user,"user_name":format!("push_{user}"),"display_name":"Push Test"}).to_string()))?).await?;
        assert_eq!(response.status(), StatusCode::OK);
    }
    for (method, path) in [
        ("GET", "/api/push/config"),
        ("POST", "/api/push/subscriptions"),
        ("DELETE", "/api/push/subscriptions"),
    ] {
        let response = secured_app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({"endpoint":"https://fcm.googleapis.com/test"}).to_string(),
                    ))?,
            )
            .await?;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let endpoint = format!("https://fcm.googleapis.com/test/{}", Uuid::new_v4());
    use sha2::{Digest, Sha256};
    let id = Sha256::digest(endpoint.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    PushSubscription::create()
        .id(id.as_str())
        .user_id(alice.as_str())
        .endpoint(endpoint.as_str())
        .created_at(now_utc_millis())
        .exec(&mut db)
        .await?;
    let request = |user: &str| {
        Request::builder()
            .method("DELETE")
            .uri("/api/push/subscriptions")
            .header("X-Dev-User", user)
            .header("content-type", "application/json")
            .body(Body::from(json!({"endpoint":endpoint}).to_string()))
            .unwrap()
    };
    let response = app.clone().oneshot(request(&bob)).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        PushSubscription::filter(PushSubscription::fields().id().eq(id.as_str()))
            .first()
            .exec(&mut db)
            .await?
            .is_some()
    );
    for _ in 0..2 {
        let response = app.clone().oneshot(request(&alice)).await?;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            PushSubscription::filter(PushSubscription::fields().id().eq(id.as_str()))
                .first()
                .exec(&mut db)
                .await?
                .is_none()
        );
    }
    Ok(())
}

#[tokio::test]
async fn registration_respects_server_configuration_and_endpoint_ownership() -> anyhow::Result<()> {
    use axum::body::to_bytes;
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config));
    let users = [Uuid::new_v4().to_string(), Uuid::new_v4().to_string()];
    for user in &users {
        let response = app.clone().oneshot(Request::builder().method("POST").uri("/api/users")
            .header("content-type", "application/json")
            .body(Body::from(json!({"id":user,"user_name":format!("push_{user}"),"display_name":"Push Test"}).to_string()))?).await?;
        assert_eq!(response.status(), StatusCode::OK);
    }
    let configured = backend::push::PushConfig::from_env()?.is_some();
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/push/config")
                .header("X-Dev-User", &users[0])
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let body: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await?)?;
    assert_eq!(body["publicKey"].is_string(), configured);
    let endpoint = format!("https://fcm.googleapis.com/test/{}", Uuid::new_v4());
    let (receiver, auth) = ece::generate_keypair_and_auth_secret()?;
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let keys = json!({"p256dh": URL_SAFE_NO_PAD.encode(receiver.pub_as_raw()?), "auth": URL_SAFE_NO_PAD.encode(auth)});
    let request = |user: &str, endpoint: &str| {
        Request::builder()
            .method("POST")
            .uri("/api/push/subscriptions")
            .header("X-Dev-User", user)
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"endpoint":endpoint,"keys":keys}).to_string(),
            ))
            .unwrap()
    };
    let invalid = app
        .clone()
        .oneshot(request(&users[0], "https://127.0.0.1/private"))
        .await?;
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    for _ in 0..2 {
        let response = app.clone().oneshot(request(&users[0], &endpoint)).await?;
        assert_eq!(
            response.status(),
            if configured {
                StatusCode::OK
            } else {
                StatusCode::BAD_REQUEST
            }
        );
        if configured {
            let saved = PushSubscription::filter(
                PushSubscription::fields().endpoint().eq(endpoint.as_str()),
            )
            .first()
            .exec(&mut db)
            .await?
            .unwrap();
            assert_eq!(saved.p256dh.as_deref(), keys["p256dh"].as_str());
            assert_eq!(saved.auth_secret.as_deref(), keys["auth"].as_str());
        }
    }
    let response = app.clone().oneshot(request(&users[1], &endpoint)).await?;
    assert_eq!(
        response.status(),
        if configured {
            StatusCode::CONFLICT
        } else {
            StatusCode::BAD_REQUEST
        }
    );
    Ok(())
}

#[tokio::test]
async fn native_devices_use_the_existing_authenticated_registration_and_owner_only_removal()
-> anyhow::Result<()> {
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    let mut db = init_db(&config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), config.clone()));
    config.dev_auth_enabled = false;
    let secured = create_router(AppState::new(db.clone(), config));
    let users = [Uuid::new_v4().to_string(), Uuid::new_v4().to_string()];
    for user in &users {
        let response = app.clone().oneshot(Request::builder().method("POST").uri("/api/users")
            .header("content-type", "application/json")
            .body(Body::from(json!({"id":user,"user_name":format!("native_{user}"),"display_name":"Native Test"}).to_string()))?).await?;
        assert_eq!(response.status(), StatusCode::OK);
    }
    let endpoint = format!("fcm:test-device-token:{}", Uuid::new_v4());
    let request = |user: Option<&str>, endpoint: &str| {
        let mut builder = Request::builder()
            .method("POST")
            .uri("/api/push/subscriptions")
            .header("content-type", "application/json");
        if let Some(user) = user {
            builder = builder.header("X-Dev-User", user);
        }
        builder
            .body(Body::from(
                json!({"transport":"fcm","endpoint":endpoint}).to_string(),
            ))
            .unwrap()
    };
    assert_eq!(
        secured.oneshot(request(None, &endpoint)).await?.status(),
        StatusCode::UNAUTHORIZED
    );
    let configured = backend::push::fcm::FcmConfig::from_env()?.is_some();
    for _ in 0..2 {
        assert_eq!(
            app.clone()
                .oneshot(request(Some(&users[0]), &endpoint))
                .await?
                .status(),
            if configured {
                StatusCode::OK
            } else {
                StatusCode::BAD_REQUEST
            }
        );
    }
    assert_eq!(
        app.clone()
            .oneshot(request(Some(&users[1]), &endpoint))
            .await?
            .status(),
        if configured {
            StatusCode::CONFLICT
        } else {
            StatusCode::BAD_REQUEST
        }
    );
    for endpoint in ["fcm:token:invalid-binding", "https://127.0.0.1/private"] {
        assert_eq!(
            app.clone()
                .oneshot(request(Some(&users[0]), endpoint))
                .await?
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    if configured {
        let calls = format!("{endpoint}:dm-calls");
        let put = |endpoint: &str| {
            let mut req = request(Some(&users[0]), endpoint);
            *req.method_mut() = axum::http::Method::PUT;
            req
        };
        // Simulate a conflicting insert after the old endpoint is provisionally removed.
        assert_eq!(
            app.clone()
                .oneshot(request(Some(&users[1]), &calls))
                .await?
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            app.clone().oneshot(put(&calls)).await?.status(),
            StatusCode::CONFLICT
        );
        assert!(
            PushSubscription::filter(PushSubscription::fields().endpoint().eq(endpoint.as_str()))
                .first()
                .exec(&mut db)
                .await?
                .is_some()
        );
        PushSubscription::filter(PushSubscription::fields().endpoint().eq(calls.as_str()))
            .delete()
            .exec(&mut db)
            .await?;

        for _ in 0..19 {
            let other = format!("fcm:test-device-token:{}", Uuid::new_v4());
            assert_eq!(
                app.clone()
                    .oneshot(request(Some(&users[0]), &other))
                    .await?
                    .status(),
                StatusCode::OK
            );
        }
        let (first, retry) = tokio::join!(
            app.clone().oneshot(put(&calls)),
            app.clone().oneshot(put(&calls)),
        );
        assert_eq!(first?.status(), StatusCode::OK);
        assert_eq!(retry?.status(), StatusCode::OK);
        assert_eq!(
            app.clone().oneshot(put(&endpoint)).await?.status(),
            StatusCode::OK
        );
        assert!(
            PushSubscription::filter(PushSubscription::fields().endpoint().eq(calls.as_str()))
                .first()
                .exec(&mut db)
                .await?
                .is_none()
        );
    }
    if configured {
        let saved =
            PushSubscription::filter(PushSubscription::fields().endpoint().eq(endpoint.as_str()))
                .first()
                .exec(&mut db)
                .await?
                .unwrap();
        assert!(saved.p256dh.is_none());
        assert!(saved.auth_secret.is_none());
        for user in [&users[1], &users[0]] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("DELETE")
                        .uri("/api/push/subscriptions")
                        .header("content-type", "application/json")
                        .header("X-Dev-User", user)
                        .body(Body::from(json!({"endpoint":endpoint}).to_string()))?,
                )
                .await?;
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                PushSubscription::filter(PushSubscription::fields().id().eq(saved.id.as_str()))
                    .first()
                    .exec(&mut db)
                    .await?
                    .is_some(),
                user != &users[0]
            );
        }
    }
    Ok(())
}
