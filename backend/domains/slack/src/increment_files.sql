UPDATE slack_import_jobs SET processed_files=processed_files+1
WHERE id=$1
