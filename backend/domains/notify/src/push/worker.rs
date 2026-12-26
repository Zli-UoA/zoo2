//! The API submits references. Only the consumer resolves payloads and credentials.
use super::{CallInvitePush, PushConfig, fcm};
use crate::{
    Error,
    apns::ApnsConfig,
    models::{ApnsSubscription, Notification},
    rows as apps,
};

use serde_json::{Value, json};
use std::{
    sync::atomic::{AtomicU64, Ordering::Relaxed},
    time::Duration,
};
use tokio::{
    sync::{Notify, watch},
    task::JoinSet,
    time::{Instant, sleep, timeout, timeout_at},
};

fn setting(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}
pub fn dedicated() -> bool {
    setting("ZOO_NOTIFY_MODE").as_deref() == Some("dedicated")
}
pub fn credentials() -> anyhow::Result<()> {
    ApnsConfig::from_env("sandbox")?;
    ApnsConfig::from_env("production")?;
    PushConfig::from_env()?;
    fcm::FcmConfig::from_env()?;
    Ok(())
}
pub fn validate_worker() -> anyhow::Result<()> {
    credentials()?;
    anyhow::ensure!(
        ApnsConfig::from_env("sandbox")?.is_some()
            || ApnsConfig::from_env("production")?.is_some()
            || PushConfig::from_env()?.is_some()
            || fcm::FcmConfig::from_env()?.is_some(),
        "no Push provider configured"
    );
    Ok(())
}
pub fn validate_api() -> anyhow::Result<()> {
    match setting("ZOO_NOTIFY_MODE").as_deref() {
        None | Some("embedded") => credentials(),
        Some("dedicated") => {
            public_key()?;
            project()?;
            apns_enabled("sandbox")?;
            apns_enabled("production")?;
            Ok(())
        }
        _ => anyhow::bail!("invalid ZOO_NOTIFY_MODE"),
    }
}
pub fn public_key() -> anyhow::Result<Option<String>> {
    if dedicated() {
        let key = setting("VAPID_PUBLIC_KEY");
        if let Some(value) = &key {
            PushConfig::validate_public(value)?;
        }
        Ok(key)
    } else {
        Ok(PushConfig::from_env()?.map(|c| c.public_key))
    }
}
pub fn project() -> anyhow::Result<Option<String>> {
    if dedicated() {
        let project = setting("FCM_PROJECT_ID");
        if let Some(value) = &project {
            fcm::FcmConfig::validate_project(value)?;
        }
        Ok(project)
    } else {
        Ok(fcm::FcmConfig::from_env()?.map(|c| c.project_id))
    }
}
pub fn apns_enabled(environment: &str) -> anyhow::Result<bool> {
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

/// Snapshot only device identity and generation, never the endpoint or message.
pub async fn events(
    tx: &mut toasty::Transaction<'_>,
    events: &[Notification],
) -> Result<(), Error> {
    events_with_reaction(tx, events, None).await
}

pub async fn events_with_reaction(
    tx: &mut toasty::Transaction<'_>,
    events: &[Notification],
    reaction: Option<&str>,
) -> Result<(), Error> {
    if dedicated() && !events.is_empty() {
        insert(
            tx,
            events
                .iter()
                .map(|n| {
                    let mut job = json!({"kind":"event","id":n.id,"recipient":n.user_id});
                    if let Some(key) = reaction {
                        job["reaction"] = json!(key);
                    }
                    job
                })
                .collect(),
        )
        .await?;
    }
    Ok(())
}

pub async fn calls(
    tx: &mut toasty::Transaction<'_>,
    invites: &[CallInvitePush],
    end: bool,
    sfu: bool,
) -> Result<(), Error> {
    if dedicated() && !invites.is_empty() {
        let kind = if end { "end" } else { "start" };
        let jobs = invites
            .iter()
            .map(|i| json!({"kind":kind,"id":i.id,"recipient":i.invitee_id,"sfu":sfu}))
            .collect();
        insert(tx, jobs).await?;
    }
    Ok(())
}

const INSERT:&str="INSERT INTO notify_jobs(id,job)
 SELECT CASE WHEN j->>'kind'='test' THEN j->>'key'
        ELSE concat_ws(':',j->>'kind',j->>'id',d.provider,d.device,d.generation) END,
        j || jsonb_build_object('provider',d.provider,'device',d.device,'generation',d.generation)
 FROM jsonb_array_elements($1::text::jsonb) j
 CROSS JOIN LATERAL (
   SELECT p.id AS device,CASE WHEN p.endpoint LIKE 'fcm:%' THEN 'fcm' ELSE 'web' END AS provider,
     encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex') AS generation
   FROM push_subscriptions p
   WHERE p.user_id=j->>'recipient' AND j->>'kind'<>'test'
     AND CASE
       WHEN j->>'kind'='read' THEN p.endpoint LIKE 'fcm:%'
       WHEN p.endpoint NOT LIKE 'fcm:%' THEN j->>'kind'<>'end' OR (p.p256dh IS NOT NULL AND p.auth_secret IS NOT NULL)
       WHEN j->>'kind'='event' THEN (SELECT n.notification_type<>'missed_call'
           FROM notification_events n WHERE n.id=j->>'id' AND n.user_id=p.user_id)
       WHEN j->>'kind' IN ('start','end') AND p.endpoint LIKE 'fcm:%:dm-calls' THEN
           (SELECT c.is_dm FROM call_invites i JOIN channels c ON c.id=i.channel_id
            WHERE i.id=(j->>'id')::uuid AND i.invitee_id=p.user_id)
       ELSE false END
   UNION ALL
   SELECT a.id,a.environment,CASE WHEN j->>'kind'='test' THEN encode(sha256(convert_to(a.revocation_hash,'UTF8')),'hex')
     ELSE encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex') END
   FROM apns_subscriptions a
   WHERE a.user_id=j->>'recipient' AND j->>'kind' NOT IN ('end','read')
     AND (j->>'kind'<>'test' OR a.id=j->>'device')
     AND (a.id=encode(sha256(('voip:'||a.environment||':'||a.device_token)::bytea),'hex'))=(j->>'kind'='start')
 ) d
 WHERE j->>'kind' NOT IN ('event','start') OR NOT EXISTS (
   SELECT 1 FROM user_event_settings WHERE user_id=j->>'recipient' AND dnd_until>statement_timestamp()
 ) ON CONFLICT DO NOTHING";

pub(super) async fn insert(
    tx: &mut toasty::Transaction<'_>,
    rows: Vec<Value>,
) -> anyhow::Result<()> {
    toasty::sql::statement(INSERT)
        .bind(serde_json::to_string(&rows)?)
        .exec(tx)
        .await?;
    toasty::sql::statement("NOTIFY zoo_notify").exec(tx).await?;
    Ok(())
}

pub(crate) async fn reserve(
    tx: &mut toasty::Transaction<'_>,
    sub: &ApnsSubscription,
    test: &str,
) -> Result<String, Error> {
    if crate::apns::is_voip(sub) {
        return Err(Error::BadRequest(
            "通話用トークンにはテスト通知を送れません".into(),
        ));
    }
    let key = format!("test:{}", uuid::Uuid::new_v4());
    insert(
        tx,
        vec![json!({"kind":"test","key":key,"id":test,"device":sub.id,"recipient":sub.user_id})],
    )
    .await?;
    Ok(key)
}
pub async fn wait_test(db: &mut toasty::Db, id: String) -> Result<(), Error> {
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
                Some("skipped") => {
                    return Err(Error::NotFound("この端末の通知登録を確認できません".into()));
                }
                Some("error") => {
                    return Err(Error::BadGateway(
                        "Appleへのテスト通知に失敗しました".into(),
                    ));
                }
                _ => {}
            }
        }
    })
    .await
    .map_err(|_| Error::ServiceUnavailable("テスト通知がタイムアウトしました".into()))?
}

