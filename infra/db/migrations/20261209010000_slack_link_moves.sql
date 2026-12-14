-- Create "slack_link_moves" table
CREATE TABLE "slack_link_moves" (
  "team_id" text NOT NULL,
  "slack_user_id" text NOT NULL,
  "user_id" text NOT NULL,
  "linked_at" timestamptz NOT NULL DEFAULT now(),
  "cursors" jsonb NULL,
  "available_at" timestamptz NOT NULL DEFAULT now(),
  "lease_until" timestamptz NULL,
  "attempts" integer NOT NULL DEFAULT 0,
  "last_error" text NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("team_id", "slack_user_id"),
  CONSTRAINT "slack_link_moves_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);
-- Create index "idx_slack_link_moves_user_id" to table: "slack_link_moves"
CREATE INDEX "idx_slack_link_moves_user_id" ON "slack_link_moves" ("user_id");
