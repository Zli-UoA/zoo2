-- atlas:txmode none

-- 標準 App（20261212020000）と有効な資格情報の索引（20261212025000）を、この PR の途中の版を適用済みの DB でも今の定義に
-- そろえる。Atlas は適用済みの版を再実行しないので、途中の版（Preview・開発用の DB）には次が欠けている・古いことがある:
-- レート上限の関数とトリガー（app_system_rate_limit・app_installations_rate_limit）、Bot のユーザー名を守るトリガー
-- （users_keep_system_bot）、設定を守るトリガー（apps_keep_system。初めの版は削除だけを見ていた）、既存のインストールの
-- 上限（初めの版で承認すると既定の 120 のまま）、索引の列（初めの版は installation_id だけ）。
-- 新しい DB と本番では、どれも 20261212020000・20261212025000 と同じ定義なので何も変わらない（関数とトリガーは同じ定義で
-- 置き換え、上限と索引は違うときだけ直す）。
-- 文ごとにコミットする（txmode none）。どこで止まっても、再実行は止まった文から同じ結果になる（どの文も何度実行しても同じ）。
-- トリガーは CREATE OR REPLACE TRIGGER で、消してから作る間にトリガーの無い時間を作らない。表のロックを取る文には、
-- そのトランザクションだけ lock_timeout を付ける（セッションに残すと後のマイグレーションにも効くので SET は使わない）。
-- 索引を作り直すときは、この文のトランザクションで app_credentials だけをロックする（apps のロックと同時に持たない）。
CREATE OR REPLACE FUNCTION app_system_rate_limit(key text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE key WHEN 'zoobot' THEN 600 END
$$;
CREATE OR REPLACE FUNCTION app_installations_rate_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 key text;
BEGIN
 SELECT system_key INTO key FROM apps WHERE id=NEW.app_id;
 IF key IS NOT NULL THEN
  NEW.rate_limit_per_minute := COALESCE(app_system_rate_limit(key),NEW.rate_limit_per_minute);
 END IF;
 RETURN NEW;
END $$;
DO $$
BEGIN
 PERFORM set_config('lock_timeout','10s',true);
 CREATE OR REPLACE TRIGGER app_installations_rate_limit BEFORE INSERT OR UPDATE OF active,approved_by,scopes,manifest,revision,rate_limit_per_minute ON app_installations FOR EACH ROW EXECUTE FUNCTION app_installations_rate_limit();
END $$;
CREATE OR REPLACE FUNCTION apps_keep_system() RETURNS trigger LANGUAGE plpgsql AS $$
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
DO $$
BEGIN
 PERFORM set_config('lock_timeout','10s',true);
 CREATE OR REPLACE TRIGGER apps_keep_system BEFORE UPDATE ON apps FOR EACH ROW EXECUTE FUNCTION apps_keep_system();
END $$;
CREATE OR REPLACE FUNCTION users_keep_system_bot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.app_id IS NOT NULL AND NEW.user_name IS DISTINCT FROM OLD.user_name
  AND current_setting('zoo.system_app_migration',true) IS DISTINCT FROM 'on'
  AND EXISTS(SELECT 1 FROM apps WHERE id=OLD.app_id AND system_key IS NOT NULL) THEN
  RAISE EXCEPTION 'the bot of a standard app cannot be renamed (SET LOCAL zoo.system_app_migration=''on'')' USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END $$;
DO $$
BEGIN
 PERFORM set_config('lock_timeout','10s',true);
 CREATE OR REPLACE TRIGGER users_keep_system_bot BEFORE UPDATE OF user_name ON users FOR EACH ROW EXECUTE FUNCTION users_keep_system_bot();
END $$;
DO $$
BEGIN
 PERFORM set_config('lock_timeout','10s',true);
 UPDATE app_installations i SET rate_limit_per_minute=app_system_rate_limit(a.system_key) FROM apps a
  WHERE a.id=i.app_id AND a.system_key IS NOT NULL AND app_system_rate_limit(a.system_key) IS NOT NULL
   AND i.rate_limit_per_minute<>app_system_rate_limit(a.system_key);
END $$;
-- 索引が今の定義（20261212025000）と違えば作り直す。有効で同じ定義ならそのまま。
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('app_credentials_live') AND indisvalid AND indisready
   AND pg_get_indexdef(indexrelid)='CREATE INDEX app_credentials_live ON public.app_credentials USING btree (installation_id, expires_at) WHERE (revoked_at IS NULL)') THEN
  PERFORM set_config('lock_timeout','10s',true);
  DROP INDEX IF EXISTS app_credentials_live;
  CREATE INDEX app_credentials_live ON app_credentials(installation_id,expires_at) WHERE revoked_at IS NULL;
 END IF;
END $$;
