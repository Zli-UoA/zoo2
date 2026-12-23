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
//! - ただし、アーカイブ済みの公開チャンネルでは、作った人がメンバーでなければメンバーに加えてから所有者にする。
//!   Slack でアーカイブ済みのチャンネルは、エクスポートにメンバーがほとんど残らず、取り込んだ管理者だけがメンバーに
//!   なるため (本番では作った人がメンバーでない取り込みチャンネルの大半がこれ)。公開なので履歴は誰でも読め、
//!   アーカイブ済みなので未読にも数えない (`routes::read_states`)。アーカイブされていないチャンネルでは加えない
//!   (Slack で作った人が抜けたものを、Zoo で勝手に戻さない)。非公開のチャンネルにも加えない (履歴を見せる相手を増やさない)。

use std::{collections::BTreeMap, future::Future};

use crate::{
    Error,
    rows::{one, query},
};

/// Slack supplies the targets and holds the transaction. Core owns the row locks,
/// memberships and channel writes.
pub trait ChannelOwnership: Sync {
    fn lock_links(
        &self,
        tx: &mut toasty::Transaction<'_>,
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn suppress_app_events(
        &self,
        tx: &mut toasty::Transaction<'_>,
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn lock_members(
        &self,
        tx: &mut toasty::Transaction<'_>,
        joiners: &[&str],
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn pin_owners(
        &self,
        tx: &mut toasty::Transaction<'_>,
        candidates: &str,
    ) -> impl Future<Output = Result<Vec<String>, Error>> + Send;
    fn join_archived(
        &self,
        tx: &mut toasty::Transaction<'_>,
        team: &str,
        slack_channel: &str,
        locked: &str,
        joiners: &str,
    ) -> impl Future<Output = Result<(), Error>> + Send;
    fn set_owner(
        &self,
        tx: &mut toasty::Transaction<'_>,
        team: &str,
        slack_channel: &str,
        locked: &str,
    ) -> impl Future<Output = Result<i64, Error>> + Send;
    fn archive_channels(
        &self,
        tx: &mut toasty::Transaction<'_>,
        pairs: &str,
        team: &str,
        job: &str,
        token: &str,
    ) -> impl Future<Output = Result<usize, Error>> + Send;
}

/// 作った人の Slack ID を記録する (分かっていれば上書きしない)。`creator` が空なら何もしない
pub async fn record_creator(
    tx: &mut toasty::Transaction<'_>,
    team: &str,
    slack_channel: &str,
    creator: &str,
    restricted: bool,
) -> Result<(), Error> {
    if creator.is_empty() || restricted {
        return Ok(());
    }
    let mut statement = toasty::sql::statement(
        "UPDATE slack_channels SET creator_slack_user_id=$3,updated_at=now() \
         WHERE team_id=$1 AND slack_channel_id=$2 AND creator_slack_user_id IS NULL",
    );
    statement = statement.bind(team).bind(slack_channel).bind(creator);
    statement.exec(tx).await?;
    Ok(())
}

/// 所有者を変えるチャンネル (`c`) と、作った人の Zoo ユーザー (`su.user_id`)。UPDATE と事前の確認で共通。
/// `slack_channel` が空でなければそのチャンネルだけ (`$1`=team, `$2`=slack_channel)、空ならワークスペース全体
/// (`$1`=team)。1 チャンネルとワークスペース全体で SQL を分けるのは、汎用の実行計画でも 1 チャンネルのときに
/// 主キーの両列 (team_id, slack_channel_id) を検索条件にするため (`$2='' OR ...` だと、計画のときに決められない)。
/// `slack_channels` の行から始めて、チャンネル・参加・ほかの対応を 1 行ずつ主キーと索引で引くように、
/// `OFFSET 0` で副問い合わせを結合に引き上げさせない (`channel_user` や `channels` の全体を順に読まない)
/// アーカイブ済みの公開チャンネル (`c.joinable`) では、作った人がメンバーでなくても対象にする (`apply` が加える)。
/// `archiving` は、これからアーカイブするチャンネルの ID (JSON の配列) のパラメータ番号。そのチャンネルも
/// アーカイブ済みとして扱う
fn targets(slack_channel: &str, archiving: Option<usize>) -> String {
    let scope = if slack_channel.is_empty() {
        "sc.team_id=$1"
    } else {
        "sc.team_id=$1 AND sc.slack_channel_id=$2"
    };
    let archived = match archiving {
        Some(n) => format!(
            "(c.archive_at IS NOT NULL OR c.id IN (SELECT jsonb_array_elements_text(${n}::jsonb)))"
        ),
        None => "c.archive_at IS NOT NULL".to_string(),
    };
    format!(
        "FROM slack_channels sc \
         CROSS JOIN LATERAL (SELECT c.id,c.created_user_id,{archived} AND NOT c.is_private AS joinable \
           FROM channels c WHERE c.id=sc.channel_id \
           AND c.slack_import_kind='created' AND NOT c.is_dm AND c.deleted_at IS NULL OFFSET 0) c \
         JOIN slack_users su ON su.team_id=sc.team_id AND su.slack_user_id=sc.creator_slack_user_id \
         JOIN users u ON u.id=su.user_id \
         WHERE {scope} \
         AND c.created_user_id<>su.user_id AND u.guest_kind NOT IN ('single','multi') \
         AND NOT EXISTS(SELECT 1 FROM slack_channels other WHERE other.channel_id=c.id \
           AND (other.team_id,other.slack_channel_id)<>(sc.team_id,sc.slack_channel_id) OFFSET 0) \
         AND (c.joinable OR {MEMBER})"
    )
}

/// 作った人 (`su.user_id`) が取り込み先 (`c.id`) のメンバーか
const MEMBER: &str = "EXISTS(SELECT 1 FROM channel_user m WHERE m.user_id=su.user_id AND m.channel_id=c.id OFFSET 0)";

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
    core: &impl ChannelOwnership,
    team: &str,
    slack_channel: &str,
) -> Result<i64, Error> {
    apply_with(tx, core, team, slack_channel, &[], "", "").await
}

/// ZIP の取り込みの完了時に、`archive` のチャンネル (取り込みで作ったもの) をアーカイブし、同じトランザクションで
/// ワークスペース全体の所有者をそろえる (アーカイブした公開チャンネルには、作った人を加える)。アーカイブと
/// ジョブの完了と同じトランザクションにするので、途中で止まってもジョブごとやり直され、所有者の変更だけが
/// 抜けることはない (差分同期が無効な環境でも)
pub async fn archive_and_apply(
    tx: &mut toasty::Transaction<'_>,
    core: &impl ChannelOwnership,
    team: &str,
    archive: &[(&str, &str)],
    job: &str,
    token: &str,
) -> Result<i64, Error> {
    apply_with(tx, core, team, "", archive, job, token).await
}

async fn apply_with(
    tx: &mut toasty::Transaction<'_>,
    core: &impl ChannelOwnership,
    team: &str,
    slack_channel: &str,
    archive: &[(&str, &str)],
    job: &str,
    token: &str,
) -> Result<i64, Error> {
    let mut params = vec![team];
    if !slack_channel.is_empty() {
        params.push(slack_channel);
    }
    let pairs: BTreeMap<_, _> = archive.iter().copied().collect();
    let archive = serde_json::to_string(&pairs.values().collect::<Vec<_>>())
        .map_err(|e| Error::Internal(e.into()))?;
    let archiving = (archive != "[]").then(|| {
        params.push(&archive);
        params.len()
    });
    let targets = targets(slack_channel, archiving);

    // 変えるものがなければ、全体の付け替えのロックを取らずに戻る。同期の終わりのたびに呼ぶので、
    // 連携の付け替え (1 回で最大数秒ロックを持つ) を、そろっているチャンネルの同期で待たない
    let needed = one(
        tx,
        &format!("SELECT json_build_object('needed',EXISTS(SELECT 1 {targets}))::text"),
        &params,
    )
    .await?;
    if needed["needed"] != true {
        archive_approved(tx, core, &pairs, team, job, token).await?;
        return Ok(0);
    }
    core.lock_links(tx).await?;
    core.suppress_app_events(tx).await?;
    // メンバーに加える人は、チャンネルの行より先に、参加と同じロック (`users` の行とメンバー単位のロック) を取る
    // (ロックの順: 全体の付け替え → users → メンバー単位 → チャンネルの行。`link::lock_moves` と同じ)。
    // 人数によらず 2 回の往復で取る
    let joiners: Vec<String> = query(
        tx,
        &format!(
            "SELECT DISTINCT json_build_object('id',su.user_id)::text {targets} \
             AND c.joinable AND NOT {MEMBER}"
        ),
        &params,
    )
    .await?
    .into_iter()
    .filter_map(|row| row["id"].as_str().map(str::to_string))
    .collect();
    let joiner_refs: Vec<&str> = joiners.iter().map(String::as_str).collect();
    core.lock_members(tx, &joiner_refs).await?;
    // 退出 (`routes::channels` の退出。チャンネルの行を `FOR UPDATE` で取ってから所有者を確かめる) と直列にするため、
    // 先にチャンネルの行を取り、メンバーかどうかは取った後の別の文 (新しいスナップショット) で読み直す。1 つの
    // UPDATE の中では、行のロックを待った後も、副問い合わせは待つ前の (退出前の) 参加の行を見るため。
    // UPDATE は、ここで取った行だけにする (取った後で対象に入ったチャンネルは、行を取っていないので退出と
    // 直列にならない。次の同期でそろえる)。アーカイブするチャンネルの行も、同じ文で ID の順に取る。
    // 行は主キーで引く (`= ANY(ARRAY(...))`。`IN` や `OR` だと、汎用の実行計画で channels 全体を読むことがある)
    let also_archive = archiving
        .map(|n| format!(" UNION SELECT jsonb_array_elements_text(${n}::jsonb)"))
        .unwrap_or_default();
    let candidates: Vec<String> = query(
        tx,
        &format!(
            "SELECT json_build_object('id',id)::text FROM channels \
             WHERE id = ANY(ARRAY(SELECT c.id {targets}{also_archive}))"
        ),
        &params,
    )
    .await?
    .into_iter()
    .filter_map(|row| row["id"].as_str().map(str::to_string))
    .collect();
    let candidates = serde_json::to_string(&candidates).map_err(|e| Error::Internal(e.into()))?;
    let locked = core.pin_owners(tx, &candidates).await?;
    archive_approved(tx, core, &pairs, team, job, token).await?;
    if locked.is_empty() {
        return Ok(0);
    }
    let locked = serde_json::to_string(&locked).map_err(|e| Error::Internal(e.into()))?;
    let joiners = serde_json::to_string(&joiners).map_err(|e| Error::Internal(e.into()))?;
    core.join_archived(tx, team, slack_channel, &locked, &joiners)
        .await?;
    core.set_owner(tx, team, slack_channel, &locked).await
}

async fn archive_approved(
    tx: &mut toasty::Transaction<'_>,
    core: &impl ChannelOwnership,
    pairs: &BTreeMap<&str, &str>,
    team: &str,
    job: &str,
    token: &str,
) -> Result<(), Error> {
    if pairs.is_empty() {
        return Ok(());
    }
    let json = serde_json::to_string(pairs).map_err(|e| Error::Internal(e.into()))?;
    let saved = core.archive_channels(tx, &json, team, job, token).await?;
    if saved != pairs.len() {
        return Err(Error::Conflict(
            "Slack archive approval or lease changed".into(),
        ));
    }
    Ok(())
}
