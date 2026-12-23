use toasty::{Result, Transaction};

/// Queue a changed post in the same transaction as the channel change.
/// Candidate IDs are the author's accepted followers and the reply actor.
/// The follower range is ordered by the partial index even under a generic
/// plan. The limited lateral lookup probes each actor's primary key independently.
pub async fn enqueue_post_update(
    tx: &mut Transaction<'_>,
    user_id: &str,
    payload: &str,
    reply_actor: Option<&str>,
) -> Result<()> {
    toasty::sql::statement(
        "INSERT INTO apub_deliveries(id,user_id,actor_id,payload)
         SELECT gen_random_uuid()::text,$1,a.id,$2
         FROM (
             (
                 SELECT actor_id FROM apub_follows
                 WHERE user_id=$1 AND direction='incoming' AND accepted
                   AND actor_id IS DISTINCT FROM NULLIF($3,'')
                 ORDER BY actor_id
             )
             UNION ALL
             SELECT NULLIF($3,'') WHERE NULLIF($3,'') IS NOT NULL
         ) recipients
         CROSS JOIN LATERAL (
             SELECT id FROM apub_actors WHERE id=recipients.actor_id AND NOT blocked LIMIT 1
         ) a",
    )
    .bind(user_id)
    .bind(payload)
    .bind(reply_actor.unwrap_or_default())
    .exec(tx)
    .await?;
    Ok(())
}
