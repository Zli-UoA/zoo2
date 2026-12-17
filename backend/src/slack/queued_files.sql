SELECT json_build_object('id',slack_file_id,'url_private_download',url_private_download,
  'slack_channel_id',slack_channel_id,'size',size,'mimetype',mimetype,'done',status='done','retry',status IN ('failed','skipped'))::text
FROM slack_files WHERE team_id=$1 AND message_id=$2
ORDER BY slack_file_id FOR UPDATE
