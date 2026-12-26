//! Read receipts are scoped to a registration. Never include display content or a URL.
use super::{PushSubscription, fcm, push_client, web_registration_match, worker};
use crate::Error;
use serde_json::{Value, json};
use uuid::Uuid;

// 80 canonical UUIDs and separators leave over 1 KiB for the remaining FCM fields.
const BATCH: usize = 80;

fn notification_batches(ids: &[String]) -> Vec<Value> {
    ids.chunks(BATCH)
        .map(|ids| json!({"notificationIds":ids.join(",")}))
        .collect()
}

pub struct ReadPush {
    user: String,
    batches: Vec<Value>,
}

impl ReadPush {
    pub(crate) async fn notifications(
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        ids: &[String],
    ) -> Result<Self, Error> {
        let batches = notification_batches(ids);
        Self::queue(tx, user, batches).await
    }

    pub async fn channel(
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        channel: &str,
        message: &str,
        through: jiff::civil::DateTime,
    ) -> Result<Self, Error> {
        let millis = through
            .to_zoned(jiff::tz::TimeZone::UTC)
            .map_err(anyhow::Error::from)?
            .timestamp()
            .as_millisecond();
        Self::queue(
            tx,
            user,
            vec![json!({"channelId":channel,"messageId":message,"readThrough":millis.to_string()})],
        )
        .await
    }

    async fn queue(
        tx: &mut toasty::Transaction<'_>,
        user: &str,
        mut batches: Vec<Value>,
    ) -> Result<Self, Error> {
        if worker::dedicated() && !batches.is_empty() {
            let jobs = batches.drain(..).map(|read| {
                json!({"kind":"read", "id":Uuid::new_v4().to_string(), "recipient":user, "read":read})
            }).collect();
            worker::insert(tx, jobs).await?;
        }
        Ok(Self {
            user: user.to_owned(),
            batches,
        })
    }

    /// Embedded mode only. The caller must commit the read before dispatch.
    pub fn dispatch(self, db: toasty::Db) {
        if self.batches.is_empty() {
            return;
        }
        tokio::spawn(async move {
            if self.deliver(db).await.is_err() {
                tracing::warn!("Android read receipt delivery failed");
            }
        });
    }

    async fn deliver(self, mut db: toasty::Db) -> anyhow::Result<()> {
        let Some(config) = fcm::FcmConfig::from_env()? else {
            return Ok(());
        };
        let client = push_client()?;
        let subscriptions =
            PushSubscription::filter(PushSubscription::fields().user_id().eq(self.user.as_str()))
                .exec(&mut db)
                .await?;
        for sub in subscriptions {
            if fcm::registration(&sub.endpoint).is_none() {
                continue;
            }
            for batch in &self.batches {
                let body = fcm::read_message(&sub.endpoint, &self.user, batch)?;
                let access = config.access_token(&client).await?;
                if PushSubscription::filter(web_registration_match(&sub))
                    .first()
                    .exec(&mut db)
                    .await?
                    .is_none()
                {
                    break;
                }
                let result = config.send(&client, body, (300, None), &access).await;
                worker::record(matches!(result, Ok(false)), matches!(result, Ok(true)));
                if matches!(result, Ok(true)) {
                    PushSubscription::filter(web_registration_match(&sub))
                        .delete()
                        .exec(&mut db)
                        .await?;
                    break;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_batches_fit_data_only_fcm() -> anyhow::Result<()> {
        let user = Uuid::new_v4().to_string();
        let ids: Vec<_> = (0..=BATCH).map(|_| Uuid::new_v4().to_string()).collect();
        let batches = notification_batches(&ids);
        assert_eq!(batches.len(), 2);
        for (batch, expected) in batches.iter().zip(ids.chunks(BATCH)) {
            let body = fcm::read_message(&format!("fcm:device:{user}:dm-calls"), &user, batch)?;
            assert_eq!(
                body["message"],
                json!({"token":"device","android":{"ttl":"300s","priority":"NORMAL"},
                "data":{"userId":user,"binding":user,"notificationType":"notification_read","notificationIds":expected.join(",")}})
            );
        }
        Ok(())
    }
}
