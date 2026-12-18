-- 行単位の期限切れを最大 32 件ずつ確定する。ジョブを先に ID 順でロックする。
WITH due AS MATERIALIZED (
  SELECT picked.ctid,picked.job_id
  FROM (VALUES ($2),('')) AS scopes(scope)
  CROSS JOIN LATERAL (
    (SELECT ctid,job_id,lease_until FROM slack_files
     WHERE $1='' AND COALESCE(upload_scope,'')=scopes.scope
       AND (upload_scope<>'' OR (upload_scope IS NULL AND upload_key IS NULL))
       AND status='pending' AND lease_token IS NOT NULL AND NOT cleanup_started
       AND attempts>=3 AND lease_until<now()
     ORDER BY lease_until LIMIT 32)
    UNION ALL
    (SELECT ctid,job_id,lease_until FROM slack_files
     WHERE $1<>'' AND team_id=$1 AND COALESCE(upload_scope,'')=scopes.scope
       AND (upload_scope<>'' OR (upload_scope IS NULL AND upload_key IS NULL))
       AND status='pending' AND lease_token IS NOT NULL AND NOT cleanup_started
       AND attempts>=3 AND lease_until<now()
     ORDER BY lease_until LIMIT 32)
  ) picked
  ORDER BY picked.lease_until LIMIT 32
), jobs AS MATERIALIZED (
  SELECT id FROM slack_import_jobs WHERE id IN (SELECT job_id FROM due) AND (storage_scope IS NULL OR storage_scope=$2)
  ORDER BY id FOR UPDATE
), failed AS (
  UPDATE slack_files f SET status='failed',lease_token=NULL,lease_until=NULL,updated_at=now(),
    error='Fetching the file stopped repeatedly and was given up'
  FROM due d WHERE f.ctid=d.ctid AND (d.job_id IS NULL OR d.job_id IN (SELECT id FROM jobs))
  RETURNING f.job_id,f.cleanup_counted
)
UPDATE slack_import_jobs j SET processed_files=processed_files+delta.n
FROM (SELECT job_id,count(*) AS n FROM failed WHERE job_id IS NOT NULL AND NOT cleanup_counted GROUP BY job_id) delta
WHERE j.id=delta.job_id
