ALTER TABLE mcp_oauth_clients ADD COLUMN display_name varchar(80) NOT NULL DEFAULT 'MCP';
ALTER TABLE mcp_oauth_credentials ADD COLUMN retain_until timestamptz NOT NULL DEFAULT (now() + interval '30 days');
CREATE INDEX mcp_oauth_credentials_expiry ON mcp_oauth_credentials(retain_until, access_hash);
CREATE INDEX mcp_oauth_grants_expiry ON mcp_oauth_grants(expires_at, code_hash);
CREATE INDEX mcp_oauth_clients_expiry ON mcp_oauth_clients(expires_at, id);
