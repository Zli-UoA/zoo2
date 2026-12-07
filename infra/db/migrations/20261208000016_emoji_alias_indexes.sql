-- atlas:txmode none

CREATE INDEX CONCURRENTLY workspace_emojis_aliases_idx ON workspace_emojis USING gin (aliases);
CREATE INDEX CONCURRENTLY shared_emojis_aliases_idx ON shared_emojis USING gin (aliases);
