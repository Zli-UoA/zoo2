#[allow(dead_code)]
pub const INSERT_TEST_USER: &str =
    "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'test')";
#[allow(dead_code)]
pub const INSERT_PRIVATE_TEST_CHANNEL: &str =
    "INSERT INTO channels(id,channel_name,created_user_id,is_private) VALUES($1,$1,$1,true)";
#[allow(dead_code)]
pub const ADD_TEST_CHANNEL_MEMBER: &str =
    "INSERT INTO channel_user(user_id,channel_id,joined_at) VALUES($1,$1,now())";
#[allow(dead_code)]
pub const INSERT_TEST_MESSAGE: &str =
    "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$1,$1,'test')";
#[allow(dead_code)]
pub const UPSERT_TEST_DND: &str = "INSERT INTO user_event_settings(user_id,dnd_until) VALUES($1,now()+interval '1 hour') ON CONFLICT(user_id) DO UPDATE SET dnd_until=EXCLUDED.dnd_until";
#[allow(dead_code)]
pub const CLEAR_TEST_DND: &str = "UPDATE user_event_settings SET dnd_until=NULL WHERE user_id=$1";
#[allow(dead_code)]
pub const UPDATE_TEST_FORWARD: &str =
    "UPDATE messages SET forwarded_message_ids='[1]',content=repeat(' ',240)||$2 WHERE id=$1";
#[allow(dead_code)]
pub const CLEAR_TEST_FORWARD: &str =
    "UPDATE messages SET forwarded_message_ids=NULL,content='test' WHERE id=$1";
#[allow(dead_code)]
pub const RENAME_TEST_USER: &str = "UPDATE users SET display_name='renamed' WHERE id=$1";
#[allow(dead_code)]
pub const RESTORE_TEST_USER_NAME: &str = "UPDATE users SET display_name='test' WHERE id=$1";
#[allow(dead_code)]
pub const ENABLE_TEST_DND: &str =
    "UPDATE user_event_settings SET dnd_until=now()+interval '1 hour' WHERE user_id=$1";
#[allow(dead_code)]
pub const SOFT_DELETE_TEST_MESSAGE: &str = "UPDATE messages SET deleted_at=now() WHERE id=$1";
#[allow(dead_code)]
pub const REMOVE_TEST_CHANNEL_MEMBER: &str = "DELETE FROM channel_user WHERE user_id=$1";
#[allow(dead_code)]
pub const INSERT_APNS_TEST_USER: &str =
    "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'APNs test')";
#[allow(dead_code)]
pub const DELETE_TEST_USER: &str = "DELETE FROM users WHERE id=$1";
#[allow(dead_code)]
pub const INSERT_PRIVATE_TEST_DM: &str = "INSERT INTO channels(id,channel_name,created_user_id,is_private,is_dm) VALUES($1,$1,$1,true,true)";
#[allow(dead_code)]
pub const INSERT_TTL_TEST_USER: &str =
    "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'ttl')";
#[allow(dead_code)]
pub const INSERT_FCM_TEST_USER: &str =
    "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'fcm')";
#[allow(dead_code)]
pub const SET_TEST_CHANNEL_DM: &str = "UPDATE channels SET is_dm=$2::text::boolean WHERE id=$1";
#[allow(dead_code)]
pub const INSERT_TEST_CALLER_AND_BYSTANDER: &str = "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'private caller'),('other-'||$1,'other-'||$1,'other')";
#[allow(dead_code)]
pub const INSERT_PRIVATE_TEST_MESSAGE: &str =
    "INSERT INTO messages(id,user_id,channel_id,content) VALUES($1,$1,$1,'private message')";
#[allow(dead_code)]
pub const DELETE_TEST_CHANNEL_SOFTLY: &str = "UPDATE channels SET deleted_at=now() WHERE id=$1";
#[allow(dead_code)]
pub const INSERT_SWEEP_TEST_USER: &str =
    "INSERT INTO users(id,user_name,display_name) VALUES($1,$1,'sweep')";
#[allow(dead_code)]
pub const DELETE_TEST_CHANNEL: &str = "DELETE FROM channels WHERE id=$1";

#[allow(dead_code)]
pub const INSERT_TEST_REPLY: &str = "INSERT INTO messages(id,user_id,channel_id,content,parent_id) VALUES($1||'-reply',$1,$1,'reply',$1)";
#[allow(dead_code)]
pub const READ_TEST_MESSAGE: &str = "INSERT INTO channel_read_states(user_id,channel_id,last_read_at) SELECT $1,$1,created_at FROM messages WHERE id=$1";
#[allow(dead_code)]
pub const SET_TEST_AVATAR: &str =
    "UPDATE users SET avatar_url='https://example.org/avatar' WHERE id=$1";
#[allow(dead_code)]
pub const MARK_TEST_CHANNEL_SENSITIVE: &str = "UPDATE channels SET is_nsfw=true WHERE id=$1";
