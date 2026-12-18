WITH due AS MATERIALIZED (
  SELECT team_id,slack_file_id,message_id FROM slack_files
  WHERE cleanup_started AND upload_key IS NOT NULL AND status='skipped' AND lease_token IS NULL
    AND updated_at<now()-interval '1 hour'
  ORDER BY updated_at,team_id,slack_file_id,message_id LIMIT 16
)
UPDATE slack_files f SET updated_at=now()
FROM due WHERE (f.team_id,f.slack_file_id,f.message_id)=(due.team_id,due.slack_file_id,due.message_id)
  AND f.cleanup_started AND f.upload_key IS NOT NULL AND f.status='skipped' AND f.lease_token IS NULL
  AND f.updated_at<now()-interval '1 hour'
RETURNING json_build_object('team',f.team_id,'file',f.slack_file_id,'message',f.message_id,
  'channel',f.channel_id,'key',f.upload_key)::text
