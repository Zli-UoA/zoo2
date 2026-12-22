-- atlas:txmode none

-- Commit bounded, restartable batches so old workers can keep writing.
DO $$
DECLARE
  cursor_id text;
  candidate record;
  pending_tids tid[];
  processed integer;
BEGIN
  LOOP
    SET LOCAL lock_timeout = '2s';
    processed := 0;
    pending_tids := ARRAY[]::tid[];
    FOR candidate IN EXECUTE
      'SELECT id, ctid AS tuple_id, NOT queue_status_tracked AND (delivered_at IS NULL AND NOT failed) AS pending
       FROM public.apub_deliveries '
      || CASE WHEN cursor_id IS NULL THEN '' ELSE 'WHERE id > $1 ' END
      || 'ORDER BY id LIMIT 256'
      USING cursor_id
    LOOP
      cursor_id := candidate.id;
      processed := processed + 1;
      IF candidate.pending THEN
        pending_tids := array_append(pending_tids, candidate.tuple_id);
      END IF;
    END LOOP;
    IF cardinality(pending_tids) > 0 THEN
      -- A concurrent update tracks the new row itself. Recheck the marker
      -- so a row already handled by the trigger does not enter twice.
      UPDATE public.apub_deliveries SET queue_status_tracked = true
      WHERE ctid = ANY(pending_tids) AND NOT queue_status_tracked;
    END IF;
    EXIT WHEN processed < 256;
    COMMIT;
  END LOOP;
END
$$;


DO $$
DECLARE
  cursor_post_id text;
  candidate record;
  pending_tids tid[];
  processed integer;
BEGIN
  LOOP
    SET LOCAL lock_timeout = '2s';
    processed := 0;
    pending_tids := ARRAY[]::tid[];
    FOR candidate IN EXECUTE
      'SELECT post_id, ctid AS tuple_id, NOT queue_status_tracked AND (true) AS pending
       FROM public.apub_media_blurhash_queue '
      || CASE WHEN cursor_post_id IS NULL THEN '' ELSE 'WHERE post_id > $1 ' END
      || 'ORDER BY post_id LIMIT 256'
      USING cursor_post_id
    LOOP
      cursor_post_id := candidate.post_id;
      processed := processed + 1;
      IF candidate.pending THEN
        pending_tids := array_append(pending_tids, candidate.tuple_id);
      END IF;
    END LOOP;
    IF cardinality(pending_tids) > 0 THEN
      -- A concurrent update tracks the new row itself. Recheck the marker
      -- so a row already handled by the trigger does not enter twice.
      UPDATE public.apub_media_blurhash_queue SET queue_status_tracked = true
      WHERE ctid = ANY(pending_tids) AND NOT queue_status_tracked;
    END IF;
    EXIT WHEN processed < 256;
    COMMIT;
  END LOOP;
END
$$;


DO $$
DECLARE
  cursor_id text;
  candidate record;
  pending_tids tid[];
  processed integer;
BEGIN
  LOOP
    SET LOCAL lock_timeout = '2s';
    processed := 0;
    pending_tids := ARRAY[]::tid[];
    FOR candidate IN EXECUTE
      'SELECT id, ctid AS tuple_id, NOT queue_status_tracked AND (status IN (''analyzing'', ''importing'', ''fetching_files'')) AS pending
       FROM public.slack_import_jobs '
      || CASE WHEN cursor_id IS NULL THEN '' ELSE 'WHERE id > $1 ' END
      || 'ORDER BY id LIMIT 256'
      USING cursor_id
    LOOP
      cursor_id := candidate.id;
      processed := processed + 1;
      IF candidate.pending THEN
        pending_tids := array_append(pending_tids, candidate.tuple_id);
      END IF;
    END LOOP;
    IF cardinality(pending_tids) > 0 THEN
      -- A concurrent update tracks the new row itself. Recheck the marker
      -- so a row already handled by the trigger does not enter twice.
      UPDATE public.slack_import_jobs SET queue_status_tracked = true
      WHERE ctid = ANY(pending_tids) AND NOT queue_status_tracked;
    END IF;
    EXIT WHEN processed < 256;
    COMMIT;
  END LOOP;
END
$$;


DO $$
DECLARE
  cursor_team_id text;
  cursor_slack_channel_id text;
  candidate record;
  pending_tids tid[];
  processed integer;
BEGIN
  LOOP
    SET LOCAL lock_timeout = '2s';
    processed := 0;
    pending_tids := ARRAY[]::tid[];
    FOR candidate IN EXECUTE
      'SELECT team_id, slack_channel_id, ctid AS tuple_id, NOT queue_status_tracked AND (true) AS pending
       FROM public.slack_channel_syncs '
      || CASE WHEN cursor_team_id IS NULL THEN '' ELSE 'WHERE (team_id, slack_channel_id) > ($1, $2) ' END
      || 'ORDER BY team_id, slack_channel_id LIMIT 256'
      USING cursor_team_id, cursor_slack_channel_id
    LOOP
      cursor_team_id := candidate.team_id;
      cursor_slack_channel_id := candidate.slack_channel_id;
      processed := processed + 1;
      IF candidate.pending THEN
        pending_tids := array_append(pending_tids, candidate.tuple_id);
      END IF;
    END LOOP;
    IF cardinality(pending_tids) > 0 THEN
      -- A concurrent update tracks the new row itself. Recheck the marker
      -- so a row already handled by the trigger does not enter twice.
      UPDATE public.slack_channel_syncs SET queue_status_tracked = true
      WHERE ctid = ANY(pending_tids) AND NOT queue_status_tracked;
    END IF;
    EXIT WHEN processed < 256;
    COMMIT;
  END LOOP;
END
$$;
