WITH device AS MATERIALIZED (
 SELECT user_id, revocation_hash FROM apns_subscriptions WHERE id=$2
) SELECT json_build_object(
    'type', 'call_invite', 'invite_id', i.id::text, 'channel_id', i.channel_id,
    'user_id', i.invitee_id, 'inviter_id', i.inviter_id,
    'caller_name', left(COALESCE(NULLIF(actor.display_name,''),actor.user_name),120),
    'expires_at', to_char(i.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'aps', json_build_object('content-available',1))::text
 FROM call_invites i
 JOIN device s ON s.user_id=i.invitee_id AND s.revocation_hash=$3
 JOIN users u ON u.id=i.invitee_id AND NOT u.is_deactivated
 JOIN users actor ON actor.id=i.inviter_id AND NOT actor.is_deactivated
 JOIN channels c ON c.id=i.channel_id AND c.deleted_at IS NULL AND c.archive_at IS NULL
 WHERE i.id=$1::uuid AND i.status='pending' AND i.expires_at>clock_timestamp()
   AND (NOT c.is_private AND NOT c.is_dm AND NOT u.is_guest OR EXISTS(
       SELECT 1 FROM channel_user WHERE user_id=u.id AND channel_id=c.id))
   AND NOT EXISTS(SELECT 1 FROM user_event_settings WHERE user_id=u.id AND dnd_until>now())
   AND (NOT $4::bool OR NOT EXISTS(
       SELECT 1 FROM call_rooms r WHERE r.channel_id=c.id AND r.mode='sfu'))
