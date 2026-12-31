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

struct Channel {
    fixture: thread_db::ThreadDb,
    sql: tokio_postgres::Client,
    app: Router,
    sender: String,
    reader: String,
    id: String,
}

impl Channel {
    async fn new() -> anyhow::Result<Self> {
        let fixture = thread_db::ThreadDb::new().await?;
        let db = init_db(&fixture.config.database_url).await?;
        let app = create_router(AppState::new(db, fixture.config.clone()));
        let (sql, conn) =
            tokio_postgres::connect(&fixture.config.database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(conn);
        let sender = create_user(&app, "sender").await?;
        let reader = create_user(&app, "reader").await?;
        let id = new_channel(&app, &sender).await?;
        join_channel(&app, &reader, &id).await?;
        add(&app, &reader, " Zoo ", true).await?;
        add(&app, &reader, "Zoo2", false).await?;
        Ok(Self {
            fixture,
            sql,
            app,
            sender,
            reader,
            id,
        })
    }

    async fn send(&self, text: &str, parent: Option<&str>) -> anyhow::Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        send_message(&self.app, &self.sender, &self.id, &id, text, parent).await?;
        Ok(id)
    }

    async fn inbox(&self, message: &str, user: &str) -> anyhow::Result<Vec<(String, bool)>> {
        let rows = self.sql.query(
            "SELECT notification_type,in_app_only,is_read FROM notification_events WHERE message_id=$1 AND user_id=$2",
            &[&message,&user],
        ).await?;
        Ok(rows
            .iter()
            .map(|row| {
                assert!(!row.get::<_, bool>("is_read"));
                (row.get("notification_type"), row.get("in_app_only"))
            })
            .collect())
    }

    async fn private(&self) -> anyhow::Result<()> {
        self.sql
            .execute(
                "UPDATE channels SET is_private=true WHERE id=$1",
                &[&self.id],
            )
            .await?;
        Ok(())
    }

    async fn leave(&self) -> anyhow::Result<()> {
        self.sql
            .execute(
                "DELETE FROM channel_user WHERE user_id=$1 AND channel_id=$2",
                &[&self.reader, &self.id],
            )
            .await?;
        Ok(())
    }
}

