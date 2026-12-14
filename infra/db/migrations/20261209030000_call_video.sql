-- Modify "call_presence" table
ALTER TABLE "call_presence" ADD COLUMN "video_capable" boolean NOT NULL DEFAULT false, ADD COLUMN "is_video_on" boolean NOT NULL DEFAULT false, ADD COLUMN "is_screen_sharing" boolean NOT NULL DEFAULT false;
