//! Each test gets its own database, including the objects that live in public.
use backend::config::Config;

pub struct ThreadDb {
    pub config: Config,
    admin: tokio_postgres::Client,
    /// Connection to the original database, from which the fixture can be dropped.
    admin_url: String,
    database: String,
    cleaned: bool,
}

impl ThreadDb {
    pub async fn new() -> anyhow::Result<Self> {
        let mut config = Config::from_env();
        config.dev_auth_enabled = true;
        let admin_url = config.database_url.clone();
        let database = format!("thread_test_{}", uuid::Uuid::new_v4().simple());
        let mut url = reqwest::Url::parse(&admin_url)?;
        url.set_path(&format!("/{database}"));
        url.query_pairs_mut()
            .append_pair("options", "-csearch_path=public");
        config.database_url = url.to_string();
        let (admin, connection) =
            tokio_postgres::connect(&admin_url, tokio_postgres::NoTls).await?;
        tokio::spawn(connection);
        admin
            .batch_execute(&format!("CREATE DATABASE {database} TEMPLATE template0"))
            .await?;
        let mut fixture = Self {
            config,
            admin,
            admin_url,
            database,
            cleaned: false,
        };
        fixture.load_schema().await?;
        Ok(fixture)
    }

    async fn load_schema(&mut self) -> anyhow::Result<()> {
        // Hold the lock in the original database to serialize cluster-wide role DDL.
        let lock = self.admin.transaction().await?;
        lock.batch_execute("SELECT pg_advisory_xact_lock(56220261128)")
            .await?;
        let (mut client, connection) =
            tokio_postgres::connect(&self.config.database_url, tokio_postgres::NoTls).await?;
        tokio::spawn(connection);
        let tx = client.transaction().await?;
        tx.batch_execute(include_str!("../../../infra/db/schema.sql"))
            .await?;
        tx.commit().await?;
        lock.commit().await?;
        Ok(())
    }

    pub async fn cleanup(mut self) -> anyhow::Result<()> {
        self.admin
            .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", self.database))
            .await?;
        self.cleaned = true;
        Ok(())
    }
}

/// Drop the fixture even when initialization or a test fails, using a separate connection.
impl Drop for ThreadDb {
    fn drop(&mut self) {
        if self.cleaned {
            return;
        }
        let (url, database) = (self.admin_url.clone(), self.database.clone());
        let _ = std::thread::spawn(move || {
            let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                return;
            };
            runtime.block_on(async move {
                if let Ok((client, connection)) =
                    tokio_postgres::connect(&url, tokio_postgres::NoTls).await
                {
                    tokio::spawn(connection);
                    let _ = client
                        .batch_execute(&format!("DROP DATABASE IF EXISTS {database} WITH (FORCE)"))
                        .await;
                }
            });
        })
        .join();
    }
}
