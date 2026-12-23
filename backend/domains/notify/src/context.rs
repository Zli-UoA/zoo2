use crate::{Error, rows};
use serde::Deserialize;
use toasty::db::Executor;

#[derive(Deserialize)]
pub(crate) struct Channel {
    pub id: String,
    pub channel_name: String,
    pub is_private: bool,
    pub is_dm: bool,
    #[serde(default)]
    pub encrypted: bool,
    pub deleted_at: Option<jiff::civil::DateTime>,
}

impl Channel {
    pub async fn get_by_id(db: &mut dyn Executor, id: &str) -> Result<Self, Error> {
        let value = rows::one(db,
            "SELECT json_build_object('id',id,'channel_name',channel_name,'is_private',is_private,'is_dm',is_dm,'encrypted',encrypted,'deleted_at',deleted_at)::text FROM channels WHERE id=$1",
            &[id]).await?;
        serde_json::from_value(value).map_err(|e| Error::Internal(e.into()))
    }
}

#[derive(Clone, Deserialize)]
pub(crate) struct Message {
    pub id: String,
    pub user_id: String,
    pub channel_id: String,
    pub content: String,
    pub parent_id: Option<String>,
    pub deleted_at: Option<jiff::civil::DateTime>,
}

impl Message {
    pub async fn find(db: &mut dyn Executor, id: &str) -> Result<Option<Self>, Error> {
        let values = rows::query(db,
            "SELECT json_build_object('id',id,'user_id',user_id,'channel_id',channel_id,'content',content,'parent_id',parent_id,'deleted_at',deleted_at)::text FROM messages WHERE id=$1",
            &[id]).await?;
        values
            .into_iter()
            .next()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|e| Error::Internal(e.into()))
    }
}

#[derive(Deserialize)]
pub(crate) struct User {
    pub user_name: String,
    pub display_name: String,
}

impl User {
    pub async fn get_by_id(db: &mut dyn Executor, id: &str) -> Result<Self, Error> {
        let value = rows::one(db,
            "SELECT json_build_object('user_name',user_name,'display_name',display_name)::text FROM users WHERE id=$1",
            &[id]).await?;
        serde_json::from_value(value).map_err(|e| Error::Internal(e.into()))
    }
}

async fn string_column(db: &mut dyn Executor, sql: &str, key: &str) -> Result<Vec<String>, Error> {
    toasty::sql::query(sql)
        .bind(key)
        .exec(db)
        .await?
        .into_iter()
        .map(|row| {
            if let toasty::stmt::Value::Record(record) = row
                && let Some(toasty::stmt::Value::String(value)) = record.fields.into_iter().next()
            {
                Ok(value)
            } else {
                Err(Error::Internal(anyhow::anyhow!(
                    "Invalid notification lookup result"
                )))
            }
        })
        .collect()
}

pub(crate) async fn user_id_by_name(db: &mut dyn Executor, name: &str) -> Result<String, Error> {
    string_column(db, "SELECT id FROM users WHERE user_name=$1", name)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| Error::NotFound("User not found".into()))
}

pub(crate) async fn channel_member_ids(
    db: &mut dyn Executor,
    channel: &str,
) -> Result<Vec<String>, Error> {
    string_column(
        db,
        "SELECT user_id FROM channel_user WHERE channel_id=$1",
        channel,
    )
    .await
}
