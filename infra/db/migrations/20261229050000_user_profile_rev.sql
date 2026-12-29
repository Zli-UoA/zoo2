-- Modify "users" table
ALTER TABLE "users" ADD COLUMN "profile_rev" bigint NOT NULL DEFAULT 0;
-- A revision bump alone (a save with unchanged values) is not a user change for Apps.
CREATE OR REPLACE FUNCTION app_user_events() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb:=jsonb_build_object('id',NEW.id,'user_name',NEW.user_name,'display_name',NEW.display_name,'is_bot',NEW.is_bot,'app_id',NEW.app_id,'avatar_url',NEW.avatar_url,'guest_kind',NEW.guest_kind,'status_text',NEW.status_text,'status_emoji',NEW.status_emoji,'status_expires_at',NEW.status_expires_at,'profile_fields',NEW.profile_fields::jsonb);
BEGIN
 IF TG_OP='INSERT' AND NOT NEW.is_bot THEN PERFORM app_emit('user.joined',data,NEW.id);
 ELSIF TG_OP='UPDATE' THEN
  IF NEW.is_bot AND OLD.app_id IS NULL AND NEW.app_id IS NOT NULL THEN PERFORM app_emit('bot.added',data,NEW.id);
  ELSIF (to_jsonb(NEW)-'updated_at'-'profile_rev') IS DISTINCT FROM (to_jsonb(OLD)-'updated_at'-'profile_rev') THEN
   PERFORM app_emit(CASE WHEN NEW.is_bot THEN 'bot.changed' ELSE 'user.changed' END,data,NEW.id);
  END IF;
  IF NOT NEW.is_bot AND (NEW.display_name,NEW.user_name,NEW.avatar_url,NEW.profile_fields) IS DISTINCT FROM (OLD.display_name,OLD.user_name,OLD.avatar_url,OLD.profile_fields) THEN PERFORM app_emit('user.profile_changed',data,NEW.id);END IF;
  IF (NEW.status_text,NEW.status_emoji,NEW.status_expires_at) IS DISTINCT FROM (OLD.status_text,OLD.status_emoji,OLD.status_expires_at) THEN PERFORM app_emit('user.status_changed',data,NEW.id);END IF;
  IF OLD.guest_kind<>NEW.guest_kind THEN PERFORM app_emit('user.guest_status_changed',data||jsonb_build_object('previous_guest_kind',OLD.guest_kind),NEW.id);END IF;
 END IF;RETURN NULL;
END $$;
