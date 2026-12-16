-- zoobot のアイコンを Zoo 本体のアイコン（frontend/public/icons/icon-192.png。PWA・ホーム画面と同じ）に揃える。
-- 同梱アセットの相対パスを使い、外部 URL は使わない。Web は同じオリジンから読み、iOS は共通の解決処理で
-- 接続先のサーバーを補う。PNG にするのは、iOS の画像読み込みが SVG を扱えないため。
-- 後方互換: 標準 App の行のデータだけを変える（スキーマは変えない）。名前・説明・アイコンだけの変更なので、
-- docs/apps.md「標準 App」のとおり revision と status は触らず、再承認は要らない。
-- Bot ユーザーの avatar_url は、apps の更新でトリガー sync_app_profile が icon_url から入れる。
-- 利用者・管理者が設定した値を上書きしない: icon_url が NULL（未設定）の行だけを更新する。
-- 標準 App の設定はマイグレーションでだけ変えられる（トリガー apps_keep_system）。SET LOCAL なのでこのトランザクションで戻る。
SET LOCAL lock_timeout = '10s';
SET LOCAL zoo.system_app_migration = 'on';
UPDATE apps SET icon_url='/icons/icon-192.png' WHERE system_key='zoobot' AND icon_url IS NULL;
