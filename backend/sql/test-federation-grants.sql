-- Only on an isolated CI database after federation-grants.sql.
BEGIN;
\ir ../domains/core/tests/support/federation_role_user.sql
INSERT INTO apub_actor_updates(user_id) VALUES('role-test') ON CONFLICT DO NOTHING;
SET LOCAL ROLE zoo_federation_worker;
INSERT INTO apub_actors(id,inbox,followers_url,user_name,display_name,key_id,public_key)
    VALUES('actor','inbox','followers','name','display','key','dummy');
UPDATE apub_actors SET display_name='changed' WHERE id='actor';
INSERT INTO apub_deliveries(id,user_id,actor_id,payload) VALUES('delivery','role-test','actor','{}');
UPDATE apub_deliveries SET attempts=attempts+1, lease_until=now() WHERE id='delivery';
SET CONSTRAINTS apub_delivery_heads_sync IMMEDIATE;
SET CONSTRAINTS apub_delivery_heads_sync DEFERRED;
SELECT user_id FROM apub_actor_updates WHERE user_id='role-test' FOR UPDATE SKIP LOCKED;
DELETE FROM apub_actor_updates WHERE user_id='role-test';
-- Parse and check the worker's column privileges for the same joins as ZAP.
SELECT u.is_deactivated FROM users u WHERE u.id='role-test';
SELECT r.release_id, c.xmin, extract(epoch from i.authorized_at),
       COALESCE(v.manifest, v.definition::jsonb -> 'manifest')
FROM apps a
JOIN app_installations i ON i.app_id=a.id
JOIN zap_releases r ON r.app_id=a.id
JOIN zap_versions v ON v.app_id=r.app_id AND v.id=r.version_id
JOIN zap_consents c ON c.app_id=r.app_id AND c.version_id=r.version_id
WHERE a.id='missing' AND r.version_id='missing' AND c.user_id='role-test'
  AND v.status='approved' AND a.status='installed' AND i.active
  AND i.scopes::jsonb ? 'ui:write'
  AND r.installation_revision=i.revision AND i.revision=a.revision;
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM apub_delivery_heads WHERE delivery_id='delivery' AND ready_at=now())
 OR has_table_privilege(current_user,'apub_delivery_heads','INSERT, UPDATE, DELETE, TRUNCATE')
 OR has_column_privilege(current_user,'apub_delivery_heads','user_id','SELECT')
 OR has_table_privilege(current_user,'apub_queue_radix_changes','SELECT, INSERT, UPDATE, DELETE')
 OR has_table_privilege(current_user,'apub_queue_radix','INSERT, UPDATE, DELETE')
 OR has_function_privilege(current_user,'set_apub_queue_radix(integer,text,text,bytea,boolean)','EXECUTE')
 OR has_table_privilege(current_user,'apub_delivery_head_changes','SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
 OR has_function_privilege(current_user,'refresh_apub_delivery_head(text,text)','EXECUTE') THEN
   RAISE EXCEPTION 'federation head privileges or lease projection are incorrect';
 END IF;
 IF has_table_privilege(current_user,'messages','INSERT')
 OR has_any_column_privilege(current_user,'messages','UPDATE')
 OR has_any_column_privilege(current_user,'app_credentials','SELECT')
 OR has_any_column_privilege(current_user,'zap_consents','INSERT, UPDATE')
 OR has_table_privilege(current_user,'zap_consents','DELETE, TRUNCATE')
 OR has_any_column_privilege(current_user,'zap_releases','INSERT, UPDATE')
 OR has_table_privilege(current_user,'zap_releases','DELETE, TRUNCATE')
 OR has_column_privilege(current_user,'apub_actors','blocked','UPDATE')
 OR has_column_privilege(current_user,'channels','channel_name','SELECT')
 OR has_column_privilege(current_user,'home_posts','content','SELECT')
 OR has_column_privilege(current_user,'attachments','storage_key','SELECT')
 OR has_any_column_privilege(current_user,'attachments','UPDATE')
 OR has_schema_privilege(current_user,'public','CREATE') THEN
   RAISE EXCEPTION 'federation role has excess privileges';
 END IF;
END $$;
ROLLBACK;
