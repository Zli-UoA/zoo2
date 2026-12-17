//! The API submits references. Only the consumer resolves payloads and credentials.
use super::{CallInvitePush, PushConfig, fcm};
use crate::{
    apns::ApnsConfig,
    apps,
    error::AppError,
    models::{ApnsSubscription, Notification},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::atomic::{AtomicU64, Ordering::Relaxed},
    time::Duration,
};
use tokio::{
    sync::watch,
    task::JoinSet,
    time::{sleep, timeout},
};

fn setting(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}
pub(crate) fn dedicated() -> bool {
    setting("ZOO_NOTIFY_MODE").as_deref() == Some("dedicated")
}
pub fn credentials() -> anyhow::Result<()> {
    ApnsConfig::from_env("sandbox")?;
    ApnsConfig::from_env("production")?;
    PushConfig::from_env()?;
    fcm::FcmConfig::from_env()?;
    Ok(())
}
pub fn validate_api() -> anyhow::Result<()> {
    match setting("ZOO_NOTIFY_MODE").as_deref() {
        None | Some("embedded") => credentials(),
        Some("dedicated") => {
            apns_enabled("sandbox")?;
            apns_enabled("production")?;
            Ok(())
        }
        _ => anyhow::bail!("invalid ZOO_NOTIFY_MODE"),
    }
}
pub(crate) fn public_key() -> anyhow::Result<Option<String>> {
    if dedicated() {
        Ok(setting("VAPID_PUBLIC_KEY"))
    } else {
        Ok(PushConfig::from_env()?.map(|c| c.public_key))
    }
}
pub(crate) fn project() -> anyhow::Result<Option<String>> {
    if dedicated() {
        Ok(setting("FCM_PROJECT_ID"))
    } else {
        Ok(fcm::FcmConfig::from_env()?.map(|c| c.project_id))
    }
}
pub(crate) fn apns_enabled(environment: &str) -> anyhow::Result<bool> {
    if dedicated() {
        Ok(setting(&format!(
            "APNS_{}_ENABLED",
            environment.to_ascii_uppercase()
        ))
        .map(|v| v.parse())
        .transpose()?
        .unwrap_or(false))
    } else {
        Ok(ApnsConfig::from_env(environment)?.is_some())
    }
}

#[derive(Serialize, Deserialize)]
pub(super) enum Job {
    Event(String),
    Call(CallInvitePush, bool, bool),
    Test {
        device: String,
        user: String,
        generation: String,
        test: String,
    },
}
impl Job {
    fn key(&self) -> String {
        match self {
            Self::Event(id) => format!("event:{id}"),
            Self::Call(invite, end, _) => format!("call:{end}:{}", invite.id),
            Self::Test { .. } => format!("test:{}", uuid::Uuid::new_v4()),
        }
    }
    async fn deliver(self, mut db: toasty::Db) -> anyhow::Result<()> {
        match self {
            Self::Event(id) => {
                let Some(n) = Notification::filter(Notification::fields().id().eq(id))
                    .first()
                    .exec(&mut db)
                    .await?
                else {
                    return Ok(());
                };
                let (a, b) = tokio::join!(
                    crate::apns::deliver_batch(db.clone(), std::slice::from_ref(&n)),
                    super::deliver(db, vec![n.clone()])
                );
                a?;
                b?;
            }
            Self::Call(invite, end, sfu) => {
                let apns = async {
                    if !end {
                        crate::apns::deliver_invites(db.clone(), vec![invite.clone()], sfu).await;
                    }
                };
                let (_, other) = tokio::join!(
                    apns,
                    super::deliver_call_invites(db.clone(), vec![invite.clone()], end)
                );
                other?;
            }
            Self::Test {
                device,
                user,
                generation,
                test,
            } => {
                let sub = ApnsSubscription::get_by_id(&mut db, device.as_str()).await?;
                anyhow::ensure!(
                    sub.user_id == user && sub.revocation_hash == generation,
                    "registration changed"
                );
                crate::apns::test_device(&mut db, &sub, &test).await?;
            }
        }
        Ok(())
    }
}

