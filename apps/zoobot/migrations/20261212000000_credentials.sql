-- zoobot が Zoo の App API に使う資格情報。インストールは 1 つなので、行は常に 1 つ（singleton）。
--
-- 更新トークンは単回使用（更新のたびに入れ替わる）なので、更新はこの行を SELECT ... FOR UPDATE で
-- ロックしてから行い、同じトランザクションで新しい値を保存する（複数のプロセスが同時に更新しない）。
-- トークンは ZOOBOT_TOKEN_ENCRYPTION_KEY で暗号化（AES-256-GCM。nonce 12 バイト + 暗号文）して置く。
--
-- マイグレーションは「追加だけ」にする（旧版の zoobot が新しいスキーマでも動くように。README のロールバック）。
CREATE TABLE zoobot_credentials (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    access_token bytea NOT NULL,
    refresh_token bytea NOT NULL,
    -- この資格情報の元になった bootstrap（Secret）の更新トークンの指紋（HMAC-SHA256）。
    -- Secret が差し替えられたか（DB の値と別物か）の判定に使う。
    bootstrap_fingerprint text NOT NULL,
    -- いまの更新トークンを受け取った時刻。更新トークンは発行から 30 日で切れる。
    obtained_at timestamptz NOT NULL,
    -- Zoo が更新トークンを拒んだ時刻（失効・使用済み）。新しい bootstrap を入れるまで使わない。
    rejected_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
);
