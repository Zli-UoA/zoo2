//! 通話の招待 (呼び出し)。仕組みは docs/calls.md。
//!
//! 招待は `call_invites` の行で、`pending` の間だけ呼び出し中。応答・拒否・取り消し・不在で終わる。
//! 呼ばれた人には Electric の shape（`/api/shapes/call_invites`）と Web Push で届ける。

use crate::{Error, call_sfu::CallSfu, calls::MAX_CALL_PARTICIPANTS};
use serde::{Deserialize, de::DeserializeOwned};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize)]
pub struct Invite {
    pub id: String,
    pub channel_id: String,
    pub inviter_id: String,
    pub invitee_id: String,
}

/// 応答（`accept`）してから通話に入るまで、席を保持する秒数。応答の API のあと、マイクの許可などで
/// 入室まで時間がかかっても、別の人に席を取られないようにする。
const ACCEPTED_SEAT_HOLD_SECONDS: u32 = 60;

pub const PENDING_INVITATION_SQL: &str = "SELECT i.id::text FROM call_invites i
 JOIN users u ON u.id=i.invitee_id AND NOT u.is_deactivated
 JOIN channels c ON c.id=i.channel_id AND c.deleted_at IS NULL AND c.archive_at IS NULL
 WHERE i.id=$1::uuid AND i.invitee_id=$2 AND i.status='pending' AND i.expires_at>clock_timestamp()
   AND (NOT c.is_private AND NOT c.is_dm AND NOT u.is_guest OR EXISTS(
       SELECT 1 FROM channel_user WHERE user_id=u.id AND channel_id=c.id))";

pub async fn pending(db: &mut toasty::Db, actor: &str, id: Uuid) -> Result<bool, Error> {
    let rows = toasty::sql::query(PENDING_INVITATION_SQL)
        .bind(id.to_string())
        .bind(actor)
        .exec(db)
        .await?;
    Ok(!rows.is_empty())
}

/// 席を予約している招待の条件（招待の別名は `i`）。呼び出し中、または応答してから日が浅くて、
/// まだ入室していない人。入室済みの人は、在室の人数に数えるので、ここでは数えない。
pub(crate) fn reserved_seat_condition() -> String {
    format!(
        "((i.status = 'pending' AND i.expires_at > statement_timestamp())
           OR (i.status = 'accepted'
               AND i.joined_at IS NULL
               AND i.responded_at > statement_timestamp() - interval '{ACCEPTED_SEAT_HOLD_SECONDS} seconds'))
         AND NOT EXISTS (
             SELECT 1 FROM call_presence p
             WHERE p.channel_id = i.channel_id AND p.user_id = i.invitee_id
               AND p.expires_at > statement_timestamp())"
    )
}

/// 1 回の招待で呼べる人数の上限（通話の定員から、呼ぶ本人を除いた数）。
const MAX_INVITEES_PER_REQUEST: usize = MAX_CALL_PARTICIPANTS - 1;
/// 重複を含めた、1 回の要求の `user_ids` の上限。
const MAX_USER_IDS_PER_REQUEST: usize = 50;

const RETURNING_INVITE: &str = "RETURNING json_build_object(
    'id', id, 'channel_id', channel_id, 'inviter_id', inviter_id, 'invitee_id', invitee_id)::text";

fn parse_rows<T: DeserializeOwned>(rows: Vec<toasty::stmt::Value>) -> Vec<T> {
    rows.into_iter()
        .filter_map(|row| {
            if let toasty::stmt::Value::Record(rec) = row
                && let Some(toasty::stmt::Value::String(json)) = rec.fields.into_iter().next()
            {
                serde_json::from_str::<T>(&json).ok()
            } else {
                None
            }
        })
        .collect()
}

/// DM で、空の部屋に最初に入った人が、相手（DM の他のメンバー）を呼ぶ。すでに通話に入っている人は呼ばない。
/// グループ DM でも、通話の空きの数までしか呼ばない。
pub async fn dm_invitees(
    db: &mut toasty::Db,
    channel_id: &str,
    inviter_id: &str,
) -> Result<Vec<String>, Error> {
    let rows = toasty::sql::query(
        "SELECT user_id FROM channel_user WHERE channel_id = $1 AND user_id <> $2 ORDER BY user_id",
    )
    .bind(channel_id.to_string())
    .bind(inviter_id.to_string())
    .exec(db)
    .await?;
    let members: Vec<String> = rows
        .into_iter()
        .filter_map(|row| match row {
            toasty::stmt::Value::Record(rec) => match rec.fields.into_iter().next() {
                Some(toasty::stmt::Value::String(id)) => Some(id),
                _ => None,
            },
            _ => None,
        })
        .collect();
    Ok(members)
}

