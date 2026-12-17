use crate::{
    models::Notification,
    push::{CallInvitePush, Source},
};
#[tokio::test]
#[ignore = "Isolated PostgreSQL with sql/notify-grants.sql"]
async fn final_check_uses_current_core_state() -> anyhow::Result<()> {
    let mut db = crate::db::init_db(&std::env::var("DATABASE_URL")?).await?;
    let mut tx = db.transaction().await?;
    let id = uuid::Uuid::new_v4().to_string();
    for sql in [
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'test')",
        "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$1,$1,true)",
        "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$1,now())",
        "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$1,$1,'test')",
        "INSERT INTO notification_events(id,user_id,actor_id,channel_id,message_id,notification_type) VALUES($1,$1,$1,$1,$1,'dm')",
        "INSERT INTO call_invites(id,inviter_id,invitee_id,channel_id,expires_at) VALUES($1::text::uuid,$1,$1,$1,now()+interval '1 minute')",
    ] {
        toasty::sql::statement(sql).bind(&id).exec(&mut tx).await?;
    }
    let n = Notification::get_by_id(&mut tx, id.as_str()).await?;
    let i = CallInvitePush {
        id: id.clone(),
        channel_id: id.clone(),
        inviter_id: id.clone(),
        invitee_id: id.clone(),
    };
    for (sql, event, call) in [
        ("SELECT $1::text", true, true),
        (
            "INSERT INTO user_channel_notification_settings(user_id,channel_id,notification_level) VALUES($1,$1,'mute') ON CONFLICT(user_id,channel_id) DO UPDATE SET notification_level='mute'",
            false,
            false,
        ),
        (
            "DELETE FROM user_channel_notification_settings WHERE user_id=$1",
            true,
            true,
        ),
        (
            "UPDATE messages SET deleted_at=now() WHERE id=$1",
            false,
            true,
        ),
        ("DELETE FROM channel_user WHERE user_id=$1", false, false),
    ] {
        toasty::sql::query(sql).bind(&id).exec(&mut tx).await?;
        toasty::sql::statement("SET LOCAL ROLE zoo_notify_worker")
            .exec(&mut tx)
            .await?;
        assert_eq!(Source::Event(&n).allowed_in(&mut tx).await?, event);
        assert_eq!(Source::Call(&i, false).allowed_in(&mut tx).await?, call);
        toasty::sql::statement("RESET ROLE").exec(&mut tx).await?;
    }
    Ok(())
}
