CREATE TABLE apub_post_reaction_emojis (
  post_id text PRIMARY KEY REFERENCES apub_remote_posts(id) ON DELETE CASCADE,
  emojis jsonb NOT NULL CHECK (jsonb_typeof(emojis) = 'array' AND jsonb_array_length(emojis) <= 128)
);
