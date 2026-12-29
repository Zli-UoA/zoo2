package zoo

import androidx.compose.runtime.*
import kotlinx.coroutines.*

/** Account-scoped preferences survive settings panels, and cancel with their Session. */
class SearchPreferencesController(private val app: Session, parent: CoroutineScope) {
    private val lifetime = SupervisorJob(parent.coroutineContext[Job])
    private val scope = CoroutineScope(parent.coroutineContext + lifetime)
    private var request: Job? = null
    private var generation = 0
    private var started = false
    var loading by mutableStateOf(true)
        private set

    var saving by mutableStateOf(false)
        private set

    var error by mutableStateOf("")
        private set

    fun ensureLoaded() {
        if (!started && app.config.userId.isNotEmpty()) {
            started = true
            retry()
        }
    }

    internal fun reconnect() {
        if (started && !saving) retry()
    }

    fun retry() {
        if (saving || !lifetime.isActive) return
        val version = ++generation
        request?.cancel()
        loading = true
        error = ""
        request =
            scope.launch {
                try {
                    app.readProjection(SearchEngineResource, version.toLong(), app.env.online, restore = true,
                        current = { version == generation && lifetime.isActive },
                        denied = { app.searchEngine = "google" },
                    ) { preference, origin ->
                        app.searchEngine = preference.engine
                        // 応答済みなら端末への保存中も次の選択を受け取る。
                        if (origin == DisplayOrigin.Current) loading = false
                    }
                } catch (cause: CancellationException) {
                    throw cause
                } catch (_: Exception) {
                    if (version == generation) error = "load"
                } finally {
                    if (version == generation) loading = false
                }
            }
    }

    fun save(next: String) {
        if (
            loading ||
                saving ||
                error == "load" ||
                next == app.searchEngine ||
                next !in searchEngines ||
                !lifetime.isActive
        )
            return
        saving = true
        error = ""
        scope.launch {
            try {
                var reusable = true
                app.api.request(SearchEngineResource.path(Unit), "PATCH", obj("search_engine" to next),
                    onNoStore = { reusable = false })
                ensureActive()
                generation++
                app.searchEngine = next
                app.storeProjection(SearchEngineResource, SearchEnginePreference(next).takeIf { reusable })
            } catch (cause: CancellationException) {
                throw cause
            } catch (_: Exception) {
                error = "save"
            } finally {
                saving = false
            }
        }
    }

    fun close() {
        lifetime.cancel()
    }
}

val searchEngines =
    linkedMapOf(
        "google" to "Google",
        "duckduckgo" to "DuckDuckGo",
        "yandex" to "Yandex",
        "baidu" to "Baidu",
    )

fun searchUrl(engine: String, query: String): String {
    val (url, key) =
        when (engine) {
            "duckduckgo" -> "https://duckduckgo.com/" to "q"
            "yandex" -> "https://yandex.com/search/" to "text"
            "baidu" -> "https://www.baidu.com/s" to "wd"
            else -> "https://www.google.com/search" to "q"
        }
    return io.ktor.http.URLBuilder(url).apply { parameters[key] = query }.buildString()
}
