use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use backend::{config::Config, db::init_db, routes::create_router, state::AppState};
use serde_json::{Value, json};
use tower::ServiceExt;

#[tokio::test]
async fn integration_status_requires_an_administrator_and_exposes_only_status() -> anyhow::Result<()>
{
    let mut config = Config::from_env();
    config.dev_auth_enabled = true;
    config.slack.client_id = Some("dummy-client-id".into());
    config.slack.client_secret = Some("dummy-client-secret".into());
    config.slack.oauth_redirect_url = Some("https://example.test/api/slack/oauth/callback".into());
    config.slack.token_encryption_key = Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into());

    let mut db = init_db(&config.database_url).await?;
    let member = uuid::Uuid::new_v4().to_string();
    let admin = uuid::Uuid::new_v4().to_string();
    for id in [&member, &admin] {
        toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$1)")
            .bind(id.as_str())
            .exec(&mut db)
            .await?;
    }
    toasty::sql::statement("INSERT INTO user_role(user_id,role_id) VALUES($1,'role_admin')")
        .bind(admin.as_str())
        .exec(&mut db)
        .await?;

    toasty::sql::statement(
        "INSERT INTO slack_import_jobs(id,created_by,status,file_name,file_size,storage_key)
         SELECT $1 || ':' || n, $1, 'analyzing', 'sample.zip', 1, 'unused'
         FROM generate_series(1,101) AS n",
    )
    .bind(admin.as_str())
    .exec(&mut db)
    .await?;

    let app = create_router(AppState::new(db.clone(), config));
    let request = |user: &str| {
        Request::get("/api/integrations/status")
            .header("x-dev-user", user)
            .body(Body::empty())
    };
    assert_eq!(
        app.clone().oneshot(request(&member)?).await?.status(),
        StatusCode::FORBIDDEN
    );

    let response = app.oneshot(request(&admin)?).await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let data: Vec<Value> = serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?;
    toasty::sql::statement("DELETE FROM slack_import_jobs WHERE created_by=$1")
        .bind(admin.as_str())
        .exec(&mut db)
        .await?;
    assert!(data.iter().any(|entry| entry["id"] == "activitypub"));
    assert!(data.contains(&json!({
        "id": "slack",
        "name": "Slack",
        "enabled": true,
        "configured": true,
        "worker_mode": "embedded",
        "queue": { "due": 100, "capped": true }
    })));
    Ok(())
}
