SELECT json_build_object('id',id,'scope',storage_scope,'key',storage_key)::text FROM slack_import_jobs
WHERE source_id IS NULL AND status IN ('cancelled','failed') AND storage_key='slack-imports/'||id||'/export.zip'
AND storage_scope=$2 AND updated_at<now()-make_interval(secs=>$1::double precision) FOR UPDATE SKIP LOCKED
