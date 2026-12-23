-- Run as a trusted non-login owner. No inherited privileges or CREATE on public.
\set ON_ERROR_STOP on
REVOKE ALL ON channel_notifications, notification_events, users, channels, messages,
 channel_user, user_channel_notification_settings, user_event_settings, call_invites,
 call_rooms, attachments, home_posts, apns_subscriptions, push_subscriptions,
 apns_revocations, apns_revocation_capacity, notify_jobs FROM zoo_notify_worker;
GRANT USAGE ON SCHEMA public TO zoo_notify_worker;

GRANT USAGE ON SCHEMA notify_private TO zoo_notify_worker;
REVOKE ALL ON notify_private.delivery FROM zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.lag_seconds() TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.claim_call(text) TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.claim(text) TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.target(text,text) TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.begin_send(text,text,text) TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.cleanup(text,text) TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.skip(text,text) TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.finish(text,text,text) TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.prepare_failed(text,text) TO zoo_notify_worker;
GRANT EXECUTE ON FUNCTION notify_private.invalidate(text,text,timestamp) TO zoo_notify_worker;
