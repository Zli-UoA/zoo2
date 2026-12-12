-- atlas:txmode none

-- 有効な資格情報をインストールごとに引く索引。app_emit は、イベントごとに全インストールについて app_event_access を
-- 呼び、その中でインストールの有効な委任資格情報（revoked_at IS NULL AND expires_at>now()）を探す。索引が無いと、
-- 失効済みを含む全資格情報を毎回走査する（標準 App の Bot は 1 時間ごとの更新で失効済みの行が増え続ける）。
-- 未失効の行だけを持つ部分索引にし、expires_at を範囲条件で引けるよう 2 列目に置く。
-- 標準 App のマイグレーション（20261212020000。apps・app_installations の ACCESS EXCLUSIVE ロックを取る）とは分ける。
-- 同じトランザクションで作ると、app_credentials への書き込みを止めるロックをトランザクションの終わりまで持ったまま apps の
-- ロックを待ち、apps をロックしてから app_credentials に書くトークン発行（can_manage）と相互に待つ。
-- 書き込みを止めないよう CONCURRENTLY で作る（トランザクションの外で実行するため txmode none）。
-- 標準 App のマイグレーションより後の版にする。前の版の 20261212020000（この索引を中で作っていた）を適用済みの DB
-- （Preview など）でも、適用済みより古い版を足さず（Atlas が拒否する）、既にある索引で止まらないよう IF NOT EXISTS にする。
-- 中断と再実行: txmode none のファイルは文ごとにコミットされ、Atlas の再実行は失敗した文から始まる（infra/README.md）。
-- CREATE INDEX CONCURRENTLY が中断すると、同名の INVALID な索引が残ることがあり、IF NOT EXISTS は名前だけで作成を飛ばす。
-- そのため、最後の文で索引を確かめ、有効でなければ（INVALID・無い）その文の中で作り直す。どこで止まっても、再実行だけで
-- 有効な索引ができてから次のマイグレーションへ進む（手での DROP INDEX は要らない）。
--  - 最初の文: ファイルを頭から実行するとき（手での実行など）に、前から残っている INVALID な索引を消す。
--  - CREATE INDEX CONCURRENTLY で止まった: 再実行はこの文から。INVALID が残っていれば作成を飛ばし、最後の文が作り直す。
--  - 最後の文で止まった（ロック待ちの時間切れなど）: 再実行はその文から。もう一度確かめて作り直す。
-- 最後の文の作り直しは、DO の中で CONCURRENTLY を使えないので通常の CREATE INDEX で行い、作る間（100 万件で約 0.1 秒）
-- app_credentials への書き込みを止める。中断したときの復旧の経路だけで、apps などほかの表のロックは取らない。
-- 消す・作るときのロック待ちが長引かないよう、lock_timeout をそのトランザクションだけに付ける。
-- 有効な索引（前の版を適用した Preview など）は、どの文もそのまま使う。
DO $$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('app_credentials_live') AND NOT (indisvalid AND indisready)) THEN
  PERFORM set_config('lock_timeout','10s',true);
  DROP INDEX app_credentials_live;
 END IF;
END $$;
CREATE INDEX CONCURRENTLY IF NOT EXISTS app_credentials_live ON app_credentials(installation_id,expires_at) WHERE revoked_at IS NULL;
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('app_credentials_live') AND indisvalid AND indisready) THEN
  PERFORM set_config('lock_timeout','10s',true);
  DROP INDEX IF EXISTS app_credentials_live;
  CREATE INDEX app_credentials_live ON app_credentials(installation_id,expires_at) WHERE revoked_at IS NULL;
  IF NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('app_credentials_live') AND indisvalid AND indisready) THEN
   RAISE EXCEPTION 'index app_credentials_live is still missing or invalid after rebuilding it';
  END IF;
 END IF;
END $$;
