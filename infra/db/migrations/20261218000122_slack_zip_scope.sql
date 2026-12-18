ALTER TABLE slack_import_jobs ADD COLUMN storage_scope text;

-- 旧ワーカーの UUID だけのリースでは、新しい集計条件のジョブを取得できない。
CREATE FUNCTION check_slack_zip_lease() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT starts_with(NEW.lease_token, 'zip-v2:' || OLD.storage_scope || ':') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER check_slack_zip_lease BEFORE UPDATE OF lease_token ON slack_import_jobs
  FOR EACH ROW WHEN (OLD.storage_scope IS NOT NULL AND NEW.lease_token IS NOT NULL
    AND OLD.lease_token IS DISTINCT FROM NEW.lease_token)
  EXECUTE FUNCTION check_slack_zip_lease();
