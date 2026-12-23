pub use repository::{pin_item, save_item, unpin_item, unsave_item};

mod repository {
    pub async fn pin_item(
        tx: &mut toasty::Transaction<'_>,
        channel_id: &str,
        kind: &str,
        item_id: &str,
        actor_id: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("INSERT INTO channel_pins(channel_id,item_type,item_id,created_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING").bind(channel_id).bind(kind).bind(item_id).bind(actor_id).exec(tx).await?;
        Ok(())
    }

    pub async fn unpin_item(
        tx: &mut toasty::Transaction<'_>,
        channel_id: &str,
        kind: &str,
        item_id: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement(
            "DELETE FROM channel_pins WHERE channel_id=$1 AND item_type=$2 AND item_id=$3",
        )
        .bind(channel_id)
        .bind(kind)
        .bind(item_id)
        .exec(tx)
        .await?;
        Ok(())
    }

    pub async fn save_item(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        kind: &str,
        item_id: &str,
        channel_id: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("INSERT INTO saved_items(user_id,item_type,item_id,channel_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING").bind(user_id).bind(kind).bind(item_id).bind(channel_id).exec(tx).await?;
        Ok(())
    }

    pub async fn unsave_item(
        tx: &mut toasty::Transaction<'_>,
        user_id: &str,
        kind: &str,
        item_id: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement(
            "DELETE FROM saved_items WHERE user_id=$1 AND item_type=$2 AND item_id=$3",
        )
        .bind(user_id)
        .bind(kind)
        .bind(item_id)
        .exec(tx)
        .await?;
        Ok(())
    }
}
