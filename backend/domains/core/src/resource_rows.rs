use serde_json::Value;
use toasty::{Transaction, stmt};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Database(#[from] toasty::Error),
    #[error("Invalid resource query result")]
    InvalidRow,
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

pub(crate) async fn fetch(
    tx: &mut Transaction<'_>,
    sql: &str,
    params: &[&str],
) -> Result<Option<Value>, Error> {
    let mut query = toasty::sql::query(sql);
    for param in params {
        query = query.bind(*param);
    }
    match query.exec(tx).await?.into_iter().next() {
        Some(stmt::Value::Record(record)) => match record.fields.into_iter().next() {
            Some(stmt::Value::String(json)) => Ok(Some(serde_json::from_str(&json)?)),
            _ => Err(Error::InvalidRow),
        },
        Some(_) => Err(Error::InvalidRow),
        None => Ok(None),
    }
}
