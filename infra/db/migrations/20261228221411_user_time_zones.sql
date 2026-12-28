-- Create "user_time_zones" table
CREATE TABLE "user_time_zones" (
  "user_id" text NOT NULL,
  "time_zone" text NOT NULL,
  "automatic" boolean NOT NULL DEFAULT true,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id"),
  CONSTRAINT "user_time_zones_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT "user_time_zones_time_zone_check" CHECK ((time_zone <> ''::text) AND (length(time_zone) <= 64))
);
