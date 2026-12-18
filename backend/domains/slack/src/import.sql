-- 登録済みの対応先と作成者はワーカーから変更できない。
CREATE OR REPLACE FUNCTION slack_private.register_zip(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO slack_channels(team_id,slack_channel_id,channel_id,creator_slack_user_id)
  SELECT j.team_id,$2,c.id,NULLIF(a.creator,'')
  FROM slack_import_jobs j
  JOIN channels c ON c.id=$3 AND NOT c.encrypted AND NOT c.is_dm AND c.deleted_at IS NULL
  JOIN slack_import_approvals a ON a.job_id=j.id AND a.slack_channel_id=$2 AND a.is_private=c.is_private
  WHERE j.id=$4 AND j.team_id=$1 AND j.source_id IS NOT NULL AND j.status='importing'
    AND j.lease_token=$5 AND j.lease_until>clock_timestamp()
    AND ((a.action='existing' AND a.channel_id=c.id)
      OR (a.action='create' AND c.slack_import_kind='created'
        AND c.id=substr(encode(sha256(convert_to('slack-channel:'||$1||':'||$2,'UTF8')),'hex'),1,32)::uuid::text))
  ON CONFLICT (team_id,slack_channel_id) DO UPDATE SET updated_at=now(),
    -- API の承認に記録された作成者だけを補う。既存の作成者は変更しない。
    creator_slack_user_id=COALESCE(slack_channels.creator_slack_user_id,EXCLUDED.creator_slack_user_id)
    WHERE slack_channels.channel_id=EXCLUDED.channel_id
      AND EXISTS(SELECT FROM slack_import_jobs j WHERE j.id=$4 AND j.team_id=$1 AND j.status='importing'
        AND j.lease_token=$5 AND j.lease_until>clock_timestamp())
  RETURNING json_build_object('ok',true)::text
$command$;

-- エクスポートの正規キーを消去するだけで、任意の保存先を指定できない。
CREATE OR REPLACE FUNCTION slack_private.zip_removed(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_import_jobs SET storage_key='',error=NULLIF(error,'ZIP deletion pending'),updated_at=now()
  WHERE storage_scope=$2 AND id IN (SELECT jsonb_array_elements_text($1::jsonb))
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

CREATE OR REPLACE FUNCTION slack_private.exhaust_jobs(text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_import_jobs SET status='failed',finished_at=now(),lease_until=NULL,lease_token=NULL,
  updated_at=now(),error=COALESCE(error,'The import stopped repeatedly and was given up')
WHERE status IN ('analyzing','importing','fetching_files') AND attempts>=$1::integer
  AND (lease_until IS NULL OR lease_until<now())
RETURNING json_build_object('id',id,'scope',storage_scope,'key',CASE WHEN source_id IS NULL THEN storage_key END)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.fail_job(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_import_jobs SET error=$3,lease_until=NULL,lease_token=NULL,updated_at=now(),
  status=CASE WHEN $4::boolean OR attempts>=$5::integer THEN 'failed' ELSE status END,
  finished_at=CASE WHEN $4::boolean OR attempts>=$5::integer THEN now() END,
  available_at=now()+make_interval(secs=>LEAST(600,10*power(2,attempts))::integer)
WHERE id=$1 AND lease_token=$2 AND status IN ('analyzing','importing','fetching_files')
RETURNING json_build_object('failed',status='failed',
  'id',id,'scope',storage_scope,'key',CASE WHEN source_id IS NULL THEN storage_key END)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.retire_export(text) RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $retire$
BEGIN
  -- API の取り込み開始と同じ行を先に確保し、次の文で開始済みのジョブを読む。
  -- embedded は呼び出し側の候補取得時に同じロックを取る。
  PERFORM FROM slack_import_jobs WHERE id=$1 AND status='ready' AND source_id IS NULL FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY EXECUTE $command$
UPDATE slack_import_jobs o SET status='cancelled',finished_at=now(),updated_at=now()
WHERE id=$1 AND status='ready' AND NOT EXISTS(SELECT 1 FROM slack_import_jobs r
  WHERE r.source_id=$1 AND r.status='importing') AND source_id IS NULL
  AND EXISTS(SELECT n.id FROM slack_import_jobs n WHERE n.source_id IS NULL AND n.status='ready'
      AND n.team_id=o.team_id AND (n.created_at,n.id)>(o.created_at,o.id)
    ORDER BY n.created_at DESC,n.id DESC LIMIT 1 FOR SHARE)
RETURNING json_build_object('id',id,'scope',storage_scope,'key',storage_key)::text
$command$ USING $1;
END
$retire$;

CREATE OR REPLACE FUNCTION slack_private.cancel_stale() RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_import_jobs SET status='cancelled',finished_at=now(),updated_at=now()
WHERE source_id IS NULL AND status='uploading' AND created_at<now()-interval '1 day'
RETURNING json_build_object('id',id,'scope',storage_scope,'key',storage_key)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.finish_analysis(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_import_jobs SET status='ready',team_id=$3,analysis=$4,
  total_messages=$5::bigint,attempts=0,error=NULL,lease_until=NULL,lease_token=NULL,updated_at=now()
WHERE id=$1 AND lease_token=$2 AND status='analyzing' AND source_id IS NULL AND lease_until>clock_timestamp()
RETURNING '{}'::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.finish_import(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_import_jobs SET status=$3,processed_messages=$4::bigint,total_files=$5::bigint,
  processed_files=(SELECT count(*) FROM slack_files WHERE job_id=$1 AND (status<>'pending' OR cleanup_counted)),
  attempts=0,error=NULL,lease_until=NULL,lease_token=NULL,available_at=now(),updated_at=now(),
  finished_at=CASE WHEN $3='completed' THEN now() END WHERE id=$1 AND lease_token=$2 AND status='importing' AND source_id IS NOT NULL AND $3 IN ('fetching_files','completed') AND processed_messages=total_messages AND $4::bigint=total_messages AND lease_until>clock_timestamp()
RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.finish_files(text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_import_jobs SET status='completed',finished_at=now(),attempts=0,error=NULL,
  processed_files=(SELECT count(*) FROM slack_files WHERE job_id=$1 AND (status<>'pending' OR cleanup_counted)),
  lease_until=NULL,lease_token=NULL,updated_at=now() WHERE id=$1 AND lease_token=$2 AND status='fetching_files' AND lease_until>clock_timestamp()
RETURNING '{}'::text
$command$;

-- 投稿の取り込み元と現在の対応を固定してから取得待ちに入れる。旧行の URL は引き継がない。
CREATE OR REPLACE FUNCTION slack_private.enqueue_file(text,text,text,text,text,text,text,text,text,text,text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO slack_files(team_id,slack_file_id,job_id,message_id,channel_id,uploader_id,
  name,mimetype,size,url_private_download,in_content,slack_channel_id,status,error,upload_scope)
SELECT $1,$2,NULLIF($3,''),$4,$5,m.user_id,$7,$8,$9::bigint,$10,$11::boolean,$12,
  CASE WHEN $10='' AND $11::boolean THEN 'skipped' ELSE 'pending' END, CASE WHEN $10='' AND $11::boolean THEN 'Missing URL' END,$14
FROM messages m
JOIN slack_channels sc ON sc.team_id=m.import_team_id AND sc.slack_channel_id=m.import_channel_id AND sc.channel_id=m.channel_id
-- 旧呼び出しの投稿者引数は型だけ維持し、帰属は投稿のロック下で決定する。
WHERE $14<>'' AND ($3='' OR EXISTS(SELECT FROM slack_import_jobs j WHERE j.id=$3 AND (j.storage_scope IS NULL OR j.storage_scope=$14)))
  AND $6::text IS NOT NULL AND m.id=$4 AND m.channel_id=$5 AND m.import_version IS NOT NULL AND m.deleted_at IS NULL
  AND m.import_team_id=$1 AND m.import_channel_id=$12
  AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
FOR SHARE OF m,sc
ON CONFLICT (team_id,slack_file_id,message_id) DO UPDATE
  -- 差分同期に切り替えるときは必ず同期の URL に置換する。ZIP の URL に利用者トークンを使わない。
  SET upload_scope=EXCLUDED.upload_scope,uploader_id=EXCLUDED.uploader_id,job_id=EXCLUDED.job_id,slack_channel_id=EXCLUDED.slack_channel_id,
    -- 本文の補完行は、取得後に同じ名前で取り除く。取得条件は一組で更新する。
    in_content=CASE WHEN slack_files.slack_channel_id IS NULL THEN EXCLUDED.in_content ELSE slack_files.in_content END,
    name=CASE WHEN slack_files.slack_channel_id IS NULL OR EXCLUDED.in_content OR ($13::boolean AND NOT slack_files.in_content AND EXCLUDED.name<>EXCLUDED.slack_file_id)
              THEN EXCLUDED.name ELSE slack_files.name END,
    mimetype=CASE WHEN $13::boolean THEN EXCLUDED.mimetype ELSE slack_files.mimetype END,
    size=CASE WHEN $13::boolean THEN EXCLUDED.size ELSE slack_files.size END,
    url_private_download=CASE WHEN $13::boolean THEN EXCLUDED.url_private_download ELSE slack_files.url_private_download END,
    status='pending',cleanup_counted=false,attempts=0,error=NULL,lease_until=NULL,lease_token=NULL,updated_at=now()
  WHERE (slack_files.upload_scope IS NULL OR slack_files.upload_scope=EXCLUDED.upload_scope)
    AND (slack_files.job_id IS NULL OR EXISTS(SELECT FROM slack_import_jobs old WHERE old.id=slack_files.job_id
      AND (old.storage_scope IS NULL OR old.storage_scope=EXCLUDED.upload_scope)))
    AND EXCLUDED.url_private_download<>'' AND NOT slack_files.cleanup_started AND slack_files.upload_key IS NULL
    AND slack_files.channel_id=EXCLUDED.channel_id AND (slack_files.lease_until IS NULL OR slack_files.lease_until<now())
    AND ((slack_files.slack_channel_id IS NULL AND $13::boolean
          AND slack_files.attachment_id IS NULL AND ($3<>'' OR slack_files.job_id IS NULL))
      OR (slack_files.slack_channel_id=EXCLUDED.slack_channel_id AND (
          ($3<>'' AND (slack_files.job_id IS NOT NULL OR $13::boolean))
          OR ($3='' AND slack_files.status='skipped' AND slack_files.error='Missing URL'
              AND COALESCE(slack_files.url_private_download,'')='' AND $13::boolean))))
    AND (slack_files.status IN ('pending','failed') OR (slack_files.status='skipped' AND $13::boolean
      AND (slack_files.error IN ('Missing URL','Unsupported file URL','Unsupported content type')
        OR slack_files.error LIKE 'File exceeds % bytes'
        -- 旧同期行は同期の新しい入力で、ジョブ付きの拒否行は承認済み ZIP で復旧する。
        OR (slack_files.error='Unverified message' AND slack_files.slack_channel_id IS NULL
          AND (($3='' AND slack_files.job_id IS NULL AND slack_files.attachment_id IS NULL) OR EXISTS (
            SELECT FROM slack_import_jobs j
            JOIN channels c ON c.id=$5 AND NOT c.encrypted AND NOT c.is_dm AND c.deleted_at IS NULL
            JOIN slack_import_approvals a ON a.job_id=j.id AND a.slack_channel_id=$12 AND a.is_private=c.is_private
            WHERE j.id=$3 AND j.team_id=$1 AND j.source_id IS NOT NULL AND j.status='importing'
              AND j.lease_token IS NOT NULL AND j.lease_until>clock_timestamp()
              AND ((a.action='existing' AND a.channel_id=c.id)
                OR (a.action='create' AND c.slack_import_kind='created'
                  AND c.id=substr(encode(sha256(convert_to('slack-channel:'||$1||':'||$12,'UTF8')),'hex'),1,32)::uuid::text))
            FOR SHARE OF a,c))))))
$command$;

-- 取得先やリースを変えず、今回本文に補った行だけを取得時に取り除けるようにする。
CREATE OR REPLACE FUNCTION slack_private.refresh_names(text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_files f SET in_content=($3::jsonb ? f.slack_file_id),
  name=COALESCE($3::jsonb->>f.slack_file_id,f.name)
FROM messages m
WHERE f.team_id=$1 AND f.message_id=$2 AND m.id=$2 AND m.deleted_at IS NULL
  AND f.status<>'done' AND f.channel_id=m.channel_id AND f.team_id=m.import_team_id
  AND f.slack_channel_id=m.import_channel_id
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=$1 AND sc.slack_channel_id=f.slack_channel_id
    AND sc.channel_id=f.channel_id FOR SHARE)
  AND (NOT ($3::jsonb ? f.slack_file_id) OR (
    length($3::jsonb->>f.slack_file_id) BETWEEN 1 AND 255
    AND ($3::jsonb->>f.slack_file_id)=ANY(string_to_array(m.content,E'\n'))))
  AND (f.in_content IS DISTINCT FROM ($3::jsonb ? f.slack_file_id)
    OR f.name IS DISTINCT FROM COALESCE($3::jsonb->>f.slack_file_id,f.name))
$command$;

-- Core が本人へ移した投稿の待機行だけを、現在の連携を固定して移す。
CREATE OR REPLACE FUNCTION slack_private.move_queued_files(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
-- 投稿者の偏りが大きいと汎用計画の等値条件が全件走査になる。上下限を同じ ID にして索引の範囲を固定する。
UPDATE slack_files f SET uploader_id=$2
WHERE f.uploader_id BETWEEN $1 AND $1 AND f.team_id=(
  SELECT l.team_id FROM slack_user_links l
  JOIN users dest ON dest.id=l.user_id AND NOT dest.is_deactivated
  JOIN users src ON src.id=$1 AND src.guest_kind='deactivated'
  WHERE l.user_id=$2
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text
  FOR SHARE OF l)
  AND EXISTS(SELECT FROM messages m WHERE m.id=f.message_id AND m.channel_id=f.channel_id AND m.user_id=$2 FOR UPDATE)
$command$;

-- 旧待機行も PUT の前に保存先を固定する。保存先不明の既存キーは引き継がない。
CREATE OR REPLACE FUNCTION slack_private.reserve_upload(text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE slack_files f SET upload_key=$5,upload_scope=$6
WHERE team_id=$1 AND slack_file_id=$2 AND message_id=$3 AND status='pending'
  AND lease_token=$4 AND lease_until>clock_timestamp() AND NOT cleanup_started
  AND $6<>'' AND starts_with($4,'file-v1:'||$6||':')
  AND (upload_scope=$6 OR (upload_scope IS NULL AND upload_key IS NULL))
  AND (upload_key IS NULL OR upload_key=$5)
  AND $5='attachments/'||channel_id||'/'||substr(encode(sha256(convert_to(
    'slack-file:'||$1||':'||$2||':'||$3,'UTF8')),'hex'),1,32)::uuid::text
  AND (job_id IS NULL OR EXISTS(SELECT FROM slack_import_jobs j WHERE j.id=f.job_id
    AND (j.storage_scope IS NULL OR j.storage_scope=$6)))
RETURNING '{}'::text
$command$;
