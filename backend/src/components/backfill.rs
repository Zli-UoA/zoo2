//! 旧形式（`messages.card`・`messages.app_blocks`・`app_link_unfurls.card`・`app_ui.document` の blocks）を
//! 部品の木に移す 1 回限りの処理。`zoo_components_backfill` から使う。
//!
//! - 既定は dry-run（何も書かない）。`apply` のときだけ書き、変更前後を `on_change` に渡す（バックアップ用）。
//! - 500 件ずつ、主キーの順に進める。各バッチは 1 つのトランザクションで、App のイベントは出さない。
//! - 暗号化チャンネルの行は変換しない（E2EE のトリガーが拒否する。凍結した平文も戻さない）。
//! - 旧列はそのまま残す（マイグレーション B まで、古いクライアントが読む）。
//!
//! 探索の上限：各バッチは `id > 前回の最後` から主キーの索引で進み、LIMIT 500 で止まる。全体では対象の表を
//! 1 回だけ走査する（1 回限りの処理なので、表の行数に比例してよい）。

use crate::apps::query;
use crate::error::AppError;
use serde_json::{Value, json};
use zoo_components::{Document, legacy};

pub const BATCH: usize = 500;

#[derive(Debug, Clone)]
pub struct Change {
    pub table: String,
    pub id: String,
    /// 変更前の値（`messages`・`app_link_unfurls` は null、`app_ui` は元の document）
    pub old: Value,
    pub new: String,
}

#[derive(Debug, Default)]
pub struct Report {
    pub scanned: usize,
    pub changed: usize,
    pub applied: usize,
    /// 変換すると内容が欠ける行（旧形式の select の選択肢が多すぎるなど）。旧列のまま残す
    pub skipped: usize,
}

/// `messages.card` と `messages.app_blocks` から文書を作る。両方あれば card が先。
///
/// 本文（`content`）は入れない。旧形式でも、カードのある投稿では本文を表示せず（本文はカードの要約か、
/// Slack の取り込みでは先頭の「Slack」カードと同じ文）、新形式でも IS_COMPONENTS_V2 で同じく本文を隠す。
pub fn message_document(card: Option<&Value>, blocks: Option<&Value>) -> Option<Document> {
    let mut doc = Document::default();
    if let Some(card) = card.filter(|c| c.is_object()) {
        let d = legacy::cards(card);
        doc.flags |= d.flags;
        doc.components.extend(d.components);
    }
    if let Some(blocks) = blocks.filter(|b| b.is_array()) {
        let d = legacy::blocks(blocks, false);
        doc.flags |= d.flags;
        doc.components.extend(d.components);
    }
    (!doc.components.is_empty()).then_some(doc)
}

async fn suppress(tx: &mut toasty::Transaction<'_>) -> Result<(), AppError> {
    toasty::sql::statement("SELECT set_config('zoo.suppress_app_events','on',true)")
        .exec(tx)
        .await?;
    Ok(())
}

/// 変換の結果。
pub enum Converted {
    /// 変える必要がない
    Same,
    /// この値に書き換える
    New(String),
    /// 変換すると内容が欠けるので、旧列のまま残す（理由）
    Lossy(String),
}

#[derive(Clone, Copy)]
enum Target {
    Message,
    MessageUnfurls,
    AppUnfurl,
    AppUi,
}

