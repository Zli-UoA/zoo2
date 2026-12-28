package zoo.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import zoo.json

/** サーバーで確定したピン留め（アーカイブ中を除いた位置順のチャンネル ID）と、その版。 */
data class ChannelPinState(val ids: List<String>, val version: Long)

/**
 * 起動直後（オフライン起動・セッションの復元中を含む）に使う控え。版も保存するが、表示の比較には使わず、
 * 最初のサーバー応答は版によらず採用する。保存済みと同じ状態を保存し直さない判定に使う。
 */
fun encodeChannelPinCache(state: ChannelPinState): String = buildJsonObject {
    put("version", state.version)
    put("pins", JsonArray(state.ids.map(::JsonPrimitive)))
}.toString()

fun decodeChannelPinCache(raw: String): ChannelPinState? = try {
    val value = json.parseToJsonElement(raw) as? JsonObject
    val version = (value?.get("version") as? JsonPrimitive)?.longOrNull
    val ids = (value?.get("pins") as? JsonArray)?.map { (it as? JsonPrimitive)?.takeIf { item -> item.isString }?.content }
    if (version == null || ids == null || ids.any { it.isNullOrEmpty() }) null else ChannelPinState(ids.filterNotNull(), version)
} catch (_: Exception) {
    null
}

/** 端末内の控えのキー。サーバーとアカウントごとに分ける（ログアウト時はキャッシュごと消える）。 */
fun channelPinCacheKey(apiBaseUrl: String, userId: String): String =
    "zoo-compose:channel-pins:v1:$apiBaseUrl:$userId"
