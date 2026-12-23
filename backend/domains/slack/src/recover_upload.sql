UPDATE slack_files SET cleanup_counted=cleanup_counted OR $6::boolean,
  status=CASE WHEN $6::boolean THEN 'pending' ELSE status END,updated_at=now()
WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND upload_key=$4 AND upload_scope=$7 AND xmin::text=$5
  AND cleanup_started AND status='skipped' AND lease_token IS NULL
