package zoo

import kotlinx.serialization.json.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Account-owned navigation cache. Bounded like the Web timeline cache; never shared across sessions. */
internal data class HomeTimelineSnapshot(
    val posts: List<Row>, val hasMore: Boolean, val index: Int, val offset: Int, val checkedAt: Long,
)
internal class HomeTimelineCache {
    private val entries = linkedMapOf<String, HomeTimelineSnapshot>()
    var limit: Int = 8
        set(value) {
            field = value
            trim()
        }

    private fun trim() {
        while (entries.size > limit) entries.remove(entries.keys.first())
    }

    fun get(key: String): HomeTimelineSnapshot? = entries.remove(key)?.also { entries[key] = it }
    fun save(key: String, value: HomeTimelineSnapshot) {
        entries.remove(key)
        if (limit == 0 || value.posts.size > 1000 || value.posts.sumOf { it.toString().length.toLong() * 2 } > 4 * 1024 * 1024) return
        entries[key] = value
        trim()
    }
    fun preparePost(post: Row) {
        val id = post.text("id")
        if (id.isEmpty()) return
        val detail = JsonObject(post + obj("entry_id" to id, "tree_depth" to 0, "reposted_by" to null))
        save("post:$id", HomeTimelineSnapshot(listOf(detail), false, 0, 0, 0))
    }
    fun takePost(postId: String): Row? = entries.remove("post:$postId")?.posts?.singleOrNull()
    fun remove(postId: String) {
        entries.entries.removeAll { (_, snapshot) ->
            snapshot.posts.any { it.withoutUnavailableHomePost(postId) !== it }
        }
    }
    fun removeEntry(key: String) { entries.remove(key) }

    fun clear() = entries.clear()
}

/** Remove a post from a feed entry, including copies embedded as a parent or quote. */
fun Row.withoutUnavailableHomePost(id: String): Row? {
    val wrapped = nested("post")
    val post = wrapped.ifEmpty { this }
    if (post.text("id") == id) return null
    val quote = post.nested("quote")
    val parent = post.nested("parent")
    val quotedPost = quote.nested("post")
    val availableParent = parent.withoutUnavailableEmbeddedPost(id)
    val availableQuote = quotedPost.withoutUnavailableEmbeddedPost(id)
    var filtered = post
    if (availableParent !== parent) {
        filtered = JsonObject(if (availableParent == null) filtered - "parent" else filtered + ("parent" to availableParent))
    }
    if (availableQuote !== quotedPost) {
        val remainingQuote = JsonObject(if (availableQuote == null) quote - "post" else quote + ("post" to availableQuote))
        filtered = JsonObject(filtered + ("quote" to remainingQuote))
    }
    if (filtered === post) return this
    return if (wrapped.isEmpty()) filtered else JsonObject(this + ("post" to filtered))
}

private fun Row.withoutUnavailableEmbeddedPost(id: String): Row? =
    if (isEmpty()) this else withoutUnavailableHomePost(id)

internal fun mergeHomeWindow(current: List<Row>, head: List<Row>, checkedIds: List<String>, checked: List<Row>, atTop: Boolean): List<Row> {
    val incoming = (head + checked).associateBy(HomeTimeline::key)
    val headIds = head.map(HomeTimeline::key).toSet()
    val lastOverlap = current.indexOfLast { HomeTimeline.key(it) in headIds }
    val replace = atTop || lastOverlap >= 0
    val history = if (replace) { if (lastOverlap >= 0) current.drop(lastOverlap + 1) else emptyList() } else current
    val known = checkedIds.toSet()
    val old = current.associateBy(HomeTimeline::key)
    return ((if (replace) head else emptyList()) + history).distinctBy(HomeTimeline::key).mapNotNull { row ->
        val key = HomeTimeline.key(row)
        if (key in known && key !in incoming) null
        else (incoming[key] ?: row).let { next -> old[key]?.takeIf { it == next } ?: next }
    }
}

const val startupHomeCacheKey = "home-startup-v1"

data class StartupHome(
    val timeline: String,
    val posts: List<Row>,
    val allowSignedPreviews: Boolean = false,
)

fun startupHomeAttachmentRows(entry: Row): List<Row> {
    val post = entry.nested("post").ifEmpty { entry }
    return entry.nested("display").ifEmpty { post }.array("attachments").rows()
}

private fun cacheableStartupHomeEntry(entry: Row): Boolean {
    val post = entry.nested("post").ifEmpty { entry }
    val display = entry.nested("display")
    return post.text("visibility") == "public" && !post.flag("sensitive") &&
        !post.present("parent_id") && post.nested("parent").isEmpty() && display.nested("parent").isEmpty() &&
        !post.present("quote") && post.nested("quote").isEmpty() && !post.present("ciphertext") &&
        post.array("media").rows().none { it.flag("is_sensitive") } &&
        startupHomeAttachmentRows(entry).none { it.flag("is_sensitive") }
}

private const val startupSignedPreviewMaxAgeMillis = 5 * 60 * 1000L
private const val startupHomePostLimit = 12
private const val startupHomeSizeLimit = 96_000

fun readStartupHome(timeline: String, raw: String?): StartupHome {
    val empty = StartupHome(timeline, emptyList())
    if (raw == null || raw.length > startupHomeSizeLimit) return empty
    val record = runCatching { json.parseToJsonElement(raw).objectOrEmpty() }.getOrNull() ?: return empty
    val savedAt = record.text("time").toLongOrNull() ?: return empty
    val age = kotlin.time.Clock.System.now().toEpochMilliseconds() - savedAt
    if (record.text("timeline") != timeline) return empty
    val posts = record.array("posts").rows().asSequence().filter(::cacheableStartupHomeEntry).take(startupHomePostLimit).toList()
    return StartupHome(timeline, posts, allowSignedPreviews = age in 0..startupSignedPreviewMaxAgeMillis)
}

/** AccountCache supplies account isolation and atomic writes. Keep one recent head for cold startup. */
internal class StartupTimeline(private val platform: Platform) {
    private val lock = Mutex()
    private var revision = 0

    suspend fun read(timeline: String): List<Row> = lock.withLock {
        val raw = try { platform.readCache(startupHomeCacheKey) } catch (e: CancellationException) { throw e }
            catch (_: Exception) { null }
        readStartupHome(timeline, raw).posts
    }

    fun invalidate(): Int = ++revision
    suspend fun replace(version: Int, timeline: String, head: List<Row>) = lock.withLock {
        if (version != revision) return@withLock
        // Only keep openly visible, non-sensitive standalone posts. Private embedded content
        // and URLs belonging to quotes or parent posts must never enter this startup cache.
        val savedAt = kotlin.time.Clock.System.now().toEpochMilliseconds()
        fun snapshot(posts: List<Row>) = obj("timeline" to timeline, "time" to savedAt, "posts" to JsonArray(posts)).toString()
        var remaining = startupHomeSizeLimit - snapshot(emptyList()).length
        val rows = mutableListOf<Row>()
        for (entry in head) {
            if (!cacheableStartupHomeEntry(entry)) continue
            val size = entry.toString().length + if (rows.isEmpty()) 0 else 1
            if (size > remaining) continue
            rows.add(entry)
            remaining -= size
            if (rows.size == startupHomePostLimit) break
        }
        try {
            if (rows.isEmpty()) platform.removeCache(startupHomeCacheKey)
            else platform.writeCache(startupHomeCacheKey, snapshot(rows))
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { /* Rendering the fetched head does not depend on disk space. */ }
    }
}
