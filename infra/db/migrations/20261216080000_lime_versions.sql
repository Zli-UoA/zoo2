-- Create "lime_versions" table
CREATE TABLE "lime_versions" (
  "app_id" text NOT NULL,
  "id" text NOT NULL,
  "label" text NOT NULL,
  "definition" text NOT NULL,
  "status" text NOT NULL DEFAULT 'draft',
  "reviewed_at" timestamptz NULL,
  PRIMARY KEY ("app_id", "id"),
  CONSTRAINT "lime_versions_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "lime_versions_status_check" CHECK (status = ANY (ARRAY['draft'::text, 'pending'::text, 'approved'::text, 'rejected'::text]))
);
-- Create "lime_consents" table
CREATE TABLE "lime_consents" (
  "app_id" text NOT NULL,
  "version_id" text NOT NULL,
  "user_id" text NOT NULL,
  PRIMARY KEY ("app_id", "version_id", "user_id"),
  CONSTRAINT "lime_consents_app_id_version_id_fkey" FOREIGN KEY ("app_id", "version_id") REFERENCES "lime_versions" ("app_id", "id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "lime_consents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION
);
-- Create index "lime_consents_user_id_idx" to table: "lime_consents"
CREATE INDEX "lime_consents_user_id_idx" ON "lime_consents" ("user_id");
-- Create "lime_releases" table
CREATE TABLE "lime_releases" (
  "app_id" text NOT NULL,
  "version_id" text NOT NULL,
  "installation_revision" integer NOT NULL,
  PRIMARY KEY ("app_id"),
  CONSTRAINT "lime_releases_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES "apps" ("id") ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT "lime_releases_app_id_version_id_fkey" FOREIGN KEY ("app_id", "version_id") REFERENCES "lime_versions" ("app_id", "id") ON UPDATE NO ACTION ON DELETE NO ACTION
);