static PREPARE_FAILED: AtomicU64 = AtomicU64::new(0);
static SUCCESS: AtomicU64 = AtomicU64::new(0);
static FAILED: AtomicU64 = AtomicU64::new(0);
static REVOKED: AtomicU64 = AtomicU64::new(0);
pub(crate) fn record(accepted: bool, invalid: bool) {
    if invalid {
        REVOKED.fetch_add(1, Relaxed);
    }
    if accepted { &SUCCESS } else { &FAILED }.fetch_add(1, Relaxed);
}
const LAG: &str = "SELECT * FROM notify_private.lag_seconds()";
pub async fn metrics(mut db: toasty::Db, render_prometheus: impl FnOnce() -> String) -> String {
    let lag = async {
        let mut tx = db.transaction().await?;
        Ok::<_, anyhow::Error>(
            apps::one(&mut tx, LAG, &[]).await?["lag"]
                .as_f64()
                .unwrap_or(f64::NAN),
        )
    }
    .await
    .unwrap_or(f64::NAN);
    format!(
        "{}\nzoo_notify_ready_lag_seconds {}\nzoo_notify_success_total {}\nzoo_notify_failure_total {}\nzoo_notify_invalid_tokens_total {}\nzoo_notify_prepare_failure_total {}\n",
        render_prometheus(),
        lag,
        SUCCESS.load(Relaxed),
        FAILED.load(Relaxed),
        REVOKED.load(Relaxed),
        PREPARE_FAILED.load(Relaxed)
    )
}