impl Target {
    fn backup_key(self) -> &'static str {
        match self {
            Self::Message => "messages",
            Self::MessageUnfurls => "messages.app_unfurls",
            Self::AppUnfurl => "app_link_unfurls",
            Self::AppUi => "app_ui",
        }
    }

    async fn apply(
        self,
        tx: &mut toasty::Transaction<'_>,
        id: &str,
        new: &str,
    ) -> toasty::Result<u64> {
        match self {
            Self::AppUnfurl => citadel_apps::backfill_unfurl_components(tx, id, new).await,
            Self::AppUi => citadel_apps::backfill_ui_document(tx, id, new).await,
            Self::Message => {
                toasty::sql::statement(
                    "UPDATE messages SET components=$2 WHERE id=$1 AND components IS NULL",
                )
                .bind(id)
                .bind(new)
                .exec(tx)
                .await
            }
            Self::MessageUnfurls => {
                toasty::sql::statement("UPDATE messages SET app_unfurls=$2 WHERE id=$1")
                    .bind(id)
                    .bind(new)
                    .exec(tx)
                    .await
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
/// 1 つの表を主キーの順に進める（keyset）。`select` は `$1`（前回の最後のキー。最初は `start`）を受け取り、
/// `id`（文字列のキー）と `old` と変換元を返す。`update` は `$1`（キー）と `$2`（新しい値）を受け取る。
async fn each_batch(
    db: &toasty::Db,
    start: &str,
    select: &str,
    target: Target,
    apply: bool,
    report: &mut Report,
    convert: impl Fn(&Value) -> Converted,
    on_change: &mut impl FnMut(&Change) -> std::io::Result<()>,
) -> Result<(), AppError> {
    let table = target.backup_key();
    let mut last = start.to_string();
    loop {
        let mut db = db.clone();
        let mut tx = db.transaction().await?;
        suppress(&mut tx).await?;
        let rows = query(&mut tx, select, &[last.as_str()]).await?;
        if rows.is_empty() {
            break;
        }
        report.scanned += rows.len();
        for row in &rows {
            let id = row["id"].as_str().unwrap_or_default().to_string();
            last = id.clone();
            let new = match convert(row) {
                Converted::Same => continue,
                Converted::Lossy(reason) => {
                    report.skipped += 1;
                    tracing::warn!(table, id, reason, "backfill kept the legacy value");
                    continue;
                }
                Converted::New(new) => new,
            };
            report.changed += 1;
            let change = Change {
                table: table.into(),
                id: id.clone(),
                old: row["old"].clone(),
                new: new.clone(),
            };
            if !apply {
                continue;
            }
            // バックアップを書けないまま更新すると戻せなくなる。失敗したら、このバッチをコミットせずに止める
            on_change(&change).map_err(|e| {
                AppError::Internal(anyhow::anyhow!("could not write the backup: {e}"))
            })?;
            report.applied += target.apply(&mut tx, &id, &new).await? as usize;
        }
        if apply {
            tx.commit().await?;
        }
        if rows.len() < BATCH {
            break;
        }
    }
    Ok(())
}

/// 文字列の列を JSON として読む。読めなければ null（変換しない）。
fn parse(v: &Value) -> Value {
    v.as_str()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null)
}

/// 展開の一覧（`messages.app_unfurls`）を `app_link_unfurls` から作り直す式（`ui.rs` の unfurl と同じ）。
const UNFURLS_OF: &str = "(SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('app_id',i.app_id,'name',a.name,'url',u.url,'card',u.card::jsonb,'components',u.components::jsonb))),'[]'::jsonb)::text FROM app_link_unfurls u JOIN app_installations i ON i.id=u.installation_id JOIN apps a ON a.id=i.app_id WHERE u.message_id=m.id)";

pub async fn run(
    db: &toasty::Db,
    apply: bool,
    mut on_change: impl FnMut(&Change) -> std::io::Result<()>,
) -> Result<Report, AppError> {
    let mut report = Report::default();
    // 読んだ行は FOR UPDATE でロックし、読み取りと書き換えの間に旧バックエンドが書いた値を上書きしない
    each_batch(
        db,
        "",
        "SELECT json_build_object('id',m.id,'old',NULL,'card',m.card,'blocks',m.app_blocks)::text FROM messages m \
         JOIN channels c ON c.id=m.channel_id \
         WHERE m.id>$1 AND m.components IS NULL AND (m.card IS NOT NULL OR m.app_blocks IS NOT NULL) \
         AND m.deleted_at IS NULL AND NOT c.encrypted ORDER BY m.id LIMIT 500 FOR UPDATE OF m",
        Target::Message,
        apply,
        &mut report,
        |row| {
            let blocks = parse(&row["blocks"]);
            if let Err(reason) = legacy::lossless_blocks(&blocks) {
                return Converted::Lossy(reason);
            }
            match message_document(Some(&parse(&row["card"])), Some(&blocks)) {
                Some(d) => Converted::New(d.to_json()),
                None => Converted::Same,
            }
        },
        &mut on_change,
    )
    .await?;
    // 主キー (message_id, installation_id, url) の順に進める。キーは 3 つの値の JSON 配列
    each_batch(
        db,
        r#"["","",""]"#,
        "SELECT json_build_object('id',json_build_array(u.message_id,u.installation_id,u.url)::text,'old',NULL,'card',u.card)::text \
         FROM app_link_unfurls u \
         WHERE (u.message_id,u.installation_id,u.url)>($1::jsonb->>0,$1::jsonb->>1,$1::jsonb->>2) \
         AND u.components IS NULL AND u.card IS NOT NULL \
         ORDER BY u.message_id,u.installation_id,u.url LIMIT 500 FOR UPDATE OF u",
        Target::AppUnfurl,
        apply,
        &mut report,
        |row| {
            let card = parse(&row["card"]);
            if !card.is_object() {
                return Converted::Same;
            }
            let mut d = legacy::cards(&card);
            d.flags = 0;
            if d.components.is_empty() { Converted::Same } else { Converted::New(d.to_json()) }
        },
        &mut on_change,
    )
    .await?;
    // 展開の一覧を、変換した app_link_unfurls から作り直す。作り直した値を new に記録し、restore はその値のままの行だけを戻す
    each_batch(
        db,
        "",
        &format!("SELECT json_build_object('id',m.id,'old',m.app_unfurls,'new',{UNFURLS_OF})::text FROM messages m JOIN channels c ON c.id=m.channel_id \
         WHERE m.id>$1 AND m.app_unfurls IS JSON ARRAY AND m.deleted_at IS NULL AND NOT c.encrypted \
         AND EXISTS(SELECT 1 FROM jsonb_array_elements(m.app_unfurls::jsonb) e WHERE NOT e ? 'components') ORDER BY m.id LIMIT 500 FOR UPDATE OF m"),
        Target::MessageUnfurls,
        apply,
        &mut report,
        |row| match row["new"].as_str() {
            Some(new) if Some(new) != row["old"].as_str() => Converted::New(new.to_string()),
            _ => Converted::Same,
        },
        &mut on_change,
    )
    .await?;
    each_batch(
        db,
        "",
        "SELECT json_build_object('id',id,'old',document::jsonb,'kind',kind)::text FROM app_ui \
         WHERE id>$1 AND kind IN('home','modal','ephemeral') AND document IS JSON OBJECT AND document::jsonb ? 'blocks' AND NOT document::jsonb ? 'components' ORDER BY id LIMIT 500 FOR UPDATE",
        Target::AppUi,
        apply,
        &mut report,
        |row| {
            let blocks = &row["old"]["blocks"];
            if let Err(reason) = legacy::lossless_blocks(blocks) {
                return Converted::Lossy(reason);
            }
            // 旧形式の blocks は残し、移行前の Web でも表示できるようにする（新しいクライアントは components を読む）
            let doc = legacy::blocks(blocks, row["kind"] == "modal");
            let mut v = row["old"].clone();
            v["flags"] = Value::from(doc.flags);
            v["components"] = serde_json::to_value(&doc.components).expect("components serialize");
            Converted::New(v.to_string())
        },
        &mut on_change,
    )
    .await?;
    Ok(report)
}

async fn restore_change(tx: &mut toasty::Transaction<'_>, c: &Change) -> Result<usize, AppError> {
    let updated = match c.table.as_str() {
        "messages" => {
            toasty::sql::statement(
                "UPDATE messages SET components=NULL WHERE id=$1 AND components=$2",
            )
            .bind(c.id.as_str())
            .bind(c.new.as_str())
            .exec(tx)
            .await?
        }
        "app_link_unfurls" => citadel_apps::restore_unfurl_components(tx, &c.id, &c.new).await?,
        // Restore the saved text or SQL NULL only while the backfilled value still matches.
        "messages.app_unfurls" => toasty::sql::statement(
            "UPDATE messages SET app_unfurls=($3::jsonb #>> '{}') WHERE id=$1 AND app_unfurls=$2",
        )
        .bind(c.id.as_str())
        .bind(c.new.as_str())
        .bind(c.old.to_string())
        .exec(tx)
        .await?,
        "app_ui" => {
            citadel_apps::restore_ui_document(tx, &c.id, &c.new, &c.old.to_string()).await?
        }
        _ => 0,
    };
    Ok(updated as usize)
}

/// A backup can contain a projection that the apply transaction never committed.
async fn projection_is_already_restored(
    tx: &mut toasty::Transaction<'_>,
    change: &Change,
) -> Result<bool, AppError> {
    let rows = query(
        tx,
        "SELECT to_json(app_unfurls IS NOT DISTINCT FROM ($2::jsonb #>> '{}'))::text
         FROM messages WHERE id=$1 FOR NO KEY UPDATE",
        &[change.id.as_str(), &change.old.to_string()],
    )
    .await?;
    Ok(rows.first() == Some(&Value::Bool(true)))
}

/// `run` が書いた変更を元に戻す。戻した件数を返す。
pub async fn restore(db: &toasty::Db, changes: &[Change]) -> Result<usize, AppError> {
    let mut unfurls = std::collections::BTreeMap::<String, Vec<&Change>>::new();
    let mut other = Vec::new();
    for change in changes {
        match change.table.as_str() {
            "app_link_unfurls" => {
                let [message, _, _] = serde_json::from_str::<[String; 3]>(&change.id)
                    .map_err(|_| AppError::BadRequest("Invalid unfurl backup key".into()))?;
                unfurls.entry(message).or_default().push(change);
            }
            "messages.app_unfurls" => unfurls.entry(change.id.clone()).or_default().push(change),
            _ => other.push(change),
        }
    }

    let mut db = db.clone();
    let mut restored = 0;
    for entries in unfurls.values_mut() {
        // The API locks its unfurl before its message. Order the remaining keys
        // consistently across restores, even if the backup lines were reordered.
        entries.sort_by_key(|change| (change.table.as_str(), change.id.as_str()));
        let mut tx = db.transaction().await?;
        suppress(&mut tx).await?;
        let mut count = 0;
        let mut compatible = true;
        for entry in entries.iter() {
            let updated = restore_change(&mut tx, entry).await?;
            if updated == 0
                && !(entry.table == "messages.app_unfurls"
                    && projection_is_already_restored(&mut tx, entry).await?)
            {
                // Leave this message and its unfurls together if any value has changed.
                compatible = false;
                break;
            }
            count += updated;
        }
        if compatible {
            tx.commit().await?;
            restored += count;
        } else {
            tx.rollback().await?;
        }
    }
    for batch in other.chunks(BATCH) {
        let mut tx = db.transaction().await?;
        suppress(&mut tx).await?;
        for change in batch {
            restored += restore_change(&mut tx, change).await?;
        }
        tx.commit().await?;
    }
    Ok(restored)
}

pub fn to_line(c: &Change) -> String {
    json!({"table": c.table, "id": c.id, "old": c.old, "new": c.new}).to_string()
}

pub fn from_line(line: &str) -> anyhow::Result<Change> {
    let v: Value = serde_json::from_str(line)?;
    let s = |k: &str| {
        v[k].as_str()
            .map(str::to_string)
            .ok_or_else(|| anyhow::anyhow!("missing {k}"))
    };
    Ok(Change {
        table: s("table")?,
        id: s("id")?,
        old: v["old"].clone(),
        new: s("new")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use zoo_components::IS_COMPONENTS_V2;

    #[test]
    fn card_and_blocks_merge_in_order() {
        let d = message_document(
            Some(&json!({"title":"Deploy","color":"good"})),
            Some(&json!([{"type":"button","action_id":"a","label":"Retry"}])),
        )
        .unwrap();
        assert_eq!(d.flags, IS_COMPONENTS_V2);
        assert_eq!(d.components.len(), 2);
        assert!(message_document(Some(&Value::Null), Some(&Value::Null)).is_none());
    }
}
