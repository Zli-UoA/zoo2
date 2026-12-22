pub async fn mark_undone_activity_read(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    actor_id: &str,
    activity: &str,
) -> Result<(), toasty::Error> {
    toasty::sql::statement("UPDATE federated_notifications SET is_read=true WHERE user_id=$1 AND actor_id=$2 AND activity_id=$3")
        .bind(user)
        .bind(actor_id)
        .bind(activity)
        .exec(tx)
        .await?;
    Ok(())
}

pub async fn set_received_reaction(
    tx: &mut toasty::Transaction<'_>,
    activity: &str,
    reaction: &str,
    emoji: &serde_json::Value,
    user: &str,
) -> Result<(), toasty::Error> {
    toasty::sql::statement("UPDATE federated_notifications SET reaction=$2,emoji=$3::jsonb WHERE activity_id=$1 AND user_id=$4")
        .bind(activity)
        .bind(reaction)
        .bind(emoji.to_string())
        .bind(user)
        .exec(tx)
        .await?;
    Ok(())
}

pub async fn mark_follow_request_read(
    tx: &mut toasty::Transaction<'_>,
    user: &str,
    activity: &str,
) -> Result<(), toasty::Error> {
    toasty::sql::statement("UPDATE federated_notifications SET is_read=true WHERE user_id=$1 AND activity_id=$2 AND kind='follow_request'")
        .bind(user)
        .bind(activity)
        .exec(tx)
        .await?;
    Ok(())
}

pub async fn mark_outgoing_reaction_read(
    tx: &mut toasty::Transaction<'_>,
    activity: &str,
) -> Result<(), toasty::Error> {
    toasty::sql::statement(
        "UPDATE federated_notifications SET is_read=true WHERE activity_id=$1 AND kind='like'",
    )
    .bind(activity)
    .exec(tx)
    .await?;
    Ok(())
}

pub async fn set_outgoing_reaction(
    tx: &mut toasty::Transaction<'_>,
    activity: &str,
    reaction: &str,
    emoji: &serde_json::Value,
) -> Result<(), toasty::Error> {
    toasty::sql::statement(
        "UPDATE federated_notifications SET reaction=$2,emoji=$3::jsonb WHERE activity_id=$1",
    )
    .bind(activity)
    .bind(reaction)
    .bind(emoji.to_string())
    .exec(tx)
    .await?;
    Ok(())
}

pub async fn delete_federated_post_notifications(
    tx: &mut toasty::Transaction<'_>,
    post: &str,
) -> Result<(), toasty::Error> {
    toasty::sql::statement("DELETE FROM federated_notifications WHERE post_id=$1")
        .bind(post)
        .exec(tx)
        .await?;
    Ok(())
}
