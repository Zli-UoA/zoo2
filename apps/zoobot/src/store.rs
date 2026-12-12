//! zoobot 専用の Postgres。資格情報の保存と、更新の直列化（行ロック）。
//!
//! 探索の上限: `zoobot_credentials` は主キーが `singleton boolean CHECK (singleton)` で、行は最大 1 つ。
//! ここの SQL はすべてその 1 行の主キー検索・更新で、走査は 1 行に固定される（履歴に比例しない）。

use sqlx::postgres::{PgPool, PgPoolOptions, PgRow};
use sqlx::{Postgres, Row, Transaction};
use std::time::Duration;
use zoo_app_sdk::{Credentials, Error as SdkError, TokenExchange, ZooError};

use crate::config::Bootstrap;
use crate::crypto::Cipher;

const ACCESS: &str = "access";
const REFRESH: &str = "refresh";
/// 更新トークンの有効期間（Zoo の `REFRESH_TOKEN_TTL`）。メトリクスの見込みにだけ使う。
pub const REFRESH_TOKEN_TTL_SECONDS: i64 = 30 * 24 * 60 * 60;

const SELECT_FOR_UPDATE: &str = "SELECT access_token, refresh_token, bootstrap_fingerprint, \
     extract(epoch FROM obtained_at)::bigint AS obtained_at, rejected_at IS NOT NULL AS rejected \
     FROM zoobot_credentials WHERE singleton FOR UPDATE";

/// DB にある資格情報。
#[derive(Clone)]
pub struct Stored {
    pub credentials: Credentials,
    pub bootstrap_fingerprint: String,
    /// いまの更新トークンを受け取った時刻（UNIX 秒）。
    pub obtained_at: i64,
    /// Zoo が更新トークンを拒んだ（新しい bootstrap が要る）。
    pub rejected: bool,
}

impl Stored {
    pub fn refresh_expires_at(&self) -> i64 {
        self.obtained_at + REFRESH_TOKEN_TTL_SECONDS
    }
}

/// 更新の結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refreshed {
    /// Zoo で交換して保存した。
    Exchanged,
    /// 別の呼び出し（別のプロセス）が先に更新していたので、DB の値を使った。
    Adopted,
}

/// bootstrap（Secret）の扱いの結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seeded {
    /// DB が空だったので、bootstrap を入れた。
    Inserted,
    /// DB の資格情報が拒まれていて、Secret が別の値だったので、置き換えた。
    Replaced,
    /// DB の資格情報は同じ Secret から続くもの（Secret は使用済み）なので、DB を使う。
    SameSecret,
    /// Secret は別の値だが、DB の資格情報はまだ拒まれていないので、DB を使う。
    DifferentSecretIgnored,
    /// DB の資格情報は拒まれていて、Secret も同じ（使用済み）なので、使えるものが無い。
    Exhausted,
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error(transparent)]
    Db(#[from] sqlx::Error),
    #[error(transparent)]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error(transparent)]
    Decrypt(#[from] crate::crypto::DecryptError),
}

#[derive(Clone)]
pub struct Store {
    pool: PgPool,
    cipher: Cipher,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store").finish_non_exhaustive()
    }
}

