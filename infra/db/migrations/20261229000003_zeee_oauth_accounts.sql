SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Create "zeee_oauth_accounts" table
CREATE TABLE "zeee_oauth_accounts" ("identity_id" text NOT NULL, "state_hash" text NULL, "pending" text NULL, "pending_until" timestamptz NULL, "revision" uuid NOT NULL, "credentials" text NULL, "expires_at" timestamptz NULL, "refreshing_until" timestamptz NULL, PRIMARY KEY ("identity_id"), CONSTRAINT "zeee_oauth_accounts_state_hash_key" UNIQUE ("state_hash"), CONSTRAINT "zeee_oauth_accounts_identity_id_fkey" FOREIGN KEY ("identity_id") REFERENCES "user_identities" ("id") ON UPDATE NO ACTION ON DELETE CASCADE);
