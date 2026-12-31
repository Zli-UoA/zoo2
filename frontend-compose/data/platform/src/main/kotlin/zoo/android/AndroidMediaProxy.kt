package zoo.android

import android.content.Context
import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.URLProtocol
import io.ktor.http.Url
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.ApiException
import zoo.DisplayRead
import zoo.publicServiceEndpoint
import zoo.prohibitsStorage
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import zoo.endpoint
import zoo.proxyImageUrl
import zoo.publicUrl

private val proxyDownloads = Semaphore(2)
private val directImageHosts = setOf(
    "attachments.zliusercontent.com",
    "avater.zliusercontent.com",
    "emoji.zliusercontent.com",
    "emoji.zli.works",
)

internal suspend fun <T> downloadThroughProxy(push: Boolean, load: suspend () -> T): T {
    if (!push) return proxyDownloads.withPermit { load() }
    check(proxyDownloads.tryAcquire()) { "Image proxy is busy" }
    try { return load() } finally { proxyDownloads.release() }
}

internal suspend fun <T : Any> downloadProxyImage(push: Boolean, load: suspend () -> T): T =
    withTimeoutOrNull(if (push) 2_500L else 15_000L) {
        try {
            downloadThroughProxy(push, load)
        } catch (failure: ImageHttpFailure) {
            if (failure.status != 429 && failure.status !in 500..599) throw failure
            delay(350)
            downloadThroughProxy(push, load)
        }
    } ?: error("Image proxy download timed out")

internal data class ImageRequest(val url: String, val proxied: Boolean = false)

internal fun sameImageOrigin(left: Url, right: Url) =
    left.protocol == right.protocol && left.host == right.host && left.port == right.port

internal fun Url.isDedicatedImageOrigin(): Boolean =
    protocol == URLProtocol.HTTPS && port == URLProtocol.HTTPS.defaultPort && host in directImageHosts

internal fun imageRequest(base: String, source: String, proxy: String): ImageRequest? {
    val url = normalizedImageSource(base, source) ?: return null
    val workspaceOrigin = publicUrl(base)?.let { sameImageOrigin(it, url) } == true
    if (url.protocol == URLProtocol.HTTPS && (workspaceOrigin || url.isDedicatedImageOrigin())) {
        return ImageRequest(url.toString())
    }
    val proxyEndpoint = if (proxy.startsWith('/') && !proxy.startsWith("//")) endpoint(base, proxy) else proxy
    return proxyImageUrl(proxyEndpoint, url.toString())
        ?.takeIf { publicUrl(it)?.protocol?.name == "https" }
        ?.let { ImageRequest(it, proxied = true) }
}

/** Resolve the deployment's proxy once across concurrent images and retain it for cached reads after restart. */
class AndroidMediaProxy(context: Context, private val base: String, private val clock: () -> Long = System::currentTimeMillis) {
    private val prefs = context.getSharedPreferences("media-proxy", Context.MODE_PRIVATE)
    private val lock = Mutex()
    private var retryAfter = 0L

    suspend fun image(
        source: String, http: HttpClient, cache: AndroidImageCache,
        online: Boolean = true, limit: Int = 20 * 1024 * 1024, push: Boolean = false, bypassCache: Boolean = false,
    ): ByteArray {
        val cacheSource = normalizedImageSource(base, source)?.toString() ?: error("Invalid image URL")
        if (!bypassCache) cache.cachedPublicImage(cacheSource, limit)?.let { return it }
        if (!online && !push) throw IOException("Image is unavailable offline")
        suspend fun resolve(url: String): ImageRequest {
            if (!push) return request(url, http, online)
            val saved = withContext(Dispatchers.IO) { imageRequest(base, url, savedEndpoint()) }
            return withTimeoutOrNull(750) { request(url, http, online, timeoutMillis = 700) }
                ?: requireNotNull(saved) { "Image proxy lookup timed out" }
        }
        val route = resolve(cacheSource)
        if (route.proxied) return downloadProxyImage(push) { cache.download(route, limit, bypassCache, cacheSource) }
        return cache.download(route, limit, bypassCache, cacheSource, redirectRoute = ::resolve, push = push)
    }

    private fun savedEndpoint(): String = runCatching {
        publicServiceEndpoint("text/plain", prefs.getString(base, "").orEmpty())
    }.getOrDefault("")

    private class Route(val endpoint: String, val reusable: Boolean)

    internal suspend fun request(source: String, http: HttpClient, online: Boolean, timeoutMillis: Long = 5_000): ImageRequest {
        imageRequest(base, source, "")?.let { return it }
        val proxy = withContext(Dispatchers.IO) {
            lock.withLock { route(http, online, timeoutMillis) }
        }
        return requireNotNull(imageRequest(base, source, proxy)) { "Image media-proxy is unavailable" }
    }

    private suspend fun route(http: HttpClient, online: Boolean, timeoutMillis: Long): String {
        val now = clock()
        var selected = savedEndpoint()
        val checked = prefs.getLong("$base:checked", 0L)
        if (!online || now < retryAfter || selected.isNotEmpty() && now - checked in 0 until 86_400_000L)
            return selected

        fun accept(route: Route) {
            selected = route.endpoint
            if (selected.isBlank()) retryAfter = now + 30_000
            if (route.reusable && selected.isNotEmpty()) {
                prefs.edit().putString(base, selected).putLong("$base:checked", now).apply()
            } else {
                prefs.edit().remove(base).remove("$base:checked").apply()
            }
        }

        val result = try {
            withTimeoutOrNull(timeoutMillis) {
                DisplayRead {
                    val response = http.get(endpoint(base, "/media-proxy-endpoint"))
                    if (response.status.value != 200) throw ApiException(response.status.value)
                    Route(publicServiceEndpoint(response.headers["Content-Type"], response.bodyAsText()),
                        !response.headers.prohibitsStorage)
                }.collect({ true }, onDenied = { accept(Route("", false)) }) { route, _ -> accept(route) }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            retryAfter = now + 30_000
            return selected
        }
        if (result == null) {
            retryAfter = now + 30_000
            require(selected.isNotBlank()) { "Image proxy lookup timed out" }
        }
        return selected
    }
}
