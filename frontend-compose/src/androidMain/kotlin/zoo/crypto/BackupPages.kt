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
 * - `next` が `null` でも文字列でもない（数値、オブジェクトなど。終端として扱うと、残りの行を読まずに完了する）。
 * - 同じ `next` に二度戻った（循環）、または [MAX_PAGES] を超えた。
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
        val page = fetch(after)
        pages += 1
        if (pages > MAX_BACKUP_PAGES) throw BackupPageException("版 $version のページ数が上限 $MAX_BACKUP_PAGES を超えました")
        val sessions = page["sessions"] as? JsonArray ?: throw BackupPageException("版 $version の行の一覧が配列ではありません")
        val next = page["next"]
        after =
            when {
                next == null || next is JsonNull -> null
                next is JsonPrimitive && next.isString -> next.content
                else -> throw BackupPageException("版 $version の next が文字列でも null でもありません")
            }
        if (after != null && !seen.add(after)) throw BackupPageException("版 $version の next が循環しています")
        onPage(sessions)
    } while (after != null)
}

/**
 * 1 つの版を読み切るページ数の上限。サーバーは 1 ページ 1000 行、1 つの版は 50 万行までなので、500 ページで終わる。
 * 余裕を見て 2000 にし、サーバーの不具合でも無限に読まないようにする。
 */
internal const val MAX_BACKUP_PAGES = 2000
