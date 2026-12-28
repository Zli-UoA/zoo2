package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

/** 各窓から受け取った操作を、送信順に確定済みの並びへ重ねる。 */
data class PendingPin(val id: Long, val channelId: String, val pinned: Boolean)

/** ピン留めの並びと変更中の操作はアカウントで共有する。読み取りの寿命は表示中の窓に従う。 */
class ChannelPins internal constructor(private val session: Session) {
    private val platform = session.platform
    private val cacheKey = channelPinCacheKey(session.config.apiBaseUrl, session.config.userId)
    private val writes = Mutex()
    private val saves = Mutex()
    private val reads = Mutex()
    private var cacheRead = platform.startupPins != null
    private var saved = platform.startupPins
    private var fromServer = false
    private var sequence = 0L
    private var revision = 0L
    private val history = DisplayHistory(saved)
    private var failedAt by mutableStateOf<Int?>(null)
    private val confirmed get() = history.value ?: ChannelPinState(emptyList(), 0L)
    private var pending by mutableStateOf<List<PendingPin>>(emptyList())

    internal fun sources() = history.sources(session.networkRevision, failed = failedAt == session.networkRevision).map { it.ids }
    val changes get() = pending
    val ids get() = pinsWithPending(confirmed.ids, pending)

    private suspend fun restoreOnce(): ChannelPinState? = reads.withLock {
        if (fromServer) return@withLock null
        if (cacheRead) return@withLock saved
        val raw = platform.readCache(cacheKey)
        val state = raw?.let { session.prepareDisplay { decodeChannelPinCache(it) } }
        if (fromServer) return@withLock null
        cacheRead = true
        saved = state
        state
    }

    suspend fun read(refresh: Boolean) {
        val request = revision
        val connection = session.networkRevision
        DisplayRead(
            saved = ::restoreOnce,
            latest = {
                try {
                    val body = session.readChannelPins()
                    session.prepareDisplay { requireNotNull(channelPinState(body)) }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    if (!failure.deniesDisplayAccess && request == revision && connection == session.networkRevision)
                        failedAt = connection
                    throw failure
                }
            },
        ).collect(
            current = { session.scope.isActive && request == revision && (!refresh || connection == session.networkRevision) },
            refresh = refresh,
            onDenied = {
                revision++
                fromServer = true
                history.clear()
                pending = emptyList()
                persist(null)
            },
        ) { state, origin ->
            if (origin == DisplayOrigin.Current) adopt(state)
            else if (!fromServer) history.restore(state)
        }
    }

    private suspend fun adopt(state: ChannelPinState) {
        // 最初のサーバー応答は端末の版より古くても採用する。
        if (fromServer && state.version < confirmed.version) return
        fromServer = true
        failedAt = null
        history.confirm(state, session.networkRevision)
        persist(state)
    }

    private suspend fun persist(state: ChannelPinState?) = withContext(NonCancellable) {
        saves.withLock {
            if (!session.scope.isActive || (state != null && (state != confirmed || state == saved))) return@withLock
            try {
                if (state == null) platform.removeCache(cacheKey)
                else platform.writeCache(cacheKey, session.prepareDisplay { encodeChannelPinCache(state) })
                saved = state
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                // 保存に失敗しても表示は維持し、次の取得時にもう一度保存する。
                saved = null
            }
        }
    }

    fun change(id: String, pinned: Boolean, online: Boolean) {
        if (!online) {
            session.toast = session.t("common.errors.network")
            return
        }
        val operation = PendingPin(++sequence, id, pinned)
        pending = pending + operation
        session.scope.launch {
            try {
                writes.withLock {
                    if (operation !in pending || id in session.repo.channelsWithoutAccess.value) return@withLock
                    val response = session.setChannelPinned(id, pinned)
                    if (operation !in pending) return@withLock
                    revision++
                    val value = session.prepareDisplay { channelPinState(response) }
                    if (operation !in pending) return@withLock
                    if (value != null) adopt(value) else read(refresh = true)
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { session.toast = session.t("common.errors.network") }
            finally { pending = pending.filterNot { it.id == operation.id } }
        }
    }
}

/**
 * `GET /api/channel-pins` と書き込みの応答（`data`）から、表示する並びと版を取り出す。
 * 書き込みの応答は `{"data": {"pins": [...], "version": n}}`、取得は `{"pins": [...], "version": n}`。
 */
fun channelPinState(response: JsonElement): ChannelPinState? {
    val root = response as? JsonObject ?: return null
    val body = root["data"] as? JsonObject ?: root
    val rows = body["pins"] as? JsonArray ?: return null
    if (rows.any { it !is JsonObject || it.text("channel_id").isBlank() }) return null
    val version = (body["version"] as? JsonPrimitive)?.longOrNull ?: return null
    val pins = rows.confirmedRows()
        .sortedWith(compareBy<Row>({ it.text("position").toLongOrNull() ?: Long.MAX_VALUE }, { it.text("channel_id") }))
        .filterNot { it.flag("archived") }
        .map { it.text("channel_id") }
    return ChannelPinState(pins, version)
}

/**
 * 確定した並びに、応答待ちの操作を送った順に重ねる。書き込みは 1 件ずつ順に送るので、サーバーと同じ順になる。
 * ピン留めはサーバーと同じく末尾に足し（ピン済みなら位置を保つ）、解除はすぐ外す。
 */
fun pinsWithPending(confirmed: List<String>, pending: List<PendingPin>): List<String> {
    if (pending.isEmpty()) return confirmed
    val ids = confirmed.toMutableList()
    for (operation in pending) {
        if (!operation.pinned) ids.remove(operation.channelId)
        else if (operation.channelId !in ids) ids += operation.channelId
    }
    return ids
}
