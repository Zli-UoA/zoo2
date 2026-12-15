//! zoobot 専用の Postgres。資格情報の保存と、更新の直列化（行ロック）。
//!
//! 探索の上限: `zoobot_credentials` は主キーが `singleton boolean CHECK (singleton)` で、行は最大 1 つ。
//! ここの SQL はすべてその 1 行の主キー検索・更新で、走査は 1 行に固定される（履歴に比例しない）。

use sqlx::postgres::{PgPool, PgPoolOptions, PgRow};
use sqlx::{Postgres, Row, Transaction};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use zoo_app_sdk::{Credentials, Error as SdkError, TokenExchange, ZooError};

use crate::config::Bootstrap;
use crate::crypto::Cipher;

const ACCESS: &str = "access";
const REFRESH: &str = "refresh";
/// 更新トークンの有効期間（Zoo の `REFRESH_TOKEN_TTL`）。メトリクスの見込みにだけ使う。
pub const REFRESH_TOKEN_TTL_SECONDS: i64 = 30 * 24 * 60 * 60;
/// Zoo で交換した資格情報を保存できなかったとき、別の接続でやり直すまでの待ち時間（回数分）。
/// それでも保存できなければ、新しい資格情報をメモリで使い続け、保存は後からやり直す。
const SAVE_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(200),
    Duration::from_millis(500),
    Duration::from_secs(1),
];

/// `$3` は交換した時刻（UNIX 秒）。NULL なら DB の現在時刻にする。保存のやり直しでは交換した時刻を渡し、
/// 更新トークンの期限の見込み（`obtained_at` から数える）を、保存できた時刻まで延ばさない。
const UPDATE_CREDENTIALS: &str = "UPDATE zoobot_credentials SET access_token = $1, refresh_token = $2, \
     obtained_at = COALESCE(to_timestamp($3::float8), now()), rejected_at = NULL, updated_at = now() \
     WHERE singleton";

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
    /// Zoo で交換したが、DB に保存できなかった。新しい資格情報をメモリで使い続け、保存は
    /// [`Store::flush_unsaved`] で後からやり直す（古い更新トークンは交換で使い切っているため）。
    Unsaved,
}

/// [`Store::flush_unsaved`] の結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flushed {
    /// 保存できていない資格情報は無い。
    Nothing,
    /// 保存した。
    Saved,
    /// DB の行が、交換に使った資格情報から別の値に変わっていた（bootstrap での置き換えなど）ので、
    /// 保存をやめて DB の値に任せた。
    Superseded,
}

/// Zoo で交換したが、まだ DB に保存できていない資格情報。
#[derive(Clone)]
struct Unsaved {
    /// DB の行にありうる、`credentials` より前の更新トークン（古い順）。先頭は DB から読んで交換に
    /// 使ったもの、続くのは保存できないまま、メモリでさらに交換したもの（保存のコミットが応答だけを
    /// 失って行に入った可能性がある）。行がこのどれかのときだけ上書きする。DB が使えない間の更新の
    /// 回数（アクセストークンの有効期間ごとに 1 回）だけ増え、保存できたら捨てる。
    replaces: Vec<String>,
    credentials: Credentials,
    /// `credentials` を Zoo で受け取った時刻（UNIX 秒）。保存するときの `obtained_at` にする。
    obtained_at: i64,
    /// DB が使えない間に、Zoo がこの資格情報の更新トークンを拒んだ（401）。以後は Zoo に送らず、
    /// 保存のときに `rejected_at` を記録する。
    rejected: bool,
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
    /// DB の資格情報をいまの鍵で復号できなかった（鍵を変えた）ので、bootstrap で置き換えた。
    ReplacedUnreadable,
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

impl StoreError {
    /// 待っても直らない（人の対応が要る）失敗か。適用済みのマイグレーションの checksum の不一致など、
    /// マイグレーションの通信以外の失敗と、資格情報の復号の失敗（`ZOOBOT_TOKEN_ENCRYPTION_KEY` の変更）。
    pub fn needs_operator(&self) -> bool {
        match self {
            StoreError::Db(_) => false,
            StoreError::Migrate(sqlx::migrate::MigrateError::Execute(_)) => false,
            StoreError::Migrate(_) | StoreError::Decrypt(_) => true,
        }
    }
}

#[derive(Clone)]
pub struct Store {
    pool: PgPool,
    cipher: Cipher,
    /// Zoo で交換したが保存できていない資格情報。更新と保存のやり直しは、このロックの下で順に行う。
    unsaved: Arc<tokio::sync::Mutex<Option<Unsaved>>>,
    /// Zoo での交換を始めてから保存（やり直しを含む）を終えるまで持つ。停止のときに、使い切った更新
    /// トークンの代わりの資格情報を保存し終えるまで待つ（[`Store::wait_for_exchange`]）。
    exchanging: Arc<tokio::sync::Mutex<()>>,
    /// 停止を始めた（[`Store::stop_exchanges`]）。このロックを取った後に見て、立っていれば交換を始めない。
    /// 停止の側は、これを立ててから `exchanging` を待つので、確かめた後に始めた交換は必ず待たれる。
    stopping: Arc<AtomicBool>,
    /// プロセスの停止の通知（[`Store::with_stop_token`]）。`stopping` と同じく、`exchanging` を取った後に
    /// 見る。通知を受けてから `stop_exchanges` を呼ぶまでの間に、交換を始めないようにする。
    stop: Option<CancellationToken>,
    /// `unsaved` が空でないか。`unsaved` を変えるとき（[`Store::put`]）に、ロックの下でそろえる。
    /// 更新が `unsaved` のロックを持っている間も、待たずに見られる。
    has_unsaved: Arc<AtomicBool>,
    /// `unsaved` に合わせて 1・0 にするゲージ（`zoobot_credentials_unsaved`）。保存のどの経路でも
    /// 同じ場所で変えるので、保存できた後に 1 のまま残らない。
    unsaved_gauge: Option<prometheus::IntGauge>,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store").finish_non_exhaustive()
    }
}

