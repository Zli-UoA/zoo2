-- atlas:txmode none

SET lock_timeout = '3s';
SET statement_timeout = '15min';

-- Continue to accept sign-ins while the lookup index is built.
CREATE INDEX CONCURRENTLY "idx_user_identities_user_issuer" ON "user_identities" ("user_id", "iss");

RESET statement_timeout;
RESET lock_timeout;