async fn insert(db: &mut toasty::Db, jobs: Vec<Job>) -> anyhow::Result<String> {
    let rows: Vec<_> = jobs
        .into_iter()
        .map(|job| json!({"id":job.key(),"job":job}))
        .collect();
    #[cfg(test)]
    let timer = std::time::Instant::now();
    #[cfg(test)]
    let mut db = db.connection().await?;
    #[cfg(test)]
    let pool_ms = timer.elapsed().as_secs_f64() * 1000.;
    let mut tx = db.transaction().await?;
    toasty::sql::statement(
        "INSERT INTO notify_jobs(id,job)
        SELECT id,job FROM jsonb_to_recordset($1::text::jsonb) AS j(id text, job jsonb)
        ON CONFLICT DO NOTHING",
    )
    .bind(json!(rows).to_string())
    .exec(&mut tx)
    .await?;
    toasty::sql::statement("NOTIFY zoo_notify")
        .exec(&mut tx)
        .await?;
    tx.commit().await?;
    #[cfg(test)]
    budget::record(pool_ms, timer.elapsed().as_secs_f64() * 1000.);
    Ok(rows[0]["id"].as_str().unwrap().to_owned())
}
pub(super) async fn enqueue(mut db: toasty::Db, jobs: Vec<Job>) {
    if insert(&mut db, jobs).await.is_err() {
        tracing::error!("Push queue insert failed after commit");
    }
}
pub(crate) async fn test_device(
    db: &mut toasty::Db,
    sub: &ApnsSubscription,
    test: &str,
) -> Result<(), AppError> {
    let id = insert(
        db,
        vec![Job::Test {
            device: sub.id.clone(),
            user: sub.user_id.clone(),
            generation: sub.revocation_hash.clone(),
            test: test.into(),
        }],
    )
    .await?;
    // The existing endpoint promises Apple acceptance, not merely enqueue success.
    timeout(Duration::from_secs(15), async {
        loop {
            sleep(Duration::from_millis(250)).await;
            let mut tx = db.transaction().await?;
            let result = apps::one(
                &mut tx,
                "SELECT json_build_object('status',outcome)::text FROM notify_jobs WHERE id=$1",
                &[&id],
            )
            .await?;
            match result["status"].as_str() {
                Some("ok") => return Ok(()),
                Some("error") => {
                    return Err(AppError::BadGateway(
                        "Appleへのテスト通知に失敗しました".into(),
                    ));
                }
                _ => {}
            }
        }
    })
    .await
    .map_err(|_| AppError::ServiceUnavailable("テスト通知がタイムアウトしました".into()))?
}

static LAG: AtomicU64 = AtomicU64::new(0);
static SUCCESS: AtomicU64 = AtomicU64::new(0);
static FAILED: AtomicU64 = AtomicU64::new(0);
static REVOKED: AtomicU64 = AtomicU64::new(0);
pub(crate) fn record(accepted: bool, invalid: bool) {
    if invalid {
        REVOKED.fetch_add(1, Relaxed);
    }
    if accepted { &SUCCESS } else { &FAILED }.fetch_add(1, Relaxed);
}
pub async fn metrics() -> String {
    format!(
        "{}\nzoo_notify_ready_lag_seconds {}\nzoo_notify_success_total {}\nzoo_notify_failure_total {}\nzoo_notify_invalid_tokens_total {}\n",
        crate::metrics::render_prometheus(),
        LAG.load(Relaxed),
        SUCCESS.load(Relaxed),
        FAILED.load(Relaxed),
        REVOKED.load(Relaxed)
    )
}

const CLAIM: &str = "WITH candidate AS MATERIALIZED (
    SELECT id,ready_at FROM notify_jobs WHERE ready_at<=now()
    ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
) UPDATE notify_jobs j SET lease=$1,ready_at=now()+interval '30 seconds'
FROM candidate c WHERE j.id=c.id RETURNING json_build_object('id',j.id,'job',j.job,
    'cleanup',j.outcome IS NOT NULL,'lag',floor(extract(epoch FROM now()-c.ready_at)))::text";
async fn claim(
    db: &mut toasty::Db,
    lease: &str,
    stop: &watch::Receiver<bool>,
) -> anyhow::Result<Option<Value>> {
    let mut tx = db.transaction().await?;
    let row = apps::query(&mut tx, CLAIM, &[lease]).await?.pop();
    if *stop.borrow() {
        return Ok(None);
    }
    tx.commit().await?;
    LAG.store(
        row.as_ref().and_then(|r| r["lag"].as_u64()).unwrap_or(0),
        Relaxed,
    );
    Ok(row)
}

