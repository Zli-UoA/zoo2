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

/// Return one JSON text column, keeping all SQL parameters bound.
pub(crate) async fn query(
    tx: &mut toasty::Transaction<'_>,
    sql: &str,
    params: &[&str],
) -> Result<Vec<Value>, crate::Error> {
    let mut q = toasty::sql::query(sql);
    for value in params {
        q = q.bind(*value);
    }
    let rows = q.exec(tx).await?;
    rows.into_iter()
        .map(|row| {
            if let toasty::stmt::Value::Record(r) = row
                && let Some(toasty::stmt::Value::String(s)) = r.fields.into_iter().next()
            {
                return serde_json::from_str(&s).map_err(|e| crate::Error::Internal(e.into()));
            }
            Err(crate::Error::Internal(anyhow::anyhow!(
                "Invalid platform query result"
            )))
        })
        .collect()
}

pub(crate) async fn one(
    tx: &mut toasty::Transaction<'_>,
    sql: &str,
    params: &[&str],
) -> Result<Value, crate::Error> {
    query(tx, sql, params)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| crate::Error::NotFound("App resource not found".into()))
}
