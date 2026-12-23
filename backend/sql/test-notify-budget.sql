-- Run with psql -v total=300000 and -v total=1000000 in an isolated DB.
\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE notify_jobs (LIKE public.notify_jobs INCLUDING ALL);
INSERT INTO notify_jobs(id,job,ready_at,outcome)
SELECT n::text,'{}',now()+interval '1 day','started' FROM generate_series(1,:total) n;
INSERT INTO notify_jobs(id,job) VALUES ('target','{}');
ANALYZE notify_jobs;
PREPARE claim(text) AS WITH candidate AS MATERIALIZED (
    SELECT id,ready_at FROM notify_jobs WHERE ready_at<=now()
    ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
) UPDATE notify_jobs j SET lease=$1,ready_at=now()+interval '30 seconds'
FROM candidate c WHERE j.id=c.id RETURNING json_build_object('id',j.id,'job',j.job,
    'cleanup',j.outcome IS NOT NULL,'lag',floor(extract(epoch FROM now()-c.ready_at)))::text;
SET LOCAL plan_cache_mode=force_custom_plan;
EXPLAIN (ANALYZE, BUFFERS) EXECUTE claim('a');
EXPLAIN (ANALYZE, BUFFERS) EXECUTE claim('b');
UPDATE notify_jobs SET ready_at=now() WHERE id='target';
SET LOCAL plan_cache_mode=force_generic_plan;
EXPLAIN (ANALYZE, BUFFERS) EXECUTE claim('c');
EXPLAIN (ANALYZE, BUFFERS) EXECUTE claim('d');
ROLLBACK;

-- Completed rows may all be due for cleanup while the delivery loop is stalled.
BEGIN;
CREATE TEMP TABLE notify_jobs (LIKE public.notify_jobs INCLUDING ALL);
INSERT INTO notify_jobs(id,job,ready_at,outcome)
SELECT n::text,'{}',now()-interval '1 day','started' FROM generate_series(1,:total) n;
INSERT INTO notify_jobs(id,job) VALUES ('due','{}');
ANALYZE notify_jobs;
EXPLAIN (ANALYZE,BUFFERS) SELECT ready_at FROM notify_jobs WHERE outcome IS NULL AND ready_at<=now() ORDER BY ready_at,id LIMIT 1;
DELETE FROM notify_jobs WHERE id='due';
EXPLAIN (ANALYZE,BUFFERS) SELECT ready_at FROM notify_jobs WHERE outcome IS NULL AND ready_at<=now() ORDER BY ready_at,id LIMIT 1;
ROLLBACK;

-- The reserved slot must not scan older regular jobs or cleanup.
BEGIN;
CREATE TEMP TABLE notify_jobs (LIKE public.notify_jobs INCLUDING ALL);
INSERT INTO notify_jobs(id,job,ready_at,outcome)
 SELECT n::text,'{"kind":"event"}',now()-interval '1 minute',
        CASE WHEN n%2=0 THEN 'ok' END FROM generate_series(1,:total) n;
INSERT INTO notify_jobs(id,job) VALUES ('incoming','{"kind":"start"}');
ANALYZE notify_jobs;
PREPARE incoming AS SELECT id FROM notify_jobs
 WHERE ready_at<=now() AND outcome IS NULL AND job->>'kind' IN ('start','end')
 ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED;
EXPLAIN (ANALYZE,BUFFERS) EXECUTE incoming;
DELETE FROM notify_jobs WHERE id='incoming';
INSERT INTO notify_jobs(id,job) VALUES ('cancelled','{"kind":"end"}');
EXPLAIN (ANALYZE,BUFFERS) EXECUTE incoming;
DELETE FROM notify_jobs WHERE id='cancelled';
EXPLAIN (ANALYZE,BUFFERS) EXECUTE incoming;
ROLLBACK;
