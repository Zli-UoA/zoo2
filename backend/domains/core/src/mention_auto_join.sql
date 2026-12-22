INSERT INTO thread_participants(thread_id, user_id)
     SELECT $1, u FROM jsonb_array_elements_text($2::jsonb) AS u ORDER BY u
     ON CONFLICT (thread_id, user_id) DO UPDATE
       SET left_at = NULL,
           joined_at = now() AT TIME ZONE 'UTC',
           updated_at = now() AT TIME ZONE 'UTC'
       WHERE thread_participants.left_at IS NOT NULL