impl Store {
    pub async fn connect(database_url: &str, cipher: Cipher) -> Result<Self, StoreError> {
        // 資格情報・イベントの処理（同時に数件）・リマインダーのループ（発火・通知・保守）で使う。
        let pool = PgPoolOptions::new()
            .max_connections(8)
            .acquire_timeout(Duration::from_secs(10))
            .connect(database_url)
            .await?;
        Ok(Self {
            pool,
            cipher,
            unsaved: Arc::default(),
            exchanging: Arc::default(),
            stopping: Arc::default(),
            stop: None,
            has_unsaved: Arc::default(),
            unsaved_gauge: None,
        })
    }

    /// リマインダーなど、同じ DB を使う機能の接続プール。
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// 保存できていない資格情報の有無を、このゲージにも反映する。
    pub fn with_unsaved_gauge(mut self, gauge: prometheus::IntGauge) -> Self {
        gauge.set(i64::from(self.has_unsaved.load(Ordering::SeqCst)));
        self.unsaved_gauge = Some(gauge);
        self
    }

    /// この通知を受けたら、以後の交換を始めない（[`Store::stop_exchanges`] と同じ）。
    pub fn with_stop_token(mut self, stop: CancellationToken) -> Self {
        self.stop = Some(stop);
        self
    }

