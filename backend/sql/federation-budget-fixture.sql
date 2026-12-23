-- Only for the disposable network-isolated container in federation_budget.py.
-- Skip event fan-out during bulk load. Restore normal triggers before measurement.
SET session_replication_role = replica;
CREATE TEMP TABLE ids AS SELECT n, n::text k FROM generate_series(:lo,:hi) n;
INSERT INTO users(id,user_name,display_name) SELECT k,k,k FROM ids;
INSERT INTO apps(id,owner_id,bot_user_id,name,status) SELECT k,k,k,k,CASE WHEN n=10004 THEN 'pending' ELSE 'installed' END FROM ids;
INSERT INTO app_installations(id,app_id,scopes,manifest,revision)
 SELECT k,k,'["ui:write","users:read","messages:read"]','{"transport":"websocket"}',1 FROM ids;
INSERT INTO app_credentials(id,installation_id,user_id,token_hash,scopes,expires_at)
 SELECT k,CASE WHEN n BETWEEN 4 AND 10003 THEN '3' ELSE k END,
        CASE WHEN n BETWEEN 4 AND 10003 THEN k END,k,'["users:read","messages:read"]',now()+interval '1 day' FROM ids;
INSERT INTO app_rate_limits(installation_id,window_start,requests)
 SELECT k,date_trunc('minute',now())-interval '1 hour',1 FROM ids;
INSERT INTO channels(id,channel_name,description,created_user_id,is_private)
 SELECT k,k,'',k,true FROM ids;
INSERT INTO channel_user(user_id,channel_id,joined_at) SELECT k,k,now() FROM ids;
INSERT INTO channel_user(user_id,channel_id,joined_at) SELECT k,'3',now() FROM ids WHERE n BETWEEN 4 AND 10003;
INSERT INTO messages(id,user_id,channel_id,content,deleted_at)
 SELECT k,k,k,'test',CASE WHEN n=2 THEN now() END FROM ids;
INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,
 required_scope,lease_token,lease_until,acked_at)
 SELECT k,k,CASE WHEN n>3 THEN '1' ELSE k END,k,'message.created',
 json_build_object('data',json_build_object('id',k))::text,'messages:read',
 'lease',now()+interval '1 hour',CASE WHEN n>3 THEN now() END FROM ids;
INSERT INTO zap_versions(app_id,id,label,definition,status,manifest)
 SELECT k,k,k,'{"manifest":{}}','approved',CASE WHEN n<>2 THEN '{}'::jsonb END FROM ids;
INSERT INTO zap_releases(app_id,version_id,installation_revision) SELECT k,k,1 FROM ids;
INSERT INTO zap_consents(app_id,version_id,user_id) SELECT k,k,CASE WHEN n%10=0 THEN '1' ELSE k END FROM ids;
-- A guest Bot outside public channel 2 cannot read it, but the last delegate can.
UPDATE users SET is_guest=true, guest_kind='multi' WHERE id='3' AND :lo=1;
UPDATE channels SET is_private=false WHERE id='2' AND :lo=1;
UPDATE app_installations SET scopes='["ui:write","users:read","messages:read","channels:read"]' WHERE id='3' AND :lo=1;
UPDATE app_credentials SET scopes='["users:read","messages:read","channels:read"]' WHERE id='10003' AND :lo=1;
RESET session_replication_role;
ANALYZE;
