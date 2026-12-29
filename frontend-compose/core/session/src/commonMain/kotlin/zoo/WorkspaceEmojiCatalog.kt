package zoo

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

/** 本文用の URL と別名を、一覧を発行する前に一度だけ作る。 */
fun displayImageUrl(base: String, raw: String): String? {
    val url = if (raw.startsWith('/') && !raw.startsWith("//")) endpoint(base, raw) else raw
    return publicUrl(url)?.takeIf { it.protocol.name == "https" }?.toString()
}

private fun emojiNames(row: Row) = (listOf(row.text("name")) +
    row.array("aliases").mapNotNull { (it as? JsonPrimitive)?.contentOrNull })
    .map { it.trim(':') }.filter { it.isNotBlank() }

fun workspaceEmojiImages(base: String, emojis: List<Row>): Map<String, String> = buildMap {
    for (emoji in emojis) {
        val url = displayImageUrl(base, emoji.text("url")) ?: continue
        emojiNames(emoji).forEach { put(":$it:", url) }
    }
}

internal class WorkspaceEmojiCatalog(private val session: Session) {
    private class Catalog(
        val rows: List<Row>, val names: Set<String>, val images: Map<String, String>, val etag: String?, val checked: Long,
    ) {
        fun encode(): String {
            val display = rows.map { row ->
                val url = row.text("url")
                buildJsonObject {
                    put("name", row.text("name"))
                    put("category", row.text("category"))
                    put("aliases", row.array("aliases"))
                    if (url.isNotBlank() && '?' !in url && '#' !in url &&
                        (url.startsWith('/') && !url.startsWith("//") || publicUrl(url) != null)) put("url", url)
                }
            }
            return obj("etag" to etag, "checked" to checked, "emojis" to JsonArray(display)).toString()
        }
    }

    private val key = session.config.run {
        "emoji-catalog:v1:$apiBaseUrl:$userId".takeIf { userId.isNotEmpty() }
    }
    private val lock = Mutex()
    var hydrated by mutableStateOf(false)
        private set
    private var value by mutableStateOf<Catalog?>(null)
    val rows get() = value?.rows.orEmpty()
    val images get() = value?.images.orEmpty()
    var loading by mutableStateOf(false)
        private set
    var error by mutableStateOf(false)
        private set

    fun fresh(now: Long): Boolean {
        val checked = value?.checked ?: return false
        return checked != 0L && now - checked in 0 until 24 * 60 * 60 * 1000L
    }

    private fun prepare(data: JsonElement, etag: String?, checked: Long, previous: Catalog? = null): Catalog {
        val rows = data.confirmedRows()
        require(rows.all { it.text("name").isNotBlank() })
        if (previous != null && rows == previous.rows)
            return Catalog(previous.rows, previous.names, previous.images, etag, checked)
        return Catalog(rows, rows.flatMapTo(HashSet(), ::emojiNames),
            workspaceEmojiImages(session.config.apiBaseUrl, rows), etag, checked)
    }

    // 更新の要否と If-None-Match が保存時刻と ETag に依存する。この読み出しは他の取得を待たせない。
    private suspend fun restore() {
        if (hydrated || key == null) return
        try {
            val raw = session.platform.readCache(key)
            if (raw != null) value = session.prepareDisplay {
                val saved = json.parseToJsonElement(raw).jsonObject
                prepare(saved.getValue("emojis"), saved.text("etag").ifBlank { null },
                    saved.text("checked").toLongOrNull() ?: 0L)
            }
            hydrated = true
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { /* 壊れた控えだけを無視する。 */ }
    }

    private suspend fun persist(catalog: Catalog?) {
        if (key == null) return
        try {
            withContext(NonCancellable) {
                if (catalog == null) session.platform.removeCache(key)
                else session.platform.writeCache(key, session.prepareDisplay { catalog.encode() })
            }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { /* 画面には取得済みの一覧を残す。 */ }
    }

    suspend fun load(force: Boolean, sync: Boolean, refresh: Boolean) = lock.withLock {
        restore()
        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
        if (!refresh || !session.env.online || !force && !sync && fresh(now)) return@withLock
        val connection = session.networkRevision
        val previous = value
        loading = true
        error = false
        try {
            if (sync) {
                try { session.api.request("/api/emojis/sync", "POST") }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { /* 共有カタログの再検証に失敗しても一覧は読み直す。 */ }
            }
            DisplayRead {
                val response = session.displayResponse("/api/emojis", 0, previous?.etag)
                val next = if (response.status == 304) {
                    requireNotNull(previous)
                    Catalog(previous.rows, previous.names, previous.images, previous.etag, now)
                } else session.prepareDisplay { prepare(response.body, response.etag, now, previous) }
                next to response.reusable
            }.collect({ connection == session.networkRevision && session.env.online }, onDenied = {
                value = null
                hydrated = true
                emojiMisses.clear()
                persist(null)
            }) { (catalog, reusable), _ ->
                value = catalog
                hydrated = true
                persist(catalog.takeIf { reusable })
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            if (connection == session.networkRevision) error = true
            throw failure
        } finally {
            loading = false
        }
    }

    private val emojiMisses = HashMap<String, String?>()
    private var emojiMissAt = 0L

    /**
     * 表示データにあるのに一覧にない名前は、追加された可能性があるので再検証する。一覧が未取得なら何もしない。
     * 同じETagのまま同じ名前では再試行せず、全体で最短5分間隔にする（進行中の取得にも重ねない）。
     */
    fun noteUnknownEmojis(names: Collection<String>) {
        val catalog = value ?: return
        if (names.isEmpty() || loading || !session.env.online) return
        // 連合リアクション（`apub:`）はワークスペースの一覧にないので、再検証の理由にしない。
        val unknown = names.map { it.trim(':') }.filter {
            it.isNotBlank() && !it.startsWith("apub:") && it !in catalog.names && !(emojiMisses.containsKey(it) && emojiMisses[it] == catalog.etag)
        }
        if (unknown.isEmpty()) return
        val now = kotlin.time.Clock.System.now().toEpochMilliseconds()
        if (now - emojiMissAt < 5 * 60_000L) return
        emojiMissAt = now
        if (emojiMisses.size > 512) emojiMisses.clear()
        val tried = catalog.etag
        unknown.forEach { emojiMisses[it] = tried }
        session.scope.launch {
            try { session.loadWorkspaceEmojis(force = true) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                // 失敗した再検証は確認済みにしない（5分後に同じ名前でやり直せる）。
                unknown.forEach { if (emojiMisses[it] == tried) emojiMisses.remove(it) }
            }
        }
    }
}
