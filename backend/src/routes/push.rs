use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    auth::AuthUser,
    error::AppError,
    models::{PushSubscription, now_utc_millis},
    push::PushConfig,
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new().route("/api/push/config", get(config)).route(
        "/api/push/subscriptions",
        post(subscribe).put(replace_fcm).delete(unsubscribe),
    )
}

async fn config(_actor: AuthUser) -> Result<Json<Value>, AppError> {
    let config = PushConfig::from_env().map_err(AppError::Internal)?;
    let android = crate::push::fcm::FcmConfig::from_env().map_err(AppError::Internal)?;
    Ok(Json(
        json!({"publicKey": config.map(|c| c.public_key), "fcmDmCalls": android.is_some(), "fcmAtomicRegistration": true, "fcmProjectId": android.map(|c| c.project_id)}),
    ))
}

#[derive(Deserialize)]
struct SubscriptionRequest {
    endpoint: String,
    keys: Option<crate::push::SubscriptionKeys>,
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

#[derive(Deserialize)]
struct UnsubscribeRequest {
    endpoint: String,
}

fn endpoint_id(endpoint: &str) -> String {
    Sha256::digest(endpoint.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()
}

async fn subscribe(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(body): Json<SubscriptionRequest>,
) -> Result<Json<Value>, AppError> {
    save_subscription(state, actor, body, false).await
}

async fn replace_fcm(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(body): Json<SubscriptionRequest>,
) -> Result<Json<Value>, AppError> {
    if body.transport != Transport::Fcm {
        return Err(AppError::BadRequest(
            "Expected an Android push registration".into(),
        ));
    }
    save_subscription(state, actor, body, true).await
}

async fn save_subscription(
    state: AppState,
    actor: AuthUser,
    body: SubscriptionRequest,
    replace_fcm: bool,
) -> Result<Json<Value>, AppError> {
    let (p256dh, auth_secret) = match body.transport {
        Transport::Fcm => {
            if crate::push::fcm::FcmConfig::from_env()
                .map_err(AppError::Internal)?
                .is_none()
            {
                return Err(AppError::BadRequest(
                    "Android push notifications are not configured".into(),
                ));
            }
            if body.keys.is_some() || crate::push::fcm::registration(&body.endpoint).is_none() {
                return Err(AppError::BadRequest(
                    "Invalid Android push registration".into(),
                ));
            }
            (None, None)
        }
        Transport::Webpush => {
            if PushConfig::from_env()
                .map_err(AppError::Internal)?
                .is_none()
            {
                return Err(AppError::BadRequest(
                    "Push notifications are not configured".into(),
                ));
            }
            crate::push::validate_endpoint(&body.endpoint)?;
            let keys = body
                .keys
                .ok_or_else(|| AppError::BadRequest("Missing push subscription keys".into()))?;
            keys.validate()
                .map_err(|_| AppError::BadRequest("Invalid push subscription keys".into()))?;
            (Some(keys.p256dh), Some(keys.auth))
        }
    };
    let id = endpoint_id(&body.endpoint);
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    // Serialize registrations for the user so the device limit and replacement share one decision.
    toasty::sql::query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE")
        .bind(actor.id.as_str())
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
                .and(PushSubscription::fields().user_id().eq(actor.id.as_str())),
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
        if existing.user_id != actor.id {
            return Err(AppError::Conflict(
                "Unsubscribe this browser before changing accounts".into(),
            ));
        }
        PushSubscription::update_by_id(id.as_str())
            .p256dh(p256dh)
            .auth_secret(auth_secret)
            .exec(&mut tx)
            .await?;
    } else {
        let subscriptions =
            PushSubscription::filter(PushSubscription::fields().user_id().eq(actor.id.as_str()))
                .exec(&mut tx)
                .await?;
        if subscriptions.len() >= 20 {
            return Err(AppError::BadRequest("Too many subscribed devices".into()));
        }
        PushSubscription::create()
            .id(id)
            .user_id(actor.id)
            .endpoint(body.endpoint)
            .p256dh(p256dh)
            .auth_secret(auth_secret)
            .created_at(now_utc_millis())
            .exec(&mut tx)
            .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"ok": true})))
}

async fn unsubscribe(
    State(state): State<AppState>,
    actor: AuthUser,
    Json(body): Json<UnsubscribeRequest>,
) -> Result<Json<Value>, AppError> {
    let id = endpoint_id(&body.endpoint);
    let mut db = state.db.clone();
    PushSubscription::filter(
        PushSubscription::fields()
            .id()
            .eq(id.as_str())
            .and(PushSubscription::fields().user_id().eq(actor.id.as_str())),
    )
    .delete()
    .exec(&mut db)
    .await?;
    Ok(Json(json!({"ok": true})))
}
