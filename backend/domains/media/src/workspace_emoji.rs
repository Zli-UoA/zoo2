pub mod images;

use crate::{Error, resource_rows::query};
use serde_json::Value;

pub async fn list_displayed(tx: &mut toasty::Transaction<'_>) -> Result<Vec<Value>, Error> {
    query(
        tx,
        "SELECT row_to_json(e)::text FROM display_workspace_emojis e ORDER BY name",
        &[],
    )
    .await
}

pub async fn resolve_displayed(
    tx: &mut toasty::Transaction<'_>,
    name: &str,
) -> Result<Option<Value>, Error> {
    Ok(query(tx, "SELECT row_to_json(e)::text FROM display_workspace_emojis e WHERE name=$1 OR aliases ? $1 ORDER BY (name=$1) DESC,name LIMIT 1", &[name]).await?.into_iter().next())
}

pub use repository::{remove, rename, save_existing_image, save_uploaded_image};

mod repository {
    pub async fn rename(
        tx: &mut toasty::Transaction<'_>,
        previous_name: &str,
        name: &str,
    ) -> Result<(), toasty::Error> {
        toasty::sql::statement("UPDATE workspace_emojis SET name=$2 WHERE name=$1")
            .bind(previous_name)
            .bind(name)
            .exec(tx)
            .await?;
        Ok(())
    }

    pub async fn save_existing_image(
        tx: &mut toasty::Transaction<'_>,
        name: &str,
        url: &str,
        actor_id: &str,
        category: &str,
        aliases: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        crate::resource_rows::fetch(tx, "WITH image AS (SELECT width,height,image_id FROM workspace_emojis WHERE left(url, 64) = left($2, 64) AND url=$2 ORDER BY (width IS NULL),name LIMIT 1) INSERT INTO workspace_emojis(name,url,created_by,category,aliases,width,height,image_id) VALUES($1,$2,$3,$4,$5::jsonb,(SELECT width FROM image),(SELECT height FROM image),(SELECT image_id FROM image)) ON CONFLICT(name) DO UPDATE SET url=EXCLUDED.url,category=EXCLUDED.category,aliases=EXCLUDED.aliases,width=EXCLUDED.width,height=EXCLUDED.height,image_id=EXCLUDED.image_id,updated_at=now() RETURNING row_to_json(workspace_emojis)::text", &[name, url, actor_id, category, aliases]).await
    }

    pub async fn remove(tx: &mut toasty::Transaction<'_>, name: &str) -> Result<(), toasty::Error> {
        toasty::sql::statement("DELETE FROM workspace_emojis WHERE name=$1")
            .bind(name)
            .exec(tx)
            .await?;
        Ok(())
    }

    pub async fn save_uploaded_image(
        tx: &mut toasty::Transaction<'_>,
        name: &str,
        image: &super::images::UploadedImage,
        actor_id: &str,
        category: &str,
        aliases: &str,
    ) -> Result<Option<serde_json::Value>, crate::resource_rows::Error> {
        let (width, height) = image
            .dimensions
            .map(|(w, h)| (w.to_string(), h.to_string()))
            .unwrap_or_default();
        crate::resource_rows::fetch(tx, "INSERT INTO workspace_emojis(name,url,created_by,category,aliases,width,height,image_id) VALUES($1,$2,$3,$4,$5::jsonb,NULLIF($6,'')::integer,NULLIF($7,'')::integer,NULLIF($8,'')) ON CONFLICT(name) DO UPDATE SET url=EXCLUDED.url,category=EXCLUDED.category,aliases=EXCLUDED.aliases,width=EXCLUDED.width,height=EXCLUDED.height,image_id=EXCLUDED.image_id,updated_at=now() RETURNING row_to_json(workspace_emojis)::text", &[name, &image.url, actor_id, category, aliases, &width, &height, image.image_id.as_deref().unwrap_or_default()]).await
    }
}
