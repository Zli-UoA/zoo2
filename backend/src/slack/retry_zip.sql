WITH due AS MATERIALIZED (
  SELECT id FROM slack_import_jobs
  WHERE source_id IS NULL AND status='cancelled' AND error='ZIP deletion pending'
    AND storage_key='slack-imports/'||id||'/export.zip' AND available_at<=now()
  ORDER BY available_at,id LIMIT 16
)
UPDATE slack_import_jobs j SET available_at=now()+interval '1 minute'
FROM due WHERE j.id=due.id AND j.available_at<=now() AND j.error='ZIP deletion pending'
  AND j.status='cancelled' AND j.source_id IS NULL AND j.storage_key='slack-imports/'||j.id||'/export.zip'
RETURNING json_build_object('id',j.id,'key',j.storage_key)::text
