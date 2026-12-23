//! Resolve cross-actor ID collisions against the Note's HTTPS origin, never its first claimant.
use super::*;
use std::future::Future;
testable! {
struct Proof {
    id: String,
    actor: String,
}
}
impl Proof {
    testable! {
    fn from_note(note: &Value, id: &str) -> Result<Self, AppError> {
        let actor = inbox::object_id(&note["attributedTo"])
            .ok_or_else(|| AppError::BadRequest("Missing or invalid attributedTo".into()))?;
        if note["id"] != id || note["type"] != "Note" || !same_origin(id, actor) {
            return Err(AppError::BadGateway(
                "Canonical Note identity mismatch".into(),
            ));
        }
        Ok(Self {
            id: id.to_owned(),
            actor: actor.to_owned(),
        })
    }
    }
    testable! {
    fn matches(&self, id: &str, actor: &str) -> bool {
        self.id == id && self.actor == actor
    }
    }
}
pub(super) async fn proof_for_activity(
    state: &Context,
    user: &str,
    activity: &Value,
) -> Result<Option<Proof>, AppError> {
    proof_with_fetch(state, activity, |id| async move {
        transport::fetch_json(state, Some(user), &id).await
    })
    .await
}
testable! {
async fn proof_with_fetch<F, Fut>(
    state: &Context,
    activity: &Value,
    fetch: F,
) -> Result<Option<Proof>, AppError>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<Value, AppError>>,
{
    if !matches!(activity["type"].as_str(), Some("Create" | "Update"))
        || activity["object"]["type"] != "Note"
    {
        return Ok(None);
    }
    let id = string(&activity["object"], "id")?;
    let actor = string(activity, "actor")?;
    if !same_origin(id, actor)
        || inbox::object_id(&activity["object"]["attributedTo"]) != Some(actor)
    {
        return Err(AppError::BadRequest("Invalid note attribution".into()));
    }
    let mut db = state.db.clone();
    let mut tx = db.transaction().await?;
    let existing=query(&mut tx,"SELECT json_build_object('actor_id',actor_id,'origin_verified',origin_verified)::text FROM apub_remote_posts WHERE id=$1",&[id]).await?;
    let Some(row) = existing.first() else {
        return Ok(None);
    };
    if row["actor_id"] == actor {
        return Ok(None);
    }
    if row["origin_verified"] == true {
        return Err(AppError::Forbidden(
            "Note ID belongs to another actor".into(),
        ));
    }
    drop(tx); // Never hold a DB connection while a signed GET obtains signing keys.
    let proof = Proof::from_note(&fetch(id.to_owned()).await?, id)?;
    if !proof.matches(id, actor) {
        return Err(AppError::Forbidden(
            "Note ID belongs to another actor".into(),
        ));
    }
    Ok(Some(proof))
}
}
testable! {
async fn lock(tx: &mut toasty::Transaction<'_>, id: &str) -> Result<(), AppError> {
    query(tx,"SELECT '{}'::text FROM (SELECT pg_advisory_xact_lock(hashtextextended('note-identity:'||$1,0))) locked",&[id]).await?;
    Ok(())
}
}
testable! {
async fn reconcile(
    ports: &dyn Notifications,
    tx: &mut toasty::Transaction<'_>,
    id: &str,
    actor: &str,
    proof: Option<&Proof>,
) -> Result<bool, AppError> {
    lock(tx, id).await?;
    let existing=query(tx,"SELECT json_build_object('actor_id',actor_id,'origin_verified',origin_verified)::text FROM apub_remote_posts WHERE id=$1 FOR UPDATE",&[id]).await?;
    let verified = proof.is_some_and(|p| p.matches(id, actor));
    let Some(row) = existing.first() else {
        return Ok(verified);
    };
    if row["actor_id"] == actor {
        // The caller marks the version verified only when it saves the authenticated payload.
        return Ok(verified || row["origin_verified"] == true);
    }
    if row["origin_verified"] == true {
        return Err(AppError::Forbidden(
            "Note ID belongs to another actor".into(),
        ));
    }
    if !verified {
        return Err(AppError::BadGateway(
            "Retry Note identity verification".into(),
        ));
    }
    // Recipient grants and actions on the impostor must not transfer to the real author's Note.
    for sql in [
        "DELETE FROM apub_reactions WHERE post_id=$1",
        "DELETE FROM apub_reposts WHERE post_id=$1",
    ] {
        toasty::sql::statement(sql).bind(id).exec(&mut *tx).await?;
    }
    ports.delete_federated_post_notifications(tx, id).await?;
    toasty::sql::statement("DELETE FROM apub_remote_posts WHERE id=$1")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(true)
}
}
