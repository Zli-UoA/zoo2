//! Core account and membership operations for app bots.

pub use repository::{
    create_bot_account, grant_encrypted_bot_access, join_bot, link_app_account,
    link_webhook_account, remove_bot_membership, remove_bot_memberships, update_bot_profile,
};

mod repository {
    pub async fn link_webhook_account(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("UPDATE users SET app_id=$1 WHERE id=$1")
            .bind(user_id)
            .exec(tx)
            .await?;
        Ok(())
    }

    pub async fn create_bot_account(
        tx: &mut toasty::Transaction<'_>,
        bot_id: &str,
        username: &str,
        display_name: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement(
            "INSERT INTO users(id,user_name,display_name,is_bot) VALUES($1,$2,$3,true)",
        )
        .bind(bot_id)
        .bind(username)
        .bind(display_name)
        .exec(tx)
        .await?;
        Ok(())
    }

    pub async fn link_app_account(
        tx: &mut toasty::Transaction<'_>,
        app_id: &str,
        bot_id: &str,
        avatar_url: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("UPDATE users SET app_id=$1,avatar_url=NULLIF($3,'') WHERE id=$2")
            .bind(app_id)
            .bind(bot_id)
            .bind(avatar_url)
            .exec(tx)
            .await?;
        Ok(())
    }

    pub async fn update_bot_profile(
        tx: &mut toasty::Transaction<'_>,
        bot_id: &str,
        display_name: &str,
        avatar_url: &str,
        username: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("UPDATE users SET display_name=$2,avatar_url=NULLIF($3,''),user_name=COALESCE(NULLIF($4,''),user_name),updated_at=CURRENT_TIMESTAMP WHERE id=$1").bind(bot_id).bind(display_name).bind(avatar_url).bind(username).exec(tx).await?;
        Ok(())
    }

    pub async fn remove_bot_memberships(
        tx: &mut toasty::Transaction<'_>,
        bot_id: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("DELETE FROM channel_user WHERE user_id=$1")
            .bind(bot_id)
            .exec(tx)
            .await?;
        Ok(())
    }

    pub async fn grant_encrypted_bot_access(
        tx: &mut toasty::Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
        granted_by: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("INSERT INTO e2ee_bot_grants(channel_id,bot_user_id,granted_by) VALUES($1,$2,$3) ON CONFLICT (channel_id,bot_user_id) DO UPDATE SET granted_by=EXCLUDED.granted_by,created_at=now()").bind(channel_id).bind(bot_id).bind(granted_by).exec(tx).await?;
        Ok(())
    }

    pub async fn join_bot(
        tx: &mut toasty::Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("INSERT INTO channel_user(channel_id,user_id,joined_at) VALUES($1,$2,CURRENT_TIMESTAMP) ON CONFLICT DO NOTHING").bind(channel_id).bind(bot_id).exec(tx).await?;
        Ok(())
    }

    pub async fn remove_bot_membership(
        tx: &mut toasty::Transaction<'_>,
        channel_id: &str,
        bot_id: &str,
    ) -> Result<bool, toasty::Error> {
        Ok(
            toasty::sql::statement("DELETE FROM channel_user WHERE channel_id=$1 AND user_id=$2")
                .bind(channel_id)
                .bind(bot_id)
                .exec(tx)
                .await?
                > 0,
        )
    }
}
