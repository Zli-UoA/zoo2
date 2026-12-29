package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.setValue
import kotlinx.serialization.json.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Account-owned navigation cache. Bounded like the Web timeline cache; never shared across sessions. */
data class HomeTimelineWindow(
    val posts: List<Row>, val hasMore: Boolean,
    val liveHeadSize: Int = 0,
    val pendingLimit: Int = 50,
    val retryBefore: String? = null,
)

data class HomeTimelineSnapshot(
    val posts: List<Row>, val hasMore: Boolean, val index: Int, val offset: Int, val checkedAt: Long,
    val newNotes: HomeTimelineWindow? = null,
    val profile: Row? = null,
)
class HomeTimelineCache(
    private val scope: CoroutineScope? = null,
    private val dispatcher: CoroutineDispatcher? = null,
) {
    /** 表示用の行と同じ入力から、容量と削除対象を表示スレッドの外で調べる。 */
    class Prepared internal constructor(
        val snapshot: HomeTimelineSnapshot, internal val postIds: Set<String>?,
    ) {
        internal fun matches(other: HomeTimelineSnapshot) = snapshot.posts === other.posts &&
            snapshot.newNotes?.posts === other.newNotes?.posts && snapshot.profile === other.profile
    }

    fun prepare(value: HomeTimelineSnapshot): Prepared {
        fun skipped() = Prepared(value, null)
        if (value.posts.size > 1_000) return skipped()
        val visible = if (value.newNotes == null) emptySet() else value.posts.toSet()
        val rows = value.posts.asSequence() +
            value.newNotes?.posts.orEmpty().asSequence().filterNot { it in visible } +
            listOfNotNull(value.profile).asSequence()
        val postIds = mutableSetOf<String>()
        fun include(row: Row) {
            val post = row.nested("post").ifEmpty { row }
            post.text("id").takeIf { it.isNotEmpty() }?.let(postIds::add)
            post.nested("parent").takeIf { it.isNotEmpty() }?.let(::include)
            post.nested("quote").nested("post").takeIf { it.isNotEmpty() }?.let(::include)
        }
        var bytes = 0L
        for ((index, row) in rows.withIndex()) {
            if (index >= 1_000) return skipped()
            bytes += row.toString().length.toLong() * 2
            if (bytes > 4 * 1024 * 1024) return skipped()
            if (row !== value.profile) include(row)
        }
        return Prepared(value, postIds)
    }

    private class Entry(val snapshot: HomeTimelineSnapshot) {
        var ready: Prepared? = null
        var job: Job? = null
        val removed = mutableSetOf<String>()
    }

    private val entries = linkedMapOf<String, Entry>()
    val pages = DisplayUpdates<Prepared>()

    /** 三つの一覧の取得順だけを残す。本文の保持は引き続きナビゲーションの件数と容量に従う。 */
    class Request internal constructor(val timeline: String, internal val order: Long)
    private var sequence = 0L
    private val confirmed = mutableMapOf<String, Long>()
    private val observers = mutableSetOf<(Request, List<Row>) -> Unit>()

    fun begin(timeline: String) = Request(timeline, ++sequence)
    fun version(timeline: String) = confirmed[timeline] ?: 0L
    fun current(request: Request) = request.order >= version(request.timeline)
    fun acceptsStartup(timeline: String) = timeline !in confirmed

    fun observeHead(observer: (Request, List<Row>) -> Unit): () -> Unit {
        observers += observer
        return { observers -= observer }
    }

    fun confirm(request: Request, head: Prepared) {
        if (!current(request) || request.timeline !in persistedHomeTimelines) return
        confirmed[request.timeline] = request.order
        val key = homeWindowKey(request.timeline)
        if (head.snapshot.posts.isEmpty()) removeEntry(key) else save(key, head.snapshot, head)
        observers.toList().forEach { it(request, head.snapshot.posts) }
    }

    internal fun deny(timeline: String) {
        confirmed[timeline] = ++sequence
        removeEntry(homeWindowKey(timeline))
    }

    // 表示変換には LRU 自体を渡さない。件数はナビゲーションキャッシュの上限（最大16窓）まで。
    var details by mutableStateOf<Map<String, List<Row>>>(emptyMap(), referentialEqualityPolicy())
        private set

    private fun publishDetails() {
        val current = entries.filter { (key, entry) -> key.startsWith("detail:post:") && entry.ready != null }
        if (current.size == details.size && current.all { (key, value) ->
                value.snapshot.posts === details[key.removePrefix("detail:post:")]
            }) return
        details = current.mapKeys { (key, _) -> key.removePrefix("detail:post:") }.mapValues { it.value.snapshot.posts }
    }

    var limit: Int = 8
        set(value) {
            field = value
            trim()
        }

    private fun trim() {
        while (entries.size > limit) entries.remove(entries.keys.first())?.job?.cancel()
        publishDetails()
    }

    fun get(key: String): HomeTimelineSnapshot? {
        val entry = entries[key]?.takeIf { it.ready != null } ?: return null
        entries.remove(key)
        entries[key] = entry
        return entry.snapshot
    }

    fun save(key: String, value: HomeTimelineSnapshot, prepared: Prepared? = null) {
        val previous = entries.remove(key)
        previous?.job?.cancel()
        if (limit == 0 || value.posts.size > 1_000) {
            publishDetails()
            return
        }
        val entry = Entry(value)
        entries[key] = entry
        val known = prepared?.takeIf { it.matches(value) } ?: previous?.ready?.takeIf { it.matches(value) }
        fun publish(index: Prepared) {
            val ids = index.postIds
            if (ids == null || entry.removed.any { it in ids }) entries.remove(key)
            else entry.ready = index
            entry.job = null
            entry.removed.clear()
            trim()
        }
        if (known != null) publish(known)
        else if (scope == null || dispatcher == null) publish(prepare(value))
        else {
            // 編集などで行が差し替わった。計算中の窓も件数に含め、破棄・削除以降は戻さない。
            val job = scope.launch(start = CoroutineStart.LAZY) {
                val result = withContext(dispatcher) { prepare(value) }
                if (entries[key] === entry) publish(result)
            }
            entry.job = job
            trim()
            job.start()
        }
    }

    fun preparePost(post: Row) {
        val id = post.text("id")
        if (id.isEmpty()) return
        val detail = JsonObject(post + obj("entry_id" to id, "tree_depth" to 0, "reposted_by" to null))
        save("post:$id", HomeTimelineSnapshot(listOf(detail), false, 0, 0, 0))
    }
    fun takePost(postId: String): Row? {
        val entry = entries.remove("post:$postId") ?: return null
        entry.job?.cancel()
        return entry.ready?.snapshot?.posts?.singleOrNull()
    }

    fun remove(postId: String) {
        pages.invalidate(ActivityPubDisplay.thread(postId))
        discard { key, entry ->
            if (entry.ready == null) entry.removed += postId
            key.startsWith("detail:quote:${postId.length}:$postId") || entry.ready?.postIds?.contains(postId) == true
        }
    }

    fun removeActor(id: String) {
        pages.invalidate(ActivityPubDisplay.profilePosts(id))
        discard { _, entry -> entry.snapshot.profile?.text("id") == id }
    }

    private fun discard(matches: (String, Entry) -> Boolean) {
        entries.entries.removeAll { (key, entry) ->
            matches(key, entry).also { remove -> if (remove) entry.job?.cancel() }
        }
        publishDetails()
    }

    fun removeEntry(key: String) {
        val entry = entries.remove(key) ?: return
        entry.job?.cancel()
        publishDetails()
    }

    fun clear() {
        entries.values.forEach { it.job?.cancel() }
        entries.clear()
        publishDetails()
    }
}

