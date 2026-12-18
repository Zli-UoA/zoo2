/// スレッド返信で個別メンションされたチャンネルメンバー（`@username`・E2EE `mentions.user_ids`）を
/// 1 回のバッチ UPSERT で自動参加させる SQL。退出済み（`left_at IS NOT NULL`）も再参加させる。
///
/// `$1` = 正規化済みスレッドルート ID、`$2` = 重複排除・昇順ソート済みのユーザー ID の JSON 配列。
/// 主キー `(thread_id, user_id)` の一意インデックス参照のみで、走査・更新は個別メンション人数
/// `C_direct` に比例し、総ユーザー数 `U` や無関係な参加履歴 `H` には比例しない。
/// 呼び出し元はすでにスレッドルート行を `FOR NO KEY UPDATE` でロックしており、さらに `ORDER BY u` で
/// 行ロック順を固定する。
pub async fn join_mentioned_thread_members(
    tx: &mut toasty::Transaction<'_>,
    root_id: &str,
    sorted_user_ids: &[String],
) -> toasty::Result<()> {
    toasty::sql::statement(include_str!("mention_auto_join.sql"))
        .bind(root_id)
        .bind(serde_json::json!(sorted_user_ids).to_string())
        .exec(tx)
        .await?;
    Ok(())
}