const CLAIM: &str = "SELECT * FROM notify_private.claim($1)";
const CLAIM_CALL: &str = "SELECT * FROM notify_private.claim_call($1)";
async fn claim(
    query: &str,
    db: &mut toasty::Db,
    lease: &str,
    stop: &watch::Receiver<bool>,
) -> anyhow::Result<Option<Value>> {
    let mut tx = db.transaction().await?;
    let row = apps::query(&mut tx, query, &[lease]).await?.pop();
    if *stop.borrow() {
        return Ok(None);
    }
    tx.commit().await?;
    Ok(row)
}

/// Read from the owner view only. The digest also covers edited content and registration keys.
const TARGET: &str = "SELECT * FROM notify_private.target($1,$2)";
const START: &str = "SELECT * FROM notify_private.begin_send($1,$2,$3)";

async fn begin_send(
    db: &mut toasty::Db,
    id: &str,
    lease: &str,
    digest: &str,
) -> anyhow::Result<Option<(Value, std::time::Instant)>> {
    let mut tx = db.transaction().await?;
    let claimed = apps::query(&mut tx, START, &[id, lease, digest])
        .await?
        .pop();
    // The returned interval already includes pool and row lock waits.
    let sampled = std::time::Instant::now();
    tx.commit().await?;
    Ok(claimed.map(|row| (row, sampled)))
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or_default()
}

fn preview(job: &Value, data: &Value) -> (Notification, super::NotificationPreview) {
    let n = Notification {
        id: text(job, "id").into(),
        user_id: text(data, "user").into(),
        actor_id: text(data, "actor_id").into(),
        channel_id: text(data, "channel_id").into(),
        message_id: data["message_id"].as_str().map(str::to_owned),
        notification_type: text(data, "type").into(),
        is_read: false,
        created_at: crate::models::now_utc_millis(),
    };
    let content = data["content"].as_str().map(|s| {
        if s.trim().is_empty() && data["forwarded"] == true {
            super::FORWARDED_MESSAGE_BODY
        } else {
            s
        }
    });
    let p = super::NotificationPreview::new(
        &n,
        text(data, "actor"),
        text(data, "channel"),
        data["dm"] == true,
        content,
    );
    (n, p)
}

