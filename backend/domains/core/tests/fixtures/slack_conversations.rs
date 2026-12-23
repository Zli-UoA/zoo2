use toasty::{Transaction, sql::statement, stmt::Value};

pub(crate) async fn create_channel(
    tx: &mut Transaction<'_>,
    id: &str,
    name: &str,
    creator: &str,
    private: bool,
) -> Result<(), toasty::Error> {
    statement("INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm) VALUES($1,$2,$3,$4,false)")
        .bind(id)
        .bind(name)
        .bind(creator)
        .bind(private)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn create_encrypted_private_channel(
    tx: &mut Transaction<'_>,
    id: &str,
    name: &str,
    creator: &str,
) -> Result<(), toasty::Error> {
    statement("INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm,encrypted) VALUES($1,$2,$3,true,false,true)")
        .bind(id)
        .bind(name)
        .bind(creator)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn mark_existing_import(
    tx: &mut Transaction<'_>,
    id: &str,
) -> Result<(), toasty::Error> {
    statement("UPDATE channels SET imported_from_slack=true WHERE id=$1")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn add_member(
    tx: &mut Transaction<'_>,
    user: &str,
    channel: &str,
) -> Result<(), toasty::Error> {
    statement("INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now())")
        .bind(user)
        .bind(channel)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn ensure_member(
    tx: &mut Transaction<'_>,
    user: &str,
    channel: &str,
) -> Result<(), toasty::Error> {
    statement("INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$2,now()) ON CONFLICT DO NOTHING")
        .bind(user)
        .bind(channel)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_account_memberships(
    tx: &mut Transaction<'_>,
    user: &str,
) -> Result<(), toasty::Error> {
    statement("DELETE FROM channel_user WHERE user_id=$1")
        .bind(user)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_channel_members(
    tx: &mut Transaction<'_>,
    id: &str,
) -> Result<(), toasty::Error> {
    statement("DELETE FROM channel_user WHERE channel_id=$1")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_channel(
    tx: &mut Transaction<'_>,
    id: &str,
) -> Result<(), toasty::Error> {
    statement("DELETE FROM channels WHERE id=$1")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_channel_messages(
    tx: &mut Transaction<'_>,
    id: &str,
) -> Result<(), toasty::Error> {
    statement("DELETE FROM messages WHERE channel_id=$1")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_channel_reactions(
    tx: &mut Transaction<'_>,
    id: &str,
) -> Result<(), toasty::Error> {
    statement("DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE channel_id=$1)")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_channel_read_states(
    tx: &mut Transaction<'_>,
    id: &str,
) -> Result<(), toasty::Error> {
    statement("DELETE FROM channel_read_states WHERE channel_id=$1")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_channels(
    tx: &mut Transaction<'_>,
    ids: &[&str],
) -> Result<(), toasty::Error> {
    statement("DELETE FROM channels WHERE id=ANY($1::text[])")
        .bind(ids.iter().map(|id| Value::from(*id)).collect::<Vec<_>>())
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_channels_members(
    tx: &mut Transaction<'_>,
    ids: &[&str],
) -> Result<(), toasty::Error> {
    statement("DELETE FROM channel_user WHERE channel_id=ANY($1::text[])")
        .bind(ids.iter().map(|id| Value::from(*id)).collect::<Vec<_>>())
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_channels_messages(
    tx: &mut Transaction<'_>,
    ids: &[&str],
) -> Result<(), toasty::Error> {
    statement("DELETE FROM messages WHERE channel_id=ANY($1::text[])")
        .bind(ids.iter().map(|id| Value::from(*id)).collect::<Vec<_>>())
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn encrypt_channel_on_connection(
    tx: &tokio_postgres::Transaction<'_>,
    id: &str,
) -> Result<u64, tokio_postgres::Error> {
    tx.execute("UPDATE channels SET encrypted=true WHERE id=$1", &[&id])
        .await
}
