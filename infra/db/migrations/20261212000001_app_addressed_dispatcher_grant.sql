-- zoo_dispatcher の権限を足す（自分宛てのイベント。20261212000000_app_addressed_events）。
-- 配信の判定（app_addressed_access）が channels の暗号化（encrypted）とアーカイブ（archive_at）を読む。
-- 20261117000000_app_delivery_role_grants と同じく、ロールがあれば権限を付け、無ければ NOTICE を出して
-- 飛ばす（失敗はしない）。関数や列を作るマイグレーションとは分けてあるので、ロールを後から作った環境では、
-- このファイルだけを同じ DB のオーナーで `psql -f` すれば付与できる（何度流しても同じ結果になる）。
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zoo_dispatcher') THEN
  GRANT SELECT (encrypted, archive_at) ON channels TO zoo_dispatcher;
 ELSE
  RAISE NOTICE 'role zoo_dispatcher does not exist yet; create it (CNPG managed role), then run this file again (psql -f) to grant privileges';
 END IF;
END $$;
