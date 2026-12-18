-- このファイルは slack-grants.sql のトランザクション内で読み込む。
-- 引数はすべて text。コマンド本体は旧構成でも使うため動的 SQL を含めない。

CREATE OR REPLACE FUNCTION slack_private.profile(text,text,text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE users SET display_name=$2,is_bot=$3::boolean,avatar_url=NULLIF($4,'') WHERE id=$1 AND guest_kind='deactivated'
  AND $5<>'' AND $6<>'' AND strpos($5,':')=0 AND strpos($6,':')=0
  AND id=substr(encode(sha256(convert_to('slack-user:'||$5||':'||$6,'UTF8')),'hex'),1,32)::uuid::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.placeholder(text,text,text,text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO users(id,user_name,display_name,is_bot,avatar_url,guest_kind)
  SELECT $1,$2,$3,$4::boolean,NULLIF($5,''),'deactivated'
  WHERE $6<>'' AND $7<>'' AND strpos($6,':')=0 AND strpos($7,':')=0
    AND $1=substr(encode(sha256(convert_to('slack-user:'||$6||':'||$7,'UTF8')),'hex'),1,32)::uuid::text
    AND ($2 COLLATE "C" ~ '^slack-[a-z0-9._-]{1,74}$' OR $2='slack_'||replace($1,'-',''))
  ON CONFLICT (id) DO NOTHING
$command$;

CREATE OR REPLACE FUNCTION slack_private.mark_channel(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE channels SET imported_from_slack=true,slack_import_kind=COALESCE(slack_import_kind,'existing')
  WHERE id=$1 AND $2 IN ('existing','created') AND EXISTS(SELECT FROM slack_channels WHERE channel_id=$1)
$command$;

CREATE OR REPLACE FUNCTION slack_private.join_member(text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO channel_user(user_id,channel_id,joined_at,import_team_id,import_channel_id)
  SELECT $1,$2,CURRENT_TIMESTAMP,$3,$4
  WHERE EXISTS(SELECT 1 FROM slack_channels sc JOIN channels c ON c.id=sc.channel_id
    WHERE sc.channel_id=$2 AND sc.team_id=$3 AND sc.slack_channel_id=$4
      AND NOT c.encrypted AND NOT c.is_dm AND c.deleted_at IS NULL
      AND (NOT c.is_private OR false /* embedded */))
  AND NOT EXISTS(SELECT 1 FROM users WHERE id=$1 AND guest_kind IN ('single','multi'))
  ON CONFLICT DO NOTHING
$command$;

CREATE OR REPLACE FUNCTION slack_private.remove_history(text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages m SET deleted_at=CURRENT_TIMESTAMP
  FROM jsonb_to_recordset($1::jsonb) AS s(id text,ts text)
  WHERE m.import_version IS NOT NULL AND m.import_team_id=$3 AND m.import_channel_id=$4
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
  AND m.id=s.id AND m.channel_id=$2 AND m.deleted_at IS NULL
  AND s.id=substr(encode(sha256(convert_to('slack-message:'||$3||':'||$4||':'||s.ts,'UTF8')),'hex'),1,32)::uuid::text
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.channel_id=$2 AND sc.team_id=$3 AND sc.slack_channel_id=$4)
  AND m.created_at=(to_timestamp(s.ts::numeric) AT TIME ZONE 'UTC')::timestamp(3)
$command$;

CREATE OR REPLACE FUNCTION slack_private.read_zip(text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH history AS MATERIALIZED (
  SELECT m.created_at FROM messages m
  WHERE m.channel_id=$1 AND m.import_team_id=$2 AND m.import_channel_id=$3
    AND m.import_version IS NOT NULL AND m.deleted_at IS NULL
    AND m.created_at<=(statement_timestamp() AT TIME ZONE 'UTC')
    AND EXISTS(SELECT FROM slack_channels WHERE team_id=$2 AND slack_channel_id=$3 AND channel_id=$1)
  ORDER BY m.created_at DESC LIMIT 1
)
INSERT INTO channel_read_states(user_id,channel_id,last_read_at)
  SELECT cu.user_id,cu.channel_id,h.created_at FROM history h
  JOIN channel_user cu ON cu.channel_id=$1 JOIN users u ON u.id=cu.user_id
  WHERE NOT u.is_deactivated
  ON CONFLICT (user_id,channel_id) DO UPDATE
  SET last_read_at=GREATEST(channel_read_states.last_read_at,EXCLUDED.last_read_at)
$command$;

CREATE OR REPLACE FUNCTION slack_private.finish_zip(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH approved AS MATERIALIZED (
  SELECT c.id,j.lease_until FROM channels c
  JOIN slack_channels sc ON sc.channel_id=c.id AND sc.team_id=$2 AND sc.slack_channel_id=$3
  JOIN slack_import_jobs j ON j.id=$4 AND j.team_id=sc.team_id
  JOIN slack_import_approvals a ON a.job_id=j.id AND a.slack_channel_id=sc.slack_channel_id
  WHERE c.id=$1 AND c.deleted_at IS NULL AND NOT c.encrypted AND NOT c.is_dm AND c.is_private=a.is_private
    AND j.source_id IS NOT NULL AND j.status='importing' AND j.lease_token=$5 AND j.lease_until>clock_timestamp()
    AND j.processed_messages=j.total_messages AND j.total_messages>=0
    AND ((a.action='existing' AND a.channel_id=c.id) OR (a.action='create' AND c.slack_import_kind='created'
      AND c.id=substr(encode(sha256(convert_to('slack-channel:'||$2||':'||$3,'UTF8')),'hex'),1,32)::uuid::text))
  FOR UPDATE OF c FOR SHARE OF sc,j,a
)
UPDATE channels c SET slack_imported_at=clock_timestamp() AT TIME ZONE 'UTC'
FROM approved a WHERE c.id=a.id AND a.lease_until>clock_timestamp()
RETURNING '{}'::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.pin_zip(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('private',c.is_private,'deleted',c.deleted_at IS NOT NULL OR c.is_dm,
  'encrypted',c.encrypted,'approved',(
    SELECT a.is_private FROM slack_import_jobs j
    JOIN slack_import_approvals a ON a.job_id=j.id AND a.slack_channel_id=$3
    WHERE j.team_id=$2 AND j.id=$4 AND j.source_id IS NOT NULL AND j.status='importing'
      AND j.lease_token=$5 AND j.lease_until>clock_timestamp()
      AND ((a.action='existing' AND a.channel_id=c.id)
        OR (a.action='create' AND c.slack_import_kind='created'
          AND c.id=substr(encode(sha256(convert_to('slack-channel:'||$2||':'||$3,'UTF8')),'hex'),1,32)::uuid::text))
    FOR SHARE OF a))::text
FROM channels c WHERE c.id=$1 FOR SHARE OF c
$command$;

CREATE OR REPLACE FUNCTION slack_private.create_channel(text,text,text,text,text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
-- 非公開チャンネルを新設した場合だけ、この INSERT が返した作成者を参加させる。
WITH created AS (
  INSERT INTO channels(id,channel_name,description,created_user_id,is_private,imported_from_slack,slack_import_kind,slack_creation_job_id,created_at)
  SELECT $1,$2,NULLIF($3,''),$4,$5::boolean,true,'created',NULLIF($9,''),
  CASE WHEN $6::bigint>0 THEN (to_timestamp($6::bigint) AT TIME ZONE 'UTC')::timestamp(3) ELSE CURRENT_TIMESTAMP END
  WHERE EXISTS(SELECT FROM users WHERE id=$4 AND guest_kind='none')
    AND $1=substr(encode(sha256(convert_to('slack-channel:'||$7||':'||$8,'UTF8')),'hex'),1,32)::uuid::text
    AND (($9='' AND $5::boolean AND EXISTS(SELECT FROM slack_user_links WHERE user_id=$4 AND team_id=$7))
      OR EXISTS(SELECT FROM slack_import_jobs j WHERE j.id=$9 AND j.team_id=$7 AND j.created_by=$4
        AND j.source_id IS NOT NULL AND j.status='importing'
        AND j.lease_token=$10 AND j.lease_until>clock_timestamp()
        AND EXISTS(SELECT FROM slack_import_approvals a WHERE a.job_id=j.id AND a.slack_channel_id=$8
          AND a.action='create' AND a.is_private=$5::boolean)))
    AND NOT EXISTS(SELECT FROM slack_channels WHERE team_id=$7 AND slack_channel_id=$8)
  ON CONFLICT DO NOTHING RETURNING id,created_user_id,is_private
), joined AS (
  INSERT INTO channel_user(user_id,channel_id,joined_at)
    SELECT created_user_id,id,CURRENT_TIMESTAMP FROM created WHERE is_private
  ON CONFLICT DO NOTHING
)
SELECT json_build_object('id',id)::text FROM created
$command$;

CREATE OR REPLACE FUNCTION slack_private.join_creator(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO channel_user(user_id,channel_id,joined_at)
  SELECT $1,$2,CURRENT_TIMESTAMP WHERE EXISTS(
    SELECT 1 FROM channels WHERE id=$2 AND created_user_id=$1 AND NOT is_private AND NOT encrypted AND deleted_at IS NULL AND NOT is_dm AND EXISTS(SELECT FROM users WHERE id=$1 AND guest_kind='none')
  ) ON CONFLICT DO NOTHING
$command$;

CREATE OR REPLACE FUNCTION slack_private.react(text,text,text,text,text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
INSERT INTO message_reactions(id,message_id,user_id,emoji,created_at)
  SELECT $1,$2,$3,$4,(to_timestamp($5::numeric) AT TIME ZONE 'UTC')::timestamp(3)
  WHERE NOT EXISTS(SELECT FROM message_reactions r
    WHERE r.message_id=$2 AND r.emoji=$4 AND r.user_id IN (
      (SELECT s.user_id FROM slack_users s WHERE s.team_id=$6 AND s.slack_user_id=$7),
      substr(encode(sha256(convert_to('slack-user:'||$6||':'||$7,'UTF8')),'hex'),1,32)::uuid::text))
  AND EXISTS(SELECT FROM users a WHERE a.id=$3 AND $7<>'' AND (
    (NOT a.is_deactivated AND EXISTS(SELECT FROM slack_user_links l
      WHERE l.user_id=a.id AND l.team_id=$6 AND l.slack_user_id=$7))
    OR (a.guest_kind='deactivated' AND a.id=substr(encode(sha256(convert_to('slack-user:'||$6||':'||$7,'UTF8')),'hex'),1,32)::uuid::text)))
  AND EXISTS(SELECT FROM messages m WHERE m.id=$2
    AND EXISTS(SELECT FROM slack_channels sc WHERE sc.channel_id=m.channel_id
      AND sc.team_id=$6 AND sc.slack_channel_id=$8 FOR SHARE)
    AND ((m.import_version IS NOT NULL AND m.import_team_id=$6 AND m.import_channel_id=$8)
    OR EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.team_id=$6
      AND z.slack_channel_id=$8 AND z.origin='zoo')))
  ON CONFLICT DO NOTHING
$command$;

CREATE OR REPLACE FUNCTION slack_private.apply_message(text,text,text,text,text,text,text,text,text,text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH live AS MATERIALIZED (SELECT set_config('zoo.thread_live_import',$11,true) AS v
  WHERE EXISTS(SELECT 1 FROM slack_channels sc JOIN channels c ON c.id=sc.channel_id
    WHERE sc.team_id=$13 AND sc.slack_channel_id=$14 AND sc.channel_id=$3
      AND NOT c.encrypted AND c.deleted_at IS NULL AND NOT c.is_dm FOR SHARE OF sc)
  AND NOT EXISTS(SELECT 1 FROM slack_message_map sm
    WHERE sm.team_id=$13 AND sm.slack_channel_id=$14 AND sm.ts=$5
      AND (sm.origin='zoo' OR sm.message_id<>$1))
  AND $15<>'' AND EXISTS(SELECT FROM users u WHERE u.id=$2 AND (
    (NOT u.is_deactivated AND EXISTS(SELECT FROM slack_user_links l WHERE l.user_id=u.id AND l.team_id=$13 AND l.slack_user_id=$15))
    OR (u.guest_kind='deactivated' AND u.id=substr(encode(sha256(convert_to('slack-user:'||$13||':'||$15,'UTF8')),'hex'),1,32)::uuid::text)
    OR false /* embedded */))
  AND ($1=substr(encode(sha256(convert_to('slack-message:'||$13||':'||$14||':'||$5,'UTF8')),'hex'),1,32)::uuid::text)
  AND NOT EXISTS(SELECT 1 FROM slack_message_map sm WHERE sm.message_id=$1 AND sm.origin='zoo')
), parent AS MATERIALIZED (
  SELECT p.id FROM messages p WHERE p.id=NULLIF($7,'') AND p.channel_id=$3 AND p.parent_id IS NULL
    AND ((p.import_team_id=$13 AND p.import_channel_id=$14 AND p.import_version IS NOT NULL
      AND ($9='' OR p.created_at=(to_timestamp(NULLIF($9,'')::numeric) AT TIME ZONE 'UTC')::timestamp(3)))
      OR ((false /* embedded */ AND p.import_version IS NULL
        AND ((p.import_team_id IS NULL AND p.import_channel_id IS NULL)
          OR (p.import_team_id=$13 AND p.import_channel_id=$14))
        AND p.id=substr(encode(sha256(convert_to('slack-message:'||$13||':'||$14||':'||$9,'UTF8')),'hex'),1,32)::uuid::text
        AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=p.id
          AND (z.origin='zoo' OR (z.team_id,z.slack_channel_id,z.ts)<>($13,$14,$9))))
        AND p.created_at=(to_timestamp(NULLIF($9,'')::numeric) AT TIME ZONE 'UTC')::timestamp(3))
      OR EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=p.id AND z.team_id=$13
        AND z.slack_channel_id=$14 AND z.origin='zoo'))
), edited AS (
  UPDATE messages target SET parent_id=CASE WHEN target.parent_id IS NULL AND target.id<>$7
      AND NOT EXISTS(SELECT FROM messages r WHERE r.parent_id=target.id)
      THEN (SELECT id FROM parent) ELSE target.parent_id END,
    content=$4,components=NULLIF($8,''),card=NULL,forwarded_message_ids=NULLIF($12,'')::jsonb,
    updated_at=CASE WHEN (target.content,target.components,target.forwarded_message_ids) IS NOT DISTINCT FROM ($4,NULLIF($8,''),NULLIF($12,'')::jsonb)
      THEN target.updated_at ELSE (to_timestamp(NULLIF($6,'')::numeric) AT TIME ZONE 'UTC')::timestamp(3) END,
    revision=CASE WHEN (target.content,target.components,target.forwarded_message_ids) IS NOT DISTINCT FROM ($4,NULLIF($8,''),NULLIF($12,'')::jsonb)
      THEN revision ELSE revision+1 END,import_version=NULLIF($6,'')::numeric,import_local_edited_at=NULL
  FROM live WHERE id=$1 AND channel_id=$3 AND deleted_at IS NULL
    AND target.import_team_id=$13 AND target.import_channel_id=$14
    -- Zoo 編集の原時刻を優先する。移行前の行だけは従来どおりミリ秒の更新日時を照合する。
    AND import_version<NULLIF($6,'')::numeric
    AND COALESCE(extract(epoch FROM import_local_edited_at)<NULLIF($6,'')::numeric,
      updated_at IS NULL OR updated_at<=(to_timestamp(import_version) AT TIME ZONE 'UTC')::timestamp(3)
      OR extract(epoch FROM updated_at)<NULLIF($6,'')::numeric)
  RETURNING id
), inserted AS (
  INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at,parent_id,components,forwarded_message_ids,import_version,import_team_id,import_channel_id)
  SELECT $1,$2,$3,$4,(to_timestamp($5::numeric) AT TIME ZONE 'UTC')::timestamp(3),
  CASE WHEN $6='' THEN NULL ELSE (to_timestamp($6::numeric) AT TIME ZONE 'UTC')::timestamp(3) END,
  (SELECT id FROM parent),
  NULLIF($8,''),
  NULLIF($12,'')::jsonb,COALESCE(NULLIF($6,''),$5)::numeric,$13,$14
  FROM live
  WHERE NOT EXISTS(SELECT FROM edited)
  AND NOT EXISTS(SELECT 1 FROM messages existing WHERE existing.id=$1 AND existing.parent_id IS NOT NULL)
  ON CONFLICT (id) DO NOTHING RETURNING id
), reconnected AS (
  UPDATE messages m SET parent_id=$7 FROM live
  WHERE m.id=$1 AND m.channel_id=$3 AND m.parent_id IS NULL AND m.deleted_at IS NULL
    -- live がこの返信のチーム・会話・時刻から決定的な ID を照合している。
    AND ((m.import_team_id=$13 AND m.import_channel_id=$14 AND m.import_version IS NOT NULL)
      OR (false /* embedded */ AND m.import_version IS NULL
        AND ((m.import_team_id IS NULL AND m.import_channel_id IS NULL)
          OR (m.import_team_id=$13 AND m.import_channel_id=$14))
        AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id
          AND (z.team_id,z.slack_channel_id,z.ts)<>($13,$14,$5))))
    AND m.created_at=(to_timestamp($5::numeric) AT TIME ZONE 'UTC')::timestamp(3)
    AND EXISTS(SELECT FROM parent) AND NOT EXISTS(SELECT FROM edited)
    AND NOT EXISTS(SELECT FROM messages r WHERE r.parent_id=m.id)
)
SELECT json_build_object('edited',true)::text FROM edited
UNION ALL SELECT json_build_object('edited',false)::text FROM inserted
$command$;

CREATE OR REPLACE FUNCTION slack_private.forwards(text,text,text,text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages SET forwarded_message_ids=$2::jsonb
  WHERE import_local_edited_at IS NULL AND ((messages.import_version=$5::numeric AND (updated_at IS NULL OR updated_at<=(to_timestamp(import_version) AT TIME ZONE 'UTC')::timestamp(3))) OR (false /* embedded */ AND import_version IS NULL
    AND (updated_at IS NULL OR updated_at<=(to_timestamp($5::numeric) AT TIME ZONE 'UTC')::timestamp(3))))
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=messages.id AND z.origin='zoo')
  AND id=$1 AND channel_id=$3 AND deleted_at IS NULL
  AND forwarded_message_ids IS NULL
  AND ($4='' OR created_at=(to_timestamp($4::numeric) AT TIME ZONE 'UTC')::timestamp(3))
  AND import_team_id=$6 AND import_channel_id=$7
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.channel_id=messages.channel_id
    AND sc.team_id=$6 AND sc.slack_channel_id=$7 FOR SHARE)
$command$;

CREATE OR REPLACE FUNCTION slack_private.restore_replies(text,text,text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages m SET parent_id=$1 FROM jsonb_to_recordset($3::jsonb) AS r(id text,ts text)
  WHERE m.id=r.id AND m.channel_id=$2 AND m.parent_id IS NULL AND m.id<>$1 AND m.deleted_at IS NULL
  AND ((m.import_team_id=$4 AND m.import_channel_id=$5 AND m.import_version IS NOT NULL)
    OR (false /* embedded */ AND m.import_version IS NULL
        AND ((m.import_team_id IS NULL AND m.import_channel_id IS NULL)
          OR (m.import_team_id=$4 AND m.import_channel_id=$5))
        AND m.id=substr(encode(sha256(convert_to('slack-message:'||$4||':'||$5||':'||r.ts,'UTF8')),'hex'),1,32)::uuid::text
        AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id
          AND (z.origin='zoo' OR (z.team_id,z.slack_channel_id,z.ts)<>($4,$5,r.ts)))))
  AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=$4 AND sc.slack_channel_id=$5 AND sc.channel_id=$2 FOR SHARE)
  AND m.created_at=(to_timestamp(r.ts::numeric) AT TIME ZONE 'UTC')::timestamp(3)
  AND EXISTS(SELECT FROM messages p WHERE p.id=$1 AND p.channel_id=$2 AND p.parent_id IS NULL
    AND ((p.import_team_id=$4 AND p.import_channel_id=$5 AND p.import_version IS NOT NULL)
      OR ((false /* embedded */ AND p.import_version IS NULL
        AND ((p.import_team_id IS NULL AND p.import_channel_id IS NULL)
          OR (p.import_team_id=$4 AND p.import_channel_id=$5))
        AND p.id=substr(encode(sha256(convert_to('slack-message:'||$4||':'||$5||':'||$6,'UTF8')),'hex'),1,32)::uuid::text
        AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=p.id
          AND (z.origin='zoo' OR (z.team_id,z.slack_channel_id,z.ts)<>($4,$5,$6))))
        AND p.created_at=(to_timestamp($6::numeric) AT TIME ZONE 'UTC')::timestamp(3))
      OR EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=p.id AND z.origin='zoo'
        AND z.team_id=$4 AND z.slack_channel_id=$5 AND z.ts=$6)))
  AND NOT EXISTS(SELECT 1 FROM messages c WHERE c.parent_id=m.id)
$command$;

CREATE OR REPLACE FUNCTION slack_private.add_name(text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages m SET content=CASE WHEN m.content='' THEN f.name ELSE m.content||E'\n'||f.name END,
  updated_at=m.updated_at FROM slack_files f
  WHERE (m.import_version IS NOT NULL OR false /* embedded */)
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
  AND m.deleted_at IS NULL AND f.channel_id=m.channel_id AND f.team_id=m.import_team_id
  AND f.slack_channel_id=m.import_channel_id
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=f.team_id AND sc.slack_channel_id=f.slack_channel_id
    AND sc.channel_id=m.channel_id FOR SHARE)
  AND f.team_id=$1 AND f.slack_file_id=$3 AND f.message_id=$2 AND NOT f.in_content AND m.id=$2
  AND NOT EXISTS(SELECT 1 FROM channels c WHERE c.id=m.channel_id AND c.encrypted)
  AND (m.content='' OR EXISTS(SELECT 1 FROM slack_files o WHERE o.team_id=$1 AND o.message_id=$2 AND o.slack_channel_id=f.slack_channel_id AND o.channel_id=m.channel_id AND o.in_content))
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.remove_name(text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages m SET content=COALESCE((SELECT array_to_string(array_agg(t.l ORDER BY t.n),E'\n')
  FROM unnest(string_to_array(m.content,E'\n')) WITH ORDINALITY AS t(l,n)
  WHERE t.n<>COALESCE((SELECT min(u.n) FROM unnest(string_to_array(m.content,E'\n')) WITH ORDINALITY AS u(l,n)
  WHERE u.l=f.name),0)),''),
  updated_at=m.updated_at FROM slack_files f
  WHERE (m.import_version IS NOT NULL OR false /* embedded */)
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
  AND m.deleted_at IS NULL AND f.channel_id=m.channel_id AND f.team_id=m.import_team_id
  AND f.slack_channel_id=m.import_channel_id
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=f.team_id AND sc.slack_channel_id=f.slack_channel_id
    AND sc.channel_id=m.channel_id FOR SHARE)
  AND f.team_id=$1 AND f.slack_file_id=$3 AND f.message_id=$2 AND f.in_content AND m.id=$2
  AND NOT EXISTS(SELECT 1 FROM channels c WHERE c.id=m.channel_id AND c.encrypted)
$command$;

CREATE OR REPLACE FUNCTION slack_private.pin_message(text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('ok',true)::text FROM messages WHERE id=$1 FOR UPDATE
$command$;


CREATE OR REPLACE FUNCTION slack_private.pin_sync(text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('valid',deleted_at IS NULL AND (NOT $2::boolean OR is_private))::text
  FROM channels WHERE id=$1 FOR SHARE
$command$;

CREATE OR REPLACE FUNCTION slack_private.read_sync(text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH history AS MATERIALIZED (
  SELECT m.created_at FROM messages m
  WHERE m.channel_id=$1 AND m.import_team_id=$2 AND m.import_channel_id=$3
    AND m.import_version IS NOT NULL AND m.deleted_at IS NULL
    AND m.created_at<=(statement_timestamp() AT TIME ZONE 'UTC')
    AND EXISTS(SELECT FROM slack_channels WHERE team_id=$2 AND slack_channel_id=$3 AND channel_id=$1)
  ORDER BY m.created_at DESC LIMIT 1
)
INSERT INTO channel_read_states(user_id,channel_id,last_read_at)
  SELECT cu.user_id,cu.channel_id,h.created_at FROM history h
  JOIN channel_user cu ON cu.channel_id=$1 JOIN users u ON u.id=cu.user_id
  WHERE NOT u.is_deactivated
  ON CONFLICT (user_id,channel_id) DO UPDATE
  SET last_read_at=GREATEST(channel_read_states.last_read_at,EXCLUDED.last_read_at)
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.unreact(text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
DELETE FROM message_reactions r WHERE r.message_id=$1 AND r.emoji=$3
  AND r.user_id IN ($2,substr(encode(sha256(convert_to('slack-user:'||$4||':'||$5,'UTF8')),'hex'),1,32)::uuid::text)
  AND EXISTS(SELECT FROM users a WHERE a.id=r.user_id AND $5<>'' AND (
    (NOT a.is_deactivated AND EXISTS(SELECT FROM slack_user_links l
      WHERE l.user_id=a.id AND l.team_id=$4 AND l.slack_user_id=$5))
    OR (a.guest_kind='deactivated' AND a.id=substr(encode(sha256(convert_to('slack-user:'||$4||':'||$5,'UTF8')),'hex'),1,32)::uuid::text)))
  AND EXISTS(SELECT FROM messages m WHERE m.id=$1
    AND EXISTS(SELECT FROM slack_channels sc WHERE sc.channel_id=m.channel_id
      AND sc.team_id=$4 AND sc.slack_channel_id=$6 FOR SHARE)
    AND ((m.import_version IS NOT NULL AND m.import_team_id=$4 AND m.import_channel_id=$6)
    OR EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.team_id=$4
      AND z.slack_channel_id=$6 AND z.origin='zoo')))
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.remove_message(text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages SET deleted_at=(now() AT TIME ZONE 'UTC')::timestamp(3),
  updated_at=(now() AT TIME ZONE 'UTC')::timestamp(3)
  WHERE messages.import_version IS NOT NULL AND messages.import_team_id=$3 AND messages.import_channel_id=$4
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=messages.id AND z.origin='zoo')
  AND id=$1 AND channel_id=$2 AND deleted_at IS NULL
  AND EXISTS(SELECT 1 FROM slack_channels sc WHERE sc.channel_id=messages.channel_id AND sc.team_id=$3 AND sc.slack_channel_id=$4)
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.fill_forwards(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages SET forwarded_message_ids=$2::jsonb
  WHERE import_local_edited_at IS NULL AND ((messages.import_version=$3::numeric AND (updated_at IS NULL OR updated_at<=(to_timestamp(import_version) AT TIME ZONE 'UTC')::timestamp(3))) OR (false /* embedded */ AND import_version IS NULL
    AND (updated_at IS NULL OR updated_at<=(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3))))
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=messages.id AND z.origin='zoo')
  AND id=$1 AND deleted_at IS NULL AND forwarded_message_ids IS NULL

  AND import_team_id=$4 AND import_channel_id=$5
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.channel_id=messages.channel_id
    AND sc.team_id=$4 AND sc.slack_channel_id=$5 FOR SHARE)
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.advance_version(text,text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages SET import_version=$2::numeric,import_local_edited_at=NULL
  WHERE id=$1 AND deleted_at IS NULL AND import_version<$2::numeric
  AND COALESCE(extract(epoch FROM import_local_edited_at)<NULLIF($2,'')::numeric,
      updated_at IS NULL OR updated_at<=(to_timestamp(import_version) AT TIME ZONE 'UTC')::timestamp(3)
      OR extract(epoch FROM updated_at)<NULLIF($2,'')::numeric)
  AND content=$3 AND COALESCE(components,'')=$4
  AND forwarded_message_ids IS NOT DISTINCT FROM NULLIF($5,'')::jsonb
  AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=messages.id AND z.origin='zoo')
  AND import_team_id=$6 AND import_channel_id=$7
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.channel_id=messages.channel_id
    AND sc.team_id=$6 AND sc.slack_channel_id=$7 FOR SHARE)
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.fill_edited(text,text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages SET forwarded_message_ids=$2::jsonb,
  import_local_edited_at=NULL,import_version=CASE WHEN import_version IS NULL OR $3='' THEN import_version ELSE NULLIF($3,'')::numeric END
  WHERE (messages.import_version IS NOT NULL OR false /* embedded */)
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=messages.id AND z.origin='zoo')
  AND id=$1 AND deleted_at IS NULL AND forwarded_message_ids IS NULL
  AND content=$4 AND COALESCE(components,'')=$5
  AND ((import_version<NULLIF($3,'')::numeric AND COALESCE(extract(epoch FROM import_local_edited_at)<NULLIF($3,'')::numeric,
      updated_at IS NULL OR updated_at<=(to_timestamp(import_version) AT TIME ZONE 'UTC')::timestamp(3)
      OR extract(epoch FROM updated_at)<NULLIF($3,'')::numeric)) OR (import_version IS NULL AND (updated_at IS NULL OR updated_at<=(to_timestamp(NULLIF($3,'')::numeric) AT TIME ZONE 'UTC')::timestamp(3))))

  AND import_team_id=$6 AND import_channel_id=$7
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.channel_id=messages.channel_id
    AND sc.team_id=$6 AND sc.slack_channel_id=$7 FOR SHARE)
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.edit_message(text,text,text,text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages SET content=$2,components=NULLIF($3,''),card=NULL,forwarded_message_ids=NULLIF($5,'')::jsonb,
  updated_at=CASE WHEN $4='' THEN (now() AT TIME ZONE 'UTC')::timestamp(3)
  ELSE (to_timestamp(NULLIF($4,'')::numeric) AT TIME ZONE 'UTC')::timestamp(3) END,
  revision=revision+1, import_local_edited_at=NULL, import_version=CASE WHEN import_version IS NULL OR $4='' THEN import_version ELSE NULLIF($4,'')::numeric END
  WHERE messages.import_version IS NOT NULL AND messages.import_team_id=$7 AND messages.import_channel_id=$8
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=messages.id AND z.origin='zoo')
  AND id=$1 AND deleted_at IS NULL
  AND (($4='' AND import_local_edited_at IS NULL AND (import_version IS NULL OR import_version=$6::numeric)) OR (import_version<NULLIF($4,'')::numeric AND COALESCE(extract(epoch FROM import_local_edited_at)<NULLIF($4,'')::numeric,
      updated_at IS NULL OR updated_at<=(to_timestamp(import_version) AT TIME ZONE 'UTC')::timestamp(3)
      OR extract(epoch FROM updated_at)<NULLIF($4,'')::numeric)) OR (import_version IS NULL AND (updated_at IS NULL OR updated_at<(to_timestamp(NULLIF($4,'')::numeric) AT TIME ZONE 'UTC')::timestamp(3))))

  AND EXISTS(SELECT 1 FROM slack_channels sc WHERE sc.channel_id=messages.channel_id AND sc.team_id=$7 AND sc.slack_channel_id=$8)
  RETURNING json_build_object('ok',true)::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.pin_moves(text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('id',id)::text FROM channels
  WHERE id IN (SELECT channel_id FROM channel_user
  WHERE user_id IN (SELECT jsonb_array_elements_text($1::jsonb))
  UNION SELECT o.id FROM channels o
  WHERE o.created_user_id=ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
  AND o.slack_import_kind='created')
  ORDER BY id FOR NO KEY UPDATE
$command$;

CREATE OR REPLACE FUNCTION slack_private.move_messages(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE messages SET user_id=$2 WHERE user_id=$1
  AND EXISTS(SELECT 1 FROM users src JOIN slack_user_links l ON l.user_id=$2
    JOIN users dest ON dest.id=l.user_id
    WHERE src.id=$1 AND src.guest_kind='deactivated' AND NOT dest.is_deactivated
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text)
$command$;

CREATE OR REPLACE FUNCTION slack_private.merge_reactions(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
DELETE FROM message_reactions r WHERE r.user_id=$1 AND EXISTS(SELECT 1 FROM message_reactions x
  WHERE x.message_id=r.message_id AND x.user_id=$2 AND x.emoji=r.emoji)
  AND EXISTS(SELECT 1 FROM users src JOIN slack_user_links l ON l.user_id=$2
    JOIN users dest ON dest.id=l.user_id
    WHERE src.id=$1 AND src.guest_kind='deactivated' AND NOT dest.is_deactivated
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text)
$command$;

CREATE OR REPLACE FUNCTION slack_private.move_reactions(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE message_reactions SET user_id=$2 WHERE user_id=$1
  AND EXISTS(SELECT 1 FROM users src JOIN slack_user_links l ON l.user_id=$2
    JOIN users dest ON dest.id=l.user_id
    WHERE src.id=$1 AND src.guest_kind='deactivated' AND NOT dest.is_deactivated
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text)
$command$;

CREATE OR REPLACE FUNCTION slack_private.move_reads(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
-- 待ち行列は削除できる。本人連携の作成日時と保存した取り込み元は必ず照合する。
INSERT INTO channel_read_states(user_id,channel_id,last_read_at)
  SELECT $2,cu.channel_id,h.created_at
  FROM slack_user_links l
  JOIN users dest ON dest.id=l.user_id AND dest.guest_kind='none'
  JOIN users src ON src.id=$1 AND src.guest_kind='deactivated'
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text
  JOIN channel_user cu ON cu.user_id=src.id AND cu.import_team_id=l.team_id
  JOIN slack_channels sc ON sc.team_id=l.team_id AND sc.slack_channel_id=cu.import_channel_id AND sc.channel_id=cu.channel_id
  LEFT JOIN slack_link_moves q ON q.team_id=l.team_id AND q.slack_user_id=l.slack_user_id AND q.user_id=l.user_id
  CROSS JOIN LATERAL (
    SELECT m.created_at FROM messages m
    WHERE m.channel_id=cu.channel_id AND m.import_team_id=cu.import_team_id AND m.import_channel_id=cu.import_channel_id
      AND m.import_version IS NOT NULL AND m.deleted_at IS NULL
      AND m.created_at<=LEAST(statement_timestamp(),l.created_at,q.linked_at) AT TIME ZONE 'UTC'
      AND m.created_at<=CASE
        WHEN q.cursors->cu.channel_id IS NULL THEN 'infinity'::timestamp
        WHEN q.cursors->>cu.channel_id ~ '^[0-9]{1,12}([.][0-9]{1,9})?$'
          THEN (to_timestamp((q.cursors->>cu.channel_id)::numeric) AT TIME ZONE 'UTC')::timestamp(3)
        END
    ORDER BY m.created_at DESC LIMIT 1
  ) h
  WHERE l.user_id=$2
    AND NOT EXISTS(SELECT FROM channel_user mine WHERE mine.user_id=$2 AND mine.channel_id=cu.channel_id)
  ON CONFLICT (user_id,channel_id) DO NOTHING
$command$;

-- 直接呼ばれても、削除できた所属だけを本人へ移し、同じ文で暗号化の世代を進める。
-- 通常経路の lock_moves と同じく、利用者、メンバー単位のロック、チャンネルの順に取る。
CREATE OR REPLACE FUNCTION slack_private.transfer_members(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH people AS MATERIALIZED (
  SELECT id,guest_kind FROM users WHERE id IN ($1,$2) AND $1<>$2
  ORDER BY id COLLATE "C" FOR NO KEY UPDATE
), authorized AS MATERIALIZED (
  SELECT FROM slack_user_links l WHERE l.user_id=$2
    AND EXISTS(SELECT FROM people WHERE id=$1 AND guest_kind='deactivated')
    AND EXISTS(SELECT FROM people WHERE id=$2 AND guest_kind='none')
    AND $1=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text
  FOR SHARE
), members AS MATERIALIZED (
  SELECT pg_advisory_xact_lock(3,hashtext(id)) FROM people
  WHERE EXISTS(SELECT FROM authorized) ORDER BY id COLLATE "C"
), locked AS MATERIALIZED (
  SELECT id,encrypted FROM channels WHERE (SELECT count(*) FROM members)=2
    -- 所属が一人に偏った汎用計画でも主キーの順に本人の範囲だけを読む。
    AND id=ANY(ARRAY(SELECT channel_id FROM channel_user WHERE user_id=$1 ORDER BY channel_id))
  ORDER BY id FOR NO KEY UPDATE
), moved AS (
  DELETE FROM channel_user cu USING locked c
  WHERE cu.user_id=$1 AND cu.channel_id=c.id
  RETURNING cu.channel_id,cu.joined_at,c.encrypted
), joined AS (
  INSERT INTO channel_user(user_id,channel_id,joined_at)
  SELECT $2,channel_id,joined_at FROM moved ON CONFLICT DO NOTHING
)
UPDATE channels SET membership_epoch=membership_epoch+1
WHERE id=ANY(ARRAY(SELECT channel_id FROM moved WHERE encrypted))
$command$;

CREATE OR REPLACE FUNCTION slack_private.move_owner(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE channels SET created_user_id=$2 WHERE created_user_id=$1 AND slack_import_kind='created'
  AND EXISTS(SELECT 1 FROM channel_user m WHERE m.user_id=$2 AND m.channel_id=channels.id)
  AND NOT EXISTS(SELECT 1 FROM slack_channels sc WHERE sc.channel_id=channels.id OFFSET 1)
  AND EXISTS(SELECT 1 FROM users src JOIN slack_user_links l ON l.user_id=$2
    JOIN users dest ON dest.id=l.user_id
    WHERE src.id=$1 AND src.guest_kind='deactivated' AND dest.guest_kind='none'
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text)
$command$;


CREATE OR REPLACE FUNCTION slack_private.move_posts(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE home_posts SET user_id=$2 WHERE user_id=$1
  AND EXISTS(SELECT 1 FROM users src JOIN slack_user_links l ON l.user_id=$2
    JOIN users dest ON dest.id=l.user_id
    WHERE src.id=$1 AND src.guest_kind='deactivated' AND NOT dest.is_deactivated
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text)
$command$;

CREATE OR REPLACE FUNCTION slack_private.move_replies(text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
UPDATE home_posts SET reply_user_id=$2 WHERE reply_user_id=$1
  AND EXISTS(SELECT 1 FROM users src JOIN slack_user_links l ON l.user_id=$2
    JOIN users dest ON dest.id=l.user_id
    WHERE src.id=$1 AND src.guest_kind='deactivated' AND NOT dest.is_deactivated
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text)
$command$;

CREATE OR REPLACE FUNCTION slack_private.move_batch(text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH moved AS (UPDATE messages SET user_id=$2 WHERE id IN
  (SELECT id FROM messages WHERE user_id=$1
  AND EXISTS(SELECT 1 FROM users src JOIN slack_user_links l ON l.user_id=$2
    JOIN users dest ON dest.id=l.user_id
    WHERE src.id=$1 AND src.guest_kind='deactivated' AND NOT dest.is_deactivated
    AND src.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text) LIMIT $3::bigint FOR UPDATE) RETURNING 1)
  SELECT json_build_object('moved',count(*))::text FROM moved
$command$;

CREATE OR REPLACE FUNCTION slack_private.pin_mentions(text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH linked AS MATERIALIZED (
  SELECT p.user_name FROM jsonb_to_recordset($3::jsonb) x(f text,t text)
  JOIN LATERAL (SELECT team_id,slack_user_id FROM slack_user_links WHERE user_id=x.t AND team_id=$1 OFFSET 0) l ON true
  JOIN users p ON p.id=x.f AND p.guest_kind='deactivated'
  WHERE p.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text
)
SELECT json_build_object('id',m.id,'source',m.import_channel_id,'content',m.content,'card',m.card,'components',m.components)::text
  FROM messages m
  WHERE m.id IN (
    SELECT hit.id FROM linked n
    CROSS JOIN LATERAL (
      SELECT candidate.id FROM messages candidate
      WHERE candidate.import_version IS NOT NULL AND candidate.import_team_id=$1
        AND (candidate.content || E'\n' || COALESCE(candidate.components,'')) LIKE public.likequery('@'||n.user_name)
      OFFSET 0
    ) hit
  ) AND m.import_version IS NOT NULL AND m.import_team_id=$1
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
  AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=$1 AND sc.slack_channel_id=m.import_channel_id
    AND sc.channel_id=m.channel_id FOR SHARE)
  AND m.deleted_at IS NULL AND EXISTS(SELECT FROM channels c WHERE c.id=m.channel_id
    AND NOT c.encrypted AND c.deleted_at IS NULL FOR SHARE)
  AND strpos(m.content || E'\n' || COALESCE(m.components,''),$2)>0
  AND EXISTS(SELECT FROM linked n
    WHERE strpos(m.content,'@'||n.user_name)>0 OR strpos(COALESCE(m.components,''),'@'||n.user_name)>0)
  FOR UPDATE OF m
$command$;

-- 置換結果を信頼せず、連携と保存内容から変更可能な文字列を復元する。
CREATE OR REPLACE FUNCTION slack_private.rewrite_mentions(text,text,text,text,text,text,text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH RECURSIVE target AS MATERIALIZED (
  SELECT m.id,m.content,m.components,m.card FROM messages m
  JOIN slack_channels sc ON sc.team_id=m.import_team_id AND sc.slack_channel_id=m.import_channel_id AND sc.channel_id=m.channel_id
  JOIN channels c ON c.id=m.channel_id
  WHERE m.id=$1 AND m.import_team_id=$5 AND m.import_channel_id=$6 AND m.import_version IS NOT NULL
    AND m.deleted_at IS NULL AND c.deleted_at IS NULL AND NOT c.encrypted
    AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
  FOR UPDATE OF m FOR SHARE OF c,sc
), linked AS MATERIALIZED (
  SELECT p.user_name AS old_name,u.user_name AS new_name
  FROM jsonb_to_recordset($7::jsonb) x(f text,t text)
  JOIN slack_user_links l ON l.user_id=x.t AND l.team_id=$5
  JOIN users p ON p.id=x.f AND p.guest_kind='deactivated'
  JOIN users u ON u.id=l.user_id AND NOT u.is_deactivated
  WHERE p.id=substr(encode(sha256(convert_to('slack-user:'||l.team_id||':'||l.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text
  FOR SHARE OF l,p,u
), parts(a,b,writable,depth) AS (
  SELECT components::jsonb,NULLIF($3,'')::jsonb,false,0 FROM target WHERE $3<>''
  UNION ALL
  SELECT child.a,child.b,child.writable,p.depth+1 FROM parts p
  CROSS JOIN LATERAL (
    SELECT v,p.b->k,k='content' AND p.a->'type'='10'::jsonb
      FROM jsonb_each(CASE WHEN jsonb_typeof(p.a)='object' THEN p.a END) e(k,v)
    UNION ALL
    SELECT v,p.b->(i::int-1),false
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.a)='array' THEN p.a END) WITH ORDINALITY e(v,i)
  ) child(a,b,writable)
  WHERE p.depth<32 AND child.a IS DISTINCT FROM child.b
), cards AS (
  SELECT card::jsonb AS a,NULLIF($4,'')::jsonb AS b,
    CASE WHEN card::jsonb?'cards' THEN ARRAY['cards','0'] ELSE ARRAY[]::text[] END AS path
  FROM target WHERE $4<>''
), fields(original,proposed,cap) AS (
  SELECT content,$2,NULL::int FROM target WHERE $2<>''
  UNION ALL SELECT a#>>'{}',b#>>'{}',NULL FROM parts WHERE writable AND jsonb_typeof(a)='string'
  UNION ALL SELECT a#>>(path||ARRAY['description']),b#>>(path||ARRAY['description']),4000 FROM cards
)
UPDATE messages m SET content=COALESCE(NULLIF($2,''),m.content),
  components=COALESCE(NULLIF($3,''),m.components),card=COALESCE(NULLIF($4,''),m.card)
FROM target WHERE m.id=target.id
  AND NOT EXISTS(SELECT FROM parts WHERE a IS DISTINCT FROM b AND (
    a IS NULL OR b IS NULL OR jsonb_typeof(a)<>jsonb_typeof(b) OR depth>=32 OR
    CASE jsonb_typeof(a)
      WHEN 'object' THEN EXISTS(SELECT FROM jsonb_object_keys(b) k WHERE NOT a?k)
      WHEN 'array' THEN jsonb_array_length(a)<>jsonb_array_length(b)
      ELSE NOT COALESCE(writable AND jsonb_typeof(a)='string',false) END))
  AND NOT EXISTS(SELECT FROM cards WHERE (a#>path)->>'title' IS DISTINCT FROM 'Slack'
    OR jsonb_typeof(a#>(path||ARRAY['description'])) IS DISTINCT FROM 'string'
    OR jsonb_typeof(b#>(path||ARRAY['description'])) IS DISTINCT FROM 'string'
    OR jsonb_set(a,path||ARRAY['description'],b#>(path||ARRAY['description'])) IS DISTINCT FROM b)
  AND NOT EXISTS(
    SELECT FROM fields f
    CROSS JOIN LATERAL (
      -- @ の前の区切りと名前全体を照合。メールアドレスや別人の名前は置換しない。
      SELECT string_agg(CASE WHEN prev ~ '[[:space:]([{<（「『"''。、]$' OR (i=2 AND prev='')
        THEN COALESCE((SELECT new_name||substr(piece,length(old_name)+1) FROM linked
          WHERE old_name=token OR (old_name=rtrim(token,'.') AND new_name NOT LIKE '%.'
            AND NOT EXISTS(SELECT FROM users WHERE user_name=token)
            -- Rust の MAX_USER_NAME_LENGTH まで、末尾のドット数が異なる別人も除く。
            AND NOT EXISTS(SELECT FROM generate_series(1,80-length(new_name)) dots
              WHERE EXISTS(SELECT FROM users WHERE user_name=new_name||repeat('.',dots) OFFSET 0)))
          LIMIT 1),piece) ELSE piece END,'@' ORDER BY i) AS expected
      FROM (SELECT piece,i,lag(piece) OVER (ORDER BY i) AS prev,substring(piece FROM '^[-A-Za-z0-9_.]+') AS token
        FROM string_to_table(f.original,'@') WITH ORDINALITY t(piece,i)) tokens
    ) check_text WHERE f.proposed IS DISTINCT FROM CASE WHEN cap IS NULL THEN expected ELSE left(expected,cap) END
      OR (f.original IS DISTINCT FROM f.proposed AND f.original=expected))
$command$;

CREATE OR REPLACE FUNCTION slack_private.pin_encryption(text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('encrypted', encrypted)::text FROM channels WHERE id = $1 FOR KEY SHARE
$command$;

CREATE OR REPLACE FUNCTION slack_private.pin_user(text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT '{}'::text FROM users WHERE id = $1 FOR NO KEY UPDATE
$command$;

CREATE OR REPLACE FUNCTION slack_private.pin_users(text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('locked',count(*))::text FROM (SELECT id FROM users
  WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))
  ORDER BY id COLLATE "C" FOR NO KEY UPDATE) u
$command$;

CREATE OR REPLACE FUNCTION slack_private.archive_channels(text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH targets AS MATERIALIZED (
  SELECT c.id,j.lease_until FROM jsonb_each_text($1::jsonb) x
  JOIN slack_import_jobs j ON j.id=$3 AND j.team_id=$2
  JOIN slack_import_approvals a ON a.job_id=j.id AND a.slack_channel_id=x.key
  JOIN slack_channels sc ON sc.team_id=j.team_id AND sc.slack_channel_id=x.key AND sc.channel_id=x.value
  JOIN channels c ON c.id=x.value AND c.slack_creation_job_id=j.id
    AND c.id=substr(encode(sha256(convert_to('slack-channel:'||j.team_id||':'||x.key,'UTF8')),'hex'),1,32)::uuid::text
  WHERE j.source_id IS NOT NULL AND j.status='importing' AND j.processed_messages=j.total_messages
    AND j.lease_token=$4 AND j.lease_until>clock_timestamp()
    AND a.action='create' AND a.archive AND c.is_private=a.is_private AND c.slack_import_kind='created'
    AND NOT c.encrypted AND NOT c.is_dm AND c.deleted_at IS NULL AND c.slack_imported_at IS NOT NULL
  FOR UPDATE OF c FOR SHARE OF sc,a,j
)
-- 作成記録を同時に消費する。失敗時にはジョブ確定と一緒にロールバックされる。
UPDATE channels c SET archive_at=COALESCE(c.archive_at,CURRENT_TIMESTAMP),slack_creation_job_id=NULL
FROM targets t WHERE c.id=t.id AND t.lease_until>clock_timestamp()
RETURNING '{}'::text
$command$;

CREATE OR REPLACE FUNCTION slack_private.join_archived(text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH joined AS (INSERT INTO channel_user(user_id,channel_id,joined_at,import_team_id,import_channel_id)
  SELECT su.user_id,c.id,CURRENT_TIMESTAMP,sc.team_id,sc.slack_channel_id FROM slack_channels sc
  CROSS JOIN LATERAL (SELECT c.id,c.created_user_id,c.archive_at IS NOT NULL AND NOT c.is_private AS joinable
  FROM channels c WHERE c.id=sc.channel_id
  AND c.slack_import_kind='created' AND NOT c.is_dm AND c.deleted_at IS NULL OFFSET 0) c
  JOIN slack_users su ON su.team_id=sc.team_id AND su.slack_user_id=sc.creator_slack_user_id
  JOIN users u ON u.id=su.user_id
  WHERE sc.team_id=$1 AND ($2='' OR sc.slack_channel_id=$2) AND sc.channel_id = ANY(ARRAY(SELECT jsonb_array_elements_text($3::jsonb)))
  AND c.created_user_id<>su.user_id AND u.guest_kind NOT IN ('single','multi')
  AND ((NOT u.is_deactivated AND EXISTS(SELECT FROM slack_user_links l
      WHERE l.user_id=u.id AND l.team_id=sc.team_id AND l.slack_user_id=sc.creator_slack_user_id))
    OR (u.guest_kind='deactivated' AND u.id=substr(encode(sha256(convert_to(
      'slack-user:'||sc.team_id||':'||sc.creator_slack_user_id,'UTF8')),'hex'),1,32)::uuid::text))
  AND NOT EXISTS(SELECT 1 FROM slack_channels other WHERE other.channel_id=c.id
  AND (other.team_id,other.slack_channel_id)<>(sc.team_id,sc.slack_channel_id) OFFSET 0)
  AND (c.joinable OR EXISTS(SELECT 1 FROM channel_user m WHERE m.user_id=su.user_id AND m.channel_id=c.id OFFSET 0)) AND c.joinable

  AND su.user_id IN (SELECT jsonb_array_elements_text($4::jsonb))
  ON CONFLICT DO NOTHING RETURNING 1)
  SELECT json_build_object('joined',count(*))::text FROM joined
$command$;

CREATE OR REPLACE FUNCTION slack_private.set_owner(text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
WITH changed AS (UPDATE channels o SET created_user_id=t.user_id
  FROM (SELECT c.id,su.user_id FROM slack_channels sc
  CROSS JOIN LATERAL (SELECT c.id,c.created_user_id,c.archive_at IS NOT NULL AND NOT c.is_private AS joinable
  FROM channels c WHERE c.id=sc.channel_id
  AND c.slack_import_kind='created' AND NOT c.is_dm AND c.deleted_at IS NULL OFFSET 0) c
  JOIN slack_users su ON su.team_id=sc.team_id AND su.slack_user_id=sc.creator_slack_user_id
  JOIN users u ON u.id=su.user_id
  WHERE sc.team_id=$1 AND ($2='' OR sc.slack_channel_id=$2) AND sc.channel_id = ANY(ARRAY(SELECT jsonb_array_elements_text($3::jsonb)))
  AND c.created_user_id<>su.user_id AND u.guest_kind NOT IN ('single','multi')
  AND ((NOT u.is_deactivated AND EXISTS(SELECT FROM slack_user_links l
      WHERE l.user_id=u.id AND l.team_id=sc.team_id AND l.slack_user_id=sc.creator_slack_user_id))
    OR (u.guest_kind='deactivated' AND u.id=substr(encode(sha256(convert_to(
      'slack-user:'||sc.team_id||':'||sc.creator_slack_user_id,'UTF8')),'hex'),1,32)::uuid::text))
  AND NOT EXISTS(SELECT 1 FROM slack_channels other WHERE other.channel_id=c.id
  AND (other.team_id,other.slack_channel_id)<>(sc.team_id,sc.slack_channel_id) OFFSET 0)
  AND (c.joinable OR EXISTS(SELECT 1 FROM channel_user m WHERE m.user_id=su.user_id AND m.channel_id=c.id OFFSET 0)) AND EXISTS(SELECT 1 FROM channel_user m WHERE m.user_id=su.user_id AND m.channel_id=c.id OFFSET 0)
) t
  WHERE o.id=t.id AND o.created_user_id<>t.user_id
  RETURNING 1) SELECT json_build_object('changed',count(*))::text FROM changed
$command$;

CREATE OR REPLACE FUNCTION slack_private.pin_owners(text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('id',id)::text FROM channels WHERE id=ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb))) ORDER BY id FOR NO KEY UPDATE
$command$;

CREATE OR REPLACE FUNCTION slack_private.lookup_message(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('deleted',deleted_at IS NOT NULL,'content',content,'card',COALESCE(card,''),'components',COALESCE(components,''),'forwarded_message_ids',forwarded_message_ids)::text
  FROM messages WHERE messages.import_version IS NOT NULL AND messages.import_team_id=$4 AND messages.import_channel_id=$5
  AND NOT EXISTS(SELECT 1 FROM slack_message_map z WHERE z.message_id=messages.id AND z.origin='zoo')
  AND id=$1 AND channel_id=$2
  AND ($3='' OR created_at=(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3))
  AND EXISTS(SELECT 1 FROM slack_channels sc JOIN channels c ON c.id=sc.channel_id WHERE sc.channel_id=$2 AND sc.team_id=$4 AND sc.slack_channel_id=$5 AND NOT c.encrypted AND c.deleted_at IS NULL)
$command$;

CREATE OR REPLACE FUNCTION slack_private.lookup_page(text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT CASE WHEN z.message_id IS NOT NULL THEN json_build_object('id',m.id,'deleted',m.deleted_at IS NOT NULL)
  ELSE json_build_object('id',m.id,'content',m.content,'card',COALESCE(m.card,''),'components',COALESCE(m.components,''),'forwarded_message_ids',m.forwarded_message_ids,'deleted',m.deleted_at IS NOT NULL) END::text
  FROM messages m JOIN jsonb_to_recordset($1::jsonb) AS x(id text,ts text) ON x.id=m.id
  LEFT JOIN slack_message_map z ON z.message_id=m.id AND z.origin='zoo'
  WHERE ((z.message_id IS NOT NULL AND z.team_id=$3 AND z.slack_channel_id=$4)
    OR (z.message_id IS NULL AND m.import_version IS NOT NULL AND m.import_team_id=$3 AND m.import_channel_id=$4))
  AND m.channel_id=$2
  AND (x.ts='' OR m.created_at=(to_timestamp(x.ts::numeric) AT TIME ZONE 'UTC')::timestamp(3))
  AND EXISTS(SELECT 1 FROM slack_channels sc JOIN channels c ON c.id=sc.channel_id WHERE sc.channel_id=$2 AND sc.team_id=$3 AND sc.slack_channel_id=$4 AND NOT c.encrypted AND c.deleted_at IS NULL)
$command$;

CREATE OR REPLACE FUNCTION slack_private.recheck_candidates(text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
-- 履歴 API は最大 5 ページ × 200 件。返信込みで上限を超えたら削除を見送る。
WITH recent AS MATERIALIZED (
  SELECT m.id,m.parent_id FROM messages m
  WHERE m.channel_id=$4 AND m.import_team_id=$1 AND m.import_channel_id=$2
    AND m.import_version IS NOT NULL AND m.deleted_at IS NULL
    AND m.created_at>=to_timestamp($3::numeric) AT TIME ZONE 'UTC'
  ORDER BY m.created_at DESC LIMIT 1001
)
SELECT json_build_object('ts',z.ts,'id',r.id)::text FROM recent r
JOIN LATERAL (SELECT ts FROM slack_message_map WHERE message_id=r.id AND team_id=$1
  AND slack_channel_id=$2 AND origin='slack' OFFSET 0) z ON true
WHERE r.parent_id IS NULL AND z.ts::numeric>$3::numeric
  AND EXISTS(SELECT FROM slack_channels WHERE team_id=$1 AND slack_channel_id=$2 AND channel_id=$4)
  AND NOT EXISTS(SELECT FROM recent OFFSET 1000)
$command$;

CREATE OR REPLACE FUNCTION slack_private.saved_message(text,text,text,text,text) RETURNS SETOF text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $command$
SELECT json_build_object('other',m.channel_id<>$2 OR m.created_at<>(to_timestamp($3::numeric) AT TIME ZONE 'UTC')::timestamp(3),
  'legacy',false /* embedded */ AND m.import_version IS NULL
        AND ((m.import_team_id IS NULL AND m.import_channel_id IS NULL)
          OR (m.import_team_id=$4 AND m.import_channel_id=$5)) AND m.deleted_at IS NULL,
  'verified',m.import_version IS NOT NULL AND m.import_team_id=$4 AND m.import_channel_id=$5 AND m.channel_id=$2
    AND m.deleted_at IS NULL AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=m.id AND z.origin='zoo')
    AND EXISTS(SELECT FROM slack_channels sc WHERE sc.team_id=$4 AND sc.slack_channel_id=$5 AND sc.channel_id=$2))::text
FROM messages m WHERE m.id=$1
$command$;
