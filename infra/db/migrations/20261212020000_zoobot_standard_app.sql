-- 標準 App（Zoo が同梱する App。docs/apps.md の「標準 App」）と、その最初の 1 つ zoobot の seed。
-- 旧 backend が動いたままでも壊れないよう、追加だけにする（列は NULL 許容か既定値付き、関数・トリガーは新規）。
-- 旧 backend は新しい列を読まない。標準 App の編集・削除はトリガーが拒否し、承認時のレート上限もトリガーが入れる。
-- apps・app_installations は承認・監査で書かれるので、ロック待ちが長引かないよう lock_timeout を付ける。
SET lock_timeout = '10s';
-- 有効な資格情報をインストールごとに引く索引。app_emit は、イベントごとに全インストールについて app_event_access を
-- 呼び、その中でインストールの有効な委任資格情報（revoked_at IS NULL AND expires_at>now()）を探す。索引が無いと、
-- 失効済みを含む全資格情報を毎回走査する（標準 App の Bot は 1 時間ごとの更新で失効済みの行が増え続ける）。
-- 未失効の行だけを持つ部分索引にし、expires_at を範囲条件で引けるよう 2 列目に置く。
-- ALTER TABLE（apps・app_installations の ACCESS EXCLUSIVE ロック）より前に作り、それらのロックを短く保つ。
CREATE INDEX app_credentials_live ON app_credentials(installation_id,expires_at) WHERE revoked_at IS NULL;
-- system_key: 標準 App の識別子（コードが参照する固定の名前）。一般の App は NULL。
ALTER TABLE apps ADD COLUMN system_key text UNIQUE CHECK (system_key ~ '^[a-z][a-z0-9_]{0,31}$');
-- インストールごとの App API のレート上限（1 分あたりの要求数）。一般の App は既定の 120。標準 App は
-- app_system_rate_limit の値を、承認・無効化・上限の変更のたびにトリガー（app_installations_rate_limit）が入れる
-- （旧 backend が承認しても標準 App の上限になる）。配信の列（last_http_dispatch_at など）だけの更新では動かず、
-- zoo_dispatcher ロールに apps の権限を求めない。
ALTER TABLE app_installations ADD COLUMN rate_limit_per_minute integer NOT NULL DEFAULT 120 CHECK (rate_limit_per_minute BETWEEN 1 AND 6000);
-- 標準 App ごとのレート上限。標準 App を足すときは、ここをマイグレーションで置き換える。NULL なら列の値のまま。
CREATE FUNCTION app_system_rate_limit(key text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE key WHEN 'zoobot' THEN 600 END
$$;
CREATE FUNCTION app_installations_rate_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 key text;
BEGIN
 SELECT system_key INTO key FROM apps WHERE id=NEW.app_id;
 IF key IS NOT NULL THEN
  NEW.rate_limit_per_minute := COALESCE(app_system_rate_limit(key),NEW.rate_limit_per_minute);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER app_installations_rate_limit BEFORE INSERT OR UPDATE OF active,approved_by,scopes,manifest,revision,rate_limit_per_minute ON app_installations FOR EACH ROW EXECUTE FUNCTION app_installations_rate_limit();
-- 標準 App は削除できず（無効化はできる）、設定（名前・説明・アイコン・manifest・リビジョン・system_key・所有者・Bot）も
-- 変えられない。API でも 403 にするが、旧 backend の削除・PATCH もここで止める。承認・無効化（status）は変えられる。
-- 設定はマイグレーションで変える。そのときは同じトランザクションで SET LOCAL zoo.system_app_migration='on' とする
-- （docs/apps.md の「標準 App」）。削除はこの指定があっても拒否する。
CREATE FUNCTION apps_keep_system() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.system_key IS NULL AND NEW.system_key IS NULL THEN
  RETURN NEW;
 END IF;
 IF NEW.deleted_at IS NOT NULL THEN
  RAISE EXCEPTION 'standard app % cannot be deleted; disable it instead',COALESCE(OLD.system_key,NEW.system_key) USING ERRCODE='check_violation';
 END IF;
 IF current_setting('zoo.system_app_migration',true) IS DISTINCT FROM 'on'
  AND (NEW.name,NEW.description,NEW.icon_url,NEW.manifest,NEW.revision,NEW.system_key,NEW.owner_id,NEW.bot_user_id)
   IS DISTINCT FROM (OLD.name,OLD.description,OLD.icon_url,OLD.manifest,OLD.revision,OLD.system_key,OLD.owner_id,OLD.bot_user_id) THEN
  RAISE EXCEPTION 'standard app % is configured by migrations only (SET LOCAL zoo.system_app_migration=''on'')',COALESCE(OLD.system_key,NEW.system_key) USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER apps_keep_system BEFORE UPDATE ON apps FOR EACH ROW EXECUTE FUNCTION apps_keep_system();
-- 標準 App の Bot のユーザー名も、コードが参照する固定の名前なので同じく変えられない（表示名は apps の名前と一緒に
-- マイグレーションで変える）。app_id を持つ Bot のときだけ apps を主キーで 1 行引く。
CREATE FUNCTION users_keep_system_bot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.app_id IS NOT NULL AND NEW.user_name IS DISTINCT FROM OLD.user_name
  AND current_setting('zoo.system_app_migration',true) IS DISTINCT FROM 'on'
  AND EXISTS(SELECT 1 FROM apps WHERE id=OLD.app_id AND system_key IS NOT NULL) THEN
  RAISE EXCEPTION 'the bot of a standard app cannot be renamed (SET LOCAL zoo.system_app_migration=''on'')' USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER users_keep_system_bot BEFORE UPDATE OF user_name ON users FOR EACH ROW EXECUTE FUNCTION users_keep_system_bot();
-- zoobot の seed。ユーザー名 zoobot が既に使われていたら、黙って奪わずに止める（名前を変えてから適用し直す）。
DO $$
BEGIN
 IF EXISTS(SELECT 1 FROM users WHERE user_name='zoobot') THEN
  RAISE EXCEPTION 'username "zoobot" is already taken; rename that user before applying this migration (docs/apps.md: standard apps)';
 END IF;
END $$;
-- Bot のユーザー。bot_mentionable は、承認で apps.status が installed になったときにトリガー（sync_app_profile）が立てる。
INSERT INTO users(id,user_name,display_name,is_bot) VALUES('7a6f6f62-6f74-4a00-8000-000000000002','zoobot','Zoo Bot',true);
-- 承認待ち（pending）で置く。強い scope を、マイグレーションが勝手に承認済みにしない。owner_id は Bot 自身
-- （システムの利用者はいない。管理は管理者が can_manage で行う）。manifest は docs/apps.md の「標準 App」。
INSERT INTO apps(id,owner_id,bot_user_id,name,description,status,manifest,system_key) VALUES(
 '7a6f6f62-6f74-4a00-8000-000000000001',
 '7a6f6f62-6f74-4a00-8000-000000000002',
 '7a6f6f62-6f74-4a00-8000-000000000002',
 'Zoo Bot',
 'Zoo の標準 Bot です。リマインダー（/remind）とヘルプ（/zoobot）を提供します。 / The built-in Zoo bot for reminders (/remind) and help (/zoobot).',
 'pending',
 '{"scopes":["messages:read","messages:write","messages:read.addressed","messages:write.unjoined","dm:write","commands:read","ui:write","users:read"],"events":["message.created","app.mentioned","command.invoked","shortcut.invoked","action.invoked","view.submitted","home.opened","user.changed"],"dm_enabled":true,"transport":"websocket","commands":["remind","zoobot"],"message_shortcuts":["remind_me"],"command_availability":"workspace"}',
 'zoobot'
);
UPDATE users SET app_id='7a6f6f62-6f74-4a00-8000-000000000001' WHERE id='7a6f6f62-6f74-4a00-8000-000000000002';
