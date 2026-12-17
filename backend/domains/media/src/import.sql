CREATE OR REPLACE FUNCTION slack_private.attach(text,text,text,text,text,text,text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO attachments(id,message_id,uploader_id,channel_id,file_name,file_size,content_type,storage_key,created_at,is_sensitive)
  SELECT $1,m.id,COALESCE(sf.uploader_id,$3),$4,$5,$6::bigint,$7,$8,m.created_at,c.is_nsfw
  FROM messages m JOIN channels c ON c.id=m.channel_id
  JOIN slack_files sf ON sf.team_id=$9 AND sf.slack_file_id=$10 AND sf.message_id=m.id AND sf.channel_id=c.id
  WHERE m.id=$2 AND m.channel_id=$4 AND NOT c.encrypted
    AND $8='attachments/'||$4||'/'||$1
  ON CONFLICT (id) DO NOTHING
$command$;

CREATE OR REPLACE FUNCTION slack_private.move_files(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE attachments SET uploader_id=$2 WHERE uploader_id=$1 AND EXISTS(SELECT 1 FROM users src WHERE src.id=$1 AND src.guest_kind='deactivated')
$command$;
