package zoo.android

import androidx.compose.runtime.MutableState
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import zoo.ZooApi
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import androidx.compose.runtime.mutableStateOf

/** 再接続はセッションごとに一度だけ処理する。no-store の一覧は応答時の画面だけに渡す。 */
internal class ThemeTopicRegistry(
    private val scope: CoroutineScope,
    private val api: ZooApi,
    private val folders: AccountFolders,
    private val reconnects: StateFlow<Long>,
) {
    private val windows = mutableSetOf<MutableState<TopicRegistry?>>()
    private var refresh: Job? = null

    private val access = Mutex()
    val saving = mutableStateOf(false)
    val failed = mutableStateOf(false)

    private fun publish(value: TopicRegistry?) {
        windows.forEach { it.value = value }
    }

    suspend fun reload() = access.withLock {
        failed.value = folders.registry.refresh(api, ::publish) == null
    }

    suspend fun save(body: JsonElement) = scope.async(start = CoroutineStart.UNDISPATCHED) {
        check(!saving.value)
        saving.value = true
        try {
            access.withLock {
                var reusable = true
                val response = api.request(ThemeTopics.path(Unit), "PATCH", body, onNoStore = { reusable = false })
                folders.registry.publish(ThemeTopics.codec.decode(response), reusable, ::publish)
                failed.value = false
            }
        } finally {
            saving.value = false
        }
    }.await()

    suspend fun observe(transient: MutableState<TopicRegistry?>) {
        windows.add(transient)
        if (windows.size == 1) {
            refresh = scope.launch {
                reconnects.collectLatest {
                    reload()
                }
            }
        }
        try {
            awaitCancellation()
        } finally {
            windows.remove(transient)
            if (windows.isEmpty()) {
                refresh?.cancel()
                refresh = null
            }
        }
    }
}
