-- zoobot の scope に channels:read を足す。/remind #チャンネル 本文 日時 で、宛先のチャンネルを名前から探し（channels Shape）、
-- 作成者がそのチャンネルのメンバーか（channel_users Shape）を確かめるため（apps/zoobot/docs/reminders.md）。
-- 新しい DB でも、seed（20261213020000）は channels:read なしなので、このマイグレーションで同じ状態になる。すでに足してあれば 0 行。
-- 後方互換: 標準 App の行のデータだけを変える（スキーマは変えない）。scope を足すので、docs/apps.md「標準 App」のとおり
-- manifest を書き換えて revision を 1 つ上げ、承認済み（installed）だった場合は status を pending にして、管理者の再承認まで止める。
-- scope を狭めない再承認なので、発行済みの資格情報は失効しない（zoobot は承認待ちの間、資格情報を捨てずに待つ）。
-- インストール（app_installations）の manifest は、再承認のときに新しい版へ置き換わる。承認前は古い版のまま動く。
-- 標準 App の設定はマイグレーションでだけ変えられる（トリガー apps_keep_system）。SET LOCAL なのでこのトランザクションで戻る。
SET LOCAL lock_timeout = '10s';
SET LOCAL zoo.system_app_migration = 'on';
UPDATE apps SET
 manifest=jsonb_set(manifest::jsonb,'{scopes}',(manifest::jsonb->'scopes')||'["channels:read"]'::jsonb)::text,
 revision=revision+1,
 status=CASE WHEN status='installed' THEN 'pending' ELSE status END
 WHERE system_key='zoobot' AND NOT (manifest::jsonb->'scopes' ? 'channels:read');
