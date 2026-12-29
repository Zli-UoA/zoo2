SET pg_stat_statements.track='all';
-- Only this database's statistics (pg_stat_statements 1.10: userid, dbid, queryid; 0 means all).
SELECT pg_stat_statements_reset(0, (SELECT oid FROM pg_database WHERE datname = current_database()), 0) IS NULL AS reset \gset
-- usage: psql -v u=<user id> -v label=<text> < pgss.sql
-- Runs every SQL of PATCH /api/users/me/profile (status + settings) inside BEGIN..ROLLBACK. base_rev is compared in the handler against the FOR UPDATE row (no extra SQL); a 409 runs [1] and [5] only.
\set ON_ERROR_STOP 1
\pset pager off
SET jit = off;
\echo ######## :label  user=:u
\echo ==== [0] auth: active_user (own transaction)
SELECT json_build_object('disabled',EXISTS(SELECT 1 FROM users WHERE id=:'u' AND is_deactivated))::text;
BEGIN;
\echo ==== [1] lock + old row
SELECT length(row_to_json(u)::text) FROM users u WHERE id=:'u' FOR UPDATE;
\echo ==== [2] UPDATE users (status set, expiry +1h) with triggers
UPDATE users SET display_name=COALESCE($j${"display_name":null,"status_text":"会議中","status_emoji":":calendar:","status_expires_at":"2099-01-01T00:00:00Z","fields":null}$j$::jsonb->>'display_name',display_name),
 status_text=COALESCE($j${"status_text":"会議中","status_emoji":":calendar:","status_expires_at":"2099-01-01T00:00:00Z","fields":null}$j$::jsonb->>'status_text',status_text),
 status_emoji=COALESCE($j${"status_text":"会議中","status_emoji":":calendar:","status_expires_at":"2099-01-01T00:00:00Z","fields":null}$j$::jsonb->>'status_emoji',status_emoji),
 status_expires_at=CASE WHEN $j${"status_expires_at":"2099-01-01T00:00:00Z"}$j$::jsonb->>'status_expires_at' IS NOT NULL THEN NULLIF($j${"status_expires_at":"2099-01-01T00:00:00Z"}$j$::jsonb->>'status_expires_at','')::timestamptz ELSE status_expires_at END,
 profile_fields=CASE WHEN $j${"fields":null}$j$::jsonb->'fields'<>'null'::jsonb THEN ($j${"fields":null}$j$::jsonb->'fields')::text ELSE profile_fields END,
 profile_rev=profile_rev+1, updated_at=CURRENT_TIMESTAMP WHERE id=:'u'
 RETURNING length(json_build_object('id',id,'status_text',status_text,'status_emoji',status_emoji,'fields',profile_fields::jsonb)::text);
\echo ==== [3] settings upsert (only when preferences/presence/dnd_until are sent)
INSERT INTO user_event_settings(user_id) VALUES(:'u') ON CONFLICT(user_id) DO UPDATE SET user_id=EXCLUDED.user_id;
\echo ==== [4] settings update (presence away + dnd)
UPDATE user_event_settings SET preferences=CASE WHEN $j${"preferences":null,"presence":"away","dnd_until":"2099-01-01T00:00:00Z"}$j$::jsonb->'preferences'<>'null'::jsonb THEN ($j${"preferences":null}$j$::jsonb->'preferences')::text ELSE preferences END,
 presence_override=COALESCE($j${"presence":"away"}$j$::jsonb->>'presence',presence_override),
 presence=CASE WHEN $j${"presence":"away"}$j$::jsonb->>'presence'='away' THEN 'away' WHEN $j${"presence":"away"}$j$::jsonb->>'presence'='auto' THEN CASE WHEN active_until>now() THEN 'active' ELSE 'away' END ELSE presence END,
 dnd_until=CASE WHEN $j${"dnd_until":"2099-01-01T00:00:00Z"}$j$::jsonb->>'dnd_until' IS NOT NULL THEN NULLIF($j${"dnd_until":"2099-01-01T00:00:00Z"}$j$::jsonb->>'dnd_until','')::timestamptz ELSE dnd_until END
 WHERE user_id=:'u';
\echo ==== [5] response: own_profile
SELECT length(json_build_object('id',u.id,'profile_rev',u.profile_rev,'display_name',u.display_name,'status_text',CASE WHEN u.status_expires_at<=now() THEN '' ELSE u.status_text END,'status_emoji',CASE WHEN u.status_expires_at<=now() THEN '' ELSE u.status_emoji END,'status_expires_at',CASE WHEN u.status_expires_at<=now() THEN NULL ELSE u.status_expires_at END,'fields',u.profile_fields::jsonb,'guest_kind',u.guest_kind,'preferences',COALESCE(e.preferences,'{}')::jsonb,'presence',COALESCE(e.presence,'away'),'presence_override',COALESCE(e.presence_override,'auto'),'dnd_until',e.dnd_until)::text) FROM users u LEFT JOIN user_event_settings e ON e.user_id=u.id WHERE u.id=:'u';
\echo ==== rows written in this transaction
SELECT installation_id, event_type FROM app_deliveries WHERE created_at=now() ORDER BY 1,2;
ROLLBACK;
SET pg_stat_statements.track='top';
\echo ==== pg_stat_statements (track=all; toplevel=f rows are trigger/function-nested and already included in their top-level parent)
SELECT toplevel AS top, calls, rows, shared_blks_hit+shared_blks_read AS buffers, shared_blks_dirtied AS dirtied, round(total_exec_time::numeric,3) AS ms, left(regexp_replace(query,'\s+',' ','g'),110) AS query
FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND query NOT ILIKE '%pg_stat_statements%' AND query NOT ILIKE 'SET %' AND query NOT IN ('BEGIN','ROLLBACK')
ORDER BY toplevel DESC, buffers DESC;