/** 投稿の表示に使う読み取り専用の参照。参照しただけでは LRU の順序を変更しない。 */
fun Session.homeDetailWindows(): Map<String, List<Row>> = homeTimelines.details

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

fun mergeHomeWindow(current: List<Row>, head: List<Row>, checkedIds: List<String>, checked: List<Row>, atTop: Boolean): List<Row> {
    val incoming = (head + checked).associateBy(::homeTimelineKey)
    val headIds = head.map(::homeTimelineKey).toSet()
    val lastOverlap = current.indexOfLast { homeTimelineKey(it) in headIds }
    val replace = atTop || lastOverlap >= 0
    val history = if (replace) { if (lastOverlap >= 0) current.drop(lastOverlap + 1) else emptyList() } else current
    val known = checkedIds.toSet()
    val old = current.associateBy(::homeTimelineKey)
    return ((if (replace) head else emptyList()) + history).distinctBy(::homeTimelineKey).mapNotNull { row ->
        val key = homeTimelineKey(row)
        if (key in known && key !in incoming) null
        else (incoming[key] ?: row).let { next -> old[key]?.takeIf { it == next } ?: next }
    }
}

const val legacyStartupHomeCacheKey = "home-startup-v1"

private val persistedHomeTimelines = setOf("home", "local", "social")

fun homeWindowKey(timeline: String, postId: String? = null, actorId: String? = null): String =
    listOf(timeline, postId.orEmpty(), actorId.orEmpty()).joinToString("\u0000")

fun homeTimelineCacheKey(timeline: String): String = "home-timeline:$timeline"

data class SavedHome(val timeline: String, val posts: List<Row>)

fun startupHomeAttachmentRows(entry: Row): List<Row> {
    val post = entry.nested("post").ifEmpty { entry }
    return entry.nested("display").ifEmpty { post }.array("attachments").rows()
}

fun readSavedHome(timeline: String, raw: String?): SavedHome? {
    val record = raw?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: return null
    if (record.text("timeline") != timeline) return null
    val posts = record["posts"] as? JsonArray ?: return null
    if (posts.any { it !is JsonObject }) return null
    return SavedHome(timeline, posts.rows())
}

/** The platform supplies account isolation and persistence for each timeline window. */
class HomeTimelineDiskCache(private val platform: Platform) {
    private val lock = Mutex()

    suspend fun read(timeline: String): List<Row> = snapshot(timeline)?.posts.orEmpty()

    suspend fun snapshot(timeline: String): SavedHome? = lock.withLock {
        val raw = try {
            platform.readCache(homeTimelineCacheKey(timeline)) ?: platform.readCache(legacyStartupHomeCacheKey)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        withContext(Dispatchers.Default) { readSavedHome(timeline, raw) }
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

    suspend fun replace(
        timeline: String, window: List<Row>, generation: Long = 0, unavailable: Set<String> = emptySet(),
    ) = lock.withLock {
        if (timeline !in persistedHomeTimelines) return@withLock
        val record = withContext(Dispatchers.Default) {
            obj("timeline" to timeline, "posts" to JsonArray(window.distinctBy(::homeTimelineKey)))
        }
        // An explicit empty snapshot supersedes the legacy window too.
        platform.saveActivityPubDisplay(homeTimelineCacheKey(timeline), record, generation, unavailable)
    }
}

fun homeTimelineKey(row: Row): String = row.nested("display").text("entry_id").ifBlank {
    row.text("entry_id").ifBlank { row.nested("post").text("id").ifBlank { row.text("id") } }
}
