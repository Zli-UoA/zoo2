//! Slack から取り込んで作ったチャンネルの所有者 (`channels.created_user_id`) を、Slack でそのチャンネルを
//! 作った人にそろえる。
//!
//! - 作った人の Slack ID は `slack_channels.creator_slack_user_id` に持つ。ZIP の取り込みは `channels.json` の
//!   `creator` を、差分同期は `conversations.info` の `creator` を書く (この列より前に取り込んだチャンネルは、
//!   次の同期で埋まる)。
//! - 所有者は、その人の Zoo ユーザー (`slack_users.user_id`)。連携していなければプレースホルダ (無効化済み) が
//!   所有者になり、管理者だけが管理できる。連携すると、投稿と同じく本人へ移る (`link::move_content`)。
//! - 対象は取り込みで作ったチャンネル (`slack_import_kind='created'`) だけ。既存のチャンネルを取り込み先に
//!   選んだもの (`existing`) の所有者は変えない。作った人がゲスト (single・multi) なら、ゲストはチャンネルを
//!   作れないので変えない。作った人の対応 (`slack_users`) がまだなければ、何もしない (対応ができた後の同期でそろう)。
//! - 1 つの Zoo チャンネルに Slack チャンネルが 2 つ以上対応している (別の取り込みで既存のチャンネルとして
//!   選ばれた) ときは、どれが作ったものか区別できないので変えない (同期のたびに所有者が入れ替わらないように)。
//! - 作った人が取り込み先のメンバー (`channel_user`) のときだけ所有者にする (公開・非公開とも)。Zoo では所有者は
//!   退出できない (`routes::channels` の退出) ので、所有者はいつもメンバーで、メンバーでない人に非公開の履歴を
//!   公開に変えられる権限を渡さない (公開で付けた後に非公開へ切り替えられても同じ)。

use crate::{
    apps::{one, query},
    error::AppError,
};

/// 作った人の Slack ID を記録する (分かっていれば上書きしない)。`creator` が空なら何もしない
pub async fn record_creator(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel: &str,
    creator: &str,
) -> Result<(), AppError> {
    if creator.is_empty() {
        return Ok(());
    }
    let mut statement = toasty::sql::statement(
        "UPDATE slack_channels SET creator_slack_user_id=$3,updated_at=now() \
         WHERE team_id=$1 AND slack_channel_id=$2 AND creator_slack_user_id IS DISTINCT FROM $3",
    );
    statement = statement.bind(team).bind(slack_channel).bind(creator);
    statement.exec(tx).await?;
    Ok(())
}

/// 所有者を変えるチャンネル (`c`) と、作った人の Zoo ユーザー (`su.user_id`)。UPDATE と事前の確認で共通
const TARGETS: &str = "FROM slack_channels sc \
     JOIN channels c ON c.id=sc.channel_id \
     JOIN slack_users su ON su.team_id=sc.team_id AND su.slack_user_id=sc.creator_slack_user_id \
     JOIN users u ON u.id=su.user_id \
     WHERE sc.team_id=$1 AND ($2='' OR sc.slack_channel_id=$2) \
     AND c.slack_import_kind='created' AND NOT c.is_dm AND c.deleted_at IS NULL \
     AND c.created_user_id<>su.user_id AND u.guest_kind NOT IN ('single','multi') \
     AND NOT EXISTS(SELECT 1 FROM slack_channels other WHERE other.channel_id=c.id \
       AND (other.team_id,other.slack_channel_id)<>(sc.team_id,sc.slack_channel_id)) \
     AND EXISTS(SELECT 1 FROM channel_user m WHERE m.user_id=su.user_id AND m.channel_id=c.id)";

/// ワークスペース `team` の取り込みで作ったチャンネルの所有者を、作った人の Zoo ユーザーにそろえる。
/// `slack_channel` が空でなければ、そのチャンネルだけ。変えたチャンネルの数を返す。
///
/// 探索は `slack_channels` の主キー (team_id[, slack_channel_id]) で、そのワークスペースの対応済みの
/// チャンネル数 C だけ。各行は `channels`・`slack_users`・`users`・`channel_user` を主キーで、同じ取り込み先の
/// ほかの対応を `idx_slack_channels_channel_id` で 1 行ずつ引く (O(C log N))。
/// 投稿の履歴は読まない。全体の付け替えのロック (`link::lock_links`) を先に取り、連携による所有者の移動
/// (`link::move_content`) と直列にする (古い対応を読んでプレースホルダへ戻さない)。
pub async fn apply(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel: &str,
) -> Result<i64, AppError> {
    // 変えるものがなければ、全体の付け替えのロックを取らずに戻る。同期の終わりのたびに呼ぶので、
    // 連携の付け替え (1 回で最大数秒ロックを持つ) を、そろっているチャンネルの同期で待たない
    let needed = one(
        tx,
        &format!("SELECT json_build_object('needed',EXISTS(SELECT 1 {TARGETS}))::text"),
        &[team, slack_channel],
    )
    .await?;
    if needed["needed"] != true {
        return Ok(0);
    }
    super::link::lock_links(tx).await?;
    super::worker::suppress_app_events(tx).await?;
    // 退出 (`routes::channels` の退出。チャンネルの行を `FOR UPDATE` で取ってから所有者を確かめる) と直列にするため、
    // 先にチャンネルの行を取り、メンバーかどうかは取った後の別の文 (新しいスナップショット) で読み直す。1 つの
    // UPDATE の中では、行のロックを待った後も、副問い合わせは待つ前の (退出前の) 参加の行を見るため。
    // UPDATE は、ここで取った行だけにする (取った後で対象に入ったチャンネルは、行を取っていないので退出と
    // 直列にならない。次の同期でそろえる)
    let locked: Vec<String> = query(
        tx,
        &format!("SELECT json_build_object('id',c.id)::text {TARGETS} ORDER BY c.id FOR NO KEY UPDATE OF c"),
        &[team, slack_channel],
    )
    .await?
    .into_iter()
    .filter_map(|row| row["id"].as_str().map(str::to_string))
    .collect();
    if locked.is_empty() {
        return Ok(0);
    }
    let locked = serde_json::to_string(&locked).map_err(|e| AppError::Internal(e.into()))?;
    let changed = one(
        tx,
        &format!(
            "WITH changed AS (UPDATE channels o SET created_user_id=t.user_id \
             FROM (SELECT c.id,su.user_id {TARGETS} \
               AND c.id IN (SELECT jsonb_array_elements_text($3::jsonb))) t \
             WHERE o.id=t.id AND o.created_user_id<>t.user_id \
             RETURNING 1) SELECT json_build_object('changed',count(*))::text FROM changed"
        ),
        &[team, slack_channel, &locked],
    )
    .await?;
    Ok(changed["changed"].as_i64().unwrap_or_default())
}
