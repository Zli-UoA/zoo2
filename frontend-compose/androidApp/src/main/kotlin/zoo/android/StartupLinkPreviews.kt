package zoo.android

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import zoo.PreviewData

/** Main-confined. Different rows can show the same URL. A cancelled row leaves the next reader free to load it. */
internal class StartupLinkPreviews(
    private val previews: MutableMap<String, PreviewData?>,
    private val read: suspend (String) -> PreviewData?,
) {
    private val loading = mutableMapOf<String, Mutex>()

    suspend fun restore(url: String, current: () -> Boolean) {
        if (url in previews || !current()) return
        val lock = loading.getOrPut(url) { Mutex() }
        lock.withLock {
            if (url in previews || !current()) return
            val result = read(url)
            currentCoroutineContext().ensureActive()
            if (current()) {
                previews[url] = result
                loading.remove(url)
            }
        }
    }
}
