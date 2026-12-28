package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import zoo.*
import zoo.android.ui.*
import kotlin.time.TimeSource

private fun forwardIdentity(id: String): String =
    id.trim().lowercase().removePrefix("urn:uuid:").removeSurrounding("{", "}").replace("-", "")

internal fun forwardedMessageIds(row: Row): List<String> =
    row.array("forwarded_message_ids")
        .mapNotNull { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.content }
        .map(String::trim)
        .filter(::isMessageId)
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
        class Found(val row: Row) : Result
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

    private var generation = 0L

    suspend fun run() {
        val visit = ++generation
        cache.clear()
        try {
            while (true) {
                currentCoroutineContext().ensureActive()
                val time = now()
                cache.entries.removeAll { it.value.expires <= time }
                val excess = cache.size - 256
                if (excess > 0) {
                    cache.keys.filterNot(active::containsKey).take(excess).forEach { cache.remove(it) }
                }
                if (active.keys.any { it !in cache }) {
                    delay(20)
                    val batch = active.keys.filterNot(cache::containsKey).take(100)
                    if (batch.isNotEmpty()) load(batch, visit)
                } else {
                    val expiry = active.keys.mapNotNull { cache[it]?.expires?.takeIf { end -> end != Long.MAX_VALUE } }.minOrNull()
                    if (expiry == null) changed.receive()
                    else withTimeoutOrNull((expiry - now()).coerceAtLeast(1)) { changed.receive() }
                }
            }
        } finally {
            // Revalidate after returning to the foreground or reconnecting.
            if (generation == visit) cache.clear()
        }
    }

    private suspend fun load(ids: List<String>, visit: Long) {
        val invalidated = mutableSetOf<String>()
        invalidatedDuringRequest = invalidated
        val items = try {
            withTimeoutOrNull(10_000) { request(ids) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        } finally {
            if (invalidatedDuringRequest === invalidated) invalidatedDuringRequest = null
        }
        currentCoroutineContext().ensureActive()
        if (generation != visit) return
        val time = now()
        for (id in ids) {
            if (id !in active) continue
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

private data class ForwardCard(val id: String, val enabled: Boolean, val result: ForwardedMessages.Result?)
private sealed interface ForwardCardIntent {
    data object Retry : ForwardCardIntent
    class Open(val row: Row) : ForwardCardIntent
}

@Composable
internal fun rememberForwardedMessages(
    session: Session,
    resolver: ForwardedMessages,
    lists: ChannelLinkLists,
    enabled: Boolean,
    open: (ChannelLinkTarget, String?) -> Unit,
): ForwardedMessageContent {
    rememberScreenStore<Boolean, Nothing, Unit>(
        resolver, enabled, { if (it) setOf(Unit) else emptySet() }, { resolver.run() },
    ) { _, _ -> }
    return { id, colors, menu ->
        val card = ForwardCard(id, enabled, resolver.result(id).takeIf { enabled })
        val store = rememberScreenStore<ForwardCard, ForwardCardIntent, String>(resolver to id, card,
            { setOfNotNull(it.id.takeIf { _ -> it.enabled }) }, { target ->
                val stop = resolver.observe(target)
                try { awaitCancellation() } finally { stop() }
            }) { current, intent ->
            if (!current.enabled || resolver.result(current.id) !== current.result) return@rememberScreenStore
            when (intent) {
                ForwardCardIntent.Retry -> if (current.result == ForwardedMessages.Result.Failed) resolver.retry(current.id)
                is ForwardCardIntent.Open -> {
                    val row = (current.result as? ForwardedMessages.Result.Found)?.row ?: return@rememberScreenStore
                    val channel = row.text("channel_id")
                    if (row === intent.row && lists.channels.value[channel] != null &&
                        channel !in session.repo.channelsWithoutAccess.value && !row.present("deleted_at")) {
                        open(ChannelLinkTarget(channel, row.text("id")), row.text("parent_id").ifBlank { null })
                    }
                }
            }
        }
        val viewState by store.state.collectChannelState()
        when (val result = viewState.result.takeIf { enabled && it === card.result }) {
            null -> ForwardNotice(session.t(if (enabled) "channelLink.loading" else "channelLink.loadFailed"), colors)
            ForwardedMessages.Result.Deleted, ForwardedMessages.Result.Unavailable ->
                ForwardNotice(session.t("channelLink.messageUnavailable"), colors)
            ForwardedMessages.Result.Failed -> ForwardNotice(
                session.t("channelLink.loadFailed"), colors, session.t("attachments.retry"),
            ) { store.dispatch(ForwardCardIntent.Retry) }
            is ForwardedMessages.Result.Found -> {
                val row = result.row
                val channelId = row.text("channel_id")
                val channel = linkedChannel(listOfNotNull(lists.channels.value[channelId]), channelId)
                if (channel == null) ForwardNotice(session.t(if (lists.synchronized.value) "channelLink.messageUnavailable" else "channelLink.loading"), colors)
                else {
                    val view = forwardMessageView(session, forwardRow(row), channel, lists)
                    ChannelLinkCardContent(view, colors, menu = menu) {
                        if (menu != null) store.dispatch(ForwardCardIntent.Open(row))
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

/** リンクの観測前に先読みした会話も、購読を増やさずに確認する。 */
internal fun forwardMessageState(
    row: Row, channelId: String, observed: Set<String>, hasLoadedCiphertext: (String) -> Boolean,
) = LinkedMessageState(
    LinkedRow.Found(row), hasCiphertext = channelId in observed || hasLoadedCiphertext(channelId),
)

@Composable
internal fun forwardMessageView(session: Session, row: Row, channel: LinkedChannel, lists: ChannelLinkLists): ChannelLinkView {
    val ciphertext by session.repo.linkedMessages.channelsWithCiphertext.collectAsState()
    return resolvedChannelLinkView(
        session, lists, ChannelLinkTarget(channel.id, row.text("id")), channel,
        forwardMessageState(row, channel.id, ciphertext, session.repo::hasLoadedCiphertext),
    )
}
