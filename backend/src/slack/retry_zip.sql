-- 候補を絞ってから同じ文内の行版だけをロックする。競合した行は次回に回す。
WITH due AS MATERIALIZED (
  SELECT ctid FROM slack_import_jobs
  WHERE storage_scope=$1 AND source_id IS NULL AND status='cancelled' AND error='ZIP deletion pending'
    AND storage_key='slack-imports/'||id||'/export.zip' AND available_at<=now()
  ORDER BY available_at,id LIMIT 16
), pinned AS (
  SELECT t.ctid FROM slack_import_jobs t JOIN due ON t.ctid=due.ctid
  FOR UPDATE OF t SKIP LOCKED
)
UPDATE slack_import_jobs j SET available_at=now()+interval '1 minute'
FROM pinned WHERE j.ctid=pinned.ctid
RETURNING json_build_object('id',j.id,'scope',j.storage_scope,'key',j.storage_key)::text
