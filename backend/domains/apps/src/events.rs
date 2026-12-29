//! Event coverage and shared authorization for concrete event-producing operations.
use super::*;
use axum::{Json, Router, extract::FromRequestParts, http::request::Parts, routing::get};
use std::sync::OnceLock;

pub fn coverage() -> &'static Value {
    static CATALOG: OnceLock<Value> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../docs/slack-event-coverage.json"))
            .expect("checked event catalog")
    })
}
pub fn known(name: &str) -> bool {
    coverage()["native_events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["name"] == name)
        || coverage()["aliases"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["alias"] == name)
}
pub fn native_names() -> Vec<String> {
    coverage()["native_events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["name"].as_str().unwrap().to_owned())
        .collect()
}
pub fn required_scopes(name: &str) -> Vec<String> {
    let names: Vec<&str> = coverage()["aliases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["alias"] == name)
        .filter_map(|v| v["event"].as_str())
        .chain(std::iter::once(name))
        .collect();
    coverage()["native_events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| names.contains(&v["name"].as_str().unwrap()))
        .filter_map(|v| v["scope"].as_str().map(str::to_owned))
        .collect()
}
pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/apps/events",
            get(|| async { Json(coverage().clone()) }),
        )
        .route(
            "/api/apps/v1/events",
            get(|| async { Json(coverage().clone()) }),
        )
}
pub async fn emit(
    tx: &mut toasty::Transaction<'_>,
    kind: &str,
    data: Value,
    actor: Option<&str>,
    channel: Option<&str>,
    subject: Option<&str>,
    installation: Option<&str>,
) -> Result<(), AppError> {
    one(tx,"SELECT json_build_object('emitted',app_emit($1,$2::jsonb,NULLIF($3,''),NULLIF($4,''),NULLIF($5,''),NULLIF($6,'')))::text",&[kind,&data.to_string(),actor.unwrap_or(""),channel.unwrap_or(""),subject.unwrap_or(""),installation.unwrap_or("")]).await?;
    Ok(())
}
pub async fn actor_context(tx: &mut toasty::Transaction<'_>, actor: &str) -> Result<(), AppError> {
    one(
        tx,
        "SELECT json_build_object('actor',set_config('zoo.actor_id',$1,true))::text",
        &[actor],
    )
    .await?;
    Ok(())
}
pub async fn guest(tx: &mut toasty::Transaction<'_>, user: &str) -> Result<bool, AppError> {
    Ok(one(tx,"SELECT json_build_object('guest',EXISTS(SELECT 1 FROM users WHERE id=$1 AND is_guest))::text",&[user]).await?["guest"]==true)
}
pub async fn guest_in_db(db: &mut toasty::Db, user: &str) -> Result<bool, AppError> {
    let mut tx = db.transaction().await?;
    guest(&mut tx, user).await
}
pub async fn active_user(db: &toasty::Db, user: &str) -> Result<(), AppError> {
    let mut db = db.clone();
    let mut tx = db.transaction().await?;
    active_user_tx(&mut tx, user).await
}
/// `active_user` の確認を、渡したトランザクションで行う（`sfu/join` の計測が、接続の取得と分けて測るのに使う）。
pub async fn active_user_tx(tx: &mut toasty::Transaction<'_>, user: &str) -> Result<(), AppError> {
    if one(tx,"SELECT json_build_object('disabled',EXISTS(SELECT 1 FROM users WHERE id=$1 AND is_deactivated))::text",&[user]).await?["disabled"]==true{return Err(deactivated());}
    Ok(())
}
/// 停止された利用者の要求への 403（受け付けの [`active_user_tx`] と、管理の要求の [`super::human`] で同じにする）。
pub fn deactivated() -> AppError {
    AppError::Forbidden("Account is deactivated".into())
}
/// `code` of the 403 for a write to a channel whose `posting_policy` is `managers`, from someone
/// who is neither its creator nor a workspace administrator.
pub const POSTING_RESTRICTED_CODE: &str = "POSTING_RESTRICTED";

pub async fn posting(
    tx: &mut toasty::Transaction<'_>,
    actor: &str,
    channel: &str,
    (rbac, dev): (&dyn crate::ports::Rbac, bool),
) -> Result<(), AppError> {
    let v=one(tx,"SELECT json_build_object('creator',created_user_id,'policy',posting_policy)::text FROM channels WHERE id=$1",&[channel]).await?;
    if v["policy"] == "managers"
        && v["creator"] != actor
        && !rbac.is_workspace_admin(tx, actor, dev).await?
    {
        // Clients decide on `code`; the message stays for clients released before the code existed.
        return Err(AppError::Coded {
            status: axum::http::StatusCode::FORBIDDEN,
            code: POSTING_RESTRICTED_CODE,
            message: "Only channel managers may post here".into(),
            extra: serde_json::Map::new(),
        });
    }
    Ok(())
}
#[derive(Clone)]
pub struct Actor {
    pub(crate) user: crate::ports::Identity,
    pub(crate) principal: Option<Principal>,
}
impl FromRequestParts<AppState> for Actor {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, AppError> {
        if parts
            .headers
            .get("authorization")
            .and_then(|s| s.to_str().ok())
            .is_some_and(|s| s.starts_with("Bearer zoo_at_"))
        {
            let p =
                <Principal as FromRequestParts<AppState>>::from_request_parts(parts, state).await?;
            Ok(Self {
                user: p.actor(),
                principal: Some(p),
            })
        } else {
            Ok(Self {
                user: <AuthUser as FromRequestParts<AppState>>::from_request_parts(parts, state)
                    .await?
                    .into_identity(),
                principal: None,
            })
        }
    }
}
impl Actor {
    pub fn for_user(user: crate::ports::Identity) -> Self {
        Self {
            user,
            principal: None,
        }
    }
    pub(crate) fn require(&self, scope: &str) -> Result<(), AppError> {
        if let Some(p) = &self.principal {
            p.require(scope)?;
        }
        Ok(())
    }
    pub(crate) async fn admin(
        &self,
        tx: &mut toasty::Transaction<'_>,
        state: &AppState,
    ) -> Result<(), AppError> {
        if !state
            .host
            .is_workspace_admin(tx, &self.user.id, state.dev_auth_enabled)
            .await?
        {
            return Err(AppError::Forbidden(
                "Workspace administrator required".into(),
            ));
        }
        Ok(())
    }
    pub async fn channel(
        &self,
        tx: &mut toasty::Transaction<'_>,
        channel: &str,
        write: bool,
    ) -> Result<Value, AppError> {
        if let Some(p) = &self.principal {
            p.channel(tx, channel, write).await?;
        }
        let v=one(tx,"SELECT json_build_object('id',c.id,'creator',c.created_user_id,'is_dm',c.is_dm,'is_private',c.is_private,'member',EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=$2))::text FROM channels c WHERE c.id=$1 AND c.deleted_at IS NULL AND (NOT $3::boolean OR c.archive_at IS NULL) AND (EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=$2) OR NOT $3::boolean AND NOT c.is_private AND NOT c.is_dm AND NOT EXISTS(SELECT 1 FROM users WHERE id=$2 AND is_guest))",&[channel,&self.user.id,if write{"true"}else{"false"}]).await?;
        Ok(v)
    }
    pub(crate) async fn channel_manager(
        &self,
        tx: &mut toasty::Transaction<'_>,
        state: &AppState,
        channel: &str,
    ) -> Result<(), AppError> {
        let c = self.channel(tx, channel, true).await?;
        if c["is_dm"] == true {
            return Err(AppError::Forbidden(
                "Cannot manage DM channel settings".into(),
            ));
        }
        if c["creator"] != self.user.id {
            self.admin(tx, state).await?;
        }
        Ok(())
    }
    pub async fn visible_user(
        &self,
        tx: &mut toasty::Transaction<'_>,
        target: &str,
    ) -> Result<(), AppError> {
        if guest(tx, &self.user.id).await? && target != self.user.id {
            one(tx,"SELECT '{}'::text FROM channel_user me JOIN channel_user other ON other.channel_id=me.channel_id JOIN channels c ON c.id=me.channel_id WHERE me.user_id=$1 AND other.user_id=$2 AND c.deleted_at IS NULL LIMIT 1",&[&self.user.id,target]).await?;
        }
        Ok(())
    }
}
pub fn object(value: &Value) -> Result<(), AppError> {
    if !value.is_object() || value.to_string().len() > 32768 {
        return Err(AppError::BadRequest(
            "Expected an object of at most 32 KiB".into(),
        ));
    }
    Ok(())
}
pub fn text(value: &str, max: usize) -> Result<(), AppError> {
    if value.chars().count() > max || value.contains('\0') {
        return Err(AppError::BadRequest(
            "Text is too long or contains a NUL character".into(),
        ));
    }
    Ok(())
}

/// Rows per kind in one expiry batch. Each changed row fires the App event triggers, 30-70 ms a
/// row with Apps at their hourly limit (measured at 300k-1M users), so a batch (up to three kinds)
/// holds its row locks for about one to two seconds at worst: a heartbeat or save of those users
/// waits that long, well under the clients' 15-second limit, instead of for the whole backlog.
pub const EXPIRY_BATCH: u32 = 10;
/// One tick stops taking batches after this long; the next tick goes on with the rest.
pub const EXPIRY_TICK_BUDGET: std::time::Duration = std::time::Duration::from_secs(3);

/// Clock-driven state changes are ordinary transactional mutations with the same outbox guarantees.
/// Expiry runs in batches committed one by one, so a backlog (after an outage, or many users
/// leaving at once) never holds many rows locked in one long transaction.
pub async fn maintain(
    db: &toasty::Db,
    core: &dyn crate::ports::Maintenance,
) -> Result<(), AppError> {
    let mut db = db.clone();
    let started = std::time::Instant::now();
    loop {
        let mut tx = db.transaction().await?;
        let more = core.expire_due(&mut tx, EXPIRY_BATCH).await?;
        tx.commit().await?;
        if !more || started.elapsed() >= EXPIRY_TICK_BUDGET {
            break;
        }
    }
    let mut tx = db.transaction().await?;
    core.maintain_accounts(&mut tx).await?;
    toasty::sql::statement(
        "DELETE FROM app_event_limits WHERE window_start<now()-interval '2 days'",
    )
    .exec(&mut tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn semantic_aliases_require_their_resource_scope() {
        for (name, scope) in [
            ("message.channel_topic", "channels:read"),
            ("message.pinned_item", "pins:read"),
            ("message.metadata_posted", "metadata:read"),
        ] {
            let manifest = Manifest {
                events: vec![name.into()],
                scopes: vec![scope.into()],
                ..Default::default()
            };
            assert!(manifest.validate().is_ok(), "{name}");
            let denied = Manifest {
                scopes: vec![],
                ..manifest
            };
            assert!(denied.validate().is_err(), "{name}");
        }
    }
    #[test]
    fn no_unclassified_official_events_or_dangling_aliases() {
        let c = coverage();
        assert_eq!(c["official_events"].as_array().unwrap().len(), 120);
        for name in c["official_events"].as_array().unwrap() {
            let rows: Vec<_> = c["events"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|v| v["slack_event"] == *name)
                .collect();
            assert_eq!(rows.len(), 1, "{name}");
            let r = rows[0];
            assert!(
                ["implemented", "excluded", "transport"]
                    .iter()
                    .any(|s| r["status"] == *s)
            );
            if r["status"] == "excluded" {
                assert!(r["reason"].as_str().unwrap().len() > 30);
            }
        }
        for a in c["aliases"].as_array().unwrap() {
            assert!(native_names().iter().any(|n| a["event"] == *n), "{a}");
            assert!(known(a["alias"].as_str().unwrap()));
        }
    }
}
