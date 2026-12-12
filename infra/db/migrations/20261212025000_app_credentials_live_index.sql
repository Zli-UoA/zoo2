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
-- 途中で失敗して INVALID な索引が残った場合は、DROP INDEX CONCURRENTLY app_credentials_live をしてから再適用する。
CREATE INDEX CONCURRENTLY IF NOT EXISTS app_credentials_live ON app_credentials(installation_id,expires_at) WHERE revoked_at IS NULL;
