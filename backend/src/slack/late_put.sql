UPDATE slack_files SET cleanup_counted=cleanup_counted OR status<>'pending',status='pending',lease_token=NULL,lease_until=NULL,updated_at=now()
WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND upload_key=$4 AND upload_scope=$6
  AND cleanup_started AND lease_token IS DISTINCT FROM $5 AND status IN ('pending','skipped','failed')
