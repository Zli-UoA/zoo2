// Compiled only by the backend APNs integration tests.

pub(crate) async fn insert_pending_invite(
    db: &mut dyn toasty::db::Executor,
    invite: &str,
    channel: &str,
    actor: &str,
    user: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("INSERT INTO call_invites(id,channel_id,inviter_id,invitee_id,expires_at) VALUES($1::uuid,$2,$3,$4,now()+interval '30 seconds')")
        .bind(invite)
        .bind(channel)
        .bind(actor)
        .bind(user)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn use_sfu_room(
    db: &mut dyn toasty::db::Executor,
    channel: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("INSERT INTO call_rooms(channel_id,mode) VALUES($1,'sfu')")
        .bind(channel)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn switch_to_mesh(
    db: &mut dyn toasty::db::Executor,
    channel: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("UPDATE call_rooms SET mode='mesh' WHERE channel_id=$1")
        .bind(channel)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn set_invite_status(
    db: &mut dyn toasty::db::Executor,
    invite: &str,
    status: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("UPDATE call_invites SET status=$2 WHERE id=$1::uuid")
        .bind(invite)
        .bind(status)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn expire_invite(
    db: &mut dyn toasty::db::Executor,
    invite: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("UPDATE call_invites SET status='pending', expires_at=now()-interval '1 second' WHERE id=$1::uuid")
        .bind(invite)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn extend_invite(
    db: &mut dyn toasty::db::Executor,
    invite: &str,
) -> toasty::Result<()> {
    toasty::sql::statement(
        "UPDATE call_invites SET expires_at=now()+interval '30 seconds' WHERE id=$1::uuid",
    )
    .bind(invite)
    .exec(db)
    .await?;
    Ok(())
}
