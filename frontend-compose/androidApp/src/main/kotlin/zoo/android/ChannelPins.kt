package zoo.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import zoo.array
import zoo.flag
import zoo.json
import zoo.rows
import zoo.Session
import zoo.text

/** サーバーで確定したピン留め（アーカイブ中を除いた位置順のチャンネル ID）と、その版。 */
internal data class ChannelPinState(val ids: List<String>, val version: Long)

/** 応答待ちのピン留め・解除。応答が届くまで、確定した一覧の上に重ねて表示する。`id` は操作ごとに一意。 */
internal data class PendingPin(val id: Long, val channelId: String, val pinned: Boolean)

/** 読み込みは窓の表示中だけ。受理済みの変更と保存はセッションの寿命で順に完了する。 */
internal class ChannelPins(private val session: Session, private val platform: AndroidPlatform) {
    private val cacheKey = channelPinCacheKey(session.config.apiBaseUrl, session.config.userId)
    private val writes = Mutex()
    private val saves = Mutex()
    private var cacheRead = platform.startupPins != null
    private var saved = platform.startupPins
    private var fromServer = false
    private var sequence = 0L
    private var confirmed by mutableStateOf(saved ?: ChannelPinState(emptyList(), 0L))
    private var pending by mutableStateOf<List<PendingPin>>(emptyList())

    fun snapshot() = confirmed.ids to pending
    val ids get() = pinsWithPending(confirmed.ids, pending)

    suspend fun restore() {
        if (cacheRead || fromServer) return
        val cached = try {
            val raw = platform.readCache(cacheKey)
            if (raw == null) null else withContext(Dispatchers.Default) { decodeChannelPinCache(raw) }
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { null }
        cacheRead = true
        if (!fromServer && cached != null) {
            confirmed = cached
            saved = cached
        }
    }

    suspend fun refresh() {
        adopt(session.readChannelPins())
    }

    private suspend fun adopt(response: JsonElement): Boolean {
        val state = withContext(Dispatchers.Default) { channelPinState(response) } ?: return false
        // 初回は端末の控えより版が古くても、サーバーの応答を採用する。
        if (fromServer && state.version < confirmed.version) return true
        fromServer = true
        confirmed = state
        saves.withLock {
            val latest = confirmed
            if (latest == saved) return@withLock
            try {
                val raw = withContext(Dispatchers.Default) { encodeChannelPinCache(latest) }
                platform.writeCache(cacheKey, raw)
                saved = latest
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                // 保存に失敗しても表示は維持し、次の取得時にもう一度保存する。
            }
        }
        return true
    }

    fun change(id: String, pinned: Boolean) {
        if (!platform.env.online) {
            session.toast = session.t("common.errors.network")
            return
        }
        val operation = PendingPin(++sequence, id, pinned)
        pending = pending + operation
        session.scope.launch {
            try {
                writes.withLock {
                    if (id in session.repo.channelsWithoutAccess.value) return@withLock
                    if (!adopt(session.setChannelPinned(id, pinned))) refresh()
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
internal fun channelPinState(response: JsonElement): ChannelPinState? {
    val root = response as? JsonObject ?: return null
    val body = root["data"] as? JsonObject ?: root
    if (body["pins"] !is JsonArray) return null
    val version = (body["version"] as? JsonPrimitive)?.longOrNull ?: return null
    val pins = body.array("pins").rows()
        .sortedWith(compareBy<zoo.Row>({ it.text("position").toLongOrNull() ?: Long.MAX_VALUE }, { it.text("channel_id") }))
        .filterNot { it.flag("archived") }
        .map { it.text("channel_id") }
        .filter { it.isNotEmpty() }
    return ChannelPinState(pins, version)
}

/**
 * 起動直後（オフライン起動・セッションの復元中を含む）に使う控え。版も保存するが、表示の比較には使わず、
 * 最初のサーバー応答は版によらず採用する。保存済みと同じ状態を保存し直さない判定に使う。
 */
internal fun encodeChannelPinCache(state: ChannelPinState): String = buildJsonObject {
    put("version", state.version)
    put("pins", JsonArray(state.ids.map(::JsonPrimitive)))
}.toString()

internal fun decodeChannelPinCache(raw: String): ChannelPinState? = try {
    val value = json.parseToJsonElement(raw) as? JsonObject
    val version = (value?.get("version") as? JsonPrimitive)?.longOrNull
    val ids = (value?.get("pins") as? JsonArray)?.map { (it as? JsonPrimitive)?.takeIf { item -> item.isString }?.content }
    if (version == null || ids == null || ids.any { it.isNullOrEmpty() }) null else ChannelPinState(ids.filterNotNull(), version)
} catch (_: Exception) {
    null
}

/**
 * 確定した並びに、応答待ちの操作を送った順に重ねる。書き込みは 1 件ずつ順に送るので、サーバーと同じ順になる。
 * ピン留めはサーバーと同じく末尾に足し（ピン済みなら位置を保つ）、解除はすぐ外す。
 */
internal fun pinsWithPending(confirmed: List<String>, pending: List<PendingPin>): List<String> {
    if (pending.isEmpty()) return confirmed
    val ids = confirmed.toMutableList()
    for (operation in pending) {
        if (!operation.pinned) ids.remove(operation.channelId)
        else if (operation.channelId !in ids) ids += operation.channelId
    }
    return ids
}

/** 端末内の控えのキー。サーバーとアカウントごとに分ける（ログアウト時はキャッシュごと消える）。 */
internal fun channelPinCacheKey(apiBaseUrl: String, userId: String): String =
    "zoo-compose:channel-pins:v1:$apiBaseUrl:$userId"
