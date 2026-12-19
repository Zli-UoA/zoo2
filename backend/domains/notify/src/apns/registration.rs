use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Registration {
    #[serde(default)]
    kind: crate::apns::PushKind,
    device_token: String,
    environment: String,
    revocation_secret: String,
    created_at: i64,
}

pub async fn subscribe(
    db: &mut toasty::Db,
    user: &str,
    body: Registration,
) -> Result<String, Error> {
    validate_registration(
        &body.device_token,
        &body.environment,
        &body.revocation_secret,
    )?;
    if !crate::push::worker::apns_enabled(&body.environment)? {
        return Err(Error::BadRequest(
            "iPhoneへの通知が設定されていません".into(),
        ));
    }
    let id = body
        .kind
        .registration_id(&body.environment, &body.device_token);
    let secret_hash = digest(&body.revocation_secret);
    let mut tx = db.transaction().await?;
    // 同時に異なる端末を追加してもアカウントごとの上限を守る。
    lock_registration(&mut tx, &format!("apns-user:{}", user)).await?;
    lock_registration(&mut tx, &id).await?;
    let revocation_id = digest(&format!("{id}:{secret_hash}"));
    // DBのロック待ちが続いても、登録の期限と解除情報の寿命を同じ瞬間の時刻で判定する。
    let eligibility = toasty::sql::query(
        "WITH verification AS MATERIALIZED (SELECT clock_timestamp() AS verified_at)
         SELECT floor(extract(epoch FROM verified_at))::bigint, EXISTS (
             SELECT 1 FROM apns_revocations
             WHERE ((id=$1 AND invalidated_at IS NULL) OR (id=$2 AND extract(epoch FROM invalidated_at) >= $3::bigint))
               AND revoked_at >= (verified_at AT TIME ZONE 'UTC') - interval '11 minutes'
         ) FROM verification",
    )
    .bind(revocation_id)
    .bind(id.as_str())
    .bind(body.created_at)
    .exec(&mut tx)
    .await?;
    use toasty::stmt::Value::{Bool, I64, Record};
    let Some(Record(result)) = eligibility.first() else {
        return Err(anyhow::anyhow!("Missing registration eligibility").into());
    };
    let [I64(now), Bool(revoked)] = result.fields.as_slice() else {
        return Err(anyhow::anyhow!("Invalid registration eligibility").into());
    };
    validate_registration_time(body.created_at, *now)?;
    if *revoked {
        return Err(Error::Conflict("この通知登録は解除済みです".into()));
    }
    let confirmed_at = jiff::Timestamp::from_second(body.created_at)
        .map_err(|_| Error::BadRequest("端末の確認時刻が正しくありません".into()))?
        .to_zoned(jiff::tz::TimeZone::UTC)
        .datetime();
    let existing = ApnsSubscription::filter(ApnsSubscription::fields().id().eq(id.as_str()))
        .first()
        .exec(&mut tx)
        .await?;
    if let Some(existing) = existing {
        // 応答を受け取れなかった再試行でも、同じアカウントと解除情報なら登録を維持する。
        if existing.user_id != user || existing.revocation_hash != secret_hash {
            return Err(Error::Conflict(
                "以前の端末登録を解除してから再登録してください".into(),
            ));
        }
        // 再送の到着時刻でAppleの失効を打ち消さないよう、端末が確認した時刻だけを進める。
        if confirmed_at > existing.created_at {
            ApnsSubscription::filter(ApnsSubscription::fields().id().eq(id.as_str()))
                .update()
                .created_at(confirmed_at)
                .exec(&mut tx)
                .await?;
        }
    } else {
        let devices = ApnsSubscription::filter(ApnsSubscription::fields().user_id().eq(user))
            .exec(&mut tx)
            .await?;
        if devices.len() >= 20 {
            return Err(Error::BadRequest("登録できる端末は20台までです".into()));
        }
        ApnsSubscription::create()
            .id(id.as_str())
            .user_id(user)
            .device_token(body.device_token)
            .environment(body.environment.as_str())
            .revocation_hash(secret_hash)
            .created_at(confirmed_at)
            .exec(&mut tx)
            .await
            .map_err(|error| {
                if is_unique_violation(&error, None) {
                    // 秘密値を記録せず、登録用途と競合した制約だけを切り分ける。
                    let constraint = [
                        "apns_subscriptions_device_token_environment_key",
                        "apns_subscriptions_token_environment_kind_key",
                        "apns_subscriptions_pkey",
                    ]
                    .into_iter()
                    .find(|name| is_unique_violation(&error, Some(name)))
                    .unwrap_or("unknown");
                    tracing::warn!(
                        operation = "apns_subscribe",
                        kind = if body.kind == crate::apns::PushKind::Voip {
                            "voip"
                        } else {
                            "alert"
                        },
                        environment = body.environment.as_str(),
                        constraint,
                        "通知登録で一意制約の競合が発生しました"
                    );
                }
                Error::from(error)
            })?;
    }
    tx.commit().await?;
    Ok(id)
}

#[derive(Deserialize)]
pub struct Revocation {
    id: String,
    revocation_secret: String,
}

