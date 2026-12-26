package zoo.android.phone

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.util.UUID
import zoo.*
import zoo.phone.PhoneMedia

internal const val PHONE_ORIGIN = "https://zoo-phone.invalid"
internal fun phoneAsset(origin: String, url: String): String? {
    val uri = Uri.parse(url)
    if (uri.scheme != "https" || uri.encodedAuthority != Uri.parse(origin).encodedAuthority || uri.query != null || uri.fragment != null) return null
    return when (uri.encodedPath) {
        "/__zoo_phone__/index.html" -> "index.html"
        "/__zoo_phone__/engine.js" -> "engine.js"
        else -> uri.encodedPath?.removePrefix("/__zoo_phone__/")?.takeIf { it in PHONE_DENOISE_ASSETS }
    }
}

/**
 * 高品質の AI ノイズ除去の配信物のパス（`/__zoo_phone__/denoise/dfn/...` の `/__zoo_phone__/` より後ろ）。
 * APK には含めず、[DeepFilterDownload] が取得して置いたものを返す（`frontend/src/lib/call/denoise/assets.android.ts`）。
 */
internal fun phoneDeepFilterPath(origin: String, url: String): String? {
    val uri = Uri.parse(url)
    if (uri.scheme != "https" || uri.encodedAuthority != Uri.parse(origin).encodedAuthority || uri.query != null || uri.fragment != null) return null
    val path = uri.encodedPath?.removePrefix("/__zoo_phone__/")?.takeIf { it != uri.encodedPath } ?: return null
    return path.takeIf { it.startsWith(DEEPFILTER_PATH) && !it.contains("..") && !it.contains('%') }
}

/** AI ノイズ除去（RNNoise）の worklet と wasm。APK の assets/phone/ から返す（`frontend/src/lib/call/denoise/assets.android.ts`）。 */
internal val PHONE_DENOISE_ASSETS = mapOf(
    "denoise/rnnoise-worklet.js" to "application/javascript",
    "denoise/rnnoise.wasm" to "application/wasm",
    "denoise/rnnoise_simd.wasm" to "application/wasm",
)

/**
 * エンジンのページの CSP。worklet と wasm は同じ偽のオリジン（[PHONE_ORIGIN]）から読み、
 * 許可していないパスは shouldInterceptRequest が 403 にするので、外部へは出ない。
 */
internal const val PHONE_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; media-src blob:; base-uri 'none'; form-action 'none'"
class PhoneJavascriptBridge(private val receive: (String) -> Unit) {
    @JavascriptInterface fun postMessage(value: String) { if (value.length <= 131_072) receive(value) }
}

