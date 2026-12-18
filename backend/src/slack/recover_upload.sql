UPDATE slack_files SET status='pending',updated_at=now()
WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND upload_key=$4
  AND cleanup_started AND status='skipped' AND lease_token IS NULL
