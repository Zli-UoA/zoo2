CREATE TABLE mcp_oauth_clients (
  id text PRIMARY KEY,
  redirect_uris text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE mcp_oauth_grants (
  code_hash text PRIMARY KEY,
  client_id text NOT NULL REFERENCES mcp_oauth_clients(id),
  user_id text NOT NULL REFERENCES users(id),
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  resource text NOT NULL,
  scopes text NOT NULL,
  code_expires_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  rotations integer NOT NULL DEFAULT 0
);
CREATE INDEX mcp_oauth_grants_client ON mcp_oauth_grants(client_id);
CREATE INDEX mcp_oauth_grants_user ON mcp_oauth_grants(user_id);
CREATE TABLE mcp_oauth_credentials (
  access_hash text PRIMARY KEY,
  refresh_hash text UNIQUE NOT NULL,
  grant_hash text NOT NULL REFERENCES mcp_oauth_grants(code_hash),
  expires_at timestamptz NOT NULL,
  rotated_at timestamptz
);
CREATE INDEX mcp_oauth_credentials_grant ON mcp_oauth_credentials(grant_hash);
