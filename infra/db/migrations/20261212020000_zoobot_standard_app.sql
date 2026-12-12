-- 標準 App（Zoo が同梱する App。docs/apps.md の「標準 App」）と、その最初の 1 つ zoobot の seed。
-- 旧 backend が動いたままでも壊れないよう、追加だけにする（列は NULL 許容か既定値付き、関数・トリガーは新規）。
-- 旧 backend は新しい列を読まず、レート制限は 120/分のまま、標準 App の削除はトリガーが拒否する。
-- apps・app_installations は承認・監査で書かれるので、ロック待ちが長引かないよう lock_timeout を付ける。
SET lock_timeout = '10s';
-- system_key: 標準 App の識別子（コードが参照する固定の名前）。一般の App は NULL。
ALTER TABLE apps ADD COLUMN system_key text UNIQUE CHECK (system_key ~ '^[a-z][a-z0-9_]{0,31}$');
-- インストールごとの App API のレート上限（1 分あたりの要求数）。承認（install）のときに backend が決める
-- （一般の App は 120、標準 App は system_key ごとの固定値）。
ALTER TABLE app_installations ADD COLUMN rate_limit_per_minute integer NOT NULL DEFAULT 120 CHECK (rate_limit_per_minute BETWEEN 1 AND 6000);
-- 有効な資格情報をインストールごとに引く索引。app_emit は、イベントごとに全インストールについて app_event_access を
-- 呼び、その中でインストールの有効な委任資格情報を探す。索引が無いと、失効済みを含む全資格情報を毎回走査する
-- （標準 App の Bot は 1 時間ごとの更新で失効済みの行が増え続ける）。有効な行だけを持つ部分索引にする。
CREATE INDEX app_credentials_live ON app_credentials(installation_id) WHERE revoked_at IS NULL;
-- 標準 App は削除できない（無効化はできる）。API でも 403 にするが、旧 backend の削除もここで止める。
CREATE FUNCTION apps_keep_system() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.system_key IS NOT NULL AND NEW.deleted_at IS NOT NULL THEN
  RAISE EXCEPTION 'standard app % cannot be deleted; disable it instead',OLD.system_key USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER apps_keep_system BEFORE UPDATE OF deleted_at ON apps FOR EACH ROW EXECUTE FUNCTION apps_keep_system();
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
