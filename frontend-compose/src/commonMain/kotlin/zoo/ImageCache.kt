package zoo

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Session-local weighted LRU; concurrent consumers share loads and failures remain retryable. */
internal class AssetCache<T>(
    scope: CoroutineScope,
    private val maxBytes: Int = 32 * 1024 * 1024,
    private val maxEntries: Int = 256,
    private val weight: (T) -> Int,
) {
    private val job = SupervisorJob(scope.coroutineContext[Job])
    private val scope = CoroutineScope(scope.coroutineContext + job)
    private val mutex = Mutex()
    private val images = linkedMapOf<String, T>()
    private val pending = mutableMapOf<String, Deferred<T>>()
    private var bytes = 0
    private var closed = false

    // The UI can use a decoded hit during composition without waiting on a cache miss.
    fun getIfPresent(url: String): T? {
        if (!mutex.tryLock()) return null
        return try {
            touch(url)
        } finally {
            mutex.unlock()
        }
    }

    private fun touch(url: String): T? = images.remove(url)?.also { images[url] = it }

    suspend fun get(url: String, load: suspend () -> T): T {
        val request = mutex.withLock {
            touch(url)?.let { return it }
            pending.getOrPut(url) {
                scope.async(start = CoroutineStart.LAZY) {
                    try {
                        val image = load()
                        mutex.withLock {
                            if (!closed && weight(image) <= maxBytes && maxEntries > 0) {
                                images[url] = image
                                bytes += weight(image)
                                while (bytes > maxBytes || images.size > maxEntries) {
                                    bytes -= weight(images.remove(images.keys.first())!!)
                                }
                            }
                        }
                        image
                    } finally {
                        mutex.withLock { pending.remove(url) }
                    }
                }
            }
        }
        return request.await()
    }

    suspend fun remove(url: String) {
        mutex.withLock { images.remove(url)?.let { bytes -= weight(it) } }
    }

    fun close() {
        closed = true
        job.cancel()
        images.clear()
        pending.clear()
        bytes = 0
    }
}

/** Encoded images and decoded bitmaps have separate memory budgets. */
internal class ImageCache(scope: CoroutineScope, maxBytes: Int = 32 * 1024 * 1024, maxEntries: Int = 256) {
    private val cache = AssetCache<ByteArray>(scope, maxBytes, maxEntries) { it.size }
    suspend fun get(url: String, load: suspend () -> ByteArray): ByteArray = cache.get(url, load)
    suspend fun remove(url: String) = cache.remove(url)
    fun close() = cache.close()
}


/** Decoded images for one account, shared by its restored and signed-in screens. */
class DecodedImageCache(scope: CoroutineScope) {
    private val cache = AssetCache<androidx.compose.ui.graphics.ImageBitmap>(scope, maxBytes = 64 * 1024 * 1024) {
        (it.width.toLong() * it.height * 4).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
    }

    fun getIfPresent(key: String) = cache.getIfPresent(key)

    suspend fun get(key: String, load: suspend () -> androidx.compose.ui.graphics.ImageBitmap) = cache.get(key, load)

    fun getPreviewIfPresent(key: String) = cache.getIfPresent("preview:$key")

    suspend fun preview(key: String, load: suspend () -> androidx.compose.ui.graphics.ImageBitmap) =
        cache.get("preview:$key", load)

    fun getRestoredPreviewIfPresent(key: String) = cache.getIfPresent("restored-preview:$key")

    suspend fun restoredPreview(key: String, load: suspend () -> androidx.compose.ui.graphics.ImageBitmap) =
        cache.get("restored-preview:$key", load)

    fun close() = cache.close()

    companion object {
        fun attachmentKey(version: Long, variantKey: String) = "attachment:$version:$variantKey"
    }
}
