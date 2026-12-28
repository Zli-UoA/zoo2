package zoo.android

import zoo.TopicRegistry
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import zoo.RequestApi
import zoo.ApiException
import zoo.android.ui.ThemeTopic
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonElement
import zoo.Environment

/** 再接続はセッションごとに一度だけ処理する。no-store の一覧は応答時の画面だけに渡す。 */
class ThemeTopicRegistry(
    private val scope: CoroutineScope,
    private val api: RequestApi,
    private val folders: FolderState,
    private val reconnects: StateFlow<Long>,
    private val displayDispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val connection: () -> Long = { reconnects.value },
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
        val network = connection()
        val result = folders.registry.refresh(api, displayDispatcher, connection, ::publish)
        if (connection() == network) failed.value = result == null
    }

    fun matches(base: List<ThemeTopic>): Boolean =
        (folders.registry.value ?: windows.firstNotNullOfOrNull { it.value })?.topics == base

    suspend fun save(body: JsonElement, allowed: () -> Boolean = { true }) = scope.async(start = CoroutineStart.UNDISPATCHED) {
        check(!saving.value)
        saving.value = true
        try {
            access.withLock {
                // 保存待ちの間に再接続で元データや権限が変わった場合は上書きしない。
                if (!allowed()) throw ApiException(409)
                val network = connection()
                var reusable = true
                val response = api.request(ThemeTopics.path(Unit), "PATCH", body, onNoStore = { reusable = false })
                val topics = withContext(displayDispatcher) { ThemeTopics.codec.decode(response) }
                if (network != connection() || !allowed()) throw ApiException(409)
                folders.registry.publish(topics, reusable, ::publish)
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

private data class WindowTopics(val connected: Boolean, val data: TopicRegistry?) {
    fun requests() = if (connected) setOf(Unit) else emptySet()
}

/** 一覧と管理画面で同じ窓の結果を使う。永続化しない応答は別の窓へ引き継がない。 */
@Composable
fun rememberThemeTopics(
    registry: ThemeTopicRegistry, platform: ScreenPlatform, env: Environment,
): TopicRegistry? = key(registry) {
    val transient = remember { mutableStateOf<TopicRegistry?>(null) }
    val current = WindowTopics(env.visible && env.online, platform.folders.registry.value ?: transient.value)
    val store = rememberScreenStore<WindowTopics, Nothing, Unit>(
        registry, current, WindowTopics::requests, { registry.observe(transient) },
    ) { _, _ -> }
    store.state.collectAsState().value.data
}
