-- #1289 の 20261229010000_user_time_zones.sql と同じ表。このスタック（#1150・#1295）は 20261229120000 までを
-- 先に持つため、それより後の版で作る（古い版を後から足すと、Atlas が順序違反として適用を拒む）。#1289 が先に
-- main に入って表がすでにあれば、IF NOT EXISTS で何もしない。どちらの順で main に入っても同じ表になる。
-- users への外部キーの作成には users の SHARE ROW EXCLUSIVE ロックが要る。users を更新中の長いトランザクションが
-- あると、その終了を待つ間、後続の users の更新（旧版のプロフィール更新など）もこの待ちの後ろで止まる。
-- 待ちを 2 秒で打ち切る。このファイルは Atlas の既定の file モードで 1 つのトランザクションとして適用されるので、
-- 打ち切るとファイル全体が戻り、履歴も残らない。migrate Job の再試行ではファイルの先頭から適用し直すため、
-- この設定も毎回効く。SET LOCAL なので、成功・失敗のどちらでも接続に設定を残さない。
SET LOCAL lock_timeout = '2s';
-- Create "user_time_zones" table
CREATE TABLE IF NOT EXISTS "user_time_zones" (
  "user_id" text NOT NULL,
  "time_zone" text NOT NULL,
  "automatic" boolean NOT NULL DEFAULT true,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id"),
  CONSTRAINT "user_time_zones_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "user_time_zones_time_zone_check" CHECK ((time_zone <> ''::text) AND (length(time_zone) <= 64))
);
