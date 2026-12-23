use super::*;
use crate::models::now_utc_millis;
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
pub struct SubscriptionRequest {
    endpoint: String,
    keys: Option<SubscriptionKeys>,
    #[serde(default)]
    transport: Transport,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Transport {
    #[default]
    Webpush,
    Fcm,
}

fn endpoint_id(endpoint: &str) -> String {
    Sha256::digest(endpoint.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()
}

pub async fn save_subscription(
    db: &mut toasty::Db,
    user: &str,
    body: SubscriptionRequest,
    replace_fcm: bool,
) -> Result<(), Error> {
    if replace_fcm && body.transport != Transport::Fcm {
        return Err(Error::BadRequest(
            "Expected an Android push registration".into(),
        ));
    }
    let (p256dh, auth_secret) = match body.transport {
        Transport::Fcm => {
            if worker::project()?.is_none() {
                return Err(Error::BadRequest(
                    "Android push notifications are not configured".into(),
                ));
            }
            if body.keys.is_some() || crate::push::fcm::registration(&body.endpoint).is_none() {
                return Err(Error::BadRequest(
                    "Invalid Android push registration".into(),
                ));
            }
            (None, None)
        }
        Transport::Webpush => {
            if worker::public_key()?.is_none() {
                return Err(Error::BadRequest(
                    "Push notifications are not configured".into(),
                ));
            }
            crate::push::validate_endpoint(&body.endpoint)?;
            let keys = body
                .keys
                .ok_or_else(|| Error::BadRequest("Missing push subscription keys".into()))?;
            keys.validate()
                .map_err(|_| Error::BadRequest("Invalid push subscription keys".into()))?;
            (Some(keys.p256dh), Some(keys.auth))
        }
    };
    let id = endpoint_id(&body.endpoint);
    let mut tx = db.transaction().await?;
    // Serialize registrations for the user so the device limit and replacement share one decision.
    toasty::sql::query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE")
        .bind(user)
        .exec(&mut tx)
        .await?;
    if replace_fcm {
        let suffix = crate::push::fcm::DM_CALLS_SUFFIX;
        let alternate = match body.endpoint.strip_suffix(suffix) {
            Some(ordinary) => ordinary.to_owned(),
            None => format!("{}{suffix}", body.endpoint),
        };
        let alternate_id = endpoint_id(&alternate);
        PushSubscription::filter(
            PushSubscription::fields()
                .id()
                .eq(alternate_id.as_str())
                .and(PushSubscription::fields().user_id().eq(user)),
        )
        .delete()
        .exec(&mut tx)
        .await?;
    }
    let existing = PushSubscription::filter(PushSubscription::fields().id().eq(id.as_str()))
        .first()
        .exec(&mut tx)
        .await?;
    if let Some(existing) = existing {
        if existing.user_id != user {
            return Err(Error::Conflict(
                "Unsubscribe this browser before changing accounts".into(),
            ));
        }
        PushSubscription::update_by_id(id.as_str())
            .p256dh(p256dh)
            .auth_secret(auth_secret)
            .exec(&mut tx)
            .await?;
    } else {
        let subscriptions = PushSubscription::filter(PushSubscription::fields().user_id().eq(user))
            .exec(&mut tx)
            .await?;
        if subscriptions.len() >= 20 {
            return Err(Error::BadRequest("Too many subscribed devices".into()));
        }
        PushSubscription::create()
            .id(id)
            .user_id(user)
            .endpoint(body.endpoint)
            .p256dh(p256dh)
            .auth_secret(auth_secret)
            .created_at(now_utc_millis())
            .exec(&mut tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}

pub async fn unsubscribe(db: &mut toasty::Db, user: &str, endpoint: &str) -> Result<(), Error> {
    let id = endpoint_id(endpoint);
    PushSubscription::filter(
        PushSubscription::fields()
            .id()
            .eq(id.as_str())
            .and(PushSubscription::fields().user_id().eq(user)),
    )
    .delete()
    .exec(db)
    .await?;
    Ok(())
}
