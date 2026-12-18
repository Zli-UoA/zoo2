SELECT LEAST(101, (
    SELECT count(*) FROM (
        SELECT 1 FROM apub_deliveries
        WHERE delivered_at IS NULL AND NOT failed AND next_attempt_at <= now()
        ORDER BY next_attempt_at
        LIMIT 101
    ) AS delivery
) + (
    SELECT count(*) FROM (
        SELECT 1 FROM apub_media_blurhash_queue
        WHERE available_at <= now()
        ORDER BY available_at
        LIMIT 101
    ) AS media
))::text