// Fence stale claimants and persist a tombstone BEFORE external I/O. A crash after
// this point may lose a push, but cannot replay devices that already accepted it.
async fn process(mut db: toasty::Db, row: Value, lease: String) -> anyhow::Result<()> {
    let id = row["id"].as_str().unwrap();
    if row["cleanup"] == true {
        toasty::sql::statement("DELETE FROM notify_jobs WHERE id=$1 AND lease=$2")
            .bind(id)
            .bind(lease)
            .exec(&mut db)
            .await?;
        return Ok(());
    }
    let mut tx = db.transaction().await?;
    let owned=apps::query(&mut tx,"UPDATE notify_jobs SET outcome='started',ready_at=now()+interval '1 day'
        WHERE id=$1 AND lease=$2 AND ready_at>clock_timestamp() AND outcome IS NULL RETURNING 'true'::text",&[id,&lease]).await?;
    tx.commit().await?;
    if owned.is_empty() {
        return Ok(());
    }
    let job: Job = serde_json::from_value(row["job"].clone())?;
    let test = matches!(job, Job::Test { .. });
    let result = job.deliver(db.clone()).await;
    if test {
        toasty::sql::statement("UPDATE notify_jobs SET outcome=$3 WHERE id=$1 AND lease=$2")
            .bind(id)
            .bind(lease)
            .bind(if result.is_ok() { "ok" } else { "error" })
            .exec(&mut db)
            .await?;
    }
    result
}

async fn listen(url: &str) -> anyhow::Result<crate::db::PgNotificationListener> {
    let listener = crate::db::connect_raw_listener(url).await?;
    listener.client.batch_execute("LISTEN zoo_notify").await?;
    Ok(listener)
}

pub async fn worker_until(mut db: toasty::Db, url: String, mut stop: watch::Receiver<bool>) {
    let mut listener = None;
    let mut active = JoinSet::new();
    let poll = Duration::from_secs(2);
    while !*stop.borrow() {
        while active.try_join_next().is_some() {}
        if active.len() >= 8 {
            tokio::select! {_=active.join_next()=>{},_=stop.changed()=>break}
            continue;
        }
        if listener.is_none() {
            listener = timeout(poll, listen(&url)).await.ok().and_then(Result::ok);
        }
        let lease = uuid::Uuid::new_v4().to_string();
        let guard = stop.clone();
        let next = tokio::select! {_=stop.changed()=>break,r=claim(&mut db,&lease,&guard)=>r};
        match next {
            Ok(Some(row)) => {
                let db = db.clone();
                active.spawn(async move {
                    if process(db, row, lease).await.is_err() {
                        tracing::warn!("Push job failed");
                    }
                });
                continue;
            }
            Err(_) => tracing::warn!("Push claim failed"),
            Ok(None) => {}
        }
        tokio::select! {
            _=stop.changed()=>break,
            _=sleep(poll)=>{},
            closed=async{
                if let Some(l)=listener.as_mut(){l.notifications.recv().await.is_none()}else{std::future::pending().await}
            }=>if closed{listener=None;sleep(poll).await;}
        }
    }
    while active.join_next().await.is_some() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "Dedicated empty PostgreSQL with sql/notify-grants.sql"]
    async fn lease_excludes_peers_and_fences_expired_owner() -> anyhow::Result<()> {
        let url = std::env::var("NOTIFY_TEST_DATABASE_URL")?;
        let mut admin = crate::db::init_db(&std::env::var("DATABASE_URL")?).await?;
        let mut db = crate::db::init_db(&url).await?;
        let mut peer = db.clone();
        let mut listener = listen(&url).await?;
        let event = uuid::Uuid::new_v4().to_string();
        let id = insert(
            &mut admin,
            vec![Job::Event(event.clone()), Job::Event(event)],
        )
        .await?;
        assert!(
            timeout(Duration::from_secs(2), listener.notifications.recv())
                .await?
                .is_some()
        );
        let (stop, rx) = watch::channel(false);
        let (a, b) = tokio::try_join!(claim(&mut db, "old", &rx), claim(&mut peer, "old", &rx))?;
        assert_ne!(a.is_some(), b.is_some());
        let stale = a.or(b).unwrap();
        assert_eq!(stale["id"], id);
        toasty::sql::statement("UPDATE notify_jobs SET ready_at=now() WHERE id=$1")
            .bind(&id)
            .exec(&mut admin)
            .await?;
        let current = claim(&mut db, "new", &rx).await?.unwrap();
        process(db.clone(), stale, "old".into()).await?;
        process(db.clone(), current, "new".into()).await?;
        let mut tx = admin.transaction().await?;
        assert_eq!(apps::one(&mut tx,"SELECT json_build_object('state',outcome,'lease',lease)::text FROM notify_jobs WHERE id=$1",&[&id]).await?,json!({"state":"started","lease":"new"}));
        tx.commit().await?;
        toasty::sql::statement("UPDATE notify_jobs SET ready_at=now() WHERE id=$1")
            .bind(&id)
            .exec(&mut admin)
            .await?;
        stop.send_replace(true);
        assert!(claim(&mut db, "stopped", &rx).await?.is_none());
        stop.send_replace(false);
        let cleanup = claim(&mut db, "cleanup", &rx).await?.unwrap();
        assert_eq!(cleanup["cleanup"], true);
        process(db.clone(), cleanup, "cleanup".into()).await?;
        assert!(claim(&mut db, "last", &rx).await?.is_none());
        Ok(())
    }
}

#[cfg(test)]
#[path = "../../tests/support/notify_authorization.rs"]
mod authorization_tests;

#[cfg(test)]
#[path = "../../tests/notify/api.rs"]
mod budget;
