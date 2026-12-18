SELECT json_build_object('id',id,'scope',storage_scope,'key',storage_key,'updated_at',updated_at)::text
FROM slack_import_jobs
WHERE source_id IS NULL AND status IN ('cancelled','failed') AND storage_key='slack-imports/'||id||'/export.zip'
  AND storage_scope=$2 AND updated_at<now()-make_interval(secs=>$1::double precision)
  AND (updated_at,id)>($3::text::timestamptz,$4)
ORDER BY updated_at,id LIMIT 100 FOR UPDATE SKIP LOCKED