fn browser_payload(job: &Value, data: &Value) -> anyhow::Result<super::NotificationPayload> {
    let id = text(job, "id");
    let channel = text(data, "channel_id");
    let actor: String = text(data, "actor").chars().take(60).collect();
    let channel_name: String = text(data, "channel").chars().take(60).collect();
    let dm = data["dm"] == true;
    if job["kind"] != "event" {
        let end = job["kind"] == "end";
        return Ok(super::NotificationPayload {
            title: if end {
                String::new()
            } else if dm {
                actor
            } else {
                format!("{actor} · #{channel_name}")
            },
            body: if end {
                ""
            } else if dm {
                "着信"
            } else {
                "通話に招待されています"
            }
            .into(),
            url: if end {
                String::new()
            } else {
                format!("/channels/{channel}?call_invite={id}")
            },
            tag: super::call_invite_tag(id),
            notification_type: if end {
                "call_invite_end"
            } else {
                "call_invite"
            }
            .into(),
            e2ee: None,
            invite_id: Some(id.into()),
            android_preview: None,
        });
    }
    let (n, p) = preview(job, data);
    let e2ee = if data["encrypted"].is_null() {
        None
    } else {
        Some(super::EncryptedPush {
            recipient_id: n.user_id.clone(),
            message: serde_json::from_value(data["encrypted"].clone())?,
        })
    };
    let android_preview = n.message_id.as_ref().map(|_| super::AndroidPreview {
        // The delivery view returns content only for plaintext, even when ciphertext is absent.
        sender: data["content"]
            .is_string()
            .then(|| (n.actor_id.clone(), n.channel_id.clone())),
        is_root: data["is_root"] == true,
        message_at: data["message_at"].as_i64(),
        reaction: job["reaction"]
            .as_str()
            .filter(|_| data["reaction_allowed"] == true)
            .map(str::to_owned),
        actor,
        channel: if dm { String::new() } else { channel_name },
        avatar_url: data["avatar_url"]
            .as_str()
            .filter(|s| s.starts_with("https://") && s.len() <= 512)
            .map(str::to_owned),
        image_id: data["image_id"].as_str().map(str::to_owned),
    });
    Ok(super::NotificationPayload {
        title: p.title,
        body: p.body,
        notification_type: p.notification_type,
        url: match n.message_id {
            Some(m) => format!("/channels/{channel}?message={m}"),
            None => format!("/channels/{channel}"),
        },
        tag: format!("zoo-{id}"),
        invite_id: None,
        e2ee,
        android_preview,
    })
}

enum Prepared {
    Apple(reqwest::RequestBuilder, Value),
    Web(reqwest::RequestBuilder),
    Android(fcm::FcmConfig, String, Value),
}

async fn prepare(
    client: &reqwest::Client,
    job: &Value,
    data: &Value,
) -> anyhow::Result<Option<Prepared>> {
    match text(job, "provider") {
        "sandbox" | "production" => {
            let preview = (job["kind"] == "event").then(|| preview(job, data));
            let (request, body) = crate::apns::queued_request(
                client,
                job,
                data,
                preview.as_ref().map(|(n, p)| (n, p)),
            )
            .await?;
            Ok(Some(Prepared::Apple(request, body)))
        }
        "web" => {
            let endpoint = super::validate_endpoint(text(data, "endpoint"))?;
            let config =
                PushConfig::from_env()?.ok_or_else(|| anyhow::anyhow!("Web Push disabled"))?;
            let body = match (data["p256dh"].as_str(), data["auth"].as_str()) {
                (Some(key), Some(auth)) => Some(
                    super::SubscriptionKeys {
                        p256dh: key.into(),
                        auth: auth.into(),
                    }
                    .encrypt_fitting(&browser_payload(job, data)?)?,
                ),
                _ => None,
            };
            let options = super::Delivery {
                urgent: job["kind"] != "event",
                ..super::Delivery::NORMAL
            };
            Ok(Some(Prepared::Web(super::web_request(
                client, &config, endpoint, body, &options,
            )?)))
        }
        "fcm" => {
            let body = if job["kind"] == "read" {
                fcm::read_message(
                    text(data, "read_endpoint"),
                    text(data, "user"),
                    &job["read"],
                )?
            } else {
                let payload = browser_payload(job, data)?;
                if (job["kind"] == "start" && data["dm"] != true)
                    || !fcm::accepts_notification(
                        text(data, "endpoint"),
                        &payload.notification_type,
                    )
                {
                    return Ok(None);
                }
                fcm::prepare_message(text(data, "endpoint"), text(data, "user"), &payload)?
            };
            let config =
                fcm::FcmConfig::from_env()?.ok_or_else(|| anyhow::anyhow!("FCM disabled"))?;
            let access = config.access_token(client).await?;
            Ok(Some(Prepared::Android(config, access, body)))
        }
        _ => anyhow::bail!("unrecognized provider"),
    }
}

