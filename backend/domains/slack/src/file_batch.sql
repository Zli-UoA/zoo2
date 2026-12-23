SELECT json_build_object('team_id',team_id,'slack_file_id',slack_file_id,
'message_id',message_id,'channel_id',channel_id,'uploader_id',uploader_id,'name',name,
'mimetype',mimetype,'size',size,'url',url_private_download,'attempts',attempts)::text
FROM slack_files WHERE job_id=$1 AND status='pending' AND (upload_scope=$2 OR (upload_scope IS NULL AND upload_key IS NULL AND NOT cleanup_started))
AND (lease_until IS NULL OR lease_until<now()) ORDER BY created_at,slack_file_id,message_id LIMIT 20
