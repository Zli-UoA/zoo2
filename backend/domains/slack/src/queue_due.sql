SELECT LEAST(101, (
    SELECT count(*) FROM (
        SELECT 1 FROM slack_import_jobs
        WHERE status IN ('analyzing', 'importing', 'fetching_files') AND available_at <= now()
        ORDER BY available_at
        LIMIT 101
    ) AS imports
) + (
    SELECT count(*) FROM (
        SELECT 1 FROM slack_channel_syncs
        WHERE available_at <= now()
        ORDER BY available_at
        LIMIT 101
    ) AS syncs
))::text
