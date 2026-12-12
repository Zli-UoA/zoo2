package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import zoo.*
import zoo.android.ui.*
import kotlin.time.TimeSource

private const val hyphenatedUuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
private val forwardId = Regex(
    "[0-9a-fA-F]{32}|$hyphenatedUuid|[{]$hyphenatedUuid[}]|urn:uuid:$hyphenatedUuid",
    RegexOption.IGNORE_CASE,
)

private fun forwardIdentity(id: String): String =
    id.trim().lowercase().removePrefix("urn:uuid:").removeSurrounding("{", "}").replace("-", "")

internal fun forwardedMessageIds(row: Row): List<String> =
    row.array("forwarded_message_ids")
        .mapNotNull { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.content }
        .map(String::trim)
        .filter(forwardId::matches)
        .distinct()
        .take(5)

/** One resolver per connected account. All composed rows share the same bounded request queue. */
internal class ForwardedMessages(
    private val request: suspend (List<String>) -> Row,
    private val now: () -> Long = TimeSource.Monotonic.markNow().let { start ->
        { start.elapsedNow().inWholeMilliseconds }
    },
) {
    sealed interface Result {
        data class Found(val row: Row) : Result
        data object Deleted : Result
        data object Unavailable : Result
        data object Failed : Result
    }

    private data class Cached(val result: Result, val expires: Long)
    private val active = mutableMapOf<String, Int>()
    private val cache = mutableStateMapOf<String, Cached>()
    private var invalidatedDuringRequest: MutableSet<String>? = null
    private val changed = Channel<Unit>(Channel.CONFLATED)

    fun result(id: String): Result? = cache[id]?.result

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

    suspend fun run() {
        try {
            while (true) {
                val time = now()
                cache.entries.removeAll { it.value.expires <= time }
                val excess = cache.size - 256
                if (excess > 0) {
                    cache.keys.filterNot(active::containsKey).take(excess).forEach { cache.remove(it) }
                }
                if (active.keys.any { it !in cache }) {
                    delay(20)
                    val batch = active.keys.filterNot(cache::containsKey).take(100)
                    if (batch.isNotEmpty()) load(batch)
                } else {
                    val expiry = active.keys.mapNotNull { cache[it]?.expires?.takeIf { end -> end != Long.MAX_VALUE } }.minOrNull()
                    if (expiry == null) changed.receive()
                    else withTimeoutOrNull((expiry - now()).coerceAtLeast(1)) { changed.receive() }
                }
            }
        } finally {
            // Revalidate after returning to the foreground or reconnecting.
            cache.clear()
        }
    }

    private suspend fun load(ids: List<String>) {
        val invalidated = mutableSetOf<String>()
        invalidatedDuringRequest = invalidated
        val items = try {
            withTimeoutOrNull(10_000) { request(ids) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        } finally {
            invalidatedDuringRequest = null
        }
        val time = now()
        for (id in ids) {
            val row = items?.nested(id)
            if (forwardIdentity(id) in invalidated || row?.text("id")?.let { forwardIdentity(it) in invalidated } == true) continue
            val result = when (row?.text("status")) {
                "ok" -> if (row.text("id").isNotBlank() && row.text("channel_id").isNotBlank()) Result.Found(row) else Result.Failed
                "deleted" -> Result.Deleted
                "unavailable" -> Result.Unavailable
                else -> Result.Failed
            }
            val expires = when (result) {
                is Result.Found -> time + 60_000
                Result.Deleted -> time + 300_000
                Result.Unavailable -> time + 30_000
                Result.Failed -> Long.MAX_VALUE
            }
            cache[id] = Cached(result, expires)
        }
    }
}

internal fun createForwardedMessages(session: Session) = ForwardedMessages(request = { ids ->
    val response = session.api.request(
        "/api/messages/forwards/resolve", "POST", obj("ids" to JsonArray(ids.map(::JsonPrimitive))),
    ).objectOrEmpty()
    checkNotNull(response.nested("data")["items"] as? Row)
})

@Composable
internal fun rememberForwardedMessages(
    session: Session,
    resolver: ForwardedMessages,
    lists: ChannelLinkLists,
    enabled: Boolean,
    open: (ChannelLinkTarget, String?) -> Unit,
): ForwardedMessageContent {
    LaunchedEffect(resolver, enabled) { if (enabled) resolver.run() }
    return { id, colors, menu ->
        DisposableEffect(resolver, id) {
            val stop = resolver.observe(id)
            onDispose(stop)
        }
        when (val result = resolver.result(id).takeIf { enabled }) {
            null -> ForwardNotice(session.t(if (enabled) "channelLink.loading" else "channelLink.loadFailed"), colors)
            ForwardedMessages.Result.Deleted, ForwardedMessages.Result.Unavailable ->
                ForwardNotice(session.t("channelLink.messageUnavailable"), colors)
            ForwardedMessages.Result.Failed -> ForwardNotice(
                session.t("channelLink.loadFailed"), colors, session.t("attachments.retry"),
            ) { resolver.retry(id) }
            is ForwardedMessages.Result.Found -> {
                val row = result.row
                val channelId = row.text("channel_id")
                val channel = linkedChannel(listOfNotNull(lists.channels.value[channelId]), channelId)
                if (channel == null) ForwardNotice(session.t(if (lists.synchronized.value) "channelLink.messageUnavailable" else "channelLink.loading"), colors)
                else {
                    val view = forwardMessageView(session, forwardRow(row), channel, lists.users.value)
                    ChannelLinkCardContent(view, colors, menu = menu) {
                        if (menu != null) open(ChannelLinkTarget(channel.id, row.text("id")), row.text("parent_id").ifBlank { null })
                    }
                }
            }
        }
    }
}

/** 一括解決の応答を、本文のリンクと同じ表示判定に渡す。転送元の Shape は開かない。 */
internal fun forwardRow(row: Row): Row {
    val author = row.nested("author")
    return JsonObject(row + obj(
        "display_data" to obj("author" to author, "attachments" to row.array("attachments")),
        "display_name" to author.text("display_name").ifBlank { author.text("user_name") },
    ))
}

@Composable
internal fun forwardMessageView(session: Session, row: Row, channel: LinkedChannel, users: Map<String, Row>): ChannelLinkView {
    val records by remember(session) { session.encryptionRecords() }.collectAsState(session.currentEncryptionRecords)
    val info = resolveChannelLink(
        ChannelLinkTarget(channel.id, row.text("id")), channel, true, LinkedMessageState(LinkedRow.Found(row)),
        session.isEncryptedChannel(channel.id), records, users, hidesContent = ::isAppMessage,
    )
    return channelLinkView(session, info)
}
