WITH locked AS MATERIALIZED (
  SELECT lease_until FROM slack_import_jobs
  WHERE id=$1 AND lease_token=$2 AND status='importing' AND source_id IS NOT NULL
  FOR UPDATE
)
SELECT '{}'::text FROM locked WHERE lease_until>clock_timestamp()
