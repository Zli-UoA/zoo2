-- users への外部キーの作成には users の SHARE ROW EXCLUSIVE ロックが要る。users を更新中の長いトランザクションが
-- あると、その終了を待つ間、後続の users の更新（旧版のプロフィール更新など）もこの待ちの後ろで止まる。
-- 待ちを 2 秒で打ち切り、失敗したらこのファイルを未適用のまま戻す（migrate Job の再試行で適用し直す）。
-- 再試行でも同じ上限を使うよう、設定と作成を 1 つの DO 文にまとめる（Atlas は文の単位で再開する）。
-- SET LOCAL なので、成功・失敗のどちらでも接続に設定を残さない。
DO $$
BEGIN
  SET LOCAL lock_timeout = '2s';
  CREATE TABLE "user_time_zones" (
    "user_id" text NOT NULL,
    "time_zone" text NOT NULL,
    "automatic" boolean NOT NULL DEFAULT true,
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY ("user_id"),
    CONSTRAINT "user_time_zones_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
    CONSTRAINT "user_time_zones_time_zone_check" CHECK ((time_zone <> ''::text) AND (length(time_zone) <= 64))
  );
END
$$;
