-- Apply as owner after creating an unprivileged, non-inheriting login role.
GRANT USAGE ON SCHEMA public TO zoo_notify_worker;
GRANT SELECT, DELETE, UPDATE (ready_at, lease, outcome) ON notify_jobs TO zoo_notify_worker;
GRANT SELECT, DELETE ON apns_subscriptions, push_subscriptions TO zoo_notify_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON apns_revocations TO zoo_notify_worker;
GRANT SELECT, UPDATE (records) ON apns_revocation_capacity TO zoo_notify_worker;
GRANT SELECT ON channel_notifications TO zoo_notify_worker;
GRANT SELECT (id,user_id,channel_id,message_id,actor_id,message_deleted,notification_type) ON notification_events TO zoo_notify_worker;
GRANT SELECT (id,user_name,display_name,is_bot,created_at,updated_at,is_guest,is_deactivated,avatar_url) ON users TO zoo_notify_worker;
GRANT SELECT (id,channel_name,description,created_user_id,is_private,is_nsfw,is_dm,created_at,updated_at,archive_at,deleted_at,encrypted,membership_epoch) ON channels TO zoo_notify_worker;
GRANT SELECT (id,user_id,channel_id,content,card,components,apub,apub_visibility,created_at,updated_at,deleted_at,parent_id,mcp_app_name,ciphertext,epoch,revision,message_kind,forwarded_message_ids) ON messages TO zoo_notify_worker;
GRANT SELECT (user_id,channel_id) ON channel_user TO zoo_notify_worker;
GRANT SELECT (user_id,channel_id,notification_level) ON user_channel_notification_settings TO zoo_notify_worker;
GRANT SELECT (user_id,dnd_until) ON user_event_settings TO zoo_notify_worker;
GRANT SELECT (id,invitee_id,inviter_id,channel_id,status,expires_at) ON call_invites TO zoo_notify_worker;
GRANT SELECT (channel_id,mode) ON call_rooms TO zoo_notify_worker;
GRANT SELECT (id,message_id,channel_id,is_sensitive,file_size,content_type,created_at) ON attachments TO zoo_notify_worker;
GRANT SELECT (id,channel_id,deleted_at) ON home_posts TO zoo_notify_worker;
