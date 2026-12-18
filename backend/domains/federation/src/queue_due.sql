-- Count only while both heaps and their indexes fit the physical read budget.
-- CASE keeps the scans unevaluated when churn leaves large, invisible ranges.
SELECT CASE WHEN pg_total_relation_size('public.apub_deliveries') <= 4194304
  AND pg_total_relation_size('public.apub_media_blurhash_queue') <= 4194304
THEN LEAST(101, (
    SELECT count(*) FROM (
        SELECT 1 FROM public.apub_deliveries
        WHERE delivered_at IS NULL AND NOT failed AND next_attempt_at <= now()
        ORDER BY next_attempt_at
        LIMIT 101
    ) AS delivery
) + (
    SELECT count(*) FROM (
        SELECT 1 FROM public.apub_media_blurhash_queue
        WHERE available_at <= now()
        ORDER BY available_at
        LIMIT 101
    ) AS media
))::text
ELSE 'null'
END
