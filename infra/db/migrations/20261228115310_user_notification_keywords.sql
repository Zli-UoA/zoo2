-- Create "user_notification_keywords" table
CREATE TABLE "user_notification_keywords" (
  "user_id" text NOT NULL,
  "keywords" jsonb NOT NULL,
  PRIMARY KEY ("user_id"),
  CONSTRAINT "user_notification_keywords_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "user_notification_keywords_keywords_check" CHECK ((jsonb_array_length(keywords) >= 1) AND (jsonb_array_length(keywords) <= 10))
);
