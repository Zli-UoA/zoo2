use toasty::{Executor, Result};

const INSERT_USER: &str = "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,$2)";

pub(crate) async fn user(db: &mut dyn Executor, id: &str, display_name: &str) -> Result<()> {
    toasty::sql::statement(INSERT_USER)
        .bind(id)
        .bind(display_name)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn federation_role_user(
    tx: &tokio_postgres::Transaction<'_>,
) -> std::result::Result<(), tokio_postgres::Error> {
    tx.execute(INSERT_USER, &[&"role-test", &"Role Test"])
        .await?;
    Ok(())
}

pub(crate) async fn remove_user(db: &mut dyn Executor, id: &str) -> Result<()> {
    toasty::sql::statement("DELETE FROM users WHERE id=$1")
        .bind(id)
        .exec(db)
        .await?;
    Ok(())
}

pub(crate) async fn public_quote_parent(
    db: &mut dyn Executor,
    post_id: &str,
    author: &str,
) -> Result<()> {
    toasty::sql::statement(
        "INSERT INTO home_posts(id,user_id,content,apub,visibility) VALUES($1,$2,'Parent',true,'public')",
    )
    .bind(post_id)
    .bind(author)
    .exec(db)
    .await?;
    Ok(())
}

pub(crate) async fn federation_render_posts(db: &mut dyn Executor) -> Result<()> {
    user(db, "fed-test", "Test").await?;
    toasty::sql::statement(
        "INSERT INTO channels(id,channel_name,created_user_id,is_private,is_nsfw)
         VALUES('fed-test','fed-test','fed-test',false,true)",
    )
    .exec(db)
    .await?;
    toasty::sql::statement(
        "INSERT INTO home_posts(id,user_id,content,channel_id,visibility,apub)
         VALUES('plain','fed-test','test','fed-test','public',true),
               ('image','fed-test','test','fed-test','public',true)",
    )
    .exec(db)
    .await?;
    Ok(())
}
