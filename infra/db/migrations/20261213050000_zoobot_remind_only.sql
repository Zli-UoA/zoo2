-- zoobot の seed（20261213020000）から、まだ実装していないヘルプのコマンド /zoobot と、その説明を外した（ヘルプは後続の
-- PR で足す。apps/zoobot/README.md）。この PR の途中の版の seed を適用済みの DB（Preview・開発用）にだけ残る
-- 「commands に zoobot がある」状態を、今の seed と同じにそろえる。新しい DB と本番では seed が既に今の内容なので、
-- どの文も 0 行で何も変わらない。
-- 後方互換: 標準 App の行のデータだけを変える（スキーマは変えない）。コマンドを減らすだけで scope は変えないので、承認の
-- 状態（apps.status）と資格情報はそのまま。承認済みのインストールの manifest と、今の版の履歴（app_versions）も同じに直す。
-- 標準 App の設定はマイグレーションでだけ変えられる（トリガー apps_keep_system）。SET LOCAL なのでこのトランザクションで戻る。
SET LOCAL lock_timeout = '10s';
SET LOCAL zoo.system_app_migration = 'on';
UPDATE apps SET
 manifest=jsonb_set(manifest::jsonb,'{commands}',(manifest::jsonb->'commands')-'zoobot')::text,
 description=CASE WHEN description='Zoo の標準 Bot です。リマインダー（/remind）とヘルプ（/zoobot）を提供します。 / The built-in Zoo bot for reminders (/remind) and help (/zoobot).'
  THEN 'Zoo の標準 Bot です。リマインダー（/remind）を提供します。 / The built-in Zoo bot for reminders (/remind).' ELSE description END
 WHERE system_key='zoobot' AND manifest::jsonb->'commands' ? 'zoobot';
UPDATE app_versions v SET manifest=jsonb_set(v.manifest::jsonb,'{commands}',(v.manifest::jsonb->'commands')-'zoobot')::text
 FROM apps a WHERE a.id=v.app_id AND v.revision=a.revision AND a.system_key='zoobot' AND v.manifest::jsonb->'commands' ? 'zoobot';
UPDATE app_installations i SET manifest=jsonb_set(i.manifest::jsonb,'{commands}',(i.manifest::jsonb->'commands')-'zoobot')::text
 FROM apps a WHERE a.id=i.app_id AND a.system_key='zoobot' AND i.manifest::jsonb->'commands' ? 'zoobot';
