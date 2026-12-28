package zoo

import androidx.compose.runtime.*
import io.ktor.http.encodeURLPathPart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*

data class ChannelReadPosition(val timestamp: Long, val hasUnread: Boolean, val cursor: String? = null)

fun channelReadPositionsCacheKey(config: Config) =
    "zoo-channel-read-positions:v1:${config.apiBaseUrl}:${config.userId}"

fun decodeChannelReadPositions(raw: String): Map<String, ChannelReadPosition> =
    json.parseToJsonElement(raw).jsonObject.mapNotNull { (id, value) ->
        val position = value as? JsonObject ?: return@mapNotNull null
        val timestamp = (position["timestamp"] as? JsonPrimitive)?.longOrNull ?: return@mapNotNull null
        id to ChannelReadPosition(
            timestamp, (position["unread"] as? JsonPrimitive)?.booleanOrNull == true,
            (position["cursor"] as? JsonPrimitive)?.contentOrNull?.takeIf { timestampMillis(it) == timestamp },
        )
    }.toMap()

fun encodeChannelReadPositions(positions: Map<String, ChannelReadPosition>): String = buildJsonObject {
    positions.forEach { (id, position) ->
        put(id, buildJsonObject {
            put("timestamp", position.timestamp)
            put("unread", position.hasUnread)
            position.cursor?.let { put("cursor", it) }
        })
    }
}.toString()

private fun Row.channelReadPosition(): ChannelReadPosition {
    val cursor = text("last_read_at")
    val timestamp = timestampMillis(cursor)
    return ChannelReadPosition(timestamp ?: Long.MIN_VALUE, flag("has_unread"), cursor.takeIf { timestamp != null })
}

/** 既読位置の控えは表示専用。先読みの開始と既読の送信には、今の接続の確認が要る。 */
internal class ChannelReadPositions(
    private val session: Session,
    initial: Map<String, ChannelReadPosition>?,
) {
    private val key = channelReadPositionsCacheKey(session.config)
    private val lock = Mutex()
    private val revision = MutableStateFlow(0L)

    var checked by mutableStateOf(false)
        private set
    private val history = DisplayHistory(initial)
    fun sources() = history.sources(session.networkRevision)
    val available get() = history.value != null
    val rows get() = history.value.orEmpty()
    var updates by mutableIntStateOf(0)
        private set
    var verified by mutableStateOf(false)
        private set

    fun reconnect() {
        verified = false
        checked = false
    }

    fun finishAttempt(connection: Int) {
        if (connection == session.networkRevision) checked = true
    }

    fun remove(ids: Set<String>) {
        revision.value++
        history.remove { it - ids }
    }

    /** 通信や既読の書き込みを待たせない。遅れて届いた控えを再採用しない。 */
    suspend fun restore() {
        if (available) return
        val started = revision.value
        val saved = try {
            val raw = session.platform.readCache(key) ?: return
            session.prepareDisplay { decodeChannelReadPositions(raw).filterNot { session.repo.sidebarChannelExcluded(it.key) } }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { return }
        if (started == revision.value && !available) {
            history.restore(saved)
        }
    }

    suspend fun refresh(connection: Int) = lock.withLock {
        val started = revision.value
        fun current() = started == revision.value && connection == session.networkRevision
        DisplayRead {
            val result = session.readDisplay("/api/channel-read-states", started)
            val previous = rows
            session.prepareDisplay {
                val fresh = result.confirmedRows().associate { row ->
                    val channel = row.text("channel_id")
                    require(channel.isNotBlank() && row.getValue("has_unread").jsonPrimitive.booleanOrNull != null)
                    channel to row.channelReadPosition()
                }.filterNot { session.repo.sidebarChannelExcluded(it.key) }
                if (fresh == previous) previous else fresh
            }
        }.collect(::current, onDenied = {
            revision.value++
            history.clear()
            verified = false
            checked = true
            withContext(NonCancellable) { session.platform.removeCache(key) }
        }) { accepted, _ ->
            val changed = !available || accepted !== rows
            history.confirm(accepted, connection)
            verified = true
            updates++
            // 保存中も先読みや会話の表示を開始できる。
            checked = true
            if (changed) persist()
        }
    }

    suspend fun mark(
        channelId: String, messageId: String, timestamp: Long,
        onReadStart: (ChannelReadPosition) -> Unit, viewingChannel: () -> Boolean,
    ) = lock.withLock {
        val saved = rows[channelId] ?: return@withLock
        if (!verified || timestamp <= saved.timestamp) return@withLock
        if (!session.env.online || !session.env.visible || !session.env.focused || !viewingChannel()) return@withLock
        onReadStart(saved)
        val started = revision.value
        val connection = session.networkRevision
        val result = session.api.request(
            "/api/channels/${channelId.encodeURLPathPart()}/read-state",
            "POST",
            obj("message_id" to messageId),
        ).jsonObject.getValue("data").jsonObject.channelReadPosition()
        if (started != revision.value || connection != session.networkRevision || channelId !in rows) return@withLock
        history.confirm(rows + (channelId to result), connection)
        persist()
    }

    private suspend fun persist() {
        val started = revision.value
        val accepted = rows
        try {
            val raw = session.prepareDisplay { encodeChannelReadPositions(accepted) }
            session.platform.writeDisplayProjection(key, raw) { revision.value == started }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) {
            // 保存が失敗しても、今回の確認済みの位置で表示を続ける。
        }
    }
}
