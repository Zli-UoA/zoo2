package zoo

import androidx.compose.runtime.mutableStateMapOf
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

const val instanceColorsCacheKey = "activitypub-instance-colors"

fun decodeInstanceColors(raw: String): Map<String, Int> =
    json.parseToJsonElement(raw).jsonObject.mapNotNull { (host, value) ->
        (value as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..0xffffff }?.let { host to it }
    }.toMap()

/** 表示色は本文から独立している。各窓の要求が重なっても、確認と保存はアカウントごとにまとめる。 */
class InstanceColors internal constructor(private val app: Session) {
    private val colors = mutableStateMapOf<String, Int?>()
    val value: Map<String, Int?> get() = colors
    private val transient = mutableSetOf<String>()
    private val writes = Mutex()
    private var restored = false
    private var local: Deferred<Map<String, Int>>? = null
    private class Connection(val revision: Int) {
        val gate = Mutex()
        val checked = mutableSetOf<String>()
    }
    private var connection = Connection(app.networkRevision)

    fun seed(saved: Map<String, Int?>) {
        if (restored || saved.isEmpty()) return
        if (colors.isEmpty()) colors.putAll(saved)
        else saved.forEach { (host, color) -> if (host !in colors) colors[host] = color }
        restored = true
        local = null
    }

    private suspend fun saved(): Map<String, Int> {
        if (restored) return emptyMap()
        val read = local ?: app.scope.async {
            try {
                val raw = app.platform.readCache(instanceColorsCacheKey)
                if (raw == null) emptyMap() else app.prepareDisplay { decodeInstanceColors(raw) }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { emptyMap() }
        }.also { local = it }
        return read.await()
    }

    private suspend fun persist() = withContext(NonCancellable) {
        writes.withLock {
            if (!app.scope.isActive) return@withLock
            // 復元より通信が速くても、今回の対象外の色を前回の保存範囲から落とさない。
            seed(saved())
            restored = true
            local = null
            val snapshot = colors.toMap()
            val exclude = transient.toSet()
            try {
                val raw = app.prepareDisplay {
                    snapshot.mapNotNull { (host, color) ->
                        color?.takeUnless { host in exclude }?.let { host to JsonPrimitive(it) }
                    }.toMap().takeIf { it.isNotEmpty() }?.let { JsonObject(it).toString() }
                }
                if (raw == null) app.platform.removeCache(instanceColorsCacheKey)
                else app.platform.writeCache(instanceColorsCacheKey, raw)
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { /* 表示中の色は保つ。 */ }
        }
    }

    private class Batch(val rows: Map<String, Int?>, val reusable: Boolean)

    suspend fun load(hosts: List<String>, online: Boolean) {
        if (connection.revision != app.networkRevision) connection = Connection(app.networkRevision)
        val request = connection
        fun current() = app.scope.isActive && request.revision == app.networkRevision
        request.gate.withLock {
            if (!current()) return
            for (batch in hosts.filterNot { it in request.checked }.chunked(12)) {
                if (!current()) return
                try {
                    DisplayRead(
                        saved = if (restored) null else ({ Batch(saved(), true) }),
                        latest = {
                            val query = batch.joinToString(",").encodeURLParameter()
                            val response = app.displayResponse("/api/activitypub/instance-colors?hosts=$query", 0)
                            app.prepareDisplay {
                                val rows = response.body.jsonObject
                                val result = buildMap<String, Int?> {
                                    for (host in batch) {
                                        val entry = rows[host] ?: continue
                                        if (entry is JsonNull) put(host, null)
                                        else entry.jsonPrimitive.content.removePrefix("#").takeIf { it.length == 6 }
                                            ?.toIntOrNull(16)?.let { put(host, it) }
                                    }
                                }
                                Batch(result, response.reusable)
                            }
                        },
                    ).collect(::current, refresh = online && app.env.online, onDenied = {
                        colors.clear()
                        transient.clear()
                        restored = true
                        local = null
                        persist()
                    }) { result, origin ->
                        if (origin == DisplayOrigin.Saved) {
                            seed(result.rows)
                        } else {
                            colors.putAll(result.rows)
                            request.checked.addAll(result.rows.keys)
                            if (result.reusable) transient.removeAll(result.rows.keys) else transient.addAll(batch)
                            persist()
                        }
                    }
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (failure: Exception) { if (failure.deniesDisplayAccess) return }
            }
        }
    }
}
