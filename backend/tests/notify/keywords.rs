use super::*;
use buffa::Message;
use zoo_rpc::proto::zoo::keywords::v1::{
    GetNotificationKeywordsRequest, GetNotificationKeywordsResponse, NotificationKeyword,
    UpdateNotificationKeywordRequest, UpdateNotificationKeywordResponse,
    update_notification_keyword_request::Change,
};

fn keyword(text: &str, in_app_only: bool) -> NotificationKeyword {
    NotificationKeyword {
        keyword: text.into(),
        in_app_only,
        ..Default::default()
    }
}

async fn rpc(
    app: &Router,
    user: &str,
    change: Option<Change>,
    expected: StatusCode,
) -> anyhow::Result<Vec<NotificationKeyword>> {
    let updating = change.is_some();
    let changing_delivery = matches!(change, Some(Change::SetDelivery(_)));
    let (method, body) = if updating {
        (
            "UpdateNotificationKeyword",
            UpdateNotificationKeywordRequest {
                change,
                ..Default::default()
            }
            .encode_to_vec(),
        )
    } else {
        (
            "GetNotificationKeywords",
            GetNotificationKeywordsRequest::default().encode_to_vec(),
        )
    };
    let response = app
        .clone()
        .oneshot(
            Request::post(format!("/api/rpc/zoo.keywords.v1.KeywordService/{method}"))
                .header("Content-Type", "application/proto")
                .header("Connect-Protocol-Version", "1")
                .header("X-Dev-User", user)
                .body(Body::from(body))?,
        )
        .await?;
    assert_eq!(response.status(), expected);
    if !expected.is_success() {
        if changing_delivery {
            let bytes = to_bytes(response.into_body(), 4096).await?;
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes)?["code"],
                "failed_precondition"
            );
        }
        return Ok(vec![]);
    }
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    let bytes = to_bytes(response.into_body(), 4096).await?;
    Ok(if updating {
        UpdateNotificationKeywordResponse::decode_from_slice(&bytes)?.keywords
    } else {
        GetNotificationKeywordsResponse::decode_from_slice(&bytes)?.keywords
    })
}

async fn add(
    app: &Router,
    user: &str,
    text: &str,
    in_app_only: bool,
) -> anyhow::Result<Vec<NotificationKeyword>> {
    rpc(
        app,
        user,
        Some(Change::Add(Box::new(keyword(text, in_app_only)))),
        StatusCode::OK,
    )
    .await
}

#[tokio::test]
async fn account_changes_are_private_idempotent_and_preserve_other_devices_edits()
-> anyhow::Result<()> {
    let fixture = thread_db::ThreadDb::new().await?;
    let db = init_db(&fixture.config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), fixture.config.clone()));
    let user = create_user(&app, "aya").await?;
    let other = create_user(&app, "other").await?;
    let mut production = fixture.config.clone();
    production.dev_auth_enabled = false;
    let guarded = create_router(AppState::new(db.clone(), production));
    let delete = Change::Remove("見学".into());
    let edit = Change::SetDelivery(Box::new(keyword("見学", false)));
    rpc(&guarded, &user, None, StatusCode::UNAUTHORIZED).await?;
    rpc(
        &guarded,
        &user,
        Some(Change::Add(Box::new(keyword("漏洩", true)))),
        StatusCode::UNAUTHORIZED,
    )
    .await?;
    assert!(rpc(&app, &user, None, StatusCode::OK).await?.is_empty());

    let device = create_router(AppState::new(db, fixture.config.clone()));
    tokio::try_join!(
        add(&app, &user, "　見学 ", true),
        add(&device, &user, "Zoo", false)
    )?;
    let saved = add(&device, &user, "見学", false).await?;
    assert_eq!(saved.len(), 2);
    assert!(saved.contains(&keyword("見学", true)));
    assert!(saved.contains(&keyword("Zoo", false)));
    assert_eq!(rpc(&app, &user, None, StatusCode::OK).await?, saved);
    assert!(
        rpc(&app, &other, Some(delete.clone()), StatusCode::OK)
            .await?
            .is_empty()
    );
    let edited = rpc(&device, &user, Some(edit.clone()), StatusCode::OK).await?;
    assert!(edited.contains(&keyword("見学", false)));
    assert_eq!(rpc(&app, &user, None, StatusCode::OK).await?, edited);
    assert_eq!(
        rpc(&app, &user, Some(delete), StatusCode::OK).await?,
        [keyword("Zoo", false)]
    );
    rpc(&device, &user, Some(edit), StatusCode::BAD_REQUEST).await?;
    assert_eq!(
        rpc(&device, &user, None, StatusCode::OK).await?,
        [keyword("Zoo", false)]
    );
    rpc(
        &device,
        &user,
        Some(Change::Remove("Zoo".into())),
        StatusCode::OK,
    )
    .await?;
    assert!(rpc(&app, &user, None, StatusCode::OK).await?.is_empty());
    fixture.cleanup().await
}

#[tokio::test]
async fn invalid_or_over_limit_add_does_not_change_settings() -> anyhow::Result<()> {
    let fixture = thread_db::ThreadDb::new().await?;
    let mut db = init_db(&fixture.config.database_url).await?;
    let app = create_router(AppState::new(db.clone(), fixture.config.clone()));
    let user = create_user(&app, "kyo").await?;
    let full_word = "🐘".repeat(64);
    for invalid in ["　 ".into(), "a\nb".into(), format!("{full_word}x")] {
        rpc(
            &app,
            &user,
            Some(Change::Add(Box::new(keyword(&invalid, true)))),
            StatusCode::BAD_REQUEST,
        )
        .await?;
    }
    for n in 1..10 {
        add(&app, &user, &n.to_string(), false).await?;
    }
    let full = add(&app, &user, &full_word, true).await?;
    assert_eq!(full.len(), 10);
    rpc(
        &app,
        &user,
        Some(Change::Add(Box::new(keyword("11", true)))),
        StatusCode::BAD_REQUEST,
    )
    .await?;
    assert_eq!(rpc(&app, &user, None, StatusCode::OK).await?, full);

    toasty::sql::statement("UPDATE users SET is_deactivated=true WHERE id=$1")
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    rpc(&app, &user, None, StatusCode::FORBIDDEN).await?;
    rpc(
        &app,
        &user,
        Some(Change::Remove("1".into())),
        StatusCode::FORBIDDEN,
    )
    .await?;
    toasty::sql::statement("UPDATE users SET is_deactivated=false WHERE id=$1")
        .bind(user.as_str())
        .exec(&mut db)
        .await?;
    assert_eq!(rpc(&app, &user, None, StatusCode::OK).await?, full);
    fixture.cleanup().await
}
