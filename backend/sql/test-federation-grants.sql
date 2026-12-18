-- Only on an isolated CI database after federation-grants.sql.
BEGIN;
INSERT INTO users(id,user_name,display_name) VALUES('role-test','role-test','Role Test');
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
