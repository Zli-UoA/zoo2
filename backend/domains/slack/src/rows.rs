use crate::Error;
use serde_json::Value;

/// Return one JSON text column, keeping all SQL parameters bound.
pub(crate) async fn query(
    tx: &mut toasty::Transaction<'_>,
    sql: &str,
    params: &[&str],
) -> Result<Vec<Value>, Error> {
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
                return serde_json::from_str(&s).map_err(|e| Error::Internal(e.into()));
            }
            Err(Error::Internal(anyhow::anyhow!(
                "Invalid platform query result"
            )))
        })
        .collect()
}