pub async fn reserve_test(
    db: &mut toasty::Db,
    user: &str,
    request: &Revocation,
    test: &str,
) -> Result<(ApnsSubscription, Option<String>), Error> {
    validate_test_id(test)?;
    let unavailable = || Error::NotFound("この端末の通知登録を確認できません".into());
    if !crate::apns::is_hex(&request.id, 64, 64)
        || !crate::apns::is_hex(&request.revocation_secret, 64, 64)
    {
        return Err(unavailable());
    }
    let hash = digest(&request.revocation_secret);
    let mut tx = db.transaction().await?;
    lock_registration(&mut tx, &request.id).await?;
    let device = ApnsSubscription::filter(
        ApnsSubscription::fields()
            .id()
            .eq(request.id.as_str())
            .and(ApnsSubscription::fields().user_id().eq(user))
            .and(
                ApnsSubscription::fields()
                    .revocation_hash()
                    .eq(hash.as_str()),
            ),
    )
    .first()
    .exec(&mut tx)
    .await?
    .ok_or_else(unavailable)?;
    endpoint(&device.environment, &device.device_token)?;
    if is_voip(&device) {
        return Err(Error::BadRequest(
            "通話用トークンにはテスト通知を送れません".into(),
        ));
    }
    if crate::push::worker::dedicated() && !crate::push::worker::apns_enabled(&device.environment)?
    {
        return Err(Error::ServiceUnavailable(
            "端末の通知環境が設定されていません".into(),
        ));
    }
    // 応答が途切れても二重配送しないよう、Appleに送る前にこの端末の送信枠を確保する。
    let claimed = toasty::sql::query(
        "UPDATE apns_subscriptions SET last_test_at=statement_timestamp()
         WHERE id=$1 AND (last_test_at IS NULL OR last_test_at <= statement_timestamp() - interval '1 minute')
         RETURNING id",
    ).bind(request.id.as_str()).exec(&mut tx).await?;
    if claimed.is_empty() {
        return Err(Error::RateLimited);
    }
    let key = if crate::push::worker::dedicated() {
        Some(crate::push::worker::reserve(&mut tx, &device, test).await?)
    } else {
        None
    };
    tx.commit().await?;
    Ok((device, key))
}

