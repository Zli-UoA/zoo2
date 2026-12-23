UPDATE slack_files SET status='pending',cleanup_counted=false,attempts=0,error=NULL,lease_until=NULL,lease_token=NULL,updated_at=now() WHERE job_id=$1 AND NOT cleanup_started AND (lease_until IS NULL OR lease_until<now()) AND (status='failed'
OR (status='skipped' AND (error LIKE 'File exceeds%' OR error='Unsupported file URL')))