/// 招待を作る。空きの数（定員 - 在室 - 呼び出し中）までしか作らず、1 回の要求の中でも累積させる。
///
/// 空きの確認から挿入までを、チャンネル行のロック（通話への参加と同じ）の下で行い、同時の要求や
/// 入室と直列化する。そうしないと、別々の相手への 2 件の要求が同じ空きを読んで、定員を超える。
/// 呼べないユーザー（bot・無効化）、すでに入室している人、すでに呼び出し中の人は、数える前に除く。
pub async fn insert_invites(
    tx: &mut toasty::Transaction<'_>,
    sfu: Option<&CallSfu>,
    ttl_seconds: u32,
    channel_id: &str,
    inviter_id: &str,
    invitee_ids: &[String],
) -> Result<Vec<Invite>, Error> {
    let ids_json = serde_json::json!(invitee_ids).to_string();
    toasty::sql::query("SELECT 1 FROM channels WHERE id = $1 FOR UPDATE")
        .bind(channel_id.to_string())
        .exec(&mut *tx)
        .await?;
    let reserved = reserved_seat_condition();
    // SFU モードの部屋は定員が大きい（docs/calls-sfu.md）。
    let capacity = crate::calls::room_capacity_sql(sfu);
    let rows = toasty::sql::query(format!(
        "WITH slots AS (
             SELECT greatest(0, {capacity}
               - (SELECT count(*) FROM call_presence
                  WHERE channel_id = $1 AND expires_at > statement_timestamp())
               - (SELECT count(*) FROM call_invites i
                  WHERE i.channel_id = $1 AND {reserved}))::int AS n
         ),
         candidates AS (
             SELECT u.id AS user_id, row_number() OVER (ORDER BY u.id) AS rn
             FROM users u
             WHERE u.id IN (SELECT jsonb_array_elements_text($3::jsonb))
               AND NOT u.is_bot AND NOT u.is_deactivated
               AND NOT EXISTS (
                   SELECT 1 FROM call_presence p
                   WHERE p.channel_id = $1 AND p.user_id = u.id
                     AND p.expires_at > statement_timestamp())
               AND NOT EXISTS (
                   SELECT 1 FROM call_invites i
                   WHERE i.channel_id = $1 AND i.invitee_id = u.id
                     AND (i.status = 'pending'
                          OR (i.status = 'accepted' AND i.joined_at IS NULL
                              AND i.responded_at > statement_timestamp()
                                  - interval '{ACCEPTED_SEAT_HOLD_SECONDS} seconds')))
         )
         INSERT INTO call_invites (channel_id, inviter_id, invitee_id, expires_at)
         SELECT $1::text, $2::text, candidates.user_id,
                statement_timestamp() + interval '{ttl_seconds} seconds'
         FROM candidates, slots WHERE candidates.rn <= slots.n
         ON CONFLICT (channel_id, invitee_id) WHERE status = 'pending' DO NOTHING
         {RETURNING_INVITE}"
    ))
    .bind(channel_id.to_string())
    .bind(inviter_id.to_string())
    .bind(ids_json)
    .exec(&mut *tx)
    .await?;
    let created: Vec<Invite> = parse_rows(rows);
    Ok(created)
}

#[derive(Debug, Deserialize)]
struct JoinedInvite {
    id: String,
    channel_id: String,
    inviter_id: String,
    invitee_id: String,
    /// 入室より前は、まだ呼び出し中だった（応答の通知を、他の端末で閉じる必要がある）。
    was_pending: bool,
}

/// 呼ばれた人が通話に入ったら、その人の招待を `accepted` にして、入室した時刻（`joined_at`）を残す。
/// 応答（`accept`）が先でも、入室が先でも、同じ 1 文で行う（2 文に分けると、その間に応答が割り込んだ招待に、
/// `joined_at` が残らず、入室して退出したあとに、席の予約が戻ってしまう）。対象の行は先にロックして、
/// 同時の応答と順番を決める。終わった招待（入室より前は呼び出し中だったもの）を返す。
pub async fn accept_on_join(
    tx: &mut toasty::Transaction<'_>,
    channel_id: &str,
    user_id: &str,
) -> Result<Vec<Invite>, Error> {
    let rows = toasty::sql::query(
        "WITH prev AS (
             SELECT id, status FROM call_invites
             WHERE channel_id = $1 AND invitee_id = $2
               AND (status = 'pending' OR (status = 'accepted' AND joined_at IS NULL))
             FOR UPDATE
         )
         UPDATE call_invites c
         SET status = 'accepted',
             responded_at = COALESCE(c.responded_at, statement_timestamp()),
             joined_at = statement_timestamp()
         FROM prev WHERE c.id = prev.id
         RETURNING json_build_object(
             'id', c.id, 'channel_id', c.channel_id, 'inviter_id', c.inviter_id,
             'invitee_id', c.invitee_id, 'was_pending', prev.status = 'pending')::text",
    )
    .bind(channel_id.to_string())
    .bind(user_id.to_string())
    .exec(&mut *tx)
    .await?;
    let ended: Vec<_> = parse_rows::<JoinedInvite>(rows)
        .into_iter()
        .filter(|invite| invite.was_pending)
        .map(|invite| Invite {
            id: invite.id,
            channel_id: invite.channel_id,
            inviter_id: invite.inviter_id,
            invitee_id: invite.invitee_id,
        })
        .collect();
    Ok(ended)
}

