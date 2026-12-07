CREATE TABLE user_oidc_names (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name varchar(255) NOT NULL
);