#[tokio::test]
async fn one_unread_row_per_person_and_post_with_their_current_delivery() -> anyhow::Result<()> {
    let c = Channel::new().await?;
    add(&c.app, &c.sender, "Zoo", false).await?;
    let other = create_user(&c.app, "other").await?;
    add(&c.app, &other, "Zoo", false).await?;
    let first = c.send("Zoo Zoo です", None).await?;
    assert_eq!(
        c.inbox(&first, &c.reader).await?,
        [("keyword".into(), true)]
    );
    assert!(c.inbox(&first, &c.sender).await?.is_empty());
    assert!(c.inbox(&first, &other).await?.is_empty());

    join_channel(&c.app, &other, &c.id).await?;
    let second = c.send("動物園Zooへ", None).await?;
    assert_eq!(
        c.inbox(&second, &c.reader).await?,
        [("keyword".into(), true)]
    );
    assert_eq!(c.inbox(&second, &other).await?, [("keyword".into(), false)]);
    let thread = c.send("Zoo2 と Zoo と Zoo2", Some(&first)).await?;
    assert_eq!(
        c.inbox(&thread, &c.reader).await?,
        [("keyword".into(), false)]
    );
    let edited = c.send("zoo2", None).await?;
    assert!(c.inbox(&edited, &c.reader).await?.is_empty());
    let (status, _) = post_json(
        &c.app,
        &c.sender,
        "PATCH",
        &format!("/api/messages/{edited}"),
        json!({"content":"Zoo2"}),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert!(c.inbox(&edited, &c.reader).await?.is_empty());

    rpc(
        &c.app,
        &c.reader,
        Some(Change::SetDelivery(Box::new(keyword("Zoo", false)))),
        StatusCode::OK,
    )
    .await?;
    let changed = c.send("Zoo", None).await?;
    assert_eq!(
        c.inbox(&changed, &c.reader).await?,
        [("keyword".into(), false)]
    );
    assert_eq!(
        c.inbox(&first, &c.reader).await?,
        [("keyword".into(), true)]
    );
    rpc(
        &c.app,
        &c.reader,
        Some(Change::Remove("Zoo".into())),
        StatusCode::OK,
    )
    .await?;
    let removed = c.send("Zoo", None).await?;
    assert!(c.inbox(&removed, &c.reader).await?.is_empty());
    c.fixture.cleanup().await
}

#[tokio::test]
async fn existing_reasons_take_priority_and_mute_blocks_keyword_only() -> anyhow::Result<()> {
    let c = Channel::new().await?;
    let root = uuid::Uuid::new_v4().to_string();
    send_message(&c.app, &c.reader, &c.id, &root, "root", None).await?;
    for (level, text, parent, expected) in [
        ("mentions", "Zoo", Some(root.as_str()), Some("reply")),
        (
            "mentions",
            "@reader Zoo",
            Some(root.as_str()),
            Some("mention"),
        ),
        ("all", "Zoo", None, Some("channel_message")),
        ("all", "Zoo @reader", None, Some("mention")),
        ("mute", "Zoo2", None, None),
        ("mute", "Zoo2", Some(root.as_str()), None),
        ("mute", "@reader Zoo", None, Some("mention")),
    ] {
        set_level(&c.app, &c.reader, &c.id, level).await?;
        let id = c.send(text, parent).await?;
        let expected: Vec<_> = expected
            .into_iter()
            .map(|kind| (kind.to_owned(), false))
            .collect();
        assert_eq!(c.inbox(&id, &c.reader).await?, expected, "{level}, {text}");
    }
    c.fixture.cleanup().await
}

#[tokio::test]
async fn private_channel_requires_membership_at_submission_and_context_fetch() -> anyhow::Result<()>
{
    let c = Channel::new().await?;
    c.private().await?;
    let outsider = create_user(&c.app, "outsider").await?;
    add(&c.app, &outsider, "Zoo", false).await?;
    let id = c.send("Zoo2", None).await?;
    assert!(c.inbox(&id, &outsider).await?.is_empty());
    let nid: String = c.sql.query_one(
        "SELECT id FROM notification_events WHERE message_id=$1 AND user_id=$2 AND notification_type='keyword'",
        &[&id,&c.reader],
    ).await?.get(0);
    let path = format!("/api/notifications/{nid}/context");
    let context = |user| post_json(&c.app, user, "GET", &path, json!({}));
    assert_eq!(context(&c.reader).await?.0, StatusCode::OK);
    assert_eq!(context(&outsider).await?.0, StatusCode::NOT_FOUND);
    c.leave().await?;
    let (status, body) = context(&c.reader).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(!body.to_string().contains("Zoo2"));
    let id = c.send("Zoo2", None).await?;
    assert!(c.inbox(&id, &c.reader).await?.is_empty());
    c.fixture.cleanup().await
}

#[tokio::test]
async fn dm_keeps_its_delivery_and_encrypted_input_is_never_matched() -> anyhow::Result<()> {
    let c = Channel::new().await?;
    c.sql
        .execute(
            "UPDATE channels SET is_private=true,is_dm=true WHERE id=$1",
            &[&c.id],
        )
        .await?;
    let dm = c.send("Zoo", None).await?;
    assert_eq!(c.inbox(&dm, &c.reader).await?, [("dm".into(), false)]);
    c.sql
        .execute(
            "UPDATE channels SET is_dm=false,encrypted=true WHERE id=$1",
            &[&c.id],
        )
        .await?;
    let mut db = init_db(&c.fixture.config.database_url).await?;
    let mut tx = db.transaction().await?;
    let pushed = citadel_notify::notifications::create_message_notifications(
        &mut tx,
        citadel_notify::notifications::MessageInput {
            id: &dm,
            channel_id: &c.id,
            user_id: &c.sender,
            content: "Zoo2",
        },
        &c.sender,
        None,
        None,
        None,
        |_, _, _| Box::pin(async { unreachable!() }),
    )
    .await?;
    assert!(pushed.is_empty());
    tx.commit().await?;
    assert_eq!(c.inbox(&dm, &c.reader).await?, [("dm".into(), false)]);
    c.fixture.cleanup().await
}

#[tokio::test]
#[ignore = "requires ZOO_NOTIFY_MODE=dedicated"]
async fn delivery_rechecks_access_and_only_queues_device_notifications() -> anyhow::Result<()> {
    assert!(citadel_notify::push::worker::dedicated());
    let c = Channel::new().await?;
    c.private().await?;
    c.sql.execute("INSERT INTO push_subscriptions (id,user_id,endpoint,created_at) VALUES ('stub',$1,'https://example.invalid',now())", &[&c.reader]).await?;
    let quiet = c.send("Zoo", None).await?;
    assert_eq!(
        c.inbox(&quiet, &c.reader).await?,
        [("keyword".into(), true)]
    );
    // DND suppresses only device work. The same endpoint is eligible again after expiry.
    c.sql
        .execute(
            "INSERT INTO user_event_settings(user_id,dnd_until) VALUES ($1,now()+interval '1 hour')
         ON CONFLICT (user_id) DO UPDATE SET dnd_until=EXCLUDED.dnd_until",
            &[&c.reader],
        )
        .await?;
    let paused = c.send("Zoo2", None).await?;
    assert_eq!(
        c.inbox(&paused, &c.reader).await?,
        [("keyword".into(), false)]
    );
    c.sql
        .execute(
            "UPDATE user_event_settings SET dnd_until=now()-interval '1 minute' WHERE user_id=$1",
            &[&c.reader],
        )
        .await?;
    let mixed = c.send("Zoo Zoo2 Zoo2", None).await?;
    let mention = c.send("@reader Zoo", None).await?;
    let jobs = c.sql.query("SELECT n.message_id,j.job::text FROM notify_jobs j JOIN notification_events n ON n.id=j.job->>'id' WHERE j.job->>'recipient'=$1 ORDER BY n.created_at", &[&c.reader]).await?;
    assert_eq!(jobs.len(), 2);
    for (row, message) in jobs.into_iter().zip([mixed, mention]) {
        assert_eq!(row.get::<_, String>(0), message);
        assert!(!row.get::<_, String>(1).contains("Zoo"));
    }
    c.sql
        .execute(
            "UPDATE notify_jobs SET ready_at=now()+interval '30 seconds',lease='test'",
            &[],
        )
        .await?;
    let available = || c.sql.query("SELECT id FROM notify_private.delivery", &[]);
    assert_eq!(available().await?.len(), 2);
    set_level(&c.app, &c.reader, &c.id, "mute").await?;
    assert_eq!(available().await?.len(), 1);
    c.leave().await?;
    assert!(available().await?.is_empty());
    c.fixture.cleanup().await
}

#[tokio::test]
#[ignore = "requires ZOO_NOTIFY_MODE=dedicated"]
async fn mentions_override_keywords_on_send_and_retry() -> anyhow::Result<()> {
    assert!(citadel_notify::push::worker::dedicated());
    let c = Channel::new().await?;
    c.private().await?;
    c.sql.execute(
        "WITH devices AS (
            INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES
            ($1,$1,'fcm:device:'||$1,now()),('web-'||$1,$1,'https://example.invalid/'||$1,now())
        )
        INSERT INTO apns_subscriptions(id,user_id,device_token,environment,revocation_hash,created_at)
        SELECT env||$1,$1,$1,env,'dummy',now() FROM unnest(ARRAY['sandbox','production']) env",
        &[&c.reader],
    ).await?;
    let root = uuid::Uuid::new_v4().to_string();
    send_message(&c.app, &c.reader, &c.id, &root, "root", None).await?;
    let mut expected = Vec::new();
    for level in ["mentions", "all", "mute"] {
        set_level(&c.app, &c.reader, &c.id, level).await?;
        for parent in [None, Some(root.as_str())] {
            for (text, quiet) in [
                ("@@reader Zoo2", true),
                ("Zoo @@reader", true),
                ("@@reader @reader Zoo", false),
                ("Zoo2 @reader @@reader", false),
                ("Zoo2 @@reader @channel", false),
            ] {
                let id = c.send(text, parent).await?;
                send_message(&c.app, &c.sender, &c.id, &id, text, parent).await?;
                assert_eq!(
                    c.inbox(&id, &c.reader).await?,
                    [("mention".to_owned(), quiet)],
                    "{level}, {text}, {parent:?}"
                );
                if !quiet {
                    for provider in ["fcm", "production", "sandbox", "web"] {
                        expected.push((id.clone(), provider.to_owned()));
                    }
                }
            }
        }
    }
    let mut jobs: Vec<(String, String)> = c
        .sql
        .query(
            "SELECT n.message_id, j.job->>'provider' FROM notify_jobs j
             JOIN notification_events n ON n.id = j.job->>'id'
             WHERE j.job->>'recipient' = $1",
            &[&c.reader],
        )
        .await?
        .into_iter()
        .map(|row| (row.get(0), row.get(1)))
        .collect();
    expected.sort_unstable();
    jobs.sort_unstable();
    assert_eq!(jobs, expected);
    c.fixture.cleanup().await
}

#[path = "keyword_budget.rs"]
mod budget;
