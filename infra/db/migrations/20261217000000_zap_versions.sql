-- Create "zap_versions" table
CREATE TABLE "zap_versions" (
  "app_id" text NOT NULL,
  "id" text NOT NULL,
  "label" text NOT NULL,
  "definition" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "reviewed_at" timestamptz NULL,
  PRIMARY KEY ("app_id", "id"),
  CONSTRAINT "zap_versions_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "zap_versions_status_check" CHECK (status = ANY (ARRAY['draft'::text, 'pending'::text, 'approved'::text, 'rejected'::text]))
);
-- Create "zap_consents" table
CREATE TABLE "zap_consents" (
  "app_id" text NOT NULL,
  "version_id" text NOT NULL,
  "user_id" text NOT NULL,
  PRIMARY KEY ("app_id", "version_id", "user_id"),
  CONSTRAINT "zap_consents_app_id_version_id_fkey" FOREIGN KEY ("app_id", "version_id") REFERENCES "zap_versions" ("app_id", "id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "zap_consents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION
);
-- Create index "zap_consents_user_id_idx" to table: "zap_consents"
CREATE INDEX "zap_consents_user_id_idx" ON "zap_consents" ("user_id");
-- Create "zap_releases" table
CREATE TABLE "zap_releases" (
  "app_id" text NOT NULL,
  "version_id" text NOT NULL,
  "installation_revision" integer NOT NULL,
  release_id uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY ("app_id"),
  CONSTRAINT "zap_releases_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "zap_releases_app_id_version_id_fkey" FOREIGN KEY ("app_id", "version_id") REFERENCES "zap_versions" ("app_id", "id") ON UPDATE NO ACTION ON DELETE NO ACTION
);
