#[path = "support/thread_db.rs"]
mod thread_db;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use backend::{auth::DEFAULT_DEV_USER_ID, db::init_db, routes::create_router, state::AppState};
use serde_json::{Value, json};
use tower::ServiceExt;

const PATH: &str = "/api/workspace/theme-topics";

async fn send(
    app: &Router,
    user: &str,
    method: &str,
    path: &str,
    body: Value,
) -> anyhow::Result<(StatusCode, Value)> {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("X-Dev-User", user)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))?,
        )
        .await?;
    let status = response.status();
    let body = to_bytes(response.into_body(), 64 * 1024).await?;
    Ok((status, serde_json::from_slice(&body)?))
}

#[tokio::test]
async fn registry_is_shared_and_only_administrators_can_write() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();
    let fixture = thread_db::ThreadDb::new().await?;
    let config = fixture.config.clone();
    let db = init_db(&config.database_url).await?;
    let mut restricted = config.clone();
    restricted.dev_auth_enabled = false;
    let restricted = create_router(AppState::new(db.clone(), restricted));
    let app = create_router(AppState::new(db, config));
    let admin = DEFAULT_DEV_USER_ID;
    let member = "00000000-0000-4000-8000-000000000002";
    let blank = json!({"topics":[]});
    assert_eq!(
        send(&app, member, "GET", PATH, Value::Null).await?,
        (StatusCode::OK, blank.clone())
    );

    // A validator from an earlier authenticated response cannot bypass authentication.
    let denied = restricted
        .oneshot(
            Request::builder()
                .uri(PATH)
                .header("if-none-match", "*")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(denied.headers()["cache-control"], "private, no-store");

    let updated = json!({"topics":[
        {"prefix":"z-","name":"ハイフン"},
        {"prefix":"z_","name":"アンダースコア"},
        {"prefix":"z","name":"共通"},
        {"prefix":"z-ui","name":"UI"},
        {"prefix":"general","name":"予約名を含むプレフィックス"},
        {"prefix":"界".repeat(80),"name":"最大長"}
    ]});
    assert_eq!(
        send(&app, member, "PATCH", PATH, updated.clone()).await?.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send(&app, admin, "PATCH", PATH, updated.clone()).await?,
        (StatusCode::OK, updated.clone())
    );
    let bad_topics = [
        json!([{"prefix":"z_", "name":"一"}, {"prefix":"z_", "name":"二"}]),
        json!([{"prefix":" z_", "name":"一"}]),
        json!([{"prefix":"z_\n", "name":"一"}]),
        json!([{"prefix":"", "name":"一"}]),
        json!([{"prefix":"invalid:prefix", "name":"一"}]),
        json!([{"prefix":"界".repeat(81), "name":"一"}]),
        json!([{"prefix":"valid", "name":" "}]),
        json!([{"prefix":"valid", "name":"a\nb"}]),
    ];
    for topics in bad_topics {
        assert_eq!(
            send(&app, admin, "PATCH", PATH, json!({"topics":topics}))
                .await?
                .0,
            StatusCode::BAD_REQUEST
        );
    }

    // A write through the existing workspace API does not replace the registry.
    assert_eq!(
        send(
            &app,
            admin,
            "PATCH",
            "/api/workspace",
            json!({"preferences":{"locale":"ja"}})
        )
        .await?
        .0,
        StatusCode::OK
    );
    assert_eq!(
        send(&app, member, "GET", PATH, Value::Null).await?,
        (StatusCode::OK, updated)
    );
    assert_eq!(
        send(&app, admin, "PATCH", PATH, blank.clone()).await?,
        (StatusCode::OK, blank)
    );
    fixture.cleanup().await?;
    Ok(())
}
