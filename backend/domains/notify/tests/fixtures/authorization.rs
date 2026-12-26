#[cfg(test)]
#[path = "../../../calls/tests/fixtures/notify_worker.rs"]
mod calls_fixture;

#[cfg(test)]
#[path = "../../../core/tests/fixtures/notify_worker.rs"]
mod core_fixture;

use super::{START, TARGET, apps, insert, json};
use crate::{
    models::{Notification, PushSubscription},
    push::{CallInvitePush, Source},
};
#[tokio::test]
#[ignore = "Isolated PostgreSQL with sql/notify-grants.sql"]
async fn final_check_uses_current_core_state() -> anyhow::Result<()> {
    let mut db = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let mut tx = db.transaction().await?;
    let id = uuid::Uuid::new_v4().to_string();
    for sql in [
        core_fixture::INSERT_TEST_USER,
        core_fixture::INSERT_PRIVATE_TEST_CHANNEL,
        core_fixture::ADD_TEST_CHANNEL_MEMBER,
        core_fixture::INSERT_TEST_MESSAGE,
        "INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type) VALUES($1,$1,$1,$1,$1,'dm')",
        calls_fixture::INSERT_TEST_CALL_INVITE,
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
    toasty::sql::statement(core_fixture::UPSERT_TEST_DND)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    insert(
        &mut tx,
        vec![
            event.clone(),
            json!({"kind":"start","id":id,"recipient":id}),
        ],
    )
    .await?;
    assert!(
        apps::query(
            &mut tx,
            "SELECT job::text FROM notify_jobs WHERE job->>'recipient'=$1",
            &[&id]
        )
        .await?
        .is_empty()
    );
    toasty::sql::statement(core_fixture::CLEAR_TEST_DND)
        .bind(&id)
        .exec(&mut tx)
        .await?;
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
    for (suffix, blank) in [("補足", false), ("　\t", true)] {
        toasty::sql::statement(core_fixture::UPDATE_TEST_FORWARD)
            .bind(&id)
            .bind(suffix)
            .exec(&mut tx)
            .await?;
        let target = apps::one(&mut tx, TARGET, &[key, "test"]).await?;
        assert_eq!(target["data"]["forwarded"], blank);
        assert_eq!(target["data"]["content"], " ".repeat(240));
    }
    toasty::sql::statement(core_fixture::CLEAR_TEST_FORWARD)
        .bind(&id)
        .exec(&mut tx)
        .await?;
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
    assert_eq!(
        crate::push::remaining(&ttl, std::time::Instant::now(), 30),
        30
    );
    insert(
        &mut tx,
        vec![json!({"kind":"start","id":id,"recipient":id})],
    )
    .await?;
    let call = apps::one(&mut tx, super::CLAIM_CALL, &["rename"]).await?;
    let call_key = call["id"].as_str().unwrap();
    let original = apps::one(&mut tx, TARGET, &[call_key, "rename"]).await?;
    toasty::sql::statement(core_fixture::RENAME_TEST_USER)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    assert!(
        apps::query(
            &mut tx,
            START,
            &[call_key, "rename", original["digest"].as_str().unwrap()]
        )
        .await?
        .is_empty()
    );
    let refreshed = apps::one(&mut tx, TARGET, &[call_key, "rename"]).await?;
    assert_eq!(refreshed["data"]["actor"], "renamed");
    let args = &[call_key, "rename", refreshed["digest"].as_str().unwrap()];
    assert_eq!(apps::query(&mut tx, START, args).await?.len(), 1);
    assert!(apps::query(&mut tx, START, args).await?.is_empty());
    toasty::sql::statement(
        "DELETE FROM notify_jobs WHERE job->>'recipient'=$1 AND job->>'kind'='start'",
    )
    .bind(&id)
    .exec(&mut tx)
    .await?;
    toasty::sql::statement(core_fixture::RESTORE_TEST_USER_NAME)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    for (sql, event, call) in [
        ("SELECT $1::text", true, true),
        (
            "UPDATE notification_events SET is_read=true WHERE id=$1",
            false,
            true,
        ),
        (
            "UPDATE notification_events SET is_read=false WHERE id=$1",
            true,
            true,
        ),
        (core_fixture::ENABLE_TEST_DND, false, false),
        (core_fixture::CLEAR_TEST_DND, true, true),
        (
            "UPDATE notification_events SET created_at=now()-interval '301 seconds' WHERE id=$1",
            false,
            true,
        ),
        (
            "UPDATE notification_events SET created_at=now()-interval '280 seconds' WHERE id=$1",
            true,
            true,
        ),
        (
            "UPDATE user_channel_notification_settings SET notification_level='mute' WHERE user_id=$1",
            false,
            true,
        ),
        (
            "UPDATE notification_events SET notification_type='mention' WHERE id=$1",
            true,
            true,
        ),
        (
            "UPDATE notification_events SET notification_type='channel_message' WHERE id=$1",
            false,
            true,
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
        (core_fixture::SOFT_DELETE_TEST_MESSAGE, false, true),
        (core_fixture::REMOVE_TEST_CHANNEL_MEMBER, false, false),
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
        core_fixture::ADD_TEST_CHANNEL_MEMBER,
        "UPDATE user_channel_notification_settings SET notification_level='mute' WHERE user_id=$1",
        calls_fixture::ACCEPT_TEST_CALL_INVITE,
        "UPDATE notification_events SET notification_type='missed_call',message_id=NULL WHERE id=$1",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    assert!(
        Source::Call(&i, true)
            .allowed_in(&mut tx, &sub)
            .await?
            .is_none()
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
    let started = apps::one(&mut tx, START, &[key, "test", fresh]).await?;
    assert!((1..=20).contains(&crate::push::remaining(
        &started,
        std::time::Instant::now(),
        300
    )));
    assert!(
        apps::query(&mut tx, START, &[key, "test", fresh])
            .await?
            .is_empty()
    );
    assert_eq!(
        apps::query(&mut tx, TARGET, &[other, "test"]).await?.len(),
        1
    );
    toasty::sql::statement("RESET ROLE").exec(&mut tx).await?;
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
    toasty::sql::statement(
        "UPDATE push_subscriptions SET p256dh='key',auth_secret='auth' WHERE id=$1",
    )
    .bind(&id)
    .exec(&mut tx)
    .await?;
    let current = PushSubscription::get_by_id(&mut tx, id.as_str()).await?;
    toasty::sql::statement(core_fixture::REMOVE_TEST_CHANNEL_MEMBER)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    assert!(
        Source::Call(&i, true)
            .allowed_in(&mut tx, &sub)
            .await?
            .is_none()
    );
    toasty::sql::statement(core_fixture::ENABLE_TEST_DND)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    assert!(
        Source::Call(&i, true)
            .allowed_in(&mut tx, &current)
            .await?
            .is_some()
    );
    for kind in ["start", "end"] {
        insert(&mut tx, vec![json!({"kind":kind,"id":id,"recipient":id})]).await?;
    }
    toasty::sql::statement("SET LOCAL ROLE zoo_notify_worker")
        .exec(&mut tx)
        .await?;
    {
        let job = apps::one(&mut tx, super::CLAIM_CALL, &["calls"]).await?;
        let target = apps::query(&mut tx, TARGET, &[job["id"].as_str().unwrap(), "calls"]).await?;
        assert_eq!(job["job"]["kind"], "end");
        assert_eq!(job["job"]["device"], id);
        assert_eq!(
            target[0]["data"],
            json!({"user":id,"endpoint":id,"p256dh":"key","auth":"auth"})
        );
        let close = super::browser_payload(&job["job"], &target[0]["data"])?;
        assert!(close.url.is_empty() && close.title.is_empty() && close.body.is_empty());
        assert_eq!(close.tag, crate::push::call_invite_tag(&id));
    }
    assert!(
        apps::query(&mut tx, super::CLAIM, &["none"])
            .await?
            .is_empty()
    );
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
        .expect(2)
        .mount(&server)
        .await;
    let client = reqwest::Client::builder().no_proxy().build()?;
    for (kind, ttl) in [("start", 0), ("start", 3), ("event", 0), ("event", 3)] {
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
        .send(&client, &json!({"kind":kind}), &json!({}), ttl)
        .await;
        if ttl == 0 {
            assert!(result.is_err());
        } else {
            assert_eq!(result?, Some(String::new()));
        }
    }
    Ok(())
}

#[tokio::test]
async fn stalled_requests_leave_two_call_slots() {
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(201).set_delay(std::time::Duration::from_secs(10)))
        .mount(&server)
        .await;
    let mut requests = tokio::task::JoinSet::new();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for _ in 0..6 {
        assert_eq!(super::claim_query(requests.len(), 0), super::CLAIM);
        requests.spawn(client.post(server.uri()).send());
    }
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while server.received_requests().await.unwrap().len() < 6 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(super::claim_query(requests.len(), 0), super::CLAIM_CALL);
    assert_eq!(super::claim_query(requests.len() + 1, 0), super::CLAIM_CALL);
    requests.shutdown().await;
}

#[tokio::test]
#[ignore = "Dedicated empty PostgreSQL with sql/notify-grants.sql"]
async fn apns_test_distinguishes_unregistered_device_from_delivery_error() -> anyhow::Result<()> {
    use crate::models::ApnsSubscription;

    let mut core = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let mut worker = crate::test_db::init_db(&std::env::var("NOTIFY_TEST_DATABASE_URL")?).await?;
    let (_stop, rx) = tokio::sync::watch::channel(false);
    let user = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement(core_fixture::INSERT_APNS_TEST_USER)
        .bind(&user)
        .exec(&mut core)
        .await?;

    for (race, missing_device) in [
        ("missing", true),
        ("removed", true),
        ("locked", false),
        ("invalid", false),
    ] {
        let device = uuid::Uuid::new_v4().to_string();
        let mut tx = core.transaction().await?;
        let sub = ApnsSubscription::create()
            .id(device.as_str())
            .user_id(user.as_str())
            .device_token(device.as_str())
            .environment("sandbox")
            .revocation_hash(device.as_str())
            .created_at(crate::models::now_utc_millis())
            .exec(&mut tx)
            .await?;
        let key = super::reserve(&mut tx, &sub, &device).await?;
        tx.commit().await?;
        let lease = "apns-contract";
        let row = super::claim(super::CLAIM, &mut worker, lease, &rx)
            .await?
            .unwrap();
        assert_eq!(row["id"], key);
        if missing_device {
            let mut tx = worker.transaction().await?;
            let target = apps::one(&mut tx, TARGET, &[&key, lease]).await?;
            tx.commit().await?;
            ApnsSubscription::filter(ApnsSubscription::fields().id().eq(device.as_str()))
                .delete()
                .exec(&mut core)
                .await?;
            if race == "removed" {
                assert!(
                    super::authorize_send(
                        &mut worker,
                        &key,
                        lease,
                        target["digest"].as_str().unwrap(),
                        true
                    )
                    .await?
                    .is_none()
                );
            } else {
                super::process(
                    worker.clone(),
                    row,
                    lease.into(),
                    tokio::time::Instant::now(),
                )
                .await?;
            }
        } else {
            // Simulate a failed delivery only after passing the actual authorization fence.
            let mut tx = worker.transaction().await?;
            let target = apps::one(&mut tx, TARGET, &[&key, lease]).await?;
            tx.commit().await?;
            toasty::sql::statement("UPDATE apns_subscriptions SET created_at=created_at+interval '1 second' WHERE id=$1")
              .bind(&device).exec(&mut core).await?;
            if race == "locked" {
                toasty::sql::statement("UPDATE notify_jobs SET ready_at=clock_timestamp()+interval '1 second' WHERE id=$1")
                  .bind(&key).exec(&mut core).await?;
                let mut guard = core.transaction().await?;
                apps::one(
                    &mut guard,
                    "SELECT to_json(id)::text FROM notify_jobs WHERE id=$1 FOR UPDATE",
                    &[&key],
                )
                .await?;
                let mut attempt = Box::pin(super::begin_send(
                    &mut worker,
                    &key,
                    lease,
                    target["digest"].as_str().unwrap(),
                ));
                assert!(
                    tokio::time::timeout(std::time::Duration::from_millis(1200), &mut attempt)
                        .await
                        .is_err()
                );
                guard.commit().await?;
                assert!(attempt.await?.is_none());
                toasty::sql::statement("UPDATE notify_jobs SET ready_at=clock_timestamp()+interval '30 seconds' WHERE id=$1")
                  .bind(&key).exec(&mut core).await?;
            }
            assert!(
                super::begin_send(&mut worker, &key, lease, target["digest"].as_str().unwrap())
                    .await?
                    .is_some()
            );
            let mut guard = core.transaction().await?;
            if race == "locked" {
                toasty::sql::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))::text")
                    .bind(&device)
                    .exec(&mut guard)
                    .await?;
            }
            tokio::time::timeout(
                std::time::Duration::from_secs(3),
                super::finish_delivery(
                    &mut worker,
                    &key,
                    lease,
                    Ok(Some(
                        if race == "locked" {
                            "2099-01-01"
                        } else {
                            "invalid-timestamp"
                        }
                        .into(),
                    )),
                ),
            )
            .await??;
            guard.commit().await?;
            assert!(
                super::begin_send(&mut worker, &key, lease, target["digest"].as_str().unwrap())
                    .await?
                    .is_none()
            );
        }
        let err = super::wait_test(&mut core, key.clone()).await.unwrap_err();
        if missing_device {
            assert!(matches!(err, crate::Error::NotFound(_)), "{err:?}");
        } else {
            assert!(matches!(err, crate::Error::BadGateway(_)), "{err:?}");
        }
        toasty::sql::statement("DELETE FROM notify_jobs WHERE id=$1")
            .bind(&key)
            .exec(&mut core)
            .await?;
    }
    toasty::sql::statement(core_fixture::DELETE_TEST_USER)
        .bind(&user)
        .exec(&mut core)
        .await?;
    Ok(())
}

#[test]
fn subsecond_voip_and_failed_registration_checks() {
    use std::time::{Duration, Instant};
    let deadline = json!({"remaining":0.8});
    assert!(super::voip_live(&deadline, Duration::from_millis(799)));
    assert!(!super::voip_live(&deadline, Duration::from_millis(800)));
    assert!(!super::voip_live(&deadline, Duration::from_secs(1)));
    assert_eq!(crate::push::remaining(&deadline, Instant::now(), 30), 0);
    let batch = [Err(anyhow::anyhow!("lookup failed")), Ok((12, Some(42)))];
    assert_eq!(
        batch.map(crate::push::delivery_window),
        [(0, None), (12, Some(42))]
    );
}

#[tokio::test]
#[ignore = "Dedicated empty PostgreSQL with sql/notify-grants.sql"]
async fn fast_cleanup_does_not_starve_calls() -> anyhow::Result<()> {
    let url = std::env::var("NOTIFY_TEST_DATABASE_URL")?;
    let db = crate::test_db::init_db_with_pool(&url, 1).await?;
    let mut admin = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let prefix = uuid::Uuid::new_v4().to_string();
    // No real recipients. Delivery checks must skip all three live jobs.
    toasty::sql::statement("INSERT INTO notify_jobs(id,job,outcome,ready_at)
        SELECT $1||n::text,'{}'::jsonb,'ok',now()-interval '1 minute' FROM generate_series(1,200) n
        UNION ALL SELECT $1||k,jsonb_build_object('kind',k),NULL,now()+age
        FROM (VALUES ('event',interval '-2 minutes'),('start',interval '-2 seconds'),('end',interval '-1 second')) q(k,age)")
        .bind(&prefix).exec(&mut admin).await?;
    let (stop, rx) = tokio::sync::watch::channel(false);
    let mut seen = Vec::new();
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        super::run_loop(
            db,
            || crate::test_db::listen(&url),
            rx,
            |active, row| {
                seen.push((active, row.clone()));
                if seen.len() == 12 {
                    stop.send_replace(true);
                }
            },
        ),
    )
    .await?;
    assert_eq!(seen.len(), 12);
    assert!(seen.iter().all(|(active, _)| *active < 6));
    let ids: std::collections::HashSet<_> = seen
        .iter()
        .map(|(_, r)| r["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), seen.len());
    for (index, kind) in [(0, "event"), (2, "start"), (5, "end")] {
        assert_eq!(seen[index].1["job"]["kind"], kind);
    }
    let mut tx = admin.transaction().await?;
    let remaining=apps::one(&mut tx,"SELECT json_build_array(count(*),count(*) FILTER(WHERE outcome='skipped'))::text FROM notify_jobs WHERE id LIKE $1||'%'",&[&prefix]).await?;
    assert_eq!(remaining, json!([194, 3]));
    toasty::sql::statement("DELETE FROM notify_jobs WHERE id LIKE $1||'%'")
        .bind(prefix)
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

#[tokio::test]
#[ignore = "Dedicated empty PostgreSQL with sql/notify-grants.sql"]
async fn stalled_oauth_counts_every_waiter_before_lease_expiry() -> anyhow::Result<()> {
    use std::time::Duration;
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
    let mut admin = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let mut worker = crate::test_db::init_db(&std::env::var("NOTIFY_TEST_DATABASE_URL")?).await?;
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(503).set_delay(Duration::from_secs(90)))
        .mount(&server)
        .await;
    let key = openssl::rsa::Rsa::generate(2048)?.private_key_to_pem()?;
    let account=json!({"project_id":"test","client_email":"mock@test.iam.gserviceaccount.com","private_key":String::from_utf8(key)?}).to_string();
    let id = uuid::Uuid::new_v4().to_string();
    let mut tx = admin.transaction().await?;
    for sql in [
        core_fixture::INSERT_TEST_USER,
        core_fixture::INSERT_PRIVATE_TEST_DM,
        core_fixture::ADD_TEST_CHANNEL_MEMBER,
        calls_fixture::INSERT_ACCEPTED_TEST_CALL_INVITE,
        "INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) SELECT $1||n,$1,'fcm:device'||n||':'||$1||':dm-calls',now() FROM generate_series(1,6) n",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    insert(&mut tx, vec![json!({"kind":"end","id":id,"recipient":id})]).await?;
    tx.commit().await?;
    let (_, rx) = tokio::sync::watch::channel(false);
    for attempt in 1..=3 {
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..6 {
            let lease = uuid::Uuid::new_v4().to_string();
            let claimed_at = tokio::time::Instant::now();
            let row = super::claim(super::CLAIM_CALL, &mut worker, &lease, &rx)
                .await?
                .unwrap();
            assert_eq!(row["job"]["recipient"], id);
            tasks.spawn(super::fcm::MOCK_AUTH.scope(
                (account.clone(), server.uri()),
                super::process(worker.clone(), row, lease, claimed_at),
            ));
        }
        while let Some(result) = tasks.join_next().await {
            result??;
        }
        let mut tx = admin.transaction().await?;
        let states=apps::query(&mut tx,"SELECT json_build_array(job->'failures',outcome,lease IS NULL)::text FROM notify_jobs WHERE job->>'recipient'=$1",&[&id]).await?;
        let expected = if attempt == 3 { Some("error") } else { None };
        assert_eq!(states, vec![json!([attempt, expected, true]); 6]);
        if attempt < 3 {
            toasty::sql::statement(
                "UPDATE notify_jobs SET ready_at=now() WHERE job->>'recipient'=$1",
            )
            .bind(&id)
            .exec(&mut tx)
            .await?;
        }
        tx.commit().await?;
    }
    assert!(server.received_requests().await.unwrap().len() >= 3);
    assert!(
        super::claim(super::CLAIM_CALL, &mut worker, "again", &rx)
            .await?
            .is_none()
    );
    // Cancelled waiters must not leave the shared cache locked. A recovered
    // provider should serve two normal preparations with a single exchange.
    let recovered = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token":"mock","expires_in":3600})),
        )
        .expect(1)
        .mount(&recovered)
        .await;
    let client = crate::push::push_client()?;
    let job = json!({"kind":"end","provider":"fcm","id":id});
    let data = json!({"dm":true,"channel_id":id,"user":id,"endpoint":format!("fcm:device1:{id}:dm-calls")});
    super::fcm::MOCK_AUTH
        .scope((account, recovered.uri()), async {
            for _ in 0..2 {
                assert!(matches!(
                    super::prepare(&client, &job, &data).await?,
                    Some(super::Prepared::Android(..))
                ));
            }
            Ok::<_, anyhow::Error>(())
        })
        .await?;
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn refresh_lock_wait_uses_original_fifteen_second_budget() {
    use tokio::time::{Duration, Instant};
    let claimed = Instant::now();
    let lock = tokio::sync::Mutex::new(());
    let _held = lock.lock().await;
    tokio::time::advance(Duration::from_secs(4)).await;
    assert!(
        super::within_preparation(claimed, lock.lock())
            .await
            .is_err()
    );
    assert_eq!(claimed.elapsed(), Duration::from_secs(15));
}

#[tokio::test]
async fn worker_clients_reuse_connections_without_following_redirects() -> anyhow::Result<()> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/", listener.local_addr()?);
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await?;
        for _ in 0..2 {
            let mut bytes = Vec::new();
            while !bytes.ends_with(b"\r\n\r\n") {
                bytes.push(stream.read_u8().await?);
            }
            stream
                .write_all(b"HTTP/1.1 302 Found\r\nLocation: /other\r\nContent-Length: 0\r\n\r\n")
                .await?;
        }
        Ok::<_, std::io::Error>(())
    });
    for _ in 0..2 {
        let response = crate::push::push_client()?
            .get(&url)
            .timeout(std::time::Duration::from_secs(2))
            .send()
            .await?;
        assert_eq!(response.status(), 302);
        response.bytes().await?;
    }
    server.await??;
    Ok(())
}

#[tokio::test]
#[ignore = "Isolated PostgreSQL with sql/notify-grants.sql"]
async fn pool_wait_is_already_in_the_database_ttl() -> anyhow::Result<()> {
    use crate::push::{Delivery, fcm, push_to_user};
    use std::time::Duration;
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::path};
    let mut db = crate::test_db::init_db_with_pool(&std::env::var("DATABASE_URL")?, 1).await?;
    let mut worker =
        crate::test_db::init_db_with_pool(&std::env::var("NOTIFY_TEST_DATABASE_URL")?, 1).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let mut tx = db.transaction().await?;
    for sql in [
        core_fixture::INSERT_TTL_TEST_USER,
        core_fixture::INSERT_PRIVATE_TEST_CHANNEL,
        core_fixture::ADD_TEST_CHANNEL_MEMBER,
        core_fixture::INSERT_TEST_MESSAGE,
        "INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type) VALUES($1,$1,$1,$1,$1,'dm')",
        calls_fixture::INSERT_TEST_CALL_INVITE,
        "INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES($1,$1,$1,now())",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    let sub = PushSubscription::get_by_id(&mut tx, id.as_str()).await?;
    let notification = Notification::get_by_id(&mut tx, id.as_str()).await?;
    let invite = CallInvitePush {
        id: id.clone(),
        channel_id: id.clone(),
        inviter_id: id.clone(),
        invitee_id: id.clone(),
    };
    insert(
        &mut tx,
        vec![json!({"kind":"start","id":id,"recipient":id})],
    )
    .await?;
    let key=apps::one(&mut tx,"UPDATE notify_jobs SET lease='pool',ready_at=now()+interval '30 seconds' WHERE job->>'recipient'=$1 RETURNING to_json(id)::text",&[&id]).await?;
    let key = key.as_str().unwrap();
    tx.commit().await?;
    let mut peer = db.clone();
    let mut admin = db.transaction().await?;
    let mut blocker = worker.clone();
    let hold = blocker.transaction().await?;
    toasty::sql::statement(calls_fixture::SHORTEN_TEST_CALL_INVITE)
        .bind(&id)
        .exec(&mut admin)
        .await?;
    let target = apps::one(&mut admin, TARGET, &[key, "pool"]).await?;
    let digest = target["digest"].as_str().unwrap();
    let source = Source::Call(&invite, false);
    let (_, (ttl, _), started) = tokio::try_join!(
        async {
            tokio::time::sleep(Duration::from_secs(3)).await;
            admin.commit().await?;
            hold.commit().await?;
            Ok::<_, anyhow::Error>(())
        },
        source.ttl(&mut peer, &sub, &Delivery::NORMAL, None),
        super::begin_send(&mut worker, key, "pool", digest)
    )?;
    let (deadline, timer) = started.unwrap();
    assert!((1..=2).contains(&ttl));
    assert!((1..=2).contains(&crate::push::remaining(&deadline, timer, 30)));
    assert!(super::voip_live(&deadline, timer.elapsed()));

    // A malformed registration must not fail the batch or suppress the valid device.
    toasty::sql::statement("INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES('bad-'||$1,$1,'fcm:bad-'||$1,now()),('good-'||$1,$1,'fcm:valid:'||$1,now())").bind(&id).exec(&mut db).await?;
    let server = MockServer::start().await;
    Mock::given(path("/"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({"access_token":"mock","expires_in":3600})),
        )
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/send"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"name":"mock"})))
        .expect(1)
        .mount(&server)
        .await;
    let key = openssl::rsa::Rsa::generate(2048)?.private_key_to_pem()?;
    let account=json!({"project_id":"test","client_email":"mock@test.iam.gserviceaccount.com","private_key":String::from_utf8(key)?}).to_string();
    let payload = super::browser_payload(
        &json!({"kind":"event","id":id}),
        &json!({"type":"dm","user":id,"channel_id":id,"message_id":id}),
    )?;
    fcm::MOCK_AUTH
        .scope((account, server.uri()), async {
            let config = fcm::FcmConfig::from_env()?.unwrap();
            push_to_user(
                &crate::push::push_client()?,
                None,
                Some(&config),
                &mut db,
                Source::Event(&notification),
                &payload,
                &Delivery::NORMAL,
            )
            .await
        })
        .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "Dedicated empty PostgreSQL with sql/notify-grants.sql"]
async fn stalled_listen_does_not_block_claims_or_shutdown() -> anyhow::Result<()> {
    use tokio::{
        net::TcpListener,
        time::{Duration, Instant, timeout},
    };
    let url = std::env::var("NOTIFY_TEST_DATABASE_URL")?;
    let mut db = crate::test_db::init_db_with_pool(&url, 2).await?;
    // Establish the working pool before pointing only LISTEN at a silent peer.
    let mut tx = db.transaction().await?;
    apps::one(&mut tx, super::LAG, &[]).await?;
    tx.commit().await?;
    let mut admin = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let prefix = uuid::Uuid::new_v4().to_string();
    // Missing recipients exercise the real claim/skip path without external delivery.
    toasty::sql::statement(
        "INSERT INTO notify_jobs(id,job,ready_at)
        SELECT $1||n::text,jsonb_build_object('kind',CASE WHEN n<=16 THEN 'start' ELSE 'event' END),
        now()-CASE WHEN n<=16 THEN interval '1 second' ELSE interval '2 seconds' END
        FROM generate_series(1,18) n",
    )
    .bind(&prefix)
    .exec(&mut admin)
    .await?;
    let socket = TcpListener::bind("127.0.0.1:0").await?;
    let silent = format!(
        "postgresql://mock@{}/test?sslmode=disable",
        socket.local_addr()?
    );
    let (stop, rx) = tokio::sync::watch::channel(false);
    let (sent, mut claims) = tokio::sync::mpsc::unbounded_channel();
    let mut worker = tokio::spawn(super::run_loop(
        db,
        move || {
            let silent = silent.clone();
            async move { crate::test_db::listen(&silent).await }
        },
        rx,
        move |_, row| {
            sent.send(row.clone()).unwrap();
        },
    ));
    let start = Instant::now();
    let (mut conn, _) = timeout(Duration::from_secs(3), socket.accept()).await??;
    let mut seen = std::collections::HashSet::new();
    let mut calls = 0;
    let result = timeout(Duration::from_secs(5), async {
        while seen.len() < 18 {
            let row = claims.recv().await.unwrap();
            assert!(seen.insert(row["id"].as_str().unwrap().to_owned()));
            if row["job"]["kind"] == "start" {
                calls += 1;
            }
        }
    })
    .await;
    eprintln!(
        "LISTEN stalled: {} unique claims ({calls} calls) in {:?}",
        seen.len(),
        start.elapsed()
    );
    stop.send_replace(true);
    timeout(Duration::from_secs(1), &mut worker).await??;
    result?;
    assert_eq!(calls, 16);
    let mut bytes = Vec::new();
    timeout(
        Duration::from_secs(1),
        tokio::io::AsyncReadExt::read_to_end(&mut conn, &mut bytes),
    )
    .await??;
    assert!(!bytes.is_empty());
    let mut tx = admin.transaction().await?;
    let skipped=apps::query(&mut tx,"DELETE FROM notify_jobs WHERE id LIKE $1||'%' AND outcome='skipped' RETURNING to_json(id)::text",&[&prefix]).await?;
    assert_eq!(skipped.len(), 18);
    tx.commit().await?;
    Ok(())
}

#[tokio::test]
#[ignore = "Dedicated empty PostgreSQL with sql/notify-grants.sql"]
async fn listen_retries_are_spaced_and_recovery_wakes_claims() -> anyhow::Result<()> {
    use tokio::{
        sync::Notify,
        time::{Duration, Instant, timeout},
    };
    let url = std::env::var("NOTIFY_TEST_DATABASE_URL")?;
    let mut admin = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let wake = Notify::new();
    let mut attempts = Vec::new();
    let watcher = super::watch_notifications(&wake, || {
        attempts.push(Instant::now());
        let count = attempts.len();
        let url = &url;
        async move {
            match count {
                1 => anyhow::bail!("connection refused"),
                2 => std::future::pending().await,
                _ => crate::test_db::listen(url).await,
            }
        }
    });
    let check = async {
        // The first wake covers jobs queued during the outage. No NOTIFY yet.
        timeout(Duration::from_secs(10), wake.notified()).await?;
        toasty::sql::statement("NOTIFY zoo_notify")
            .exec(&mut admin)
            .await?;
        timeout(Duration::from_secs(2), wake.notified()).await?;
        Ok::<_, anyhow::Error>(())
    };
    tokio::select! {
        _=watcher=>unreachable!(),
        result=check=>result?,
    }
    assert_eq!(attempts.len(), 3);
    assert!(attempts[1] - attempts[0] >= Duration::from_secs(2));
    assert!(attempts[2] - attempts[1] >= Duration::from_secs(4));
    Ok(())
}

#[test]
fn dedicated_public_configuration() -> anyhow::Result<()> {
    const CHILD: &str = "NOTIFY_PUBLIC_TEST_CHILD";
    if let Ok(valid) = std::env::var(CHILD) {
        assert!(super::dedicated());
        assert_eq!(super::validate_api().is_ok(), valid == "true");
        if valid == "true" {
            assert_eq!(super::public_key()?, super::setting("VAPID_PUBLIC_KEY"));
            assert_eq!(super::project()?, super::setting("FCM_PROJECT_ID"));
        }
        return Ok(());
    }
    let mut failed = vec![];
    for (name, key, project, valid) in [
        ("disabled", "", "", true),
        (
            "public only",
            crate::push::tests::TEST_PUBLIC,
            "test-project",
            true,
        ),
        ("invalid key", "invalid", "", false),
        ("invalid point", &format!("B{}", "A".repeat(86)), "", false),
        ("invalid project", "", "../invalid", false),
        ("long project", "", &"x".repeat(101), false),
    ] {
        let status = std::process::Command::new(std::env::current_exe()?)
            .arg("dedicated_public_configuration")
            .env_clear()
            .env(CHILD, valid.to_string())
            .env("ZOO_NOTIFY_MODE", "dedicated")
            .env("VAPID_PUBLIC_KEY", key)
            .env("FCM_PROJECT_ID", project)
            .output()?;
        if !status.status.success() || !String::from_utf8_lossy(&status.stdout).contains("1 passed")
        {
            failed.push(name);
        }
    }
    assert!(failed.is_empty(), "{failed:?}");
    Ok(())
}

#[tokio::test]
#[ignore = "Isolated PostgreSQL with sql/notify-grants.sql"]
async fn dedicated_fcm_scope() -> anyhow::Result<()> {
    let mut db = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let mut tx = db.transaction().await?;
    let id = uuid::Uuid::new_v4().to_string();
    for sql in [
        core_fixture::INSERT_FCM_TEST_USER,
        core_fixture::INSERT_PRIVATE_TEST_DM,
        core_fixture::ADD_TEST_CHANNEL_MEMBER,
        core_fixture::INSERT_TEST_MESSAGE,
        "INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type) VALUES($1,$1,$1,$1,$1,'dm')",
        calls_fixture::INSERT_TEST_CALL_INVITE,
        "INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES($1,$1,'fcm:device:'||$1,now()),('opt-'||$1,$1,'fcm:second:'||$1||':dm-calls',now())",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    let mut observed = Vec::new();
    for (kind, dm, missed) in [
        ("event", true, false),
        ("event", true, true),
        ("start", false, false),
        ("start", true, false),
        ("end", false, false),
        ("end", true, false),
    ] {
        toasty::sql::statement(core_fixture::SET_TEST_CHANNEL_DM)
            .bind(&id)
            .bind(dm.to_string())
            .exec(&mut tx)
            .await?;
        if missed {
            toasty::sql::statement("UPDATE notification_events SET notification_type='missed_call',message_id=NULL WHERE id=$1").bind(&id).exec(&mut tx).await?;
        }
        if kind == "end" {
            toasty::sql::statement(calls_fixture::ACCEPT_TEST_CALL_INVITE)
                .bind(&id)
                .exec(&mut tx)
                .await?;
        }
        let job = json!({"kind":kind,"id":id,"recipient":id});
        insert(&mut tx, vec![job]).await?;
        let rows = apps::query(
            &mut tx,
            "DELETE FROM notify_jobs WHERE job->>'recipient'=$1 RETURNING job::text",
            &[&id],
        )
        .await?;
        // Recreate legacy rows independently of the enqueue filter.
        toasty::sql::statement("INSERT INTO notify_jobs(id,lease,ready_at,job)
            SELECT id,'probe',now()+interval '1 hour',jsonb_build_object('id',$1::text,'kind',$2::text,'provider','fcm','recipient',$1,'device',id,
              'generation',encode(sha256(convert_to(jsonb_build_array(endpoint,p256dh,auth_secret,extract(epoch FROM created_at))::text,'UTF8')),'hex'))
            FROM push_subscriptions WHERE user_id=$1").bind(&id).bind(kind).exec(&mut tx).await?;
        for device in [id.clone(), format!("opt-{id}")] {
            let allowed = if kind == "event" {
                !missed
            } else {
                dm && device != id
            };
            let queued = rows.iter().any(|r| r["device"] == device);
            toasty::sql::statement("SET LOCAL ROLE zoo_notify_worker")
                .exec(&mut tx)
                .await?;
            let target = apps::query(&mut tx, TARGET, &[&device, "probe"])
                .await?
                .pop();
            let digest = target
                .as_ref()
                .and_then(|t| t["digest"].as_str())
                .unwrap_or("missing");
            let started = !apps::query(&mut tx, START, &[&device, "probe", digest])
                .await?
                .is_empty();
            if !allowed {
                toasty::sql::query("SELECT notify_private.invalidate($1,'probe',NULL)::text")
                    .bind(&device)
                    .exec(&mut tx)
                    .await?;
            }
            toasty::sql::statement("RESET ROLE").exec(&mut tx).await?;
            let kept = PushSubscription::get_by_id(&mut tx, device.as_str())
                .await
                .is_ok();
            if (queued, target.is_some(), started, kept) != (allowed, allowed, allowed, true) {
                observed.push((
                    kind,
                    dm,
                    missed,
                    device != id,
                    queued,
                    target.is_some(),
                    started,
                    kept,
                ));
            }
            if !kept {
                break;
            }
        }
        if !observed.is_empty() {
            break;
        }
        toasty::sql::statement("DELETE FROM notify_jobs WHERE job->>'recipient'=$1")
            .bind(&id)
            .exec(&mut tx)
            .await?;
    }
    assert!(
        observed.is_empty(),
        "kind,dm,missed,opt,queued,read,started,kept: {observed:?}"
    );
    Ok(())
}

#[tokio::test]
#[ignore = "Isolated PostgreSQL with sql/notify-grants.sql"]
async fn busy_priority_tasks_do_not_starve_fifo() -> anyhow::Result<()> {
    let mut core = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let worker = crate::test_db::init_db(&std::env::var("NOTIFY_TEST_DATABASE_URL")?).await?;
    let key = uuid::Uuid::new_v4().to_string();
    toasty::sql::statement("INSERT INTO notify_jobs(id,job,ready_at) SELECT $1||n::text,
        jsonb_build_object('kind',CASE WHEN n=0 THEN 'event' ELSE 'end' END),
        now()-CASE WHEN n=0 THEN interval '1 minute' ELSE interval '1 second' END FROM generate_series(0,16) n")
        .bind(&key).exec(&mut core).await?;
    let mut active = tokio::task::JoinSet::new();
    for _ in 0..7 {
        active.spawn(std::future::pending());
    }
    let (stop, rx) = tokio::sync::watch::channel(false);
    let mut seen = Vec::new();
    tokio::time::timeout(
        std::time::Duration::from_secs(3),
        super::claim_loop(
            worker,
            rx,
            |_, row| {
                seen.push(row["job"]["kind"].clone());
                if seen.len() == 3 {
                    stop.send_replace(true);
                }
            },
            &tokio::sync::Notify::new(),
            &mut active,
        ),
    )
    .await?;
    active.shutdown().await;
    toasty::sql::statement("DELETE FROM notify_jobs WHERE id LIKE $1||'%'")
        .bind(&key)
        .exec(&mut core)
        .await?;
    assert_eq!(seen, ["event", "end", "end"]);
    Ok(())
}

#[tokio::test]
#[ignore = "Isolated PostgreSQL and local Web Push mock"]
async fn embedded_deleted_channel_only_closes_keyed_web_invite() -> anyhow::Result<()> {
    use crate::push::{
        self, SubscriptionKeys,
        tests::{TEST_PRIVATE, TEST_PUBLIC},
    };
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{header, method},
    };
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(header("Content-Encoding", "aes128gcm"))
        .respond_with(ResponseTemplate::new(201))
        .expect(1)
        .mount(&server)
        .await;
    let (receiver, auth) = ece::generate_keypair_and_auth_secret().unwrap();
    let keys = SubscriptionKeys {
        p256dh: URL_SAFE_NO_PAD.encode(receiver.pub_as_raw().unwrap()),
        auth: URL_SAFE_NO_PAD.encode(auth),
    };
    let mut db = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let mut tx = db.transaction().await?;
    let id = uuid::Uuid::new_v4().to_string();
    for sql in [
        core_fixture::INSERT_TEST_CALLER_AND_BYSTANDER,
        core_fixture::INSERT_PRIVATE_TEST_DM,
        core_fixture::ADD_TEST_CHANNEL_MEMBER,
        calls_fixture::INSERT_TEST_CALL_INVITE,
        core_fixture::INSERT_PRIVATE_TEST_MESSAGE,
        "INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type) VALUES($1,$1,$1,$1,$1,'mention')",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    toasty::sql::statement(
        "INSERT INTO push_subscriptions(id,user_id,endpoint,p256dh,auth_secret,created_at)
        VALUES($1,$1,$2,$3,$4,now()),('legacy-'||$1,$1,'legacy-'||$1,NULL,NULL,now()),
        ('android-'||$1,$1,'fcm:device:'||$1||':dm-calls',NULL,NULL,now())",
    )
    .bind(&id)
    .bind(server.uri())
    .bind(&keys.p256dh)
    .bind(&keys.auth)
    .exec(&mut tx)
    .await?;
    let invite = CallInvitePush {
        id: id.clone(),
        channel_id: id.clone(),
        inviter_id: id.clone(),
        invitee_id: id.clone(),
    };
    let sub = PushSubscription::get_by_id(&mut tx, id.as_str()).await?;
    let notification = Notification::get_by_id(&mut tx, id.as_str()).await?;
    let start = Source::Call(&invite, false);
    let event = Source::Event(&notification);
    let end = Source::Call(&invite, true);
    assert!(start.allowed_in(&mut tx, &sub).await?.is_some());
    assert!(event.allowed_in(&mut tx, &sub).await?.is_some());
    toasty::sql::statement(core_fixture::DELETE_TEST_CHANNEL_SOFTLY)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    assert!(start.allowed_in(&mut tx, &sub).await?.is_none());
    assert!(event.allowed_in(&mut tx, &sub).await?.is_none());
    assert!(end.allowed_in(&mut tx, &sub).await?.is_none());
    toasty::sql::statement(calls_fixture::CANCEL_TEST_CALL_INVITE)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    for prefix in ["legacy-", "android-"] {
        let excluded =
            PushSubscription::get_by_id(&mut tx, format!("{prefix}{id}").as_str()).await?;
        assert!(end.allowed_in(&mut tx, &excluded).await?.is_none());
    }
    for stale in [
        PushSubscription {
            p256dh: Some("old".into()),
            ..sub.clone()
        },
        PushSubscription {
            auth_secret: Some("old".into()),
            ..sub.clone()
        },
        PushSubscription {
            created_at: "2000-01-01T00:00:00".parse()?,
            ..sub.clone()
        },
    ] {
        assert!(end.allowed_in(&mut tx, &stale).await?.is_none());
    }
    toasty::sql::statement(calls_fixture::CHANGE_TEST_CALL_INVITEE)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    assert!(end.allowed_in(&mut tx, &sub).await?.is_none());
    toasty::sql::statement(calls_fixture::RESTORE_TEST_CALL_INVITEE)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    assert!(end.allowed_in(&mut tx, &sub).await?.is_some());
    drop(tx);
    let (payload, _) = push::call_invite_end_notification(&invite, true);
    let config = push::PushConfig::parse(
        TEST_PUBLIC.into(),
        TEST_PRIVATE.into(),
        "mailto:test@example.com".into(),
    )?
    .unwrap();
    let client = reqwest::Client::builder().no_proxy().build()?;
    push::send(
        &client,
        &config,
        server.uri().parse()?,
        Some(keys.encrypt_fitting(&payload)?),
    )
    .await?;
    let requests = server.received_requests().await.unwrap();
    let decoded = ece::decrypt(
        &receiver.raw_components().unwrap(),
        &auth,
        &requests[0].body,
    )
    .unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&decoded)?,
        json!({"title":"","body":"","url":"","tag":format!("zoo-call-{id}"),"notificationType":"call_invite_end","inviteId":id})
    );
    Ok(())
}

#[tokio::test]
#[ignore = "Isolated PostgreSQL with sql/notify-grants.sql"]
async fn queued_event_hides_sensitive_avatar_and_stops_when_read() -> anyhow::Result<()> {
    let mut db = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let mut tx = db.transaction().await?;
    let id = uuid::Uuid::new_v4().to_string();
    for sql in [
        core_fixture::INSERT_FCM_TEST_USER,
        core_fixture::SET_TEST_AVATAR,
        core_fixture::INSERT_PRIVATE_TEST_CHANNEL,
        core_fixture::ADD_TEST_CHANNEL_MEMBER,
        core_fixture::INSERT_TEST_MESSAGE,
        "INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type) VALUES($1,$1,$1,$1,$1,'mention')",
        "INSERT INTO push_subscriptions(id,user_id,endpoint,created_at) VALUES($1,$1,'fcm:device:'||$1,now())",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    insert(
        &mut tx,
        vec![json!({"kind":"event","id":id,"recipient":id})],
    )
    .await?;
    let row = apps::one(&mut tx, super::CLAIM, &["read-test"]).await?;
    let key = row["id"].as_str().unwrap();
    let before = apps::one(&mut tx, TARGET, &[key, "read-test"]).await?;
    assert_eq!(before["data"]["avatar_url"], "https://example.org/avatar");
    toasty::sql::statement(core_fixture::MARK_TEST_CHANNEL_SENSITIVE)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    let target = apps::one(&mut tx, TARGET, &[key, "read-test"]).await?;
    assert!(target["data"]["avatar_url"].is_null());
    let sub = PushSubscription::get_by_id(&mut tx, id.as_str()).await?;
    let event = Notification::get_by_id(&mut tx, id.as_str()).await?;
    assert!(
        Source::Event(&event)
            .allowed_in(&mut tx, &sub)
            .await?
            .is_some()
    );
    toasty::sql::statement("SAVEPOINT before_cursor")
        .exec(&mut tx)
        .await?;
    toasty::sql::statement(core_fixture::READ_TEST_MESSAGE)
        .bind(&id)
        .exec(&mut tx)
        .await?;
    assert!(
        Source::Event(&event)
            .allowed_in(&mut tx, &sub)
            .await?
            .is_none()
    );
    assert!(
        apps::query(
            &mut tx,
            START,
            &[key, "read-test", target["digest"].as_str().unwrap()]
        )
        .await?
        .is_empty()
    );
    assert_eq!(target["data"]["is_root"], true);
    toasty::sql::statement("SAVEPOINT thread")
        .exec(&mut tx)
        .await?;
    for sql in [
        core_fixture::INSERT_TEST_REPLY,
        "UPDATE notification_events SET message_id=$1||'-reply' WHERE id=$1",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    let reply = Notification::get_by_id(&mut tx, id.as_str()).await?;
    assert!(
        Source::Event(&reply)
            .allowed_in(&mut tx, &sub)
            .await?
            .is_some()
    );
    assert_eq!(
        apps::one(&mut tx, TARGET, &[key, "read-test"]).await?["data"]["is_root"],
        false
    );
    toasty::sql::statement("ROLLBACK TO SAVEPOINT thread")
        .exec(&mut tx)
        .await?;
    toasty::sql::statement(
        "UPDATE notification_events SET notification_type='reaction' WHERE id=$1",
    )
    .bind(&id)
    .exec(&mut tx)
    .await?;
    assert!(
        Source::Event(&event)
            .allowed_in(&mut tx, &sub)
            .await?
            .is_some()
    );
    assert!(
        apps::one(&mut tx, TARGET, &[key, "read-test"])
            .await?
            .is_object()
    );
    toasty::sql::statement("ROLLBACK TO SAVEPOINT before_cursor")
        .exec(&mut tx)
        .await?;
    let receipt = crate::notifications::mark_read(&mut tx, &id, None, None, Some(&id)).await?;
    assert!(receipt.channel_changed);
    assert!(
        apps::query(
            &mut tx,
            START,
            &[key, "read-test", target["digest"].as_str().unwrap()]
        )
        .await?
        .is_empty()
    );
    assert!(
        apps::query(&mut tx, TARGET, &[key, "read-test"])
            .await?
            .is_empty()
    );
    Ok(())
}
