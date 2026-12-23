-- 期限順に先頭だけを調べる。ロック中なら次回に回し、後続の全件探索を避ける。
WITH first AS MATERIALIZED (
  SELECT team_id,slack_file_id,message_id FROM slack_files
  WHERE upload_scope BETWEEN $3 AND $3 AND /*team*/ status='pending' AND cleanup_started AND upload_key IS NOT NULL
  ORDER BY upload_scope,lease_until NULLS FIRST,team_id,slack_file_id,message_id LIMIT 1
), claimed AS (
  SELECT f.team_id,f.slack_file_id,f.message_id FROM slack_files f
  JOIN first USING (team_id,slack_file_id,message_id)
  WHERE ($1='' OR f.team_id=$1) AND f.upload_scope=$3 AND f.status='pending' AND f.cleanup_started AND f.upload_key IS NOT NULL
    AND (f.job_id IS NULL OR EXISTS(SELECT FROM slack_import_jobs j WHERE j.id=f.job_id AND (j.storage_scope IS NULL OR j.storage_scope=$3)))
    AND (f.lease_until IS NULL OR f.lease_until<now())
  FOR UPDATE OF f SKIP LOCKED
)
UPDATE slack_files f SET lease_token=$2,lease_until=now()+interval '10 minutes',updated_at=now()
FROM claimed c WHERE (f.team_id,f.slack_file_id,f.message_id)=(c.team_id,c.slack_file_id,c.message_id)
RETURNING json_build_object('team_id',f.team_id,'slack_file_id',f.slack_file_id,
  'counted',f.cleanup_counted,'message_id',f.message_id,'channel_id',f.channel_id,'uploader_id',f.uploader_id,'name',f.name,
  'mimetype',f.mimetype,'size',f.size,'attempts',f.attempts,'job_id',f.job_id,'lease_token',f.lease_token)::text
