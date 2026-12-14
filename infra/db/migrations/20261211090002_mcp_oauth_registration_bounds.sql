ALTER TABLE mcp_oauth_clients ADD COLUMN allows_refresh boolean NOT NULL DEFAULT false;
ALTER TABLE mcp_oauth_credentials ALTER COLUMN refresh_hash DROP NOT NULL;
CREATE TABLE mcp_oauth_registration_capacity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  used integer NOT NULL CHECK (used BETWEEN 0 AND 100000)
);
INSERT INTO mcp_oauth_registration_capacity (used) SELECT count(*)::integer FROM mcp_oauth_clients;