/** Only packaged assets can load. No remote HTML, navigation, storage or auth token bridge. */
@Suppress("SetJavaScriptEnabled")
internal class PhoneWebView(
    context: Context,
    private val mayCapture: () -> Boolean,
    private val event: (String, Row) -> Unit,
    /** 高品質の AI ノイズ除去の配信物（[DeepFilterDownload.asset]）。取得前・取得に失敗したときは null（404）。 */
    private val deepFilterAsset: (String) -> java.io.File? = { null },
    /** カメラを渡してよいか（利用者がカメラをオンにした通話の間だけ。docs/calls.md「ビデオと画面共有」）。 */
    private val mayCaptureVideo: () -> Boolean = { false },
) : PhoneMedia {
    private val origin = PHONE_ORIGIN
    private val main = Handler(Looper.getMainLooper())
    private val token = UUID.randomUUID().toString()
    private val loaded = CompletableDeferred<Unit>()
    private val commands = mutableMapOf<Long, CompletableDeferred<Unit>>()
    private var serial = 0L
    private var closed = false
    private var destroyed = false
    private val page = "$origin/__zoo_phone__/index.html"
    private val view = WebView(context.applicationContext)
    /** 映像タイルを描く面。通話画面に埋め込む（[CallVideoSurface]）。閉じたあとは使わない。 */
    internal val surface: WebView get() = view
    init {
        check(Looper.myLooper() == Looper.getMainLooper())
        // 映像タイルの外側は通話画面の背景を見せる
        view.setBackgroundColor(android.graphics.Color.TRANSPARENT)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false
            javaScriptCanOpenWindowsAutomatically = false
        }
        view.addJavascriptInterface(PhoneJavascriptBridge { value -> main.post { message(value) } }, "ZooNativePhone")
        view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                main.post {
                    val resources = request.resources.toSet()
                    val allowed = resources.isNotEmpty() && resources.all { resource ->
                        when (resource) {
                            PermissionRequest.RESOURCE_AUDIO_CAPTURE -> context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED && mayCapture()
                            PermissionRequest.RESOURCE_VIDEO_CAPTURE -> context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED && mayCaptureVideo()
                            else -> false
                        }
                    }
                    if (!closed && request.origin.toString().trimEnd('/') == origin && allowed) request.grant(resources.toTypedArray())
                    else request.deny()
                }
            }
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                phoneDeepFilterPath(origin, request.url.toString())?.takeIf { !request.isForMainFrame }?.let { path ->
                    val file = runCatching { deepFilterAsset(path) }.getOrNull()
                    return if (file != null && file.isFile) WebResourceResponse(deepFilterContentType(file.name), null, 200, "OK", mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff"), file.inputStream())
                    else WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0)))
                }
                val name = phoneAsset(origin, request.url.toString())
                val bytes = when {
                    name == "index.html" && request.isForMainFrame -> {
                        "<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width\"><meta http-equiv=\"Content-Security-Policy\" content=\"$PHONE_CSP\"></head><body><script src=\"/__zoo_phone__/engine.js\"></script></body></html>".toByteArray()
                    }
                    name != null && name != "index.html" && !request.isForMainFrame -> runCatching { context.assets.open("phone/$name").use { it.readBytes() } }.getOrNull()
                    else -> null
                }
                val type = if (name == "engine.js") "application/javascript" else PHONE_DENOISE_ASSETS[name] ?: "text/html"
                return if (bytes != null) WebResourceResponse(type, "UTF-8", 200, "OK", mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff"), ByteArrayInputStream(bytes))
                else WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0)))
            }
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: android.net.http.SslError) { handler.cancel(); fail() }
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) { if (request.isForMainFrame) fail() }
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { destroy(); fail(); return true }
        }
        view.loadUrl(page)
    }
    private fun fail() { if (!closed) { loaded.completeExceptionally(IllegalStateException("Phone engine unavailable")); event("failed", obj()) } }
    private fun message(raw: String) {
        if (closed) return
        val value = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return
        if (value.text("event") == "loaded" && view.url == page) { loaded.complete(Unit); return }
        if (value.text("token") != token) return
        val payload = value["payload"] as? JsonObject ?: obj()
        if (value.text("event") == "result") {
            val id = payload["id"]?.jsonPrimitive?.longOrNull ?: return
            val result = commands.remove(id) ?: return
            if (payload.flag("ok")) result.complete(Unit) else result.completeExceptionally(IllegalStateException("Phone operation failed"))
        } else event(value.text("event"), payload)
    }
    override suspend fun command(method: String, payload: Row) = withContext(Dispatchers.Main.immediate) {
        check(method in setOf("rtc.start", "rtc.event", "rtc.sfu.reply", "mute", "mute.status", "audio.processing", "diag.watch", "video.camera", "video.quality", "video.fullscreen"))
        withTimeout(15_000) {
            loaded.await(); check(!closed)
            val id = ++serial; val done = CompletableDeferred<Unit>(); commands[id] = done
            try {
                view.evaluateJavascript("window.ZooPhone.execute($id,${JSONObject.quote(token)},${JSONObject.quote(method)},JSON.parse(${JSONObject.quote(payload.toString())}));", null)
                done.await()
            } finally { commands.remove(id) }
        }
    }
    override fun close() {
        if (closed) return
        closed = true; loaded.cancel(); commands.values.forEach { it.cancel() }; commands.clear()
        // evaluateJavascript runs the synchronous media teardown before its completion callback.
        if (destroyed) return
        if (view.url == page) {
            runCatching { view.evaluateJavascript("window.ZooPhone&&window.ZooPhone.execute(0,${JSONObject.quote(token)},'close',{});", { destroy() }) }.onFailure { destroy() }
            main.postDelayed({ destroy() }, 1_000)
        } else destroy()
    }
    private fun destroy() { if (destroyed) return; destroyed = true; (view.parent as? android.view.ViewGroup)?.removeView(view); view.stopLoading(); view.removeJavascriptInterface("ZooNativePhone"); view.destroy() }
}
