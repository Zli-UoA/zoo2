-- Count only while both heaps and their indexes fit the physical read budget.
-- CASE keeps the scans unevaluated when churn leaves large, invisible ranges.
SELECT CASE WHEN pg_total_relation_size('public.slack_import_jobs') <= 4194304
  AND pg_total_relation_size('public.slack_channel_syncs') <= 4194304
THEN LEAST(101, (
    SELECT count(*) FROM (
        SELECT 1 FROM public.slack_import_jobs
        WHERE status IN ('analyzing', 'importing', 'fetching_files') AND available_at <= now()
        ORDER BY available_at
        LIMIT 101
    ) AS imports
) + (
    SELECT count(*) FROM (
        SELECT 1 FROM public.slack_channel_syncs
        WHERE available_at <= now()
        ORDER BY available_at
        LIMIT 101
    ) AS syncs
))::text
ELSE 'null'
END