impl Prepared {
    async fn send(
        self,
        client: &reqwest::Client,
        job: &Value,
        data: &Value,
        remaining: u32,
    ) -> anyhow::Result<Option<String>> {
        let ttl = match text(job, "kind") {
            "start" | "event" => remaining,
            "end" => 60,
            _ => 300,
        };
        anyhow::ensure!(ttl > 0, "expired call");
        let result = match self {
            Self::Apple(request, body) => return crate::apns::send_queued(request, body).await,
            Self::Web(request) => request
                .header("TTL", ttl.to_string())
                .send()
                .await
                .map_err(anyhow::Error::from)
                .and_then(|r| {
                    let invalid = matches!(r.status().as_u16(), 404 | 410);
                    anyhow::ensure!(r.status().is_success() || invalid, "push rejected");
                    Ok(invalid)
                }),
            Self::Android(config, access, payload) => {
                config
                    .send(
                        client,
                        payload,
                        (
                            ttl,
                            if job["kind"] == "start" {
                                data["expires"].as_f64().map(|s| s as u64)
                            } else {
                                None
                            },
                        ),
                        &access,
                    )
                    .await
            }
        };
        record(matches!(result, Ok(false)), matches!(result, Ok(true)));
        Ok(result?.then(String::new))
    }
}

fn voip_live(deadline: &Value, elapsed: Duration) -> bool {
    deadline["remaining"]
        .as_f64()
        .is_some_and(|s| s > elapsed.as_secs_f64())
}

// Leave half of the 30 s lease for recording failure, even when all
// delivery slots wait for the same OAuth refresh. Never reset on reprepare.
const PREPARE_BUDGET: Duration = Duration::from_secs(15);

async fn within_preparation<T>(
    claimed_at: Instant,
    preparation: impl Future<Output = T>,
) -> Result<T, tokio::time::error::Elapsed> {
    timeout_at(claimed_at + PREPARE_BUDGET, preparation).await
}

async fn authorize_send(
    db: &mut toasty::Db,
    id: &str,
    lease: &str,
    digest: &str,
    test: bool,
) -> anyhow::Result<Option<(Value, std::time::Instant)>> {
    let started = begin_send(db, id, lease, digest).await?;
    if test && started.is_none() {
        // Registration vanished after target(). skip cannot reopen a started job.
        toasty::sql::query("SELECT notify_private.skip($1,$2)::text")
            .bind(id)
            .bind(lease)
            .exec(db)
            .await?;
    }
    Ok(started)
}

