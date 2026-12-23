use toasty::{Transaction, sql::statement, stmt::Value};

pub(crate) async fn create_account(
    tx: &mut Transaction<'_>,
    id: &str,
    username: &str,
    display_name: &str,
) -> Result<(), toasty::Error> {
    statement("INSERT INTO users(id,user_name,display_name) VALUES($1,$2,$3)")
        .bind(id)
        .bind(username)
        .bind(display_name)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn create_account_with_avatar(
    tx: &mut Transaction<'_>,
    id: &str,
    username: &str,
    display_name: &str,
    avatar: &str,
) -> Result<(), toasty::Error> {
    statement("INSERT INTO users(id,user_name,display_name,avatar_url) VALUES($1,$2,$3,$4)")
        .bind(id)
        .bind(username)
        .bind(display_name)
        .bind(avatar)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn create_deactivated_account(
    tx: &mut Transaction<'_>,
    id: &str,
    username: &str,
    display_name: &str,
) -> Result<(), toasty::Error> {
    statement(
        "INSERT INTO users(id,user_name,display_name,guest_kind) VALUES($1,$2,$3,'deactivated')",
    )
    .bind(id)
    .bind(username)
    .bind(display_name)
    .exec(tx)
    .await?;
    Ok(())
}

pub(crate) async fn rename_account(
    tx: &mut Transaction<'_>,
    id: &str,
    display_name: &str,
) -> Result<(), toasty::Error> {
    statement("UPDATE users SET display_name=$2 WHERE id=$1")
        .bind(id)
        .bind(display_name)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_account(
    tx: &mut Transaction<'_>,
    id: &str,
) -> Result<(), toasty::Error> {
    statement("DELETE FROM users WHERE id=$1")
        .bind(id)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_accounts(
    tx: &mut Transaction<'_>,
    ids: &[&str],
) -> Result<(), toasty::Error> {
    statement("DELETE FROM users WHERE id=ANY($1::text[])")
        .bind(ids.iter().map(|id| Value::from(*id)).collect::<Vec<_>>())
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_mapped_accounts(
    tx: &mut Transaction<'_>,
    team: &str,
) -> Result<(), toasty::Error> {
    statement("DELETE FROM users WHERE id IN (SELECT user_id FROM slack_users WHERE team_id=$1)")
        .bind(team)
        .exec(tx)
        .await?;
    Ok(())
}

pub(crate) async fn remove_mapped_accounts_and_creator(
    tx: &mut Transaction<'_>,
    team: &str,
    creator: &str,
) -> Result<(), toasty::Error> {
    statement(
        "DELETE FROM users WHERE id=$2 OR id IN (SELECT user_id FROM slack_users WHERE team_id=$1)",
    )
    .bind(team)
    .bind(creator)
    .exec(tx)
    .await?;
    Ok(())
}

// These probes must use the same physical connection as the caller's row locks.
pub(crate) async fn probe_account_insert(
    tx: &tokio_postgres::Transaction<'_>,
    id: &str,
    username: &str,
) -> Result<u64, tokio_postgres::Error> {
    tx.execute(
        "INSERT INTO users(id,user_name,display_name) VALUES($1,$2,'Link lock probe')",
        &[&id, &username],
    )
    .await
}

pub(crate) async fn rename_account_on_connection(
    tx: &tokio_postgres::Transaction<'_>,
    id: &str,
    display_name: &str,
) -> Result<u64, tokio_postgres::Error> {
    tx.execute(
        "UPDATE users SET display_name=$2 WHERE id=$1",
        &[&id, &display_name],
    )
    .await
}