/// 空の部屋の有効な招待を取り消す。None は全チャンネルの定期処理。
pub async fn cancel_orphaned(
    tx: &mut toasty::Transaction<'_>,
    channel_id: Option<&str>,
) -> Result<Vec<Invite>, Error> {
    let rows = toasty::sql::query(format!(
        "UPDATE call_invites c SET status = 'cancelled', responded_at = statement_timestamp()
         WHERE c.status = 'pending'
           AND c.expires_at > statement_timestamp()
           AND ($1::text IS NULL OR c.channel_id = $1)
           AND NOT EXISTS (
             SELECT 1 FROM call_presence p
             WHERE p.channel_id = c.channel_id AND p.expires_at > statement_timestamp())
         {RETURNING_INVITE}"
    ))
    // `None` は型を推測できず、bind が実行前に失敗する（定期処理の側が毎回失敗していた）。
    .bind_typed(channel_id, toasty::schema::db::Type::Text)
    .exec(tx)
    .await?;
    Ok(parse_rows(rows))
}

#[derive(Debug, Deserialize)]
pub struct MissedRow {
    pub id: String,
    pub channel_id: String,
    pub inviter_id: String,
    pub invitee_id: String,
    pub notification_id: String,
}

pub async fn repair_joined(db: &mut toasty::Db) -> Result<(), Error> {
    // 別の招待の終了ジョブ投入に失敗しても、この補正は確定させる。
    // 応答してから入った人で、入室の記録（`joined_at`）が残らなかったもの（記録の更新が失敗したときなど）を補う。
    // 残らないと、入室して退出したあとに、席の予約が戻ってしまう。`responded_at` は変えない。
    toasty::sql::statement(
        "UPDATE call_invites c SET joined_at = statement_timestamp()
         WHERE c.status = 'accepted' AND c.joined_at IS NULL AND EXISTS (
             SELECT 1 FROM call_presence p
             WHERE p.channel_id = c.channel_id AND p.user_id = c.invitee_id
               AND p.expires_at > statement_timestamp())",
    )
    .exec(db)
    .await?;
    Ok(())
}

pub async fn accept_joined(tx: &mut toasty::Transaction<'_>) -> Result<Vec<Invite>, Error> {
    // 参加と呼び出しが同時に起きて、入室済みの人に `pending` が残ったものを応答済みにする。
    let rows = toasty::sql::query(format!(
        "UPDATE call_invites c SET status = 'accepted', responded_at = statement_timestamp(),
                joined_at = statement_timestamp()
         WHERE c.status = 'pending' AND EXISTS (
             SELECT 1 FROM call_presence p
             WHERE p.channel_id = c.channel_id AND p.user_id = c.invitee_id
               AND p.expires_at > statement_timestamp())
         {RETURNING_INVITE}"
    ))
    .exec(&mut *tx)
    .await?;
    Ok(parse_rows(rows))
}

pub async fn mark_missed(tx: &mut toasty::Transaction<'_>) -> Result<Vec<MissedRow>, Error> {
    let rows = toasty::sql::query(
        "WITH due AS (
             SELECT i.id FROM call_invites i
             WHERE i.status = 'pending' AND i.expires_at <= statement_timestamp()
               AND NOT EXISTS (
                   SELECT 1 FROM call_presence p
                   WHERE p.channel_id = i.channel_id AND p.user_id = i.invitee_id
                     AND p.expires_at > statement_timestamp())
             ORDER BY i.expires_at LIMIT 100 FOR UPDATE OF i SKIP LOCKED
         ),
         missed AS (
             UPDATE call_invites c SET status = 'missed', responded_at = statement_timestamp()
             FROM due WHERE c.id = due.id
             RETURNING c.id, c.channel_id, c.inviter_id, c.invitee_id
         )
         SELECT json_build_object(
             'id', m.id, 'channel_id', m.channel_id, 'inviter_id', m.inviter_id,
             'invitee_id', m.invitee_id,
             'notification_id', md5('missed_call:' || m.id::text)::uuid::text)::text
         FROM missed m",
    )
    .exec(&mut *tx)
    .await?;
    Ok(parse_rows(rows))
}

