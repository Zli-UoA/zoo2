package zoo.crypto

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** 鍵バックアップのページが仕様と違うときの例外（欠けた行を「全部読めた」ことにしないため、呼び出し側は止める）。 */
class BackupPageException(message: String) : IllegalStateException(message)

/**
 * `GET /api/e2ee/key_backup/keys` を `next` が `null` になるまで 1 ページずつ読む。
 *
 * 次の場合は [BackupPageException] で止める。呼び出し側は、取り込みや古い版の削除の前にこの例外を受けて中断する。
 * - `sessions` が配列でない（欠けている、`null`、別の型）。
 * - `next` がない、または `null` でも文字列でもない（数値、オブジェクトなど。終端として扱うと、残りの行を読まずに完了する）。
 * - 同じ `next` に二度戻った（循環）、1 ページが [MAX_BACKUP_PAGE_ROWS] 行を超えた、または [MAX_BACKUP_PAGES] ページを超えた。
 *
 * [onPage] には検証済みの `sessions` を渡す。
 */
internal suspend fun readBackupPages(
    version: String,
    fetch: suspend (after: String?) -> JsonObject,
    onPage: suspend (JsonArray) -> Unit,
) {
    val seen = HashSet<String>()
    var after: String? = null
    var pages = 0
    do {
        // 続きがあるのに上限に達したら、次のページは取りに行かない（最終ページが上限ちょうどなら成功する）。
        if (pages >= MAX_BACKUP_PAGES) throw BackupPageException("版 $version のページ数が上限 $MAX_BACKUP_PAGES を超えました")
        val page = fetch(after)
        pages += 1
        val sessions = page["sessions"] as? JsonArray ?: throw BackupPageException("版 $version の行の一覧が配列ではありません")
        if (sessions.size > MAX_BACKUP_PAGE_ROWS) throw BackupPageException("版 $version の 1 ページの行数が上限 $MAX_BACKUP_PAGE_ROWS を超えました")
        // 終端は明示的な `null` だけ。フィールドの欠落を終端にすると、続きがあるのに完了扱いになる（docs/e2ee.md）。
        val next = page["next"] ?: throw BackupPageException("版 $version の next がありません")
        after =
            when {
                next is JsonNull -> null
                next is JsonPrimitive && next.isString -> next.content
                else -> throw BackupPageException("版 $version の next が文字列でも null でもありません")
            }
        if (after != null && !seen.add(after)) throw BackupPageException("版 $version の next が循環しています")
        onPage(sessions)
    } while (after != null)
}

/** 1 つの版を読み切るページ数の上限（docs/e2ee.md の「サーバーの応答の上限」。1 つの版は 100 万件まで）。 */
internal const val MAX_BACKUP_PAGES = 1000

/** 1 ページの行数の上限（サーバーの `MAX_BACKUP_SESSIONS`）。 */
internal const val MAX_BACKUP_PAGE_ROWS = 1000
