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
-- 前回の適用が CREATE INDEX CONCURRENTLY の途中で止まると、同名の INVALID な索引が残る。IF NOT EXISTS は名前だけで
-- 作成を飛ばすので、作る前に INVALID な索引を消し（INVALID な索引は読み取りに使われないので、消しても計画は変わらない）、
-- 作った後に有効かを確かめて、有効でなければこのマイグレーションを失敗させる（成功扱いにしない）。消すときは
-- app_credentials の ACCESS EXCLUSIVE ロックを短く取るので、待ちが長引かないよう lock_timeout をそのトランザクションだけに付ける。
-- 有効な索引（前の版を適用した Preview など）はそのまま使う。
DO $$
BEGIN
 IF EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('app_credentials_live') AND NOT indisvalid) THEN
  PERFORM set_config('lock_timeout','10s',true);
  DROP INDEX app_credentials_live;
 END IF;
END $$;
CREATE INDEX CONCURRENTLY IF NOT EXISTS app_credentials_live ON app_credentials(installation_id,expires_at) WHERE revoked_at IS NULL;
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('app_credentials_live') AND indisvalid AND indisready) THEN
  RAISE EXCEPTION 'index app_credentials_live is missing or invalid; rerun this migration (an invalid index is dropped first)';
 END IF;
END $$;
