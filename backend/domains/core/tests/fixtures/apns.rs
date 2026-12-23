// Compiled only by the backend APNs integration tests.

pub(crate) async fn insert_user(
    db: &mut dyn toasty::db::Executor,
    id: &str,
    display_name: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$2)")
        .bind(id)
        .bind(display_name)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn insert_alert_channel(
    db: &mut dyn toasty::db::Executor,
    channel: &str,
    user: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm) VALUES($1,$1,$2,true,true)")
        .bind(channel)
        .bind(user)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn insert_alert_message(
    db: &mut dyn toasty::db::Executor,
    message: &str,
    channel: &str,
    user: &str,
) -> toasty::Result<()> {
    toasty::sql::statement(
        "INSERT INTO messages(id,channel_id,user_id,content) VALUES($1,$2,$3,'通知テスト')",
    )
    .bind(message)
    .bind(channel)
    .bind(user)
    .exec(db)
    .await?;
    Ok(())
}

pub(crate) async fn join_channel(
    db: &mut dyn toasty::db::Executor,
    user: &str,
    channel: &str,
) -> toasty::Result<()> {
    toasty::sql::statement(
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())",
    )
    .bind(user)
    .bind(channel)
    .exec(db)
    .await?;
    Ok(())
}

pub(crate) async fn edit_alert_message(
    db: &mut dyn toasty::db::Executor,
    message: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("UPDATE messages SET content='編集後' WHERE id=$1")
        .bind(message)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn encrypt_channel(
    db: &mut dyn toasty::db::Executor,
    channel: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("UPDATE channels SET encrypted=true WHERE id=$1")
        .bind(channel)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn enable_dnd(
    db: &mut dyn toasty::db::Executor,
    user: &str,
) -> toasty::Result<()> {
    toasty::sql::statement(
        "INSERT INTO user_event_settings(user_id,dnd_until) VALUES($1,now()+interval '1 hour')
             ON CONFLICT(user_id) DO UPDATE SET dnd_until=EXCLUDED.dnd_until",
    )
    .bind(user)
    .exec(db)
    .await?;
    Ok(())
}

pub(crate) async fn deactivate_user(
    db: &mut dyn toasty::db::Executor,
    user: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("UPDATE users SET is_deactivated=true WHERE id=$1")
        .bind(user)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn delete_message(
    db: &mut dyn toasty::db::Executor,
    message: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("UPDATE messages SET deleted_at=now() WHERE id=$1")
        .bind(message)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn delete_channel(
    db: &mut dyn toasty::db::Executor,
    channel: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("UPDATE channels SET deleted_at=now() WHERE id=$1")
        .bind(channel)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn delete_user(
    db: &mut dyn toasty::db::Executor,
    user: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("DELETE FROM users WHERE id=$1")
        .bind(user)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn insert_call_channel(
    db: &mut dyn toasty::db::Executor,
    channel: &str,
    actor: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm) VALUES($1,'通話',$2,true,true)")
        .bind(channel)
        .bind(actor)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn leave_channel(
    db: &mut dyn toasty::db::Executor,
    user: &str,
    channel: &str,
) -> toasty::Result<()> {
    toasty::sql::statement("DELETE FROM channel_user WHERE user_id=$1 AND channel_id=$2")
        .bind(user)
        .bind(channel)
        .exec(db)
        .await?;
    Ok(())
}
