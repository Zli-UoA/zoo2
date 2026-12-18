-- 手動再試行とジョブ再開の前に、当該ジョブの未取得分だけを照合する。
SELECT '{}'::text FROM slack_files WHERE job_id=$1
  AND (status IN ('pending','failed') OR
       (status='skipped' AND (error LIKE 'File exceeds%' OR error='Unsupported file URL')))
  AND (upload_scope<>$2 OR (upload_scope IS NULL AND (upload_key IS NOT NULL OR cleanup_started)))
LIMIT 1
