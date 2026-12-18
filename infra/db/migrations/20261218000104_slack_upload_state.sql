-- Modify "slack_files" table
ALTER TABLE "slack_files" ADD COLUMN "upload_key" text NULL, ADD COLUMN "cleanup_started" boolean NOT NULL DEFAULT false;
-- 旧ワーカーの PUT が未確定なら、エラー欄から引き継ぐ。
UPDATE slack_files SET upload_key='attachments/'||channel_id||'/'||substr(encode(sha256(convert_to(
  'slack-file:'||team_id||':'||slack_file_id||':'||message_id,'UTF8')),'hex'),1,32)::uuid::text
WHERE status='pending' AND error='Slack upload awaiting confirmation';
