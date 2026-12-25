-- Apply as the object owner after provisioning an unprivileged role.
-- Kept separate from Atlas so existing installations need no new roles.
BEGIN;
GRANT USAGE ON SCHEMA public TO zoo_federation_worker;
GRANT SELECT (id, user_name, display_name, avatar_url, is_bot) ON public.users TO zoo_federation_worker;
-- routes::home_images::decorate checks channel sensitivity and resolves missing media.
GRANT SELECT (id, is_nsfw, is_private, is_dm, deleted_at) ON public.channels TO zoo_federation_worker;
GRANT SELECT (id, channel_id, deleted_at) ON public.home_posts TO zoo_federation_worker;
GRANT SELECT (id, message_id, file_name, content_type, created_at, width, height, blurhash, is_sensitive)
    ON public.attachments TO zoo_federation_worker;
GRANT SELECT ON public.display_workspace_emojis, public.apub_profiles, public.apub_follows TO zoo_federation_worker;
GRANT SELECT, DELETE, UPDATE (queued_at) ON public.apub_actor_updates TO zoo_federation_worker;
GRANT SELECT, INSERT ON public.apub_keys TO zoo_federation_worker;
GRANT SELECT, INSERT (id, user_id, actor_id, payload),
    UPDATE (lease_until, attempts, delivered_at, failed, last_status, next_attempt_at)
    ON public.apub_deliveries TO zoo_federation_worker;
GRANT SELECT (delivery_id, ready_at, sequence) ON public.apub_delivery_heads TO zoo_federation_worker;
GRANT SELECT, INSERT (id, inbox, followers_url, user_name, display_name, key_id, public_key, emojis, avatar, summary),
    UPDATE (inbox, followers_url, user_name, display_name, key_id, public_key, emojis, avatar, summary, fetched_at)
    ON public.apub_actors TO zoo_federation_worker;
-- sync_federated_actor_display trigger
GRANT INSERT (kind, target) ON public.display_refresh_queue TO zoo_federation_worker;
GRANT SELECT (emoji) ON public.apub_reactions TO zoo_federation_worker;
GRANT SELECT, DELETE, INSERT (id, url), UPDATE (last_seen_at) ON public.apub_emoji_images TO zoo_federation_worker;
GRANT SELECT, DELETE, UPDATE (available_at, lease_id, image_retry_counts)
    ON public.apub_media_blurhash_queue TO zoo_federation_worker;
GRANT SELECT ON public.apub_queue_radix TO zoo_federation_worker;
GRANT SELECT, UPDATE (media) ON public.apub_remote_posts TO zoo_federation_worker;
-- ZAP's existing authorization and revocation checks on the mTLS listener.
GRANT SELECT (is_deactivated) ON public.users TO zoo_federation_worker;
GRANT SELECT (id, status, revision) ON public.apps TO zoo_federation_worker;
GRANT SELECT (app_id, active, scopes, revision, authorized_at)
    ON public.app_installations TO zoo_federation_worker;
GRANT SELECT (app_id, version_id, release_id, installation_revision)
    ON public.zap_releases TO zoo_federation_worker;
GRANT SELECT (app_id, id, status, manifest, definition)
    ON public.zap_versions TO zoo_federation_worker;
GRANT SELECT (app_id, version_id, user_id, xmin)
    ON public.zap_consents TO zoo_federation_worker;
COMMIT;
