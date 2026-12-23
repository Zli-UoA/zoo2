CREATE OR REPLACE FUNCTION app_event_access(installation text,scope_name text,channel text,subject text,departed text DEFAULT NULL,terminal boolean DEFAULT false,event_name text DEFAULT NULL,actor text DEFAULT NULL) RETURNS text LANGUAGE sql STABLE AS $$
 -- PostgreSQL can stop the materialized CTE after the first eligible Bot.
 -- If none exists, reuse the candidates already examined for the delegated fallback.
 WITH eligible AS MATERIALIZED (
 SELECT identity.user_id,identity.bot FROM app_installations i JOIN apps a ON a.id=i.app_id
 CROSS JOIN LATERAL (
  SELECT a.bot_user_id AS user_id,true AS bot
  UNION ALL
  SELECT t.user_id,false FROM app_credentials t JOIN users u ON u.id=t.user_id
   WHERE t.installation_id=i.id AND t.revoked_at IS NULL AND t.expires_at>now() AND NOT u.is_deactivated
   -- Without a subject, membership or departure already qualifies the Bot.
   -- Only public channels:read can admit a delegate but exclude a guest Bot.
   AND (subject IS NOT NULL OR scope_name='channels:read'
        AND EXISTS(SELECT 1 FROM users b WHERE b.id=a.bot_user_id AND b.is_guest))
   AND t.scopes::jsonb <@ i.scopes::jsonb AND (scope_name IS NULL OR t.scopes::jsonb ? scope_name)
 ) identity
 WHERE i.id=installation AND ((i.active AND a.status='installed' AND a.deleted_at IS NULL) OR terminal AND scope_name IS NULL)
 AND (scope_name IS NULL OR i.scopes::jsonb ? scope_name)
 AND (subject IS NULL OR identity.user_id=subject)
 AND (channel IS NULL OR EXISTS(SELECT 1 FROM channels c WHERE c.id=channel
  AND (c.deleted_at IS NULL OR terminal)
  AND (EXISTS(SELECT 1 FROM channel_user bot WHERE bot.channel_id=c.id AND bot.user_id=a.bot_user_id)
   OR departed=a.bot_user_id
   OR scope_name='channels:read' AND NOT c.is_private AND NOT c.is_dm AND subject IS NULL)
  AND (identity.user_id=departed OR scope_name='channels:read' AND NOT c.is_private AND NOT c.is_dm AND NOT EXISTS(SELECT 1 FROM users WHERE id=identity.user_id AND is_guest) OR EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=identity.user_id)))
  OR identity.bot AND subject IS NULL AND NOT terminal
   AND event_name IN('app.mentioned','command.invoked','shortcut.invoked','action.invoked','view.submitted','options.requested')
   AND app_addressed_access(i.id,channel,actor,event_name))
 )
 SELECT COALESCE((SELECT user_id FROM eligible WHERE bot LIMIT 1),
                 (SELECT user_id FROM eligible WHERE NOT bot LIMIT 1))
$$;
