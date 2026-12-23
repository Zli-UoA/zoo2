-- atlas:txmode none

CREATE INDEX CONCURRENTLY idx_messages_import_mentions ON messages USING gin (
  public.slack_mention_keys(import_team_id,content || E'\n' || COALESCE(components,''))
) WITH (fastupdate=off) WHERE import_version IS NOT NULL;
