-- Optional cutover only. Apply as owner to a non-owner API role after enabling
-- FEDERATION_WORKER_SOCKET. Other application privileges are provisioned separately.
BEGIN;
REVOKE ALL ON public.apub_keys, public.apub_deliveries FROM zoo_public_api;
GRANT SELECT, INSERT (id, user_id, actor_id, payload) ON public.apub_deliveries TO zoo_public_api;
DO $$
BEGIN
 IF to_regprocedure('public.activitypub_queue_due()') IS NOT NULL
 AND to_regprocedure('public.slack_queue_due()') IS NOT NULL THEN
   GRANT EXECUTE ON FUNCTION public.activitypub_queue_due(), public.slack_queue_due() TO zoo_public_api;
 END IF;
END $$;
DO $$
BEGIN
 IF has_any_column_privilege('zoo_public_api','public.apub_keys','SELECT, INSERT, UPDATE, REFERENCES')
 OR has_table_privilege('zoo_public_api','public.apub_keys','DELETE, TRUNCATE, TRIGGER')
 OR has_any_column_privilege('zoo_public_api','public.apub_deliveries','UPDATE')
 OR has_column_privilege('zoo_public_api','public.apub_deliveries','attempts','INSERT')
 OR has_table_privilege('zoo_public_api','public.apub_deliveries','DELETE, TRUNCATE, TRIGGER')
 OR pg_has_role('zoo_public_api','zoo_federation_worker','MEMBER') THEN
   RAISE EXCEPTION 'API can access federation secrets or change delivery state';
 END IF;
END $$;
COMMIT;
