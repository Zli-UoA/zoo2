#[allow(dead_code)]
pub const INSERT_TEST_CALL_INVITE: &str = "INSERT INTO call_invites(id,inviter_id,invitee_id,channel_id,expires_at) VALUES($1::text::uuid,$1,$1,$1,now()+interval '1 hour')";
#[allow(dead_code)]
pub const ACCEPT_TEST_CALL_INVITE: &str =
    "UPDATE call_invites SET status='accepted' WHERE id=$1::text::uuid";
#[allow(dead_code)]
pub const INSERT_ACCEPTED_TEST_CALL_INVITE: &str = "INSERT INTO call_invites(id,inviter_id,invitee_id,channel_id,status,expires_at) VALUES($1::text::uuid,$1,$1,$1,'accepted',now()+interval '1 hour')";
#[allow(dead_code)]
pub const SHORTEN_TEST_CALL_INVITE: &str = "UPDATE call_invites SET expires_at=clock_timestamp()+interval '5.5 seconds' WHERE id=$1::text::uuid";
#[allow(dead_code)]
pub const CANCEL_TEST_CALL_INVITE: &str =
    "UPDATE call_invites SET status='cancelled' WHERE id=$1::text::uuid";
#[allow(dead_code)]
pub const CHANGE_TEST_CALL_INVITEE: &str =
    "UPDATE call_invites SET invitee_id='other-'||$1 WHERE id=$1::text::uuid";
#[allow(dead_code)]
pub const RESTORE_TEST_CALL_INVITEE: &str =
    "UPDATE call_invites SET invitee_id=$1 WHERE id=$1::text::uuid";
#[allow(dead_code)]
pub const INSERT_SWEEP_TEST_PRESENCE: &str = "INSERT INTO call_presence(channel_id,session_id,user_id,user_name,display_name,joined_at,expires_at) VALUES($1,gen_random_uuid(),$1,$1,$1,'now',now()+interval '1 hour')";
#[allow(dead_code)]
pub const INSERT_SWEEP_TEST_INVITES: &str = "INSERT INTO call_invites(channel_id,inviter_id,invitee_id,status,expires_at) SELECT $1,$1,$1,s,now()+interval '1 hour' FROM (VALUES('accepted'),('pending')) t(s)";
