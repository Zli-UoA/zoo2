package zoo.android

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
import zoo.text

/** サーバーで確定したピン留め（アーカイブ中を除いた位置順のチャンネル ID）と、その版。 */
internal data class ChannelPinState(val ids: List<String>, val version: Long)

/** 応答待ちのピン留め・解除。応答が届くまで、確定した一覧の上に重ねて表示する。 */
internal data class PendingPin(val channelId: String, val pinned: Boolean)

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

/** 起動直後に使う控え。版も保存し、遅れて届いた古い応答で巻き戻さない。 */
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
 * 確定した並びに、応答待ちの操作を重ねる。ピン留めはサーバーと同じく末尾に足し、解除はすぐ外す。
 * 同じチャンネルへの操作は、あとの操作を優先する。
 */
internal fun pinsWithPending(confirmed: List<String>, pending: List<PendingPin>): List<String> {
    if (pending.isEmpty()) return confirmed
    val latest = LinkedHashMap<String, Boolean>()
    pending.forEach { latest.remove(it.channelId); latest[it.channelId] = it.pinned }
    val removed = latest.filterValues { !it }.keys
    val kept = confirmed.filterNot { it in removed }
    return kept + latest.filterValues { it }.keys.filterNot { it in kept }
}

/** 端末内の控えのキー。サーバーとアカウントごとに分ける（ログアウト時はキャッシュごと消える）。 */
internal fun channelPinCacheKey(apiBaseUrl: String, userId: String): String =
    "zoo-compose:channel-pins:v1:$apiBaseUrl:$userId"