// サインアウト後も以前の端末登録を解除できるよう、登録ごとに固有の解除情報を使う。
pub async fn revoke(db: &mut toasty::Db, body: Revocation) -> Result<(), Error> {
    if !crate::apns::is_hex(&body.id, 64, 64)
        || !crate::apns::is_hex(&body.revocation_secret, 64, 64)
    {
        return Err(Error::BadRequest(
            "通知を解除する情報が正しくありません".into(),
        ));
    }
    let secret_hash = digest(&body.revocation_secret);
    let mut tx = db.transaction().await?;
    lock_registration(&mut tx, &body.id).await?;
    let revocation_id = digest(&format!("{}:{secret_hash}", body.id));
    let removed = toasty::sql::query(
        "DELETE FROM apns_subscriptions WHERE id=$1 AND revocation_hash=$2 RETURNING id",
    )
    .bind(body.id.as_str())
    .bind(secret_hash.as_str())
    .exec(&mut tx)
    .await?;
    let mut known = !removed.is_empty();
    if !known {
        // ログアウト済みなら再送を成功させ、Appleの失効で削除済みなら正規の解除として扱う。
        let marker = toasty::sql::query(
            "SELECT invalidated_at IS NULL
             FROM apns_revocations WHERE id=$1
             AND revoked_at >= (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes'",
        )
        .bind(revocation_id.as_str())
        .exec(&mut tx)
        .await?;
        if let Some(row) = marker.first() {
            let toasty::stmt::Value::Record(record) = row else {
                return Err(anyhow::anyhow!("Invalid APNs revocation marker").into());
            };
            match record.fields.as_slice() {
                [toasty::stmt::Value::Bool(true)] => return Ok(()),
                [toasty::stmt::Value::Bool(false)] => known = true,
                _ => return Err(anyhow::anyhow!("Invalid APNs revocation marker").into()),
            }
        } else {
            limit_revocations()?;
        }
    }
    crate::apns::prune_revocations(&mut tx).await?;
    if !known
        && toasty::sql::query(
            // 満杯かつ期限切れの行が残る場合だけ、有効な行を上限まで数える。
            "SELECT id::text FROM apns_revocation_capacity WHERE id AND CASE
                 WHEN records < 10000 THEN true
                 WHEN EXISTS (
                     SELECT 1 FROM apns_revocations
                     WHERE revoked_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes'
                 ) THEN NOT EXISTS (
                     SELECT 1 FROM apns_revocations
                     WHERE revoked_at >= (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes'
                     LIMIT 1 OFFSET 9999
                 )
                 ELSE false
             END",
        )
        .exec(&mut tx)
        .await?
        .is_empty()
    {
        tx.commit().await?;
        return Err(Error::RateLimited);
    }
    toasty::sql::statement(
        "INSERT INTO apns_revocations (id, revoked_at) VALUES($1, statement_timestamp() AT TIME ZONE 'UTC')
         ON CONFLICT (id) DO UPDATE SET revoked_at=EXCLUDED.revoked_at, invalidated_at=NULL",
    )
    .bind(revocation_id)
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

fn validate_registration_time(created: i64, now: i64) -> Result<(), Error> {
    if created < now.saturating_sub(600) || created > now.saturating_add(30) {
        return Err(Error::BadRequest("通知の登録期限が過ぎたか、端末の時刻が正しくありません。日時を確認して再試行してください".into()));
    }
    Ok(())
}

fn limit_revocations() -> Result<(), Error> {
    use std::{
        collections::VecDeque,
        sync::{Mutex, OnceLock},
        time::{Duration, Instant},
    };
    static REQUESTS: OnceLock<Mutex<VecDeque<Instant>>> = OnceLock::new();
    let mut requests = REQUESTS
        .get_or_init(|| Mutex::new(VecDeque::new()))
        .lock()
        .map_err(|_| {
            Error::Internal(anyhow::anyhow!(
                "通知解除のリクエスト数を確認できませんでした"
            ))
        })?;
    let now = Instant::now();
    while requests
        .front()
        .is_some_and(|time| now.duration_since(*time) >= Duration::from_secs(60))
    {
        requests.pop_front();
    }
    if requests.len() >= 120 {
        return Err(Error::RateLimited);
    }
    requests.push_back(now);
    Ok(())
}

fn is_unique_violation(err: &toasty::Error, constraint_name: Option<&str>) -> bool {
    let mut curr: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = curr {
        if let Some(db_err) = e
            .downcast_ref::<tokio_postgres::Error>()
            .and_then(|pg_err| pg_err.as_db_error())
            .filter(|db_err| *db_err.code() == tokio_postgres::error::SqlState::UNIQUE_VIOLATION)
        {
            return match (constraint_name, db_err.constraint()) {
                (Some(expected), Some(actual)) => actual == expected,
                (Some(_), None) => false,
                (None, _) => true,
            };
        }
        curr = e.source();
    }

    let err_str = err.to_string();
    let is_unique = err_str.contains("23505")
        || err_str.contains("unique constraint")
        || err_str.contains("UNIQUE constraint");

    if !is_unique {
        return false;
    }

    match constraint_name {
        Some(expected) => err_str.contains(expected),
        None => true,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "マイグレーションを適用したPostgreSQLを使用"]
    async fn apns_self_test_claims_only_one_concurrent_send() -> anyhow::Result<()> {
        let mut db = crate::test_db::init_db(&std::env::var("DATABASE_URL")?).await?;
        let user = uuid::Uuid::new_v4().to_string();
        let token = digest(&uuid::Uuid::new_v4().to_string());
        let id = digest(&format!("sandbox:{token}"));
        let secret = "e".repeat(64);
        super::super::core_fixture::insert_user(&mut db, &user, "通知予約テスト").await?;
        ApnsSubscription::create()
            .id(id.as_str())
            .user_id(user.as_str())
            .device_token(token)
            .environment("sandbox")
            .revocation_hash(digest(&secret))
            .created_at(crate::models::now_utc_millis())
            .exec(&mut db)
            .await?;
        let request = Revocation {
            id,
            revocation_secret: secret,
        };
        assert!(matches!(
            reserve_test(&mut db, &user, &request, "invalid-test-id").await,
            Err(Error::BadRequest(_))
        ));
        let untouched = toasty::sql::query(
            "SELECT id FROM apns_subscriptions WHERE id=$1 AND last_test_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM notify_jobs WHERE job->>'id'=$2)",
        )
        .bind(request.id.as_str())
        .bind("invalid-test-id")
        .exec(&mut db)
        .await?;
        assert_eq!(untouched.len(), 1);
        let test_id = uuid::Uuid::new_v4().to_string();
        if crate::push::worker::dedicated() && !crate::push::worker::apns_enabled("sandbox")? {
            assert!(matches!(
                reserve_test(&mut db, &user, &request, &test_id).await,
                Err(Error::ServiceUnavailable(_))
            ));
            let rows = toasty::sql::query(
                "SELECT id FROM apns_subscriptions WHERE id=$1 AND last_test_at IS NULL",
            )
            .bind(request.id.as_str())
            .exec(&mut db)
            .await?;
            assert_eq!(rows.len(), 1);
            return Ok(());
        }
        let mut other = db.clone();
        let (first, second) = tokio::join!(
            reserve_test(&mut db, &user, &request, &test_id),
            reserve_test(&mut other, &user, &request, &test_id)
        );
        assert!(matches!(
            (first, second),
            (Ok(_), Err(Error::RateLimited)) | (Err(Error::RateLimited), Ok(_))
        ));
        Ok(())
    }

    #[test]
    fn registration_deadline_bounds_delayed_requests_and_clock_skew() {
        assert!(validate_registration_time(1000, 1000).is_ok());
        assert!(validate_registration_time(400, 1000).is_ok());
        assert!(validate_registration_time(1030, 1000).is_ok());
        for created in [399, 1031, i64::MIN, i64::MAX] {
            assert!(validate_registration_time(created, 1000).is_err());
        }
    }
}