impl Store {
    pub async fn connect(database_url: &str, cipher: Cipher) -> Result<Self, StoreError> {
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(10))
            .connect(database_url)
            .await?;
        Ok(Self { pool, cipher })
    }

    pub fn cipher(&self) -> &Cipher {
        &self.cipher
    }

    /// 起動時のマイグレーション（advisory lock で直列化される）。DB に、この版が知らない（新しい版が
    /// 適用した）マイグレーションがあっても失敗しない（ロールバックで旧版に戻せるように。マイグレーションは
    /// 追加だけにする）。
    pub async fn migrate(&self) -> Result<(), StoreError> {
        let mut migrator = sqlx::migrate!("./migrations");
        migrator.set_ignore_missing(true);
        migrator.run(&self.pool).await?;
        Ok(())
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }

    fn decode(&self, row: &PgRow) -> Result<Stored, StoreError> {
        let access: Vec<u8> = row.try_get("access_token")?;
        let refresh: Vec<u8> = row.try_get("refresh_token")?;
        Ok(Stored {
            credentials: Credentials::new(
                self.cipher.decrypt(ACCESS, &access)?,
                self.cipher.decrypt(REFRESH, &refresh)?,
            ),
            bootstrap_fingerprint: row.try_get("bootstrap_fingerprint")?,
            obtained_at: row.try_get("obtained_at")?,
            rejected: row.try_get("rejected")?,
        })
    }

    async fn lock(&self, tx: &mut Transaction<'_, Postgres>) -> Result<Option<Stored>, StoreError> {
        let row = sqlx::query(SELECT_FOR_UPDATE)
            .fetch_optional(&mut **tx)
            .await?;
        row.map(|row| self.decode(&row)).transpose()
    }

    pub async fn load(&self) -> Result<Option<Stored>, StoreError> {
        let row = sqlx::query(
            "SELECT access_token, refresh_token, bootstrap_fingerprint, \
             extract(epoch FROM obtained_at)::bigint AS obtained_at, rejected_at IS NOT NULL AS rejected \
             FROM zoobot_credentials WHERE singleton",
        )
        .fetch_optional(&self.pool)
        .await?;
        row.map(|row| self.decode(&row)).transpose()
    }

    /// bootstrap（Secret の値）を、DB が空のとき、または DB の資格情報が拒まれていて Secret が別の値の
    /// ときだけ使う。
    pub async fn seed(&self, bootstrap: &Bootstrap) -> Result<Seeded, StoreError> {
        let fingerprint = self.cipher.fingerprint(&bootstrap.refresh_token);
        let mut tx = self.pool.begin().await?;
        let outcome = match self.lock(&mut tx).await? {
            None => {
                sqlx::query(
                    "INSERT INTO zoobot_credentials \
                     (singleton, access_token, refresh_token, bootstrap_fingerprint, obtained_at) \
                     VALUES (true, $1, $2, $3, now())",
                )
                .bind(self.cipher.encrypt(ACCESS, &bootstrap.access_token))
                .bind(self.cipher.encrypt(REFRESH, &bootstrap.refresh_token))
                .bind(&fingerprint)
                .execute(&mut *tx)
                .await?;
                Seeded::Inserted
            }
            Some(stored) if stored.bootstrap_fingerprint == fingerprint => {
                if stored.rejected {
                    Seeded::Exhausted
                } else {
                    Seeded::SameSecret
                }
            }
            Some(stored) if stored.rejected => {
                sqlx::query(
                    "UPDATE zoobot_credentials SET access_token = $1, refresh_token = $2, \
                     bootstrap_fingerprint = $3, obtained_at = now(), rejected_at = NULL, updated_at = now() \
                     WHERE singleton",
                )
                .bind(self.cipher.encrypt(ACCESS, &bootstrap.access_token))
                .bind(self.cipher.encrypt(REFRESH, &bootstrap.refresh_token))
                .bind(&fingerprint)
                .execute(&mut *tx)
                .await?;
                Seeded::Replaced
            }
            Some(_) => Seeded::DifferentSecretIgnored,
        };
        tx.commit().await?;
        Ok(outcome)
    }

    /// 資格情報を更新する。行をロックしてから、DB の値が `stale`（401 を受けた値）のままなら Zoo で交換して
    /// 同じトランザクションで保存し、別の値に変わっていれば（別のプロセスが更新済み）それを使う。
    ///
    /// Zoo が更新トークンを拒んだ（401）ときは `rejected_at` を記録する。以後は Zoo に送らず 401 を返す。
    pub async fn refresh(
        &self,
        stale: &Credentials,
        exchange: &TokenExchange,
    ) -> Result<(Credentials, Refreshed), SdkError> {
        let failed = |error: StoreError| SdkError::Refresh(Box::new(error));
        let mut tx = self.pool.begin().await.map_err(|e| failed(e.into()))?;
        let stored =
            self.lock(&mut tx).await.map_err(failed)?.ok_or_else(|| {
                SdkError::Refresh("the stored app credentials are missing".into())
            })?;
        if stored.rejected {
            return Err(rejected());
        }
        if stored.credentials.access_token != stale.access_token {
            tx.commit().await.map_err(|e| failed(e.into()))?;
            return Ok((stored.credentials, Refreshed::Adopted));
        }
        match exchange.exchange(&stored.credentials.refresh_token).await {
            Ok(credentials) => {
                sqlx::query(
                    "UPDATE zoobot_credentials SET access_token = $1, refresh_token = $2, \
                     obtained_at = now(), rejected_at = NULL, updated_at = now() WHERE singleton",
                )
                .bind(self.cipher.encrypt(ACCESS, &credentials.access_token))
                .bind(self.cipher.encrypt(REFRESH, &credentials.refresh_token))
                .execute(&mut *tx)
                .await
                .map_err(|e| failed(e.into()))?;
                // ここで失敗すると、Zoo では交換済み（古い更新トークンは使えない）なのに保存できていない。
                // 新しい資格情報は使わずにエラーにする（README の「資格情報を失ったとき」）。
                tx.commit().await.map_err(|e| failed(e.into()))?;
                Ok((credentials, Refreshed::Exchanged))
            }
            Err(error) if error.status() == Some(401) => {
                sqlx::query(
                    "UPDATE zoobot_credentials SET rejected_at = now(), updated_at = now() WHERE singleton",
                )
                .execute(&mut *tx)
                .await
                .map_err(|e| failed(e.into()))?;
                tx.commit().await.map_err(|e| failed(e.into()))?;
                Err(error)
            }
            // 通信の失敗などはロールバックして（行は変えずに）そのまま返す。
            Err(error) => Err(error),
        }
    }
}

/// DB の資格情報が拒まれ済みのときの応答（SDK の接続を 401 として止めるため、Zoo の応答の形にする）。
fn rejected() -> SdkError {
    ZooError {
        status: 401,
        message:
            "the stored app credentials were rejected by Zoo; a new bootstrap token is required"
                .into(),
        body: serde_json::Value::Null,
        retry_after: None,
    }
    .into()
}
