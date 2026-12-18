use std::{borrow::Cow, sync::Arc, time::Duration};
use toasty::{Error, Result, db::Connect};
use toasty_core::{
    Schema,
    driver::{
        Capability, ConnectContext, Connection, Driver, Operation, Rows,
        operation::{RawSql, RawSqlRet},
    },
    schema::{self, db::Migration, diff},
    stmt::Value,
};
use tokio::{
    sync::Mutex,
    time::{Instant, timeout},
};

const EXPECTED: &str = "WORKER_EXPECTED_WORK_MEM_KB";

fn expected_kb(raw: &str) -> Result<i32> {
    raw.parse::<i32>()
        .ok()
        .filter(|n| *n >= 64 && raw.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| Error::validation_failed("Invalid WORKER_EXPECTED_WORK_MEM_KB"))
}

pub async fn init_worker_db(url: &str, worker: &'static str) -> Result<toasty::Db> {
    let expected = std::env::var_os(EXPECTED)
        .map(|raw| expected_kb(raw.to_str().unwrap_or_default()))
        .transpose()?;
    let inner = Connect::new(url)
        .await
        .map_err(|_| Error::validation_failed("Invalid worker database URL"))?;
    // RawSql はモデルを参照しない。プールに渡す前の物理接続で検査する。
    let schema =
        schema::Builder::new().build(schema::app::Schema::from_macro([])?, inner.capability())?;
    super::db_builder(super::configured_max_pool_size())
        .build(CheckedDriver {
            inner,
            worker,
            expected,
            schema: Arc::new(schema),
            state: Mutex::default(),
        })
        .await
}

#[derive(Default)]
struct State {
    logged: bool,
    retry_after: Option<Instant>,
}

struct CheckedDriver {
    inner: Connect,
    worker: &'static str,
    expected: Option<i32>,
    schema: Arc<Schema>,
    state: Mutex<State>,
}

// 内側のドライバの Debug には URL が含まれる。
impl std::fmt::Debug for CheckedDriver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CheckedDriver")
    }
}

impl CheckedDriver {
    async fn read(&self, conn: &mut dyn Connection) -> Option<(String, i64)> {
        let op = Operation::RawSql(RawSql {
            sql: "SELECT pg_catalog.current_setting('work_mem'), pg_catalog.pg_size_bytes(pg_catalog.current_setting('work_mem'))".into(),
            params: vec![],
            ret: RawSqlRet::Infer,
        });
        let Rows::Stream(stream) = conn.exec(&self.schema, op).await.ok()?.values else {
            return None;
        };
        let rows = stream.collect().await.ok()?;
        let [Value::Record(row)] = rows.as_slice() else {
            return None;
        };
        let [Value::String(value), Value::I64(bytes)] = row.fields.as_slice() else {
            return None;
        };
        Some((value.clone(), *bytes))
    }

    async fn open(&self, cx: &ConnectContext) -> Result<Box<dyn Connection>> {
        self.inner
            .connect(cx)
            .await
            .map_err(|_| Error::validation_failed("Worker database connection failed"))
    }

    async fn sample_once(&self, cx: &ConnectContext) -> Result<Box<dyn Connection>> {
        let mut conn = self.open(cx).await?;
        let worker = self.worker;
        match timeout(Duration::from_secs(1), self.read(&mut *conn)).await {
            Ok(Some((work_mem, _))) => tracing::info!(worker, %work_mem, "Delivery pool work_mem"),
            Ok(None) if conn.is_valid() => {
                tracing::warn!(worker, "Could not read delivery pool work_mem")
            }
            _ => {
                // 応答待ちの接続を貸し出すと後続の BEGIN が巻き込まれる。
                // プールへ渡す前に破棄し、代替接続では計測を繰り返さない。
                drop(conn);
                tracing::warn!(worker, "Could not read delivery pool work_mem");
                return timeout(Duration::from_secs(5), self.open(cx))
                    .await
                    .map_err(|_| {
                        Error::validation_failed("Worker database connection timed out")
                    })?;
            }
        }
        Ok(conn)
    }

    async fn checked(
        &self,
        cx: &ConnectContext,
        state: &mut State,
        expected_kb: i32,
    ) -> Result<Box<dyn Connection>> {
        let mut conn = timeout(Duration::from_secs(5), self.open(cx))
            .await
            .map_err(|_| Error::validation_failed("Worker database connection timed out"))??;
        let (work_mem, bytes) = timeout(Duration::from_secs(1), self.read(&mut *conn))
            .await
            .ok()
            .flatten()
            .ok_or_else(|| Error::validation_failed("Could not verify delivery pool work_mem"))?;
        let worker = self.worker;
        if bytes != i64::from(expected_kb) * 1024 {
            tracing::error!(worker, %work_mem, expected_kb, "Delivery pool work_mem mismatch");
            return Err(Error::validation_failed("Delivery pool work_mem mismatch"));
        }
        if !state.logged {
            tracing::info!(worker, %work_mem, expected_kb, "Delivery pool work_mem");
            state.logged = true;
        }
        Ok(conn)
    }
}

#[async_trait::async_trait]
impl Driver for CheckedDriver {
    async fn connect(&self, cx: &ConnectContext) -> Result<Box<dyn Connection>> {
        let mut state = self.state.lock().await;
        let Some(expected_kb) = self.expected else {
            // Pool 構築時は1本。計測後の接続作成は従来どおり並列に行う。
            let first = !state.logged;
            state.logged = true;
            drop(state);
            return if first {
                self.sample_once(cx).await
            } else {
                self.open(cx).await
            };
        };
        // 初回も再接続も同時に1本まで。失敗後は待機中の要求で接続を繰り返さない。
        if state.retry_after.is_some_and(|t| t > Instant::now()) {
            return Err(Error::validation_failed(
                "Worker database connection on cooldown",
            ));
        }
        let result = self.checked(cx, &mut state, expected_kb).await;
        if result.is_err() {
            state.retry_after = Some(Instant::now() + Duration::from_secs(5));
        }
        result
    }

    fn url(&self) -> Cow<'_, str> {
        self.inner.url()
    }
    fn capability(&self) -> &'static Capability {
        self.inner.capability()
    }
    fn generate_migration(&self, diff: &diff::Schema<'_>) -> Migration {
        self.inner.generate_migration(diff)
    }
    async fn reset_db(&self) -> Result<()> {
        self.inner.reset_db().await
    }
}

#[cfg(test)]
mod tests {
    use super::expected_kb;

    #[test]
    fn explicit_work_mem_requires_postgres_kilobytes() {
        assert_eq!(expected_kb("64").unwrap(), 64);
        assert_eq!(expected_kb("2147483647").unwrap(), i32::MAX);
        for invalid in ["", "63", "4MB", "+4096", "2147483648"] {
            assert!(expected_kb(invalid).is_err());
        }
    }
}