#[derive(Debug, Deserialize)]
pub struct CreateInvitesRequest {
    pub user_ids: Vec<String>,
}

pub fn validate_invitees(body: CreateInvitesRequest, actor: &str) -> Result<Vec<String>, Error> {
    // 重複を除く前に、要求の大きさを抑える（除く処理が、要求の人数の 2 乗で増えないように）。
    if body.user_ids.len() > MAX_USER_IDS_PER_REQUEST {
        return Err(Error::BadRequest(format!(
            "Too many users (max {MAX_INVITEES_PER_REQUEST})"
        )));
    }
    let mut seen = std::collections::HashSet::new();
    let ids: Vec<String> = body
        .user_ids
        .into_iter()
        .filter(|id| *id != actor && seen.insert(id.clone()))
        .collect();
    if ids.is_empty() {
        return Err(Error::BadRequest("user_ids is empty".into()));
    }
    if ids.len() > MAX_INVITEES_PER_REQUEST {
        return Err(Error::BadRequest(format!(
            "Too many users (max {MAX_INVITEES_PER_REQUEST})"
        )));
    }

    Ok(ids)
}

pub async fn require_presence(
    db: &mut toasty::Db,
    channel_id: &str,
    actor: &str,
) -> Result<(), Error> {
    let in_call = toasty::sql::query(
        "SELECT 1 FROM call_presence
         WHERE channel_id = $1 AND user_id = $2 AND expires_at > statement_timestamp()",
    )
    .bind(channel_id)
    .bind(actor)
    .exec(db)
    .await?;
    if in_call.is_empty() {
        return Err(Error::Forbidden(
            "You must join the call before inviting others".into(),
        ));
    }

    Ok(())
}

#[derive(Debug, Deserialize)]
struct InviteRow {
    channel_id: String,
    inviter_id: String,
    invitee_id: String,
    status: String,
    expired: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Accept,
    Decline,
    Cancel,
}

impl Action {
    fn status(self) -> &'static str {
        match self {
            Self::Accept => "accepted",
            Self::Decline => "declined",
            Self::Cancel => "cancelled",
        }
    }
}

pub async fn response_channel(
    db: &mut toasty::Db,
    actor: &str,
    id: &str,
    action: Action,
) -> Result<String, Error> {
    Uuid::parse_str(id)
        .map_err(|_| Error::BadRequest(format!("invite id is not a valid UUID: {id}")))?;
    let rows = toasty::sql::query(
        "SELECT json_build_object(
             'channel_id', channel_id, 'inviter_id', inviter_id, 'invitee_id', invitee_id,
             'status', status, 'expired', expires_at <= statement_timestamp())::text
         FROM call_invites WHERE id = $1::uuid",
    )
    .bind(id)
    .exec(db)
    .await?;
    let row: InviteRow = parse_rows(rows)
        .into_iter()
        .next()
        .ok_or_else(|| Error::NotFound("Invite not found".into()))?;

    // 応答は呼ばれた本人だけ、取り消しは呼んだ本人だけ。関係のない人には存在を見せない。
    let allowed = match action {
        Action::Accept | Action::Decline => row.invitee_id == actor,
        Action::Cancel => row.inviter_id == actor,
    };
    if !allowed {
        return Err(Error::NotFound("Invite not found".into()));
    }
    if row.status != "pending" || (action == Action::Accept && row.expired) {
        return Err(Error::Conflict("Invite is no longer pending".into()));
    }
    Ok(row.channel_id)
}

pub async fn respond(
    tx: &mut toasty::Transaction<'_>,
    id: &str,
    action: Action,
) -> Result<Vec<Invite>, Error> {
    let updated = toasty::sql::query(format!(
        "UPDATE call_invites SET status = $2, responded_at = statement_timestamp()
         WHERE id = $1::uuid AND status = 'pending'
           AND ($3 = false OR expires_at > statement_timestamp())
         {RETURNING_INVITE}"
    ))
    .bind(id)
    .bind(action.status().to_string())
    .bind(action == Action::Accept)
    .exec(&mut *tx)
    .await?;
    let ended: Vec<Invite> = parse_rows(updated);
    if ended.is_empty() {
        return Err(Error::Conflict("Invite is no longer pending".into()));
    }
    Ok(ended)
}
