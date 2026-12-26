//! Run in a disposable schema-initialized database with ZOO_NOTIFY_MODE=dedicated.
use futures_util::future::try_join_all;
use std::time::Instant;
use uuid::Uuid;

fn stats(mut values: Vec<f64>) -> [f64; 3] {
    values.sort_by(f64::total_cmp);
    [50, 95, 100].map(|p| values[(values.len() * p).div_ceil(100) - 1])
}

#[tokio::test]
#[ignore = "Dedicated local database with no push workers"]
async fn read_pool_and_write_cost() -> anyhow::Result<()> {
    let url = std::env::var("NOTIFY_BUDGET_URL")?;
    assert_eq!(reqwest::Url::parse(&url)?.host_str(), Some("127.0.0.1"));
    assert!(citadel_notify::push::worker::dedicated());
    let (admin, conn) = tokio_postgres::connect(&url, tokio_postgres::NoTls).await?;
    tokio::spawn(conn);
    let empty: bool = admin
        .query_one("SELECT NOT EXISTS (SELECT FROM notify_jobs)", &[])
        .await?
        .get(0);
    anyhow::ensure!(empty, "use an empty isolated database");
    let db = backend::db::init_db_with_pool(&url, 4).await?;
    let mut previous = 0;
    let prefix = Uuid::new_v4();
    for total in [300_000, 1_000_000] {
        admin.batch_execute(&format!("INSERT INTO notify_jobs(id,job,ready_at,outcome)
            SELECT '{prefix}:'||n,'{{}}',now()+interval '1 day','started' FROM generate_series({},{total}) n; ANALYZE notify_jobs",previous+1)).await?;
        previous = total;
        let mut users = vec![];
        for _ in 0..8 {
            let user = Uuid::new_v4().to_string();
            admin.batch_execute(&format!("
                    INSERT INTO users(id,user_name,display_name) VALUES ('{user}','{user}','Test');
                    INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES ('{user}','{user}','{user}',false);
                    INSERT INTO messages(id,channel_id,user_id,content) VALUES ('{user}','{user}','{user}','test');
                    INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type)
                        SELECT gen_random_uuid()::text,'{user}','{user}','{user}','{user}','mention' FROM generate_series(1,80);
                    INSERT INTO push_subscriptions(id,user_id,endpoint,created_at)
                        VALUES (gen_random_uuid()::text,'{user}','fcm:device1:{user}',now());
                ")).await?;
            let ids: Vec<String> = admin
                .query(
                    "SELECT id FROM notification_events WHERE user_id=$1 LIMIT 41",
                    &[&user],
                )
                .await?
                .iter()
                .map(|r| r.get(0))
                .collect();
            users.push((user, ids));
        }
        // Change one dimension at a time without changing the recipients.
        for (unread, devices) in [(80, 1), (80, 4), (240, 4)] {
            for (user, _) in &users {
                if unread == 240 {
                    admin.execute("INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type)
                        SELECT gen_random_uuid()::text,$1,$1,$1,$1,'mention' FROM generate_series(81,240)", &[user]).await?;
                } else if devices == 4 {
                    admin.execute("INSERT INTO push_subscriptions(id,user_id,endpoint,created_at)
                        SELECT gen_random_uuid()::text,$1,'fcm:device'||n||':'||$1,now() FROM generate_series(2,4) n", &[user]).await?;
                }
            }
            admin
                .batch_execute("ANALYZE notification_events; ANALYZE push_subscriptions")
                .await?;
            for workers in [1, 8] {
                for all in [false, true] {
                    let mut samples = vec![];
                    for _ in 0..30 {
                        samples.extend(
                            try_join_all(users[..workers].iter().map(|(user, ids)| {
                                let db = db.clone();
                                async move {
                                    let start = Instant::now();
                                    let mut connection = db.connection().await?;
                                    let wait = start.elapsed().as_secs_f64() * 1000.;
                                    let mut tx = connection.transaction().await?;
                                    let result = citadel_notify::notifications::mark_read(
                                        &mut tx,
                                        user,
                                        (!all).then_some(ids.as_slice()),
                                        None,
                                        None,
                                    )
                                    .await?;
                                    let write = start.elapsed().as_secs_f64() * 1000. - wait;
                                    assert_eq!(result.updated_count, if all { unread } else { 41 });
                                    tx.rollback().await?;
                                    Ok::<_, anyhow::Error>((wait, write))
                                }
                            }))
                            .await?,
                        );
                    }
                    let (pool, write) = samples.iter().copied().unzip();
                    println!(
                        "{total} {unread} {devices} {workers} {all} first={:.3?} pool={:.3?} write={:.3?}",
                        samples[0],
                        stats(pool),
                        stats(write)
                    );
                }
            }
        }
    }
    Ok(())
}
