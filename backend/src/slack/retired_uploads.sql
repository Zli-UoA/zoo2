-- 候補を絞ってから同じ文内の行版だけをロックする。競合した行は次回に回す。
WITH due AS MATERIALIZED (
  SELECT ctid FROM slack_files
  WHERE cleanup_started AND upload_key IS NOT NULL AND status='skipped' AND lease_token IS NULL
    AND updated_at<now()-interval '1 hour'
  ORDER BY updated_at,team_id,slack_file_id,message_id LIMIT 16
), pinned AS (
  SELECT t.ctid FROM slack_files t JOIN due ON t.ctid=due.ctid
  FOR UPDATE OF t SKIP LOCKED
)
UPDATE slack_files f SET updated_at=now()
FROM pinned WHERE f.ctid=pinned.ctid
RETURNING json_build_object('team',f.team_id,'file',f.slack_file_id,'message',f.message_id,
  'channel',f.channel_id,'key',f.upload_key)::text
