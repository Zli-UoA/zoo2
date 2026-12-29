package zoo

import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.time.TimeSource

private fun forwardIdentity(id: String): String =
    id.trim().lowercase().removePrefix("urn:uuid:").removeSurrounding("{", "}").replace("-", "")

/** One resolver per connected account. All composed rows share the same bounded request queue. */
class ForwardedMessages(
    private val request: suspend (List<String>) -> Row,
    private val dispatcher: CoroutineDispatcher? = null,
    private val channelAllowed: (String) -> Boolean = { true },
    private val now: () -> Long = TimeSource.Monotonic.markNow().let { start ->
        { start.elapsedNow().inWholeMilliseconds }
    },
) {
    sealed interface Result {
        class Found(val row: Row) : Result { val display = forwardRow(row) }
        data object Deleted : Result
        data object Unavailable : Result
        data object Failed : Result
    }

    private data class Cached(val result: Result, val expires: Long, val visit: Long)
    private val active = mutableMapOf<String, Int>()
    private val cache = mutableStateMapOf<String, Cached>()
    private var invalidatedDuringRequest: MutableSet<String>? = null
    private val changed = Channel<Unit>(Channel.CONFLATED)

    fun result(id: String): Result? {
        val result = cache[id]?.takeIf { it.expires > now() }?.result
        return if (result is Result.Found && !channelAllowed(result.row.text("channel_id"))) Result.Unavailable else result
    }

    fun observe(id: String): () -> Unit {
        if (id !in active && cache[id]?.result == Result.Failed) cache.remove(id)
        active[id] = (active[id] ?: 0) + 1
        changed.trySend(Unit)
        return {
            val remaining = active.getValue(id) - 1
            if (remaining == 0) active.remove(id) else active[id] = remaining
            changed.trySend(Unit)
        }
    }

    fun retry(id: String) {
        if (cache[id]?.result == Result.Failed) cache.remove(id)
        changed.trySend(Unit)
    }

    fun invalidate(id: String) {
        val identity = forwardIdentity(id)
        invalidatedDuringRequest?.add(identity)
        cache.entries.removeAll { (key, entry) ->
            forwardIdentity(key) == identity ||
                (entry.result as? Result.Found)?.row?.text("id")?.let(::forwardIdentity) == identity
        }
        changed.trySend(Unit)
    }

    private var generation = 0L
    private var owner: Job? = null

    internal fun start(session: Session) {
        val repo = session.repo
        owner = session.scope.launch {
            var access: Any? = null
            var denied = emptySet<String>()
            combine(snapshotFlow { Triple(session.env.visible, session.env.online, session.networkRevision) },
                repo.conversationDirectory.map { it.access }.distinctUntilChanged(), repo.channelsWithoutAccess, ::Triple,
            ).collectLatest { (connection, permission, rejected) ->
                val (visible, online, revision) = connection
                if (!visible || access !== permission || denied != rejected) clear()
                access = permission
                denied = rejected
                if (visible) run(online, discardOnExit = false) {
                    session.env.visible && revision == session.networkRevision &&
                        repo.conversationDirectory.value.access === permission && repo.channelsWithoutAccess.value == rejected
                }
            }
        }
    }

    private fun clear() {
        generation++
        cache.clear()
    }

    internal fun close() {
        owner?.cancel()
        clear()
    }

    private fun expire() {
        val time = now()
        cache.entries.removeAll { it.value.expires <= time }
        val excess = cache.size - 256
        if (excess > 0) cache.keys.filterNot(active::containsKey).take(excess).forEach { cache.remove(it) }
    }

    private suspend fun untilExpiry(block: suspend () -> Unit) {
        val deadline = cache.values.mapNotNull { it.expires.takeUnless { end -> end == Long.MAX_VALUE } }.minOrNull()
        if (deadline == null) block() else withTimeoutOrNull((deadline - now()).coerceAtLeast(1)) { block() }
    }

    /** 再接続中も期限の切れていない控えだけは表示できる。別の一括要求を待つ間も期限を延ばさない。 */
    suspend fun run(online: Boolean = true, discardOnExit: Boolean = true, current: () -> Boolean = { true }) = coroutineScope {
        val visit = ++generation
        fun pending(id: String) = cache[id]?.visit != visit
        try {
            while (generation == visit && current()) {
                ensureActive()
                expire()
                if (!online || active.keys.none(::pending)) {
                    untilExpiry { changed.receive() }
                    continue
                }
                // request-design.md の転送元の一括解決。20 ms に届いた参照を 100 件までまとめる。
                delay(20)
                if (!current()) break
                val batch = active.keys.filter(::pending).take(100)
                if (batch.isEmpty()) continue
                val loading = launch { load(batch, visit, current) }
                while (loading.isActive) {
                    expire()
                    untilExpiry { loading.join() }
                }
            }
        } finally {
            if (discardOnExit && generation == visit) clear()
        }
    }

    private suspend fun load(ids: List<String>, visit: Long, current: () -> Boolean) {
        val invalidated = mutableSetOf<String>()
        invalidatedDuringRequest = invalidated
        fun valid() = generation == visit && current()
        var denied = false
        var rows = emptyMap<String, Result>()
        try {
            DisplayRead {
                withTimeout(10_000) {
                    withContext(dispatcher ?: EmptyCoroutineContext) {
                        val items = request(ids)
                        ids.associateWith { id -> resolve(items.nested(id)) }
                    }
                }
            }.collect(::valid, onDenied = { denied = true }) { result, _ -> rows = result }
        } catch (_: TimeoutCancellationException) {
            currentCoroutineContext().ensureActive()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 一時障害では期限内の結果を使う。
        } finally {
            if (invalidatedDuringRequest === invalidated) invalidatedDuringRequest = null
        }
        currentCoroutineContext().ensureActive()
        if (!valid()) return
        val time = now()
        for (id in ids) {
            if (id !in active) continue
            val resolved = rows[id]
            val result = when {
                denied || resolved is Result.Found && !channelAllowed(resolved.row.text("channel_id")) -> Result.Unavailable
                else -> resolved ?: Result.Failed
            }
            if (forwardIdentity(id) in invalidated ||
                result is Result.Found && forwardIdentity(result.row.text("id")) in invalidated) continue
            val prior = cache[id]
            if (result == Result.Failed && prior != null && prior.expires > time) {
                cache[id] = prior.copy(visit = visit)
                continue
            }
            val expires = when (result) {
                is Result.Found -> time + 60_000
                Result.Deleted -> time + 300_000
                Result.Unavailable -> time + 30_000
                Result.Failed -> Long.MAX_VALUE
            }
            cache[id] = Cached(result, expires, visit)
        }
    }

    private fun resolve(row: Row): Result = when (row.text("status")) {
        "ok" -> when {
            row.present("deleted_at") -> Result.Deleted
            row.present("ciphertext") || row.present("epoch") -> Result.Unavailable
            row.text("id").isNotBlank() && row.text("channel_id").isNotBlank() -> Result.Found(row)
            else -> Result.Failed
        }
        "deleted" -> Result.Deleted
        "unavailable" -> Result.Unavailable
        else -> Result.Failed
    }
}

internal fun createForwardedMessages(session: Session) = ForwardedMessages(
    dispatcher = session.platform.dataDispatcher,
    channelAllowed = { channel ->
        val directory = session.repo.conversationDirectory.value
        channel !in session.repo.channelsWithoutAccess.value && !directory.denied &&
            (!directory.ready || directory.byId[channel]?.let { !it.present("deleted_at") && !it.indicatesEncryption() } == true)
    },
    request = { ids ->
        val response = session.api.request(
            "/api/messages/forwards/resolve", "POST", obj("ids" to JsonArray(ids.map(::JsonPrimitive))),
        ).objectOrEmpty()
        checkNotNull(response.nested("data")["items"] as? Row)
    },
).also { it.start(session) }

/** 一括解決の応答を、本文のリンクと同じ表示判定に渡す。転送元の Shape は開かない。 */
fun forwardRow(row: Row): Row {
    val author = row.nested("author")
    return JsonObject(row + obj(
        "display_data" to obj("author" to author, "attachments" to row.array("attachments")),
        "display_name" to author.text("display_name").ifBlank { author.text("user_name") },
    ))
}
