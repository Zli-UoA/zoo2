package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import zoo.Session
import zoo.json
import zoo.android.ui.*

@OptIn(ExperimentalCoroutinesApi::class)
internal class ThemeTopicRegistry(
    private val app: Session,
    private val platform: AndroidPlatform,
    reconnects: StateFlow<Long>,
) {
    private var cachedTopics by mutableStateOf<List<ThemeTopic>?>(null)
    val themeTopics get() = serverTopics.value ?: cachedTopics

    private var themeTopicCacheWrite: Job? = null
    private val themeTopicCacheKey get() = themeTopicCacheKey(app.config.apiBaseUrl, app.config.userId)

    /** 前回取得したテーマトピックを、取得を待たずに出す（Web の控えと同じ）。オフラインの起動でもフォルダに分ける。 */
    suspend fun loadCachedThemeTopics() {
        val cached = try {
            platform.readCache(themeTopicCacheKey)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        } ?: return
        val topics = try { themeTopicsFrom(json.parseToJsonElement(cached)) } catch (_: Exception) { null } ?: return
        cachedTopics = topics
    }

    // One collector per session, even when multiple windows are visible.
    val serverTopics: StateFlow<List<ThemeTopic>?> = reconnects
        .mapLatest {
            try {
                themeTopicsFrom(app.api.request("/api/workspace/theme-topics"))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null // Keep the last successful response, including an empty list.
            }
        }
        .filterNotNull()
        .distinctUntilChanged()
        .onEach(::writeCache)
        .stateIn(app.scope, SharingStarted.WhileSubscribed(), null)

    private fun writeCache(topics: List<ThemeTopic>) {
        // 控えの書き込みは取得と切り離し、再接続による次の取得を待たせない。書き込みは届いた順に行う。
        val previous = themeTopicCacheWrite
        themeTopicCacheWrite = app.scope.launch {
            previous?.join()
            try {
                platform.writeCache(themeTopicCacheKey, encodeThemeTopics(topics))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Keep the registry for this session if the disk cache is unavailable.
            }
        }
    }
}