async fn process(
    mut db: toasty::Db,
    row: Value,
    lease: String,
    claimed_at: Instant,
) -> anyhow::Result<()> {
    let id = text(&row, "id");
    if row["cleanup"] == true {
        toasty::sql::query("SELECT notify_private.cleanup($1,$2)::text")
            .bind(id)
            .bind(lease)
            .exec(&mut db)
            .await?;
        return Ok(());
    }
    let job = &row["job"];
    let prepare_by = claimed_at + PREPARE_BUDGET;
    let mut refresh = job["kind"] == "start";
    let (client, prepared, target, timer, deadline) = loop {
        let preparation = async {
            let target = {
                let mut tx = db.transaction().await?;
                apps::query(&mut tx, TARGET, &[id, &lease]).await?.pop()
            };
            let Some(target) = target else {
                return Ok::<_, anyhow::Error>(None);
            };
            let client = super::push_client()?;
            let prepared = prepare(&client, job, &target["data"]).await?;
            Ok(prepared.map(|p| (client, p, target)))
        };
        let (client, prepared, target) = match within_preparation(claimed_at, preparation).await {
            Ok(Ok(Some(result))) if Instant::now() < prepare_by => result,
            Ok(Ok(None)) => {
                toasty::sql::query("SELECT notify_private.skip($1,$2)::text")
                    .bind(id)
                    .bind(lease)
                    .exec(&mut db)
                    .await?;
                return Ok(());
            }
            _ => {
                PREPARE_FAILED.fetch_add(1, Relaxed);
                record(false, false);
                let attempt = job["failures"].as_u64().unwrap_or(0) + 1;
                tracing::warn!(
                    provider = text(job, "provider"),
                    attempt,
                    "Push preparation failed"
                );
                toasty::sql::query("SELECT notify_private.prepare_failed($1,$2)::text")
                    .bind(id)
                    .bind(lease)
                    .exec(&mut db)
                    .await?;
                return Ok(());
            }
        };
        // From begin_send onward a timeout must never become a preparation retry.
        if let Some((deadline, timer)) = authorize_send(
            &mut db,
            id,
            &lease,
            text(&target, "digest"),
            job["kind"] == "test",
        )
        .await?
        {
            break (client, prepared, target, timer, deadline);
        }
        // A changed caller name invalidates the digest. Re-read authorization
        // once under the same lease, before any external send has started.
        if !refresh {
            return Ok(());
        }
        refresh = false;
    };
    let cap = if job["kind"] == "start" {
        super::CALL_INVITE_TTL_SECONDS
    } else {
        300
    };
    let ttl = if job["kind"] == "start" && matches!(prepared, Prepared::Apple(..)) {
        // VoIP uses apns-expiration: 0. Only the live deadline matters.
        u32::from(voip_live(&deadline, timer.elapsed()))
    } else {
        super::remaining(&deadline, timer, cap)
    };
    let result = prepared.send(&client, job, &target["data"], ttl).await;
    finish_delivery(&mut db, id, &lease, result).await
}

async fn finish_delivery(
    db: &mut toasty::Db,
    id: &str,
    lease: &str,
    result: anyhow::Result<Option<String>>,
) -> anyhow::Result<()> {
    if let Ok(Some(invalid)) = &result
        && toasty::sql::query(
            "SELECT notify_private.invalidate($1,$2,NULLIF($3,'')::timestamp)::text",
        )
        .bind(id)
        .bind(lease)
        .bind(invalid)
        .exec(db)
        .await
        .is_err()
    {
        tracing::warn!("Rejected push registration could not be invalidated");
    }
    let status = if matches!(result, Ok(None)) {
        "ok"
    } else {
        "error"
    };
    toasty::sql::query("SELECT notify_private.finish($1,$2,$3)::text")
        .bind(id)
        .bind(lease)
        .bind(status)
        .exec(db)
        .await?;
    result.map(|_| ())
}

// Reserve the last two slots for both ringing and dismissal. Earlier slots
// keep using FIFO so ordinary notifications progress under sustained call load.
fn claim_query(active_fifo: usize, fifo: usize) -> &'static str {
    if active_fifo >= 6 || fifo >= 2 {
        CLAIM_CALL
    } else {
        CLAIM
    }
}

pub type WakeStream = futures_util::stream::BoxStream<'static, ()>;

pub async fn worker_until<F>(
    db: toasty::Db,
    connect: impl FnMut() -> F,
    stop: watch::Receiver<bool>,
) where
    F: Future<Output = anyhow::Result<WakeStream>> + Send,
{
    run_loop(db, connect, stop, |_, _| {}).await
}

const POLL: Duration = Duration::from_secs(2);

// LISTEN is a wake-up hint. Never put its connection or retry delay on the
// claim path. A single pending permit suffices because claims drain the queue.
async fn watch_notifications<F>(wake: &Notify, mut connect: impl FnMut() -> F)
where
    F: Future<Output = anyhow::Result<WakeStream>> + Send,
{
    loop {
        if let Ok(Ok(mut listener)) = timeout(POLL, connect()).await {
            // Cover notifications missed while disconnected or subscribing.
            wake.notify_one();
            while futures_util::StreamExt::next(&mut listener).await.is_some() {
                wake.notify_one();
            }
        }
        sleep(POLL).await;
    }
}

