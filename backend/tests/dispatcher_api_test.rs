//! backend → dispatcher の内部 API（challenge 検証の委譲）。DB は使わない。
use axum::Router;
use backend::{apps::dispatcher_api, error::AppError};

async fn serve(token: &str) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = dispatcher_api::router(token);
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

#[tokio::test]
async fn dispatcher_errors_reach_the_caller_with_the_right_class() {
    let base = serve("shared-token").await;
    // 非 https は dispatcher 側の検証で 400 になり、そのまま BadRequest として返る。
    let err = dispatcher_api::verify_via(
        &base,
        "shared-token",
        citadel_apps::test_support::signed_verification("http://example.com/hook", "sig"),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, AppError::BadRequest(_)), "{err:?}");
    // トークン不一致は設定ミスとして扱い、外には詳細を出さない。
    let err = dispatcher_api::verify_via(
        &base,
        "wrong",
        citadel_apps::test_support::signed_verification("https://example.com/hook", "sig"),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(&err, AppError::ServiceUnavailable(m) if m.contains("misconfigured")),
        "{err:?}"
    );
}

#[tokio::test]
async fn unreachable_or_disabled_dispatcher_is_service_unavailable() {
    let err = dispatcher_api::verify_via(
        "http://127.0.0.1:1",
        "shared-token",
        citadel_apps::test_support::signed_verification("https://example.com/hook", "sig"),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, AppError::ServiceUnavailable(_)), "{err:?}");
    // DISPATCHER_TOKEN が空なら内部 API の route 自体が無い（404 → 利用不可扱い）。
    let base = serve("").await;
    let err = dispatcher_api::verify_via(
        &base,
        "",
        citadel_apps::test_support::signed_verification("https://example.com/hook", "sig"),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, AppError::ServiceUnavailable(_)), "{err:?}");
}

#[tokio::test]
async fn authentication_comes_before_body_parsing() {
    let base = serve("shared-token").await;
    let client = reqwest::Client::new();
    // トークン無しなら、本文が壊れていても 401（形で情報を漏らさない）。本文が上限を超えると、
    // ハンドラの前に 413 になる（下の最後のケース）。
    let bad = client
        .post(format!("{base}/internal/verify-endpoint/signed"))
        .body("not json")
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 401);
    // 認証後の壊れた本文は 400。
    let bad = client
        .post(format!("{base}/internal/verify-endpoint/signed"))
        .bearer_auth("shared-token")
        .body("not json")
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 400);
    // 本文の上限（16KiB）を超えると、トークンの有無にかかわらず 413。
    let big_unauthenticated = client
        .post(format!("{base}/internal/verify-endpoint/signed"))
        .body(vec![b'x'; 64 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(big_unauthenticated.status(), 413);
    let big = client
        .post(format!("{base}/internal/verify-endpoint/signed"))
        .bearer_auth("shared-token")
        .body(vec![b'x'; 64 * 1024])
        .send()
        .await
        .unwrap();
    assert_eq!(big.status(), 413);
}

#[tokio::test]
async fn delegation_carries_the_signed_challenge_without_the_key() {
    let router = Router::new().route(
        "/internal/verify-endpoint/signed",
        axum::routing::post(
            |axum::Json(body): axum::Json<serde_json::Value>| async move {
                let signed = &body["signed"];
                let payload: serde_json::Value =
                    serde_json::from_str(signed["body"].as_str().unwrap()).unwrap();
                assert_eq!(payload["type"], "url_verification");
                assert!(
                    payload["challenge"]
                        .as_str()
                        .unwrap()
                        .starts_with("zoo_challenge_")
                );
                assert!(signed["timestamp"].as_str().unwrap().parse::<i64>().is_ok());
                assert_eq!(signed["signature"].as_str().unwrap().len(), 67);
                assert!(!body.to_string().contains("fixture-secret-key"));
                axum::http::StatusCode::OK
            },
        ),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let request = citadel_apps::test_support::signed_verification(
        "https://example.com/hook",
        "fixture-secret-key",
    );
    dispatcher_api::verify_via(&base, "shared-token", request)
        .await
        .unwrap();
}
