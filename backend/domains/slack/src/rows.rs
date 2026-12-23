use crate::Error;
use serde_json::Value;

/// Return one JSON text column, keeping all SQL parameters bound.
pub(crate) async fn query<'a>(
    tx: &mut toasty::Transaction<'_>,
    sql: impl Into<Statement<'a>>,
    params: &[&str],
) -> Result<Vec<Value>, Error> {
    let sql = match sql.into() {
        Statement::Sql(sql) => sql,
        Statement::Core(command) => {
            return crate::ports::host()?.query_core(tx, command, params).await;
        }
    };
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

pub(crate) async fn one<'a>(
    tx: &mut toasty::Transaction<'_>,
    sql: impl Into<Statement<'a>>,
    params: &[&str],
) -> Result<Value, Error> {
    query(tx, sql, params)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| Error::NotFound("App resource not found".into()))
}

use crate::ports::CoreCommand;

pub(super) enum Statement<'a> {
    Sql(&'a str),
    Core(CoreCommand),
}

impl<'a> From<&'a str> for Statement<'a> {
    fn from(sql: &'a str) -> Self {
        Self::Sql(sql)
    }
}

impl<'a> From<&'a String> for Statement<'a> {
    fn from(sql: &'a String) -> Self {
        Self::Sql(sql)
    }
}

impl From<CoreCommand> for Statement<'_> {
    fn from(command: CoreCommand) -> Self {
        Self::Core(command)
    }
}
