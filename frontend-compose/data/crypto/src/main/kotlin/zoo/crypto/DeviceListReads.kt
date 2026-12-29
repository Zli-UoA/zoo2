package zoo.crypto

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import zoo.SharedReadRequests

/** 複数窓で共有するのは実行中の一回だけ。鍵や端末の一覧を読み取り用ストアに残さない。 */
internal class DeviceListReads(
    scope: CoroutineScope,
    private val io: CoroutineDispatcher,
    private val ready: StateFlow<ActiveKeyStore?>,
    private val setup: E2eeSetup,
    private val devices: suspend () -> JsonArray,
) : DeviceDirectory {
    private data class Query(val store: ActiveKeyStore, val connection: Int, val revision: Long)
    private val requests = SharedReadRequests<Query, DeviceOverview>(scope)
    override val changes = MutableStateFlow(DeviceChange())

    override suspend fun read(store: ActiveKeyStore, connection: Int): DeviceOverview {
        val change = changes.value
        val query = Query(store, connection, change.revision)
        check(ready.value === store)
        return requests.read(query) {
            withContext(io) {
                val checked = setup.deviceOverview(store, devices)
                if (change.removed.isEmpty()) checked
                else DeviceOverview(checked.status, checked.devices.filterNot { it.deviceId in change.removed })
            }
        }.also { check(ready.value === store && changes.value.revision == query.revision) }
    }

    override fun invalidate(removed: Set<String>, denied: Boolean) {
        changes.update { DeviceChange(it.revision + 1, it.removed + removed, denied) }
    }
}