    /// `unsaved` を変える（`unsaved` のロックを持ったまま呼ぶ）。有無の印とゲージもそろえる。
    fn put(&self, slot: &mut Option<Unsaved>, value: Option<Unsaved>) {
        let present = value.is_some();
        *slot = value;
        self.has_unsaved.store(present, Ordering::SeqCst);
        if let Some(gauge) = &self.unsaved_gauge {
            gauge.set(i64::from(present));
        }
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
        let stored = match self.lock(&mut tx).await {
            Ok(stored) => stored,
            // いまの鍵で読めない行（`ZOOBOT_TOKEN_ENCRYPTION_KEY` を変えた）。どの処理も使えないので、
            // bootstrap で置き換える（README の「鍵を変えるとき」）。
            // 行ロックは取れている（復号は読み取りの後）。
            Err(StoreError::Decrypt(_)) => {
                self.replace_with(&mut tx, bootstrap, &fingerprint).await?;
                tx.commit().await?;
                return Ok(Seeded::ReplacedUnreadable);
            }
            Err(error) => return Err(error),
        };
        let outcome = match stored {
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
                self.replace_with(&mut tx, bootstrap, &fingerprint).await?;
                Seeded::Replaced
            }
            Some(_) => Seeded::DifferentSecretIgnored,
        };
        tx.commit().await?;
        Ok(outcome)
    }

    async fn replace_with(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        bootstrap: &Bootstrap,
        fingerprint: &str,
    ) -> Result<(), StoreError> {
        sqlx::query(
            "UPDATE zoobot_credentials SET access_token = $1, refresh_token = $2, \
             bootstrap_fingerprint = $3, obtained_at = now(), rejected_at = NULL, updated_at = now() \
             WHERE singleton",
        )
        .bind(self.cipher.encrypt(ACCESS, &bootstrap.access_token))
        .bind(self.cipher.encrypt(REFRESH, &bootstrap.refresh_token))
        .bind(fingerprint)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    /// Zoo で交換したが保存できていない資格情報（あれば）。DB の値は交換済みで使えないので、こちらを使う。
    /// Zoo が拒んだもの（[`Store::unsaved_rejected`]）は返さない。
    pub async fn unsaved_credentials(&self) -> Option<Credentials> {
        self.unsaved_with_expiry()
            .await
            .map(|(credentials, _)| credentials)
    }

    /// [`Store::unsaved_credentials`] と、その更新トークンの期限の見込み（UNIX 秒。Zoo で受け取った時刻から
    /// 数える）。
    pub async fn unsaved_with_expiry(&self) -> Option<(Credentials, i64)> {
        self.unsaved
            .lock()
            .await
            .as_ref()
            .filter(|unsaved| !unsaved.rejected)
            .map(|unsaved| {
                (
                    unsaved.credentials.clone(),
                    unsaved.obtained_at + REFRESH_TOKEN_TTL_SECONDS,
                )
            })
    }

    /// 以後、Zoo での交換を始めない（停止のとき）。行ロックの待ちなど、交換の前にいる更新は、待ちの後に
    /// 交換をせずに失敗する（Zoo に要求を送らないので、更新トークンは使い切らない）。
    pub fn stop_exchanges(&self) {
        self.stopping.store(true, Ordering::SeqCst);
    }

    /// Zoo での交換を始めた更新があれば、その保存（やり直しを含む）が終わるまで待つ。交換を始める前の
    /// 更新（行ロックの待ちなど）は待たない。[`Store::stop_exchanges`] の後に呼ぶと、以後の交換は無い。
    pub async fn wait_for_exchange(&self) {
        drop(self.exchanging.lock().await);
    }

    /// 交換を始める。停止を始めていれば始めず、エラーを返す。返したガードを、保存を終えるまで持つ。
    async fn begin_exchange(&self) -> Result<tokio::sync::MutexGuard<'_, ()>, SdkError> {
        let guard = self.exchanging.lock().await;
        if self.stopping.load(Ordering::SeqCst)
            || self
                .stop
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
        {
            return Err(SdkError::RefreshWith(
                "zoobot is stopping; the app credentials were not exchanged".into(),
            ));
        }
        Ok(guard)
    }

    /// 保存できていない資格情報があるか（`unsaved` のロックを待たずに見る。更新や保存のやり直しが
    /// ロックを持っている間も、その時点の有無を返す）。
    pub fn has_unsaved(&self) -> bool {
        self.has_unsaved.load(Ordering::SeqCst)
    }

    /// 保存できていない資格情報を、Zoo が拒んだ（新しい bootstrap が要る）か。
    pub async fn unsaved_rejected(&self) -> bool {
        self.unsaved
            .lock()
            .await
            .as_ref()
            .is_some_and(|unsaved| unsaved.rejected)
    }

    /// 保存できていない資格情報があれば、保存をやり直す。DB の行が交換の途中の更新トークン（交換に使ったもの
    /// と、保存の応答を失ったかもしれないもの）のどれかなら、
    /// 別のプロセスが記録した `rejected_at`（使い切った更新トークンを送って拒まれた）があっても上書きする。
    /// 失敗したら資格情報は保存できていないまま残る。
    pub async fn flush_unsaved(&self) -> Result<Flushed, StoreError> {
        let mut unsaved = self.unsaved.lock().await;
        let Some(pending) = unsaved.as_ref() else {
            return Ok(Flushed::Nothing);
        };
        let flushed = self.save_unsaved(pending).await?;
        self.put(&mut unsaved, None);
        Ok(flushed)
    }

    async fn save_unsaved(&self, unsaved: &Unsaved) -> Result<Flushed, StoreError> {
        let mut tx = self.pool.begin().await?;
        // 行ロックを持ったまま止まった接続があっても、待ち続けない（後でやり直す）。
        sqlx::query("SET LOCAL lock_timeout = '5s'")
            .execute(&mut *tx)
            .await?;
        let flushed = match self.lock(&mut tx).await? {
            Some(stored) if unsaved.replaces.contains(&stored.credentials.refresh_token) => {
                self.write(&mut tx, &unsaved.credentials, Some(unsaved.obtained_at))
                    .await?;
                if unsaved.rejected {
                    record_rejection(&mut tx).await?;
                }
                Flushed::Saved
            }
            // 前の保存のコミットは成功していた（応答だけ失った）。
            Some(stored)
                if stored.credentials.refresh_token == unsaved.credentials.refresh_token =>
            {
                if unsaved.rejected && !stored.rejected {
                    record_rejection(&mut tx).await?;
                }
                Flushed::Saved
            }
            _ => Flushed::Superseded,
        };
        tx.commit().await?;
        Ok(flushed)
    }

    async fn write(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        credentials: &Credentials,
        obtained_at: Option<i64>,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(UPDATE_CREDENTIALS)
            .bind(self.cipher.encrypt(ACCESS, &credentials.access_token))
            .bind(self.cipher.encrypt(REFRESH, &credentials.refresh_token))
            .bind(obtained_at)
            .execute(&mut **tx)
            .await?;
        Ok(())
    }

    /// 資格情報を更新する。行をロックしてから、DB の値が `stale`（401 を受けた値）のままなら Zoo で交換して
    /// 同じトランザクションで保存し、別の値に変わっていれば（別のプロセスが更新済み）それを使う。
    ///
    /// Zoo が更新トークンを拒んだ（401）ときは `rejected_at` を記録する。以後は Zoo に送らず 401 を返す。
    ///
    /// 交換した後に保存できなかったときは、行ロックを放して別の接続で数回やり直し、それでも保存できなければ
    /// 新しい資格情報を返して（[`Refreshed::Unsaved`]）動作を続ける。古い更新トークンは交換で使い切っている
    /// ので、新しい資格情報を捨てると、手作業で発行し直すしかなくなるため。保存は [`Store::flush_unsaved`]
    /// （と次の更新の前）でやり直す。
    pub async fn refresh(
        &self,
        stale: &Credentials,
        exchange: &TokenExchange,
    ) -> Result<(Credentials, Refreshed), SdkError> {
        let failed = |error: StoreError| SdkError::RefreshWith(Box::new(error));
        let mut unsaved = self.unsaved.lock().await;
        // 前の更新で保存できなかった資格情報があれば、先に保存する。DB の値は交換済みで使えない。
        if let Some(pending) = unsaved.clone() {
            match self.save_unsaved(&pending).await {
                Ok(_) => self.put(&mut unsaved, None),
                Err(error) => {
                    tracing::warn!(error = %error, "zoobot still cannot save its refreshed app credentials");
                    // DB が使えないまま。メモリの資格情報で更新を続ける（保存先の行は変わっていない）。
                    // Zoo が拒んだ後は、同じ更新トークンを送り直さない。
                    if pending.rejected {
                        return Err(rejected());
                    }
                    if pending.credentials.access_token != stale.access_token {
                        return Ok((pending.credentials, Refreshed::Adopted));
                    }
                    let _exchanging = self.begin_exchange().await?;
                    let credentials =
                        match exchange.exchange(&pending.credentials.refresh_token).await {
                            Ok(credentials) => credentials,
                            Err(error) => {
                                if error.status() == Some(401) {
                                    self.put(
                                        &mut unsaved,
                                        Some(Unsaved {
                                            rejected: true,
                                            ..pending
                                        }),
                                    );
                                }
                                return Err(error);
                            }
                        };
                    // 交換に使った更新トークンも、保存のコミットが応答だけを失って行に入っているかも
                    // しれないので、上書きしてよい値に残す。
                    let mut replaces = pending.replaces;
                    replaces.push(pending.credentials.refresh_token);
                    self.put(
                        &mut unsaved,
                        Some(Unsaved {
                            replaces,
                            credentials: credentials.clone(),
                            obtained_at: now_unix(),
                            rejected: false,
                        }),
                    );
                    return Ok((credentials, Refreshed::Unsaved));
                }
            }
        }
        let mut tx = self.pool.begin().await.map_err(|e| failed(e.into()))?;
        let stored = self.lock(&mut tx).await.map_err(failed)?.ok_or_else(|| {
            SdkError::RefreshWith("the stored app credentials are missing".into())
        })?;
        if stored.rejected {
            return Err(rejected());
        }
        if stored.credentials.access_token != stale.access_token {
            tx.commit().await.map_err(|e| failed(e.into()))?;
            return Ok((stored.credentials, Refreshed::Adopted));
        }
        // 停止を始めていれば、交換せずに返す（トランザクションは捨てて、行は変えない）。
        let _exchanging = self.begin_exchange().await?;
        match exchange.exchange(&stored.credentials.refresh_token).await {
            Ok(credentials) => {
                let obtained_at = now_unix();
                let saved = match self.write(&mut tx, &credentials, None).await {
                    Ok(()) => tx.commit().await,
                    Err(error) => {
                        let _ = tx.rollback().await;
                        Err(error)
                    }
                };
                let Err(error) = saved else {
                    return Ok((credentials, Refreshed::Exchanged));
                };
                // Zoo では交換済み（古い更新トークンは使えない）。行ロックを放した後、別の接続でやり直す。
                tracing::warn!(error = %error, "zoobot could not save its refreshed app credentials; retrying");
                let pending = Unsaved {
                    replaces: vec![stored.credentials.refresh_token],
                    credentials: credentials.clone(),
                    obtained_at,
                    rejected: false,
                };
                for delay in SAVE_RETRY_DELAYS {
                    tokio::time::sleep(delay).await;
                    match self.save_unsaved(&pending).await {
                        Ok(Flushed::Saved) => return Ok((credentials, Refreshed::Exchanged)),
                        // 行が別の値に置き換わっていた（bootstrap での置き換えなど）。DB の値に従う。
                        Ok(_) => match self.load().await {
                            Ok(Some(current)) if current.rejected => return Err(rejected()),
                            Ok(Some(current)) => {
                                return Ok((current.credentials, Refreshed::Adopted));
                            }
                            Ok(None) => {
                                return Err(SdkError::RefreshWith(
                                    "the stored app credentials are missing".into(),
                                ));
                            }
                            // 読めなければ、交換した資格情報を使い続ける（次の保存で DB の値に従う）。
                            Err(error) => {
                                tracing::warn!(error = %error, "zoobot could not read the app credentials that replaced its refreshed ones");
                                break;
                            }
                        },
                        Err(error) => {
                            tracing::warn!(error = %error, "zoobot could not save its refreshed app credentials")
                        }
                    }
                }
                self.put(&mut unsaved, Some(pending));
                Ok((credentials, Refreshed::Unsaved))
            }
            Err(error) if error.status() == Some(401) => {
                let recorded = match sqlx::query(
                    "UPDATE zoobot_credentials SET rejected_at = now(), updated_at = now() WHERE singleton",
                )
                .execute(&mut *tx)
                .await
                {
                    Ok(_) => tx.commit().await,
                    Err(error) => {
                        let _ = tx.rollback().await;
                        Err(error)
                    }
                };
                // 記録できなくても、拒否はメモリに残して同じ更新トークンを送り直さない。DB が直ったら、
                // 行がこの更新トークンのままなら拒否を記録する（[`Store::flush_unsaved`]）。
                if let Err(db) = recorded {
                    tracing::warn!(error = %db, "zoobot could not record that Zoo rejected its app credentials; keeping it in memory");
                    self.put(
                        &mut unsaved,
                        Some(Unsaved {
                            replaces: vec![stored.credentials.refresh_token.clone()],
                            credentials: stored.credentials,
                            obtained_at: stored.obtained_at,
                            rejected: true,
                        }),
                    );
                }
                Err(error)
            }
            // 通信の失敗などはロールバックして（行は変えずに）そのまま返す。
            Err(error) => Err(error),
        }
    }
}

/// 行の資格情報を Zoo が拒んだことを記録する。
async fn record_rejection(tx: &mut Transaction<'_, Postgres>) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE zoobot_credentials SET rejected_at = now(), updated_at = now() WHERE singleton",
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn now_unix() -> i64 {
    jiff::Timestamp::now().as_second()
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
