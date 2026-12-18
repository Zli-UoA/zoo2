package zoo.android

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.security.MessageDigest
import kotlinx.serialization.json.JsonPrimitive
import zoo.Row
import zoo.nested
import zoo.text

// The network-layer policy is required even in frames where document-start scripts do not run.
private const val connectionAllowlistWebViewVersion = 152
internal fun zapConnectionAllowlistSupported(versionName: String?): Boolean =
    (versionName?.substringBefore('.')?.toIntOrNull() ?: 0) >= connectionAllowlistWebViewVersion

internal fun zapWebViewCanIsolate(context: Context): Boolean =
    zapConnectionAllowlistSupported(WebViewCompat.getCurrentWebViewPackage(context)?.versionName) &&
        WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT) &&
        WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)

private const val maxBundleBytes = 4 * 1024 * 1024
private val assetSegment = Regex("[a-zA-Z0-9._-]{1,64}")
private val mimeTypes = mapOf(
    "html" to "text/html", "css" to "text/css", "js" to "text/javascript", "mjs" to "text/javascript",
    "json" to "application/json", "svg" to "image/svg+xml", "png" to "image/png", "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg", "gif" to "image/gif", "avif" to "image/avif", "webp" to "image/webp",
    "woff" to "font/woff", "woff2" to "font/woff2", "ttf" to "font/ttf", "mp3" to "audio/mpeg",
    "mp4" to "video/mp4", "wasm" to "application/wasm",
)

internal class ZapWebBundle private constructor(
    val entry: String,
    private val files: Map<String, ByteArray>,
) {
    private fun path(url: Uri, origin: String): String? {
        val path = url.encodedPath?.removePrefix("/") ?: return null
        return path.takeIf { url.scheme == "https" && "${url.scheme}://${url.encodedAuthority}" == origin && it in files }
    }

    fun page(url: Uri, origin: String): Boolean = path(url, origin)?.endsWith(".html") == true

    fun containsPage(path: String): Boolean = path.endsWith(".html") && path in files

    // Match only the path against verified files. Keep the original query and fragment verbatim.
    fun canonicalPage(route: String): String? {
        val end = route.indexOfAny(charArrayOf('?', '#')).let { if (it < 0) route.length else it }
        val path = route.substring(0, end).removePrefix("/")
        if (!path.endsWith(".html")) return null
        val asset = path.split('/').filterNot { it == "." }.joinToString("/")
        return if (containsPage(asset)) asset + route.substring(end) else null
    }

    fun assetChunk(path: String, offset: Int): String {
        val bytes = files[path] ?: error("ZAP_INVALID_ASSET")
        if ((!path.endsWith(".json") && !path.endsWith(".wasm")) || offset !in 0..bytes.size) {
            error("ZAP_INVALID_ASSET")
        }
        val length = minOf(192 * 1024, bytes.size - offset)
        return Base64.encodeToString(bytes, offset, length, Base64.NO_WRAP)
    }

    fun serve(request: WebResourceRequest, origin: String): WebResourceResponse? {
        if (request.method != "GET") return null
        val path = path(request.url, origin) ?: return null
        if (request.isForMainFrame && !path.endsWith(".html")) return null
        val type = mimeTypes.getValue(path.substringAfterLast('.'))
        val policy = "default-src 'none'; script-src $origin 'unsafe-inline' 'wasm-unsafe-eval'; " +
            "style-src $origin 'unsafe-inline'; img-src $origin data: blob:; font-src $origin data:; " +
            "media-src $origin blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; " +
            "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        return WebResourceResponse(type, "UTF-8", 200, "OK", mapOf(
            "Content-Security-Policy" to policy,
            "Connection-Allowlist" to "(response-origin); redirects=block; webrtc=block",
            "Permissions-Policy" to "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
            "X-Content-Type-Options" to "nosniff",
            "X-DNS-Prefetch-Control" to "off",
            "Referrer-Policy" to "no-referrer",
            "Cache-Control" to "no-store",
        ), ByteArrayInputStream(files.getValue(path)))
    }

    companion object {
        fun parse(bundle: Row): ZapWebBundle? = runCatching {
            val manifest = bundle.nested("manifest")
            require(manifest.text("api") == "2")

            val entry = manifest.text("entry")
            val encoded = bundle.nested("files")
            require(encoded.size in 1..256 && entry.endsWith(".html"))
            var bytes = 0
            val index = StringBuilder()
            val files = encoded.toSortedMap().mapValues { (path, value) ->
                require(path.length <= 240 && path.split('/').all { it.matches(assetSegment) && it !in setOf(".", "..") })
                require(path.substringAfterLast('.', "") in mimeTypes)
                val raw = (value as JsonPrimitive).content
                require(raw.length <= (maxBundleBytes + 2) / 3 * 4)
                Base64.decode(raw, Base64.NO_WRAP).also { data ->
                    bytes += data.size
                    require(bytes <= maxBundleBytes && Base64.encodeToString(data, Base64.NO_WRAP) == raw)
                    index.append(path).append('\n').append(sha256(data)).append('\n')
                }
            }
            require(files[entry]?.isNotEmpty() == true && bytes.toString() == manifest.text("bytes"))
            require(sha256(index.toString().toByteArray()) == manifest.text("sha256"))
            ZapWebBundle(entry, files)
        }.getOrNull()

        private fun sha256(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    }
}

@android.annotation.SuppressLint("SetJavaScriptEnabled", "RequiresFeature")
internal fun configureZapBundle(
    browser: WebView,
    origin: String,
    bundle: ZapWebBundle,
    onHistory: (Boolean) -> Unit,
    onMessage: (String) -> Unit,
): Boolean {
    if (!zapWebViewCanIsolate(browser.context)) return false
    browser.settings.apply {
        javaScriptEnabled = true
        allowFileAccess = false
        allowContentAccess = false
        domStorageEnabled = false
        javaScriptCanOpenWindowsAutomatically = false
        setSupportMultipleWindows(false)
        setGeolocationEnabled(false)
        mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
        blockNetworkLoads = true
        mediaPlaybackRequiresUserGesture = true
    }
    browser.webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            !request.isForMainFrame || !bundle.page(request.url, origin)

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            onHistory(view.canGoBack())
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
            bundle.serve(request, origin) ?: WebResourceResponse(
                "text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(byteArrayOf()),
            )
    }
    WebViewCompat.addWebMessageListener(browser, "ZapNative", setOf(origin)) { _, message, source, main, _ ->
        if (main && source.toString() == origin) message.data?.let(onMessage)
    }
    val bridge = browser.context.assets.open("zap-native/zap-bridge.js").bufferedReader().use { it.readText() }
    WebViewCompat.addDocumentStartJavaScript(browser, bridge, setOf("*"))
    return true
}
