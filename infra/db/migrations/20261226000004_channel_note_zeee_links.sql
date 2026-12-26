SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

-- Create "channel_note_zeee_links" table
CREATE TABLE "channel_note_zeee_links" (
  "note_id" text NOT NULL,
  "channel_id" text NOT NULL,
  "page_id" uuid NOT NULL,
  "identity_id" text NOT NULL,
  "synced_version" integer NOT NULL,
  "next_sync_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "attempt" uuid NULL,
  "failed" boolean NOT NULL DEFAULT false,
  PRIMARY KEY ("note_id"),
  CONSTRAINT "channel_note_zeee_links_channel_id_page_id_key" UNIQUE ("channel_id", "page_id"),
  CONSTRAINT "channel_note_zeee_links_identity_id_fkey" FOREIGN KEY ("identity_id") REFERENCES "user_identities" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "channel_note_zeee_links_note_id_fkey" FOREIGN KEY ("note_id") REFERENCES "channel_notes" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "channel_note_zeee_links_synced_version_check" CHECK (synced_version > 0)
);
-- Create index "idx_channel_note_zeee_due" to table: "channel_note_zeee_links"
CREATE INDEX "idx_channel_note_zeee_due" ON "channel_note_zeee_links" ("next_sync_at", "note_id");
-- Create index "idx_channel_note_zeee_identity" to table: "channel_note_zeee_links"
CREATE INDEX "idx_channel_note_zeee_identity" ON "channel_note_zeee_links" ("identity_id");
