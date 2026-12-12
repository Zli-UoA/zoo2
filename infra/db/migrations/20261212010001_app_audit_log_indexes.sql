-- atlas:txmode none

-- AppConsole の監査履歴。管理操作（app_id ごとに新しい順 100 件）と、参加していないチャンネルへの投稿の記録
-- （action が unjoined.。新しい順の keyset）を別の部分索引で読み、投稿の記録の件数が管理操作の履歴の読み取りに
-- 響かないようにする。投稿の記録は 90 日で消す（作成順に 1000 件ずつ）。
-- app_audit_log は既存の表で履歴が多いことがあるので、書き込み（承認・監査）を止めないよう CONCURRENTLY で作り、
-- 前の 20261212010000（app_installations の列追加）とはトランザクションを分ける。索引がまだ無い間は、旧 backend と
-- 同じく監査履歴の読み取りが遅いだけで、結果は変わらない。
-- 索引作成の中断時は infra/README.md の復旧手順と同じく、停止した文のインデックスだけを削除して再実行する。
CREATE INDEX CONCURRENTLY app_audit_log_admin ON app_audit_log(app_id,created_at) WHERE action NOT LIKE 'unjoined.%';
CREATE INDEX CONCURRENTLY app_audit_log_posts ON app_audit_log(app_id,created_at,id) WHERE action LIKE 'unjoined.%';
CREATE INDEX CONCURRENTLY app_audit_log_posts_expiry ON app_audit_log(created_at) WHERE action LIKE 'unjoined.%';
