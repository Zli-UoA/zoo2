DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zoo_dispatcher') THEN
  GRANT SELECT (id,channel_id,deleted_at) ON messages TO zoo_dispatcher;
  GRANT SELECT (channel_id,bot_user_id) ON e2ee_bot_grants TO zoo_dispatcher;
 ELSE
  RAISE NOTICE 'Create zoo_dispatcher and reapply the message delivery grant';
 END IF;
END $$;
