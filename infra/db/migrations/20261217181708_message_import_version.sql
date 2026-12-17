-- Modify "messages" table
ALTER TABLE "messages" ADD COLUMN "import_version" numeric NULL;
-- Create index "idx_messages_import_mentions" to table: "messages"
CREATE INDEX "idx_messages_import_mentions" ON "messages" USING GIN ((((content || '
'::text) || COALESCE(components, ''::text))) gin_bigm_ops) WHERE (import_version IS NOT NULL);
