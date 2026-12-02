package zoo

import kotlinx.serialization.json.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Account-owned navigation cache. Bounded like the Web timeline cache; never shared across sessions. */
internal data class HomeTimelineWindow(
    val posts: List<Row>, val hasMore: Boolean,
    val liveHeadSize: Int = 0,
    val pendingLimit: Int = 50,
    val retryBefore: String? = null,
)

internal data class HomeTimelineSnapshot(
    val posts: List<Row>, val hasMore: Boolean, val index: Int, val offset: Int, val checkedAt: Long,
    val newNotes: HomeTimelineWindow? = null,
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
        val visible = value.posts.toSet()
        val rows = value.posts + value.newNotes?.posts.orEmpty().filterNot { it in visible }
        if (limit == 0 || rows.size > 1000 || rows.sumOf { it.toString().length.toLong() * 2 } > 4 * 1024 * 1024) return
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
            (snapshot.posts + snapshot.newNotes?.posts.orEmpty()).any { it.withoutUnavailableHomePost(postId) !== it }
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

const val legacyStartupHomeCacheKey = "home-startup-v1"

private val persistedHomeTimelines = setOf("home", "local", "social")

fun homeTimelineCacheKey(timeline: String): String = "home-timeline:$timeline"

data class SavedHome(val timeline: String, val posts: List<Row>)

fun startupHomeAttachmentRows(entry: Row): List<Row> {
    val post = entry.nested("post").ifEmpty { entry }
    return entry.nested("display").ifEmpty { post }.array("attachments").rows()
}

fun readSavedHome(timeline: String, raw: String?): SavedHome {
    val record = raw?.let { runCatching { json.parseToJsonElement(it).objectOrEmpty() }.getOrNull() }
    val posts = record?.takeIf { it.text("timeline") == timeline }?.array("posts")?.rows().orEmpty()
    return SavedHome(timeline, posts)
}

/** AccountCache supplies account isolation and atomic writes for each timeline window. */
internal class HomeTimelineDiskCache(private val platform: Platform) {
    private val lock = Mutex()

    suspend fun read(timeline: String): List<Row> = lock.withLock {
        val raw = try {
            platform.readCache(homeTimelineCacheKey(timeline)) ?: platform.readCache(legacyStartupHomeCacheKey)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        withContext(Dispatchers.Default) { readSavedHome(timeline, raw).posts }
    }

    suspend fun clear() = lock.withLock {
        for (key in persistedHomeTimelines.map(::homeTimelineCacheKey) + legacyStartupHomeCacheKey) {
            try {
                platform.removeCache(key)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Continue clearing the other timelines if one file cannot be removed.
            }
        }
    }

    suspend fun replace(timeline: String, window: List<Row>) = lock.withLock {
        if (timeline !in persistedHomeTimelines) return@withLock
        val encoded = withContext(Dispatchers.Default) {
            obj("timeline" to timeline, "posts" to JsonArray(window.distinctBy(HomeTimeline::key))).toString()
        }
        try {
            // Keep an explicit empty snapshot so a legacy window cannot reappear after an empty response.
            platform.writeCache(homeTimelineCacheKey(timeline), encoded)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Rendering the fetched window does not depend on disk space.
        }
    }
}
