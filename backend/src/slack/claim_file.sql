WITH c AS (SELECT candidate.* FROM (VALUES ($5::text),('')) AS stores(scope)
  CROSS JOIN LATERAL (SELECT f.team_id,f.slack_file_id,f.message_id,f.created_at FROM slack_files f
  JOIN channels ch ON ch.id=f.channel_id
  CROSS JOIN LATERAL (SELECT ch.encrypted OR ch.deleted_at IS NOT NULL OR (f.upload_key IS NOT NULL AND (f.cleanup_started OR NOT EXISTS(
      SELECT FROM messages m WHERE m.id=f.message_id AND m.channel_id=f.channel_id AND m.deleted_at IS NULL AND {verified} OFFSET 0))) AS blocked OFFSET 0) guard
  WHERE ($1='' OR f.team_id=$1)
  AND COALESCE(f.upload_scope,'')=stores.scope AND (f.upload_scope=$5 OR (f.upload_scope IS NULL AND f.upload_key IS NULL AND NOT f.cleanup_started))
  AND (f.status='pending' OR (f.upload_key IS NOT NULL AND NOT f.cleanup_started AND f.status IN ('failed','skipped')))
  AND ((f.status='pending' AND f.attempts<$3::integer AND NOT ch.encrypted)
  OR (guard.blocked AND f.upload_key IS NOT NULL))
  AND (f.lease_until IS NULL OR f.lease_until<now())
  AND (ch.deleted_at IS NULL OR f.upload_key IS NOT NULL)
  AND ($4::boolean OR f.job_id IS NULL OR guard.blocked)
  AND (f.job_id IS NULL OR EXISTS(SELECT 1 FROM slack_import_jobs j WHERE j.id=f.job_id
  AND (j.storage_scope IS NULL OR j.storage_scope=$5) AND j.status IN ('completed','failed','cancelled')))
  ORDER BY f.created_at,f.slack_file_id,f.message_id LIMIT 1 FOR UPDATE OF f SKIP LOCKED) candidate
ORDER BY candidate.created_at,candidate.slack_file_id,candidate.message_id LIMIT 1)
UPDATE slack_files f SET cleanup_counted=f.cleanup_counted OR f.status<>'pending',status='pending',lease_token=$2,lease_until=now()+{FILE_LEASE_SQL},attempts=f.attempts+1,updated_at=now()
FROM c WHERE f.team_id=c.team_id AND f.slack_file_id=c.slack_file_id AND f.message_id=c.message_id
RETURNING json_build_object('team_id',f.team_id,'slack_file_id',f.slack_file_id,
'message_id',f.message_id,'channel_id',f.channel_id,'uploader_id',f.uploader_id,'name',f.name,
'mimetype',f.mimetype,'size',f.size,'url',f.url_private_download,'attempts',f.attempts,
'job_id',f.job_id,'counted',f.cleanup_counted,'lease_token',f.lease_token)::text
