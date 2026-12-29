SET max_parallel_maintenance_workers = 0;
-- Remove the expiry-sweep backlog so the backend's background sweep (expire_presence_and_status) does not
-- run a huge trigger-firing UPDATE during the measurement. Bypasses triggers (bench data only).
SET session_replication_role = replica;
UPDATE user_event_settings SET active_until=now()+interval '1 day' WHERE presence='active';
UPDATE users SET status_text='',status_emoji='',status_expires_at=NULL WHERE status_expires_at<=now();
UPDATE users SET status_expires_at=now()+interval '1 day' WHERE status_expires_at>now();
DELETE FROM app_deliveries WHERE created_at<=now() AND created_at>=now()-interval '3 hours';
SET session_replication_role = origin;
VACUUM ANALYZE users; VACUUM ANALYZE user_event_settings; VACUUM ANALYZE app_deliveries;
SELECT (SELECT count(*) FROM user_event_settings WHERE presence='active' AND active_until<=now()) presence_backlog,
 (SELECT count(*) FROM users WHERE status_expires_at<=now()) status_backlog,
 (SELECT n_dead_tup FROM pg_stat_user_tables WHERE relname='app_deliveries') deliveries_dead;
