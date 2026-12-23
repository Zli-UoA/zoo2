CREATE OR REPLACE FUNCTION slack_private.attach(text,text,text,text,text,text,text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key,created_at,is_sensitive)
  SELECT $1,m.id,m.user_id,$4,$5,$6::bigint,$7,$8,m.created_at,c.is_nsfw
  FROM messages m JOIN channels c ON c.id=m.channel_id
  JOIN slack_files sf ON sf.team_id=$9 AND sf.slack_file_id=$10 AND sf.message_id=m.id AND sf.channel_id=c.id
  -- 取得中に本人連携が完了しても、古い待機行や呼び出し側の投稿者を使わない。
  WHERE $3::text IS NOT NULL AND m.id=$2 AND m.channel_id=$4 AND NOT c.encrypted AND m.deleted_at IS NULL AND c.deleted_at IS NULL
    AND (m.import_version IS NOT NULL OR false /* embedded */)
    AND m.import_team_id=sf.team_id AND m.import_channel_id=sf.slack_channel_id AND m.channel_id=sf.channel_id
    AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=sf.team_id AND sc.slack_channel_id=sf.slack_channel_id
      AND sc.channel_id=sf.channel_id FOR SHARE)
    AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
    AND NOT sf.cleanup_started AND sf.status='pending' AND sf.upload_key=$8 AND starts_with($11,'file-v1:'||sf.upload_scope||':')
    AND (sf.job_id IS NULL OR EXISTS(SELECT FROM slack_import_jobs j WHERE j.id=sf.job_id AND (j.storage_scope IS NULL OR j.storage_scope=sf.upload_scope)))
    AND sf.lease_token=$11 AND sf.lease_until>clock_timestamp()
    AND sf.job_id IS NOT DISTINCT FROM NULLIF($12,'')
    AND $1=substr(encode(sha256(convert_to('slack-file:'||$9||':'||$10||':'||$2,'UTF8')),'hex'),1,32)::uuid::text
    AND $8='attachments/'||$4||'/'||$1
  FOR UPDATE OF m,sf
  ON CONFLICT (id) DO UPDATE SET uploader_id=EXCLUDED.uploader_id WHERE attachments.message_id=EXCLUDED.message_id AND attachments.storage_key=EXCLUDED.storage_key
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.move_files(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
-- 投稿者の偏りが大きいと汎用計画の等値条件が全件走査になる。上下限を同じ ID にして索引の範囲を固定する。
UPDATE attachments a SET uploader_id=$2
WHERE a.uploader_id BETWEEN $1 AND $1
  AND EXISTS(SELECT 1 FROM users src JOIN slack_user_links l ON l.user_id=$2
    JOIN users dest ON dest.id=l.user_id
    WHERE src.id=$1 AND src.guest_kind='deactivated' AND NOT dest.is_deactivated
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text FOR SHARE OF l)
  AND EXISTS(SELECT FROM messages m WHERE m.id=a.message_id AND m.channel_id=a.channel_id AND m.user_id=$2 FOR UPDATE)
$command$;

-- 取得待ちの行から回収対象を選ぶ。投稿本文や版の値は返さない。
CREATE OR REPLACE FUNCTION slack_private.upload_verified(text,text,text,text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT EXISTS(SELECT FROM messages m WHERE m.id=$1 AND m.import_version IS NOT NULL
  AND m.import_team_id=$2 AND m.import_channel_id=$3 AND m.channel_id=$4
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=$2 AND sc.slack_channel_id=$3 AND sc.channel_id=$4)
  AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo'))
$command$;

-- 暗号化の変更とリースの交代を添付確定まで待たせる。
CREATE OR REPLACE FUNCTION slack_private.pin_upload(text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('encrypted', c.encrypted,
  'deleted', c.deleted_at IS NOT NULL OR NOT EXISTS(
    SELECT FROM messages WHERE id=$3 AND channel_id=$4 AND deleted_at IS NULL),
  'unverified', NOT EXISTS(SELECT FROM messages m WHERE m.id=$3 AND (m.import_version IS NOT NULL OR false /* embedded */)
    AND m.import_team_id=sf.team_id AND m.import_channel_id=sf.slack_channel_id AND m.channel_id=sf.channel_id
    AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=sf.team_id AND sc.slack_channel_id=sf.slack_channel_id
      AND sc.channel_id=sf.channel_id FOR SHARE)
    AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')),
  'registered', EXISTS(SELECT FROM attachments WHERE id=$5 AND message_id=$3),
  'referenced', EXISTS(SELECT FROM attachments WHERE storage_key='attachments/'||c.id||'/'||$5),
  'uploaded', sf.upload_key='attachments/'||c.id||'/'||$5,
  'retired', sf.cleanup_started)::text
FROM slack_files sf JOIN channels c ON c.id=sf.channel_id
WHERE sf.team_id=$1 AND sf.slack_file_id=$2 AND sf.message_id=$3 AND c.id=$4
  AND (starts_with($6,'file-v1:'||sf.upload_scope||':') OR (sf.upload_scope IS NULL AND sf.upload_key IS NULL AND NOT sf.cleanup_started))
  AND (sf.job_id IS NULL OR EXISTS(SELECT FROM slack_import_jobs j WHERE j.id=sf.job_id AND (j.storage_scope IS NULL OR starts_with($6,'file-v1:'||j.storage_scope||':'))))
  AND sf.status='pending' AND sf.lease_token=$6 AND sf.lease_until>clock_timestamp()
  AND $5=substr(encode(sha256(convert_to('slack-file:'||$1||':'||$2||':'||$3,'UTF8')),'hex'),1,32)::uuid::text
FOR SHARE OF c FOR UPDATE OF sf
$command$;

-- 取得状態だけで空本文を許可しない。投稿ロックの後に当該投稿の実添付も照合する。
CREATE OR REPLACE FUNCTION slack_private.queued_files(text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('id',f.slack_file_id,'url_private_download',f.url_private_download,
  'slack_channel_id',f.slack_channel_id,'size',f.size,'mimetype',f.mimetype,'done',f.status='done',
  'attached',f.status='done' AND f.slack_channel_id=$3 AND EXISTS (
    -- 同じ投稿の全添付をファイルごとに再走査せず、主キーで 1 件に絞ってから投稿を照合する。
    SELECT FROM attachments a WHERE a.id=f.attachment_id AND a.message_id IS NOT DISTINCT FROM f.message_id AND a.channel_id=f.channel_id
      AND a.id=substr(encode(sha256(convert_to('slack-file:'||f.team_id||':'||f.slack_file_id||':'||f.message_id,'UTF8')),'hex'),1,32)::uuid::text),
  'retry',f.status IN ('failed','skipped'))::text
FROM slack_files f WHERE f.team_id=$1 AND f.message_id=$2
ORDER BY f.slack_file_id FOR UPDATE OF f
$command$;