async fn run_loop<F>(
    db: toasty::Db,
    connect: impl FnMut() -> F,
    stop: watch::Receiver<bool>,
    on_claim: impl FnMut(usize, &Value),
) where
    F: Future<Output = anyhow::Result<WakeStream>> + Send,
{
    let wake = Notify::new();
    let mut active = JoinSet::new();
    // Dropping the watcher cancels an in-flight connect or backoff before drain.
    tokio::select! {
        _ = watch_notifications(&wake, connect) => unreachable!(),
        _ = claim_loop(db, stop, on_claim, &wake, &mut active) => {}
    }
    while active.join_next().await.is_some() {}
}

async fn claim_loop(
    mut db: toasty::Db,
    mut stop: watch::Receiver<bool>,
    mut on_claim: impl FnMut(usize, &Value),
    wake: &Notify,
    active: &mut JoinSet<()>,
) {
    // Fast cleanups can keep the reserve empty forever. Probe even then.
    // Count only FIFO work against the six general slots. A completed FIFO
    // task must release its slot even when both priority tasks are still busy.
    let general = std::sync::Arc::new(tokio::sync::Semaphore::new(6));
    let mut fifo = 0;
    while !*stop.borrow() {
        while active.try_join_next().is_some() {}
        if active.len() >= 8 {
            tokio::select! {_=active.join_next()=>{},_=stop.changed()=>break}
            continue;
        }
        let lease = uuid::Uuid::new_v4().to_string();
        let guard = stop.clone();
        let query = claim_query(6 - general.available_permits(), fifo);
        if query == CLAIM_CALL {
            fifo = 0;
        }
        let claimed_at = Instant::now();
        let next =
            tokio::select! {_=stop.changed()=>break,r=claim(query, &mut db,&lease,&guard)=>r};
        match next {
            Ok(Some(row)) => {
                let permit = (query == CLAIM).then(|| {
                    fifo += 1;
                    general
                        .clone()
                        .try_acquire_owned()
                        .expect("single claimant")
                });
                on_claim(active.len(), &row);
                let db = db.clone();
                active.spawn(async move {
                    let _permit = permit;
                    if process(db, row, lease, claimed_at).await.is_err() {
                        tracing::warn!("Push job failed");
                    }
                });
                continue;
            }
            Err(_) => tracing::warn!("Push claim failed"),
            Ok(None) if query == CLAIM_CALL && general.available_permits() > 0 => continue,
            Ok(None) => {}
        }
        tokio::select! {
            _=stop.changed()=>break,
            _=sleep(POLL)=>{},
            _=active.join_next(), if !active.is_empty()=>{},
            _=wake.notified()=>{},
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queued_event_requires_plaintext_even_when_ciphertext_is_missing() {
        let job = json!({"kind":"event","id":"n"});
        let mut data = json!({"type":"dm","actor_id":"a","channel_id":"c","message_id":"m"});
        let send = |data: &Value| {
            let payload = browser_payload(&job, data).unwrap();
            let endpoint = "fcm:token:00000000-0000-4000-8000-000000000001";
            fcm::prepare_message(endpoint, "user", &payload).unwrap()["message"]["data"].clone()
        };
        let hidden = send(&data);
        assert!(hidden.get("senderId").is_none() && hidden.get("canReply").is_none());
        data["content"] = json!("Post");
        data["avatar_url"] = Value::Null;
        let plain = send(&data);
        assert!(plain["senderId"].is_string());
        assert_eq!(plain["canReply"], "true");
        assert!(plain.get("avatarUrl").is_none());
    }

    #[test]
    fn queued_reaction_is_only_in_android_data_and_old_jobs_still_work() {
        let mut job = json!({"kind":"event","id":"n"});
        let mut data = json!({"type":"reaction","reaction_allowed":true,"message_id":"m","content":"Post","actor":"Alice","channel":"general"});
        let payload = browser_payload(&job, &data).unwrap();
        assert!(payload.android_preview.unwrap().reaction.is_none());
        job["reaction"] = json!(":party:");
        let payload = browser_payload(&job, &data).unwrap();
        assert_eq!(
            payload
                .android_preview
                .as_ref()
                .unwrap()
                .reaction
                .as_deref(),
            Some(":party:")
        );
        assert!(!serde_json::to_string(&payload).unwrap().contains(":party:"));
        data["reaction_allowed"] = json!(false);
        assert!(
            browser_payload(&job, &data)
                .unwrap()
                .android_preview
                .unwrap()
                .reaction
                .is_none()
        );
    }

    #[tokio::test]
    #[ignore = "Dedicated empty PostgreSQL with sql/notify-grants.sql"]
    async fn lease_excludes_peers_and_fences_expired_owner() -> anyhow::Result<()> {
        let url = std::env::var("NOTIFY_TEST_DATABASE_URL")?;
        let mut admin = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
        let mut db = crate::test_db::init_db(&url).await?;
        let mut peer = db.clone();
        let mut listener = crate::test_db::listen(&url).await?;
        let event = uuid::Uuid::new_v4().to_string();
        let id = format!("missing:{event}");
        toasty::sql::statement("INSERT INTO notify_jobs(id,job) VALUES($1,'{}')")
            .bind(&id)
            .exec(&mut admin)
            .await?;
        toasty::sql::statement("NOTIFY zoo_notify")
            .exec(&mut admin)
            .await?;
        assert!(
            timeout(
                Duration::from_secs(2),
                futures_util::StreamExt::next(&mut listener)
            )
            .await?
            .is_some()
        );
        let (stop, rx) = watch::channel(false);
        let (a, b) = tokio::try_join!(
            claim(CLAIM, &mut db, "old", &rx),
            claim(CLAIM, &mut peer, "old", &rx)
        )?;
        assert_ne!(a.is_some(), b.is_some());
        let stale = a.or(b).unwrap();
        assert_eq!(stale["id"], id);
        toasty::sql::statement("UPDATE notify_jobs SET ready_at=now() WHERE id=$1")
            .bind(&id)
            .exec(&mut admin)
            .await?;
        let current = claim(CLAIM, &mut db, "new", &rx).await?.unwrap();
        process(db.clone(), stale, "old".into(), Instant::now()).await?;
        process(db.clone(), current, "new".into(), Instant::now()).await?;
        let mut tx = admin.transaction().await?;
        assert_eq!(apps::one(&mut tx,"SELECT json_build_object('state',outcome,'lease',lease)::text FROM notify_jobs WHERE id=$1",&[&id]).await?,json!({"state":"skipped","lease":"new"}));
        tx.commit().await?;
        toasty::sql::statement("UPDATE notify_jobs SET ready_at=now() WHERE id=$1")
            .bind(&id)
            .exec(&mut admin)
            .await?;
        stop.send_replace(true);
        assert!(claim(CLAIM, &mut db, "stopped", &rx).await?.is_none());
        stop.send_replace(false);
        let cleanup = claim(CLAIM, &mut db, "cleanup", &rx).await?.unwrap();
        assert_eq!(cleanup["cleanup"], true);
        process(db.clone(), cleanup, "cleanup".into(), Instant::now()).await?;
        assert!(claim(CLAIM, &mut db, "last", &rx).await?.is_none());

        // Both paths may race for the same end event. Exactly one lease must win.
        for kind in ["start", "end"] {
            toasty::sql::statement(
                "INSERT INTO notify_jobs(id,job) VALUES($1,jsonb_build_object('kind',$2::text))",
            )
            .bind(&id)
            .bind(kind)
            .exec(&mut admin)
            .await?;
            let (normal, priority) = tokio::try_join!(
                claim(claim_query(5, 0), &mut db, "fifo", &rx),
                claim(claim_query(6, 0), &mut peer, "priority", &rx)
            )?;
            assert_ne!(normal.is_some(), priority.is_some());
            assert_eq!(normal.or(priority).unwrap()["job"]["kind"], kind);
            toasty::sql::statement("DELETE FROM notify_jobs WHERE id=$1")
                .bind(&id)
                .exec(&mut admin)
                .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "../../tests/fixtures/authorization.rs"]
mod authorization_tests;
