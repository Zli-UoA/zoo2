use super::{START, TARGET, apps, insert, json};
use crate::{
    models::{Notification, PushSubscription},
    push::{CallInvitePush, Source},
};
#[tokio::test]
#[ignore = "Isolated PostgreSQL with sql/notify-grants.sql"]
async fn final_check_uses_current_core_state() -> anyhow::Result<()> {
    let mut db = crate::db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let mut tx = db.transaction().await?;
    let id = uuid::Uuid::new_v4().to_string();
    for sql in [
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'test')",
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$1,$1,true)",
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$1,now())",
        "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$1,$1,'test')",
        "INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type) VALUES($1,$1,$1,$1,$1,'dm')",
        "INSERT INTO call_invites(id,inviter_id,invitee_id,channel_id,expires_at) VALUES($1::text::uuid,$1,$1,$1,now()+interval '5 seconds')",
        "INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES($1,$1,$1,now()),('second-'||$1,$1,'second-'||$1,now())",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    let n = Notification::get_by_id(&mut tx, id.as_str()).await?;
    let sub = PushSubscription::get_by_id(&mut tx, id.as_str()).await?;
    let i = CallInvitePush {
        id: id.clone(),
        channel_id: id.clone(),
        inviter_id: id.clone(),
        invitee_id: id.clone(),
    };
    let event = json!({"kind":"event","id":id,"recipient":id});
    insert(&mut tx, vec![event.clone(), event]).await?;
    let rows=apps::query(&mut tx,"UPDATE notify_jobs SET lease='test',ready_at=now()+interval '30 seconds'
        WHERE job->>'recipient'=$1 RETURNING json_build_object('key',id,'device',job->>'device')::text",&[&id]).await?;
    assert_eq!(rows.len(), 2);
    let key = rows.iter().find(|r| r["device"] == id).unwrap()["key"]
        .as_str()
        .unwrap();
    let other = rows.iter().find(|r| r["device"] != id).unwrap()["key"]
        .as_str()
        .unwrap();
    let data = apps::one(&mut tx, TARGET, &[key, "test"]).await?;
    let digest = data["digest"].as_str().unwrap();
    assert!(
        apps::query(&mut tx, START, &[key, "old", digest])
            .await?
            .is_empty()
    );
    let ttl = Source::Call(&i, false)
        .allowed_in(&mut tx, &sub)
        .await?
        .unwrap();
    assert!((1..=5).contains(&crate::push::remaining(&ttl, std::time::Instant::now(), 30)));
    for (sql, event, call) in [
        ("SELECT $1::text", true, true),
        (
            "UPDATE user_channel_notification_settings SET notification_level='mute' WHERE user_id=$1",
            false,
            false,
        ),
        (
            "UPDATE notification_events SET notification_type='mention' WHERE id=$1",
            true,
            false,
        ),
        (
            "UPDATE notification_events SET notification_type='channel_message' WHERE id=$1",
            false,
            false,
        ),
        (
            "UPDATE user_channel_notification_settings SET notification_level='all' WHERE user_id=$1",
            true,
            true,
        ),
        (
            "UPDATE user_channel_notification_settings SET notification_level='mentions' WHERE user_id=$1",
            false,
            true,
        ),
        (
            "UPDATE notification_events SET notification_type='dm' WHERE id=$1",
            true,
            true,
        ),
        (
            "UPDATE push_subscriptions SET p256dh='changed' WHERE id=$1",
            false,
            true,
        ),
        (
            "UPDATE push_subscriptions SET p256dh=NULL WHERE id=$1",
            true,
            true,
        ),
        (
            "UPDATE messages SET deleted_at=now() WHERE id=$1",
            false,
            true,
        ),
        ("DELETE FROM channel_user WHERE user_id=$1", false, false),
    ] {
        toasty::sql::query(sql).bind(&id).exec(&mut tx).await?;
        assert_eq!(
            Source::Event(&n).allowed_in(&mut tx, &sub).await?.is_some(),
            event,
            "{sql}"
        );
        let current = PushSubscription::get_by_id(&mut tx, id.as_str()).await?;
        assert_eq!(
            Source::Call(&i, false)
                .allowed_in(&mut tx, &current)
                .await?
                .is_some(),
            call
        );
        toasty::sql::statement("SET LOCAL ROLE zoo_notify_worker")
            .exec(&mut tx)
            .await?;
        assert_eq!(
            !apps::query(&mut tx, TARGET, &[key, "test"])
                .await?
                .is_empty(),
            event,
            "{sql}"
        );
        if !event {
            assert!(
                apps::query(&mut tx, START, &[key, "test", digest])
                    .await?
                    .is_empty()
            );
        }
        toasty::sql::statement("RESET ROLE").exec(&mut tx).await?;
    }
    for sql in [
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$1,now())",
        "UPDATE user_channel_notification_settings SET notification_level='mute' WHERE user_id=$1",
        "UPDATE call_invites SET status='accepted' WHERE id=$1::text::uuid",
        "UPDATE notification_events SET notification_type='missed_call',message_id=NULL WHERE id=$1",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    assert!(
        Source::Call(&i, true)
            .allowed_in(&mut tx, &sub)
            .await?
            .is_some()
    );
    toasty::sql::statement("SET LOCAL ROLE zoo_notify_worker")
        .exec(&mut tx)
        .await?;
    let data = apps::one(&mut tx, TARGET, &[key, "test"]).await?;
    let fresh = data["digest"].as_str().unwrap();
    assert!(
        apps::query(&mut tx, START, &[key, "test", digest])
            .await?
            .is_empty()
    );
    assert_eq!(
        apps::query(&mut tx, START, &[key, "test", fresh])
            .await?
            .len(),
        1
    );
    assert!(
        apps::query(&mut tx, START, &[key, "test", fresh])
            .await?
            .is_empty()
    );
    assert_eq!(
        apps::query(&mut tx, TARGET, &[other, "test"]).await?.len(),
        1
    );
    // Simulate a crash after marking only the first device and expiry of the other lease.
    for (job, age) in [(key, "100"), (other, "11")] {
        toasty::sql::statement(
            "UPDATE notify_jobs SET ready_at=now()-$2::text::interval WHERE id=$1",
        )
        .bind(job)
        .bind(format!("{age} seconds"))
        .exec(&mut tx)
        .await?;
    }
    assert_eq!(apps::one(&mut tx, super::LAG, &[]).await?["lag"], 11);
    assert_eq!(
        apps::one(&mut tx, super::CLAIM, &["next"]).await?["cleanup"],
        true
    );
    let recovered = apps::one(&mut tx, super::CLAIM, &["next"]).await?;
    assert_eq!(recovered["id"], other);
    assert_eq!(recovered["cleanup"], false);
    assert_eq!(apps::one(&mut tx, super::LAG, &[]).await?["lag"], 0);
    toasty::sql::statement("RESET ROLE").exec(&mut tx).await?;
    for kind in ["start", "end"] {
        insert(&mut tx, vec![json!({"kind":kind,"id":id,"recipient":id})]).await?;
    }
    toasty::sql::statement("SET LOCAL ROLE zoo_notify_worker")
        .exec(&mut tx)
        .await?;
    for _ in 0..4 {
        let job = apps::one(&mut tx, super::CLAIM, &["calls"]).await?;
        let target = apps::query(&mut tx, TARGET, &[job["id"].as_str().unwrap(), "calls"]).await?;
        assert_eq!(!target.is_empty(), job["job"]["kind"] == "end");
    }
    Ok(())
}

#[tokio::test]
async fn queued_web_send_uses_remaining_lifetime() -> anyhow::Result<()> {
    use crate::push::{
        PushConfig,
        tests::{TEST_PRIVATE, TEST_PUBLIC},
    };
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{header, method},
    };
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(header("TTL", "3"))
        .respond_with(ResponseTemplate::new(410))
        .expect(1)
        .mount(&server)
        .await;
    let client = reqwest::Client::builder().no_proxy().build()?;
    for ttl in [0, 3] {
        let config = PushConfig::parse(
            TEST_PUBLIC.into(),
            TEST_PRIVATE.into(),
            "mailto:test@example.com".into(),
        )?
        .unwrap();
        let result = super::Prepared::Web(crate::push::web_request(
            &client,
            &config,
            server.uri().parse()?,
            None,
            &crate::push::Delivery::NORMAL,
        )?)
        .send(&client, &json!({"kind":"start"}), &json!({}), ttl)
        .await;
        if ttl == 0 {
            assert!(result.is_err());
        } else {
            assert_eq!(result?, Some(String::new()));
        }
    }
    Ok(())
}
