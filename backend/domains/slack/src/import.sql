-- 登録済みの対応先と作成者はワーカーから変更できない。
CREATE OR REPLACE FUNCTION slack_private.register_zip(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,creator_slack_user_id)
  SELECT j.team_id,$2,c.id,NULLIF(a.creator,'')
  FROM slack_import_jobs j
  JOIN channels c ON c.id=$3 AND NOT c.encrypted AND NOT c.is_dm AND c.deleted_at IS NULL
  JOIN slack_import_approvals a ON a.job_id=j.id AND a.slack_channel_id=$2 AND a.is_private=c.is_private
  WHERE j.id=$4 AND j.team_id=$1 AND j.source_id IS NOT NULL AND j.status='importing'
    AND j.lease_token=$5 AND j.lease_until>now()
    AND ((a.action='existing' AND a.channel_id=c.id)
      OR (a.action='create' AND c.slack_import_kind='created'
        AND c.id=substr(encode(sha256(convert_to('slack-channel:'||$1||':'||$2,'UTF8')),'hex'),1,32)::uuid::text))
  ON CONFLICT (team_id,slack_channel_id) DO UPDATE SET updated_at=now()
    WHERE slack_channels.channel_id=EXCLUDED.channel_id
  RETURNING json_build_object('ok',true)::text
$command$;

-- Core が今回作成した行だけに API 取り込みの初期カーソルを登録する。
CREATE OR REPLACE FUNCTION slack_private.create_private(text,text,text,text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,last_ts,creator_slack_user_id)
  SELECT $7,$8,created.result::jsonb->>'id','0',l.slack_user_id
  FROM slack_private.create_channel($1,$2,$3,$4,$5,$6,$7,$8,$9,'') AS created(result)
  JOIN slack_user_links l ON l.user_id=$4 AND l.team_id=$7
  WHERE $9='' AND $5::boolean
  RETURNING json_build_object('id',channel_id)::text
$command$;

-- エクスポートの正規キーを消去するだけで、任意の保存先を指定できない。
CREATE OR REPLACE FUNCTION slack_private.zip_removed(text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_import_jobs SET storage_key='',updated_at=now()
  WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))
    AND id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND source_id IS NULL AND status IN ('cancelled','failed')
    AND storage_key='slack-imports/'||id||'/export.zip'
$command$;

-- 再確認用の対応を作るのは、Core が同じ取り込み元と投稿時刻を確認した場合だけ。
CREATE OR REPLACE FUNCTION slack_private.record_map(text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO slack_message_map(team_id,slack_channel_id,ts,message_id,origin)
  SELECT $1,$2,$3,$4,'slack' FROM messages m
  JOIN slack_channels sc ON sc.team_id=$1 AND sc.slack_channel_id=$2 AND sc.channel_id=m.channel_id
  WHERE m.id=$4 AND m.import_version IS NOT NULL AND m.import_team_id=$1 AND m.import_channel_id=$2
    AND m.id=substr(encode(sha256(convert_to('slack-message:'||$1||':'||$2||':'||$3,'UTF8')),'hex'),1,32)::uuid::text
  ON CONFLICT DO NOTHING
$command$;
