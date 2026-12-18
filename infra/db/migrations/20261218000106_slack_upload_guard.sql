-- 予約と競合した INSERT は予約側のコミットを待ち、削除中のキーを参照しない。
CREATE FUNCTION guard_slack_upload_key() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE reserved boolean;
BEGIN
  FOR reserved IN SELECT cleanup_started FROM public.slack_files
    WHERE upload_key=NEW.storage_key
      AND upload_key='attachments/'||channel_id||'/'||substr(encode(sha256(convert_to(
        'slack-file:'||team_id||':'||slack_file_id||':'||message_id,'UTF8')),'hex'),1,32)::uuid::text
    FOR UPDATE
  LOOP
    IF reserved THEN
      RAISE EXCEPTION 'Slack upload key retired' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER attachments_guard_slack_upload BEFORE INSERT OR UPDATE OF storage_key ON attachments
  FOR EACH ROW EXECUTE FUNCTION guard_slack_upload_key();
