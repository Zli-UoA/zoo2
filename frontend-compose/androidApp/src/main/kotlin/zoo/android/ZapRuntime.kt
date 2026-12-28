package zoo.android

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.location.Location
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.RequiresApi
import androidx.annotation.RequiresPermission
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.viewinterop.AndroidView
import zoo.android.ui.ZooDialog
import zoo.android.ui.UiIcon
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import com.google.zxing.BinaryBitmap
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.WriterException
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeWriter
import io.ktor.http.encodeURLPathPart
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.concurrent.Executor
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import zoo.ApiException
import zoo.Row
import zoo.ZooApi
import zoo.android.ui.AndroidColors
import zoo.android.ui.AndroidControlSize
import zoo.android.ui.TextAction
import zoo.android.ui.TextActionStyle
import zoo.android.ui.androidLabel
import zoo.array
import zoo.Session
import zoo.nested
import zoo.obj
import zoo.text
import kotlin.coroutines.resume

private const val storageBytes = 128 * 1024
private const val mediaBytes = 256 * 1024
internal const val zapScanInputBytes = 12 * 1024 * 1024
private const val scanMaxSide = 2048
private const val maxSourcePixels = 64L * 1024 * 1024
private val imageTypes = setOf("image/png", "image/jpeg", "image/webp")
private val operationScopes = mapOf(
    "request" to "network", "uploadFile" to "network", "downloadFile" to "network", "connectSocket" to "network",
    "getUserProfile" to "profile", "setClipboardData" to "clipboard", "getClipboardData" to "clipboard",
    "chooseImage" to "media", "previewImage" to "media", "scanCode" to "media",
    "getLocation" to "location", "share" to "share", "notify" to "notify", "login" to "login",
)

@Composable
internal fun zapScopeLabel(scope: String): String = when (scope) {
    "network" -> androidLabel("zap.scopes.network", "アプリが宣言した外部サービスと通信する")
    "profile" -> androidLabel("zap.scopes.profile", "Zooの表示名を読み取る")
    "clipboard" -> androidLabel("zap.scopes.clipboard", "クリップボードにアクセスする")
    "location" -> androidLabel("zap.scopes.location", "現在地を取得する")
    "media" -> androidLabel("zap.scopes.media", "画像の選択・表示・コードの読み取り")
    "share" -> androidLabel("zap.scopes.share", "このミニアプリの起動リンクを共有する")
    "notify" -> androidLabel("zap.scopes.notify", "Zoo 内に通知を表示する")
    "login" -> androidLabel("zap.scopes.login", "ミニアプリ用のサインインコードを発行する")
    else -> scope
}

internal data class ZapLaunchLink(
    val appId: String,
    val page: String?,
    val preview: String? = null,
    // 同じ URL の再受信でも、現在のページ履歴を破棄して指定ページを開く。
    val requestId: UUID = UUID.randomUUID(),
) {
    companion object {
        fun parse(incoming: Uri, workspace: Uri): ZapLaunchLink? {
            val link = if (incoming.scheme == "zoo2-zap" && incoming.host == "open") {
                Uri.parse(incoming.getQueryParameter("url") ?: return null)
            } else incoming
            if (!matchesOrigin(link, workspace)) return null
            return parsePath(link)
        }

        fun webGuide(incoming: Uri, trustedWebHost: String): Uri? =
            incoming.takeIf {
                it.scheme == "https" && it.host?.equals(trustedWebHost, ignoreCase = true) == true && parsePath(it) != null
            }

        private fun matchesOrigin(link: Uri, origin: Uri): Boolean =
            link.scheme == "https" && origin.scheme == "https" &&
                link.host?.equals(origin.host, ignoreCase = true) == true &&
                (if (link.port == -1) 443 else link.port) == (if (origin.port == -1) 443 else origin.port)

        private fun parsePath(link: Uri): ZapLaunchLink? {
            if (link.userInfo != null || link.pathSegments.size != 2 || link.pathSegments.first() != "zap") return null
            val app = link.pathSegments[1]
            if (!app.matches(Regex("[a-fA-F0-9-]{36}"))) return null
            val preview = link.getQueryParameter("preview")
            if (preview != null && !preview.matches(Regex("[a-fA-F0-9-]{36}"))) return null
            return ZapLaunchLink(app.lowercase(), link.getQueryParameter("page")?.takeIf { it.length <= 2048 }, preview?.lowercase())
        }
    }
}

private val zapStorageLock = Mutex()
private val zapMessages = Dispatchers.Default.limitedParallelism(1)

private sealed interface ZapRuntimeRead {
    data object Start : ZapRuntimeRead
    data class Appearance(val document: Int, val dark: Boolean, val language: String) : ZapRuntimeRead
    data class Foreground(val document: Int, val active: Boolean) : ZapRuntimeRead
}

private data class ZapWindow(val document: Int, val active: Boolean, val dark: Boolean, val language: String) {
    fun requests(): Set<ZapRuntimeRead> = when {
        document == 0 -> if (active) setOf(ZapRuntimeRead.Start) else emptySet()
        active -> setOf(ZapRuntimeRead.Appearance(document, dark, language), ZapRuntimeRead.Foreground(document, true))
        else -> setOf(ZapRuntimeRead.Foreground(document, false))
    }
}

internal class ZapPhotoPicker {
    private var pending: ((Uri?) -> Unit)? = null

    fun complete(uri: Uri?) {
        val result = pending
        pending = null
        result?.invoke(uri)
    }

    suspend fun pick(launch: () -> Unit): Uri = suspendCancellableCoroutine<Uri?> { result ->
        if (pending != null) result.resume(null)
        else {
            pending = { if (result.isActive) result.resume(it) }
            try {
                launch()
            } catch (failure: RuntimeException) {
                pending = null
                throw failure
            }
        }
    } ?: error("ZAP_CANCELLED")
}

internal suspend fun <T> checkedZapPhoto(check: suspend () -> Unit, read: suspend () -> T): T {
    check()
    val result = read()
    check()
    return result
}

internal fun zapLoginCode(issued: Uri, nonce: String): String {
    if (issued.getQueryParameters("state").lastOrNull() != nonce) error("ZAP_FAILED")
    return issued.getQueryParameters("code").lastOrNull()?.takeIf { it.isNotEmpty() } ?: error("ZAP_FAILED")
}

internal fun zapShareUrl(origin: String, appId: String, route: String): String =
    Uri.parse(origin).buildUpon().appendPath("zap").appendPath(appId)
        .appendQueryParameter("page", route).build().toString()

internal fun zapShareQr(url: String): JsonArray {
    // The mini app draws the quiet zone. Let ZXing choose the smallest version that fits.
    val matrix = try {
        QRCodeWriter().encode(url, BarcodeFormat.QR_CODE, 0, 0, mapOf(EncodeHintType.MARGIN to 0))
    } catch (_: WriterException) {
        error("ZAP_PAYLOAD_LIMIT")
    }
    return JsonArray((0 until matrix.height).map { y ->
        JsonArray((0 until matrix.width).map { x -> JsonPrimitive(matrix[x, y]) })
    })
}

internal fun zapShareText(text: String, timeline: Boolean): String {
    val limit = if (timeline) 500 else 280
    require(text.length <= limit && '\u0000' !in text) { "ZAP_INVALID_ARGUMENT" }
    return text.trim()
}

internal fun validZapTimelinePost(content: String): Boolean =
    content.codePointCount(0, content.length) <= 1000 && '\u0000' !in content

internal class ZapRuntimeControls {
    var canGoBack by mutableStateOf(false)
    var title by mutableStateOf("")
    var barColor by mutableStateOf<Color?>(null)
    var webView: WebView? = null

    fun send(value: Row) {
        // Quote the JSON as data. Untrusted strings cannot become JavaScript tokens.
        webView?.evaluateJavascript("globalThis.zapReceive(JSON.parse(${JsonPrimitive(value.toString())}))", null)
    }

    fun detach() {
        webView = null
        canGoBack = false
    }

    fun back() {
        webView?.goBack()
    }
}

@Composable
internal fun ZapRuntime(
    api: ZooApi,
    app: ZapApp,
    document: ZapDocument,
    controls: ZapRuntimeControls,
    colors: AndroidColors,
    dark: Boolean,
    language: String,
    displayName: String,
    shareChannels: List<Pair<String, String>>,
    launchUrl: String?,
    preview: Boolean = false,
    session: Session?, visible: Boolean, current: () -> Boolean,
    onFailure: () -> Unit,
) {
    val context = LocalContext.current
    if (!remember(context) { zapWebViewCanIsolate(context) }) {
        Text(
            androidLabel("zap.webViewUpdate", "ZAP を利用するには Android System WebView を 152 以降に更新してください。"),
            modifier = Modifier.padding(AndroidControlSize.textInset),
            color = colors.foreground,
        )
        return
    }
    val view = LocalView.current
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val active = visible && lifecycle.isAtLeast(Lifecycle.State.RESUMED)
    val foreground by rememberUpdatedState(active)
    val isCurrent by rememberUpdatedState(current)
    val state by rememberUpdatedState(Triple(dark, language, displayName))
    val eligibleChannels by rememberUpdatedState(shareChannels)
    val failure by rememberUpdatedState(onFailure)
    val scope = rememberCoroutineScope()
    val base = "/api/zap/${app.id.encodeURLPathPart()}"
    val version = app.version
    val storageKey = JsonArray(listOf(api.config.apiBaseUrl, api.config.userId, app.id).map(::JsonPrimitive)).toString()
    val verified = document.bundle
    val webOrigin = document.webOrigin
    val runtime = remember(document) { ZapRuntimeStore(scope) }
    DisposableEffect(runtime) { onDispose { runtime.close() } }
    val frame by runtime.state.collectChannelState()
    val declared = document.scopes
    val grants = remember { mutableSetOf<String>() }
    val calls = remember { ZapCalls() }
    val previewStorage = remember { java.util.concurrent.atomic.AtomicReference("{}") }
    var wasBackgrounded by remember { mutableStateOf(false) }
    var previousNotice by remember { mutableStateOf(-10000L) }
    val photoPicker = remember { ZapPhotoPicker() }
    var locationResult by remember { mutableStateOf<((Boolean) -> Unit)?>(null) }
    val pickPhoto = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        photoPicker.complete(uri)
    }
    val locationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        locationResult?.invoke(allowed)
        locationResult = null
    }

    val allow = androidLabel("apps.allow", "許可する")
    val ok = androidLabel("common.ok", "OK")
    val copy = androidLabel("zap.copyLink", "起動リンクをコピー")
    val timeline = androidLabel("zap.timeline", "Zoo のタイムライン")
    val pickChannel = androidLabel("zap.chooseChannel", "投稿先のチャンネルを選択")
    val post = androidLabel("zap.post", "投稿する")
    val translations = mapOf(
        "network" to zapScopeLabel("network"), "profile" to zapScopeLabel("profile"),
        "clipboard" to zapScopeLabel("clipboard"), "location" to zapScopeLabel("location"),
        "media" to zapScopeLabel("media"), "share" to zapScopeLabel("share"), "notify" to zapScopeLabel("notify"),
        "login" to zapScopeLabel("login"),
    )

    fun requireCurrent() {
        if (!isCurrent() || controls.webView == null || !foreground) error("ZAP_CANCELLED")
    }
    // OS は選択結果を Activity の RESUMED より先に渡す場合がある。
    suspend fun awaitForeground() {
        withTimeoutOrNull(15_000) { snapshotFlow { foreground }.first { it } } ?: error("ZAP_CANCELLED")
        requireCurrent()
    }

    suspend fun check(permission: String) {
        requireCurrent()
        if (preview) error("ZAP_PREVIEW_ONLY")
        api.request("$base/run", "POST", obj("version" to version, "check" to permission),
            beforeSend = { requireCurrent() })
        currentCoroutineContext().ensureActive()
        requireCurrent()
    }

    // 投稿先などの選択リストは候補が1件でも確定操作と区別する。
    suspend fun choose(title: String, description: String, alternatives: List<String>, confirmIcon: UiIcon? = null): Int {
        requireCurrent()
        return runtime.choose(ZapPrompt(title, description, alternatives, confirmIcon))
    }

    suspend fun confirm(title: String) {
        if (choose(app.name, title, listOf(allow), UiIcon.Check) != 0) error("ZAP_CANCELLED")
    }

    fun limited(value: String, size: Int): String {
        require(value.length <= size) { "ZAP_INVALID_ARGUMENT" }
        return value
    }

    suspend fun readPhoto(maxBytes: Int, transform: (ByteArray, String) -> JsonElement): JsonElement {
        confirm(translations.getValue("media"))
        check("media")
        val uri = photoPicker.pick {
            pickPhoto.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        }
        awaitForeground()
        return checkedZapPhoto({ check("media") }) {
            val (bytes, type) = withContext(Dispatchers.IO) {
                val type = context.contentResolver.getType(uri)
                if (type !in imageTypes) error("ZAP_INVALID_IMAGE")
                val bytes = context.contentResolver.openInputStream(uri)?.use { readZapPhotoBytes(it, maxBytes) }
                    ?: error("ZAP_INVALID_IMAGE")
                bytes to requireNotNull(type)
            }
            withContext(Dispatchers.Default) { transform(bytes, type) }
        }
    }

    suspend fun invoke(method: String, args: Row): JsonElement {
        requireCurrent()
        val generation = runtime.state.value.document
        operationScopes[method]?.let { required ->
            if (required !in grants) error("ZAP_PERMISSION_DENIED")
            if (required != "network") check(required)
        }
        return when (method) {
            "authorize" -> {
                val requested = args.text("scope")
                if (requested !in declared) error("ZAP_PERMISSION_DENIED")
                check(requested)
                val hosts = if (requested == "network") document.origins.joinToString(", ") else ""
                val description = listOf(translations.getValue(requested), hosts).filter(String::isNotBlank).joinToString("\n")
                if (runtime.state.value.prompt != null) error("ZAP_BUSY")
                if (choose(app.name, description, listOf(allow), UiIcon.Check) != 0) return JsonPrimitive(false)
                check(requested)
                grants.add(requested)
                JsonPrimitive(true)
            }
            "setNavigationBarTitle" -> {
                controls.title = limited(args.text("title"), 80)
                JsonNull
            }
            "setNavigationBarColor" -> {
                val color = args.text("color")
                if (!color.matches(Regex("#[0-9a-fA-F]{6}"))) error("ZAP_INVALID_COLOR")
                controls.barColor = Color(android.graphics.Color.parseColor(color))
                JsonNull
            }
            "validatePage" -> JsonPrimitive(verified.containsPage(args.text("path")))
            "readAssetChunk" -> {
                val offset = args.text("offset").toIntOrNull() ?: error("ZAP_INVALID_ASSET")
                withContext(Dispatchers.Default) { JsonPrimitive(verified.assetChunk(args.text("path"), offset)) }
            }
            "getSystemInfo" -> obj(
                "platform" to "android", "os" to "Android ${Build.VERSION.RELEASE}",
                "theme" to if (state.first) "dark" else "light",
                "language" to state.second, "safeArea" to obj("top" to 0, "right" to 0, "bottom" to 0, "left" to 0),
            )
            "showModal" -> obj("confirm" to (choose(
                limited(args.text("title"), 120), limited(args.text("content"), 2000), listOf(ok), UiIcon.Check,
            ) == 0))
            "showActionSheet" -> obj("tapIndex" to choose(
                app.name, "", args.array("items").take(8).map { limited((it as JsonPrimitive).content, 80) },
            ))
            "getSetting" -> JsonObject(declared.associateWith { JsonPrimitive(it in grants) })
            "showToast" -> {
                Toast.makeText(context, limited(args.text("title"), 160), Toast.LENGTH_SHORT).show()
                JsonNull
            }
            "showLoading" -> {
                runtime.dispatch(ZapRuntimeIntent.Loading(limited(args.text("title"), 120)))
                JsonNull
            }
            "hideLoading" -> {
                runtime.dispatch(ZapRuntimeIntent.Loading(null))
                JsonNull
            }
            "setStorage", "getStorage", "removeStorage", "clearStorage", "getStorageInfo" -> {
                // 同じアカウント・アプリを別の窓で開いた場合も、読み出しから書き込みまでを直列にする。
                zapStorageLock.withLock {
                    withContext(Dispatchers.IO) {
                        val preferences = context.getSharedPreferences("zap-storage", Context.MODE_PRIVATE)
                        val stored = if (preview) previewStorage.get() else preferences.getString(storageKey, "{}") ?: "{}"
                        val entries = (Json.parseToJsonElement(stored) as JsonObject).toMutableMap()
                        val key = limited(args.text("key"), 96)
                        when (method) {
                            "getStorage" -> entries[key] ?: JsonNull
                            "getStorageInfo" -> obj(
                                "keys" to JsonArray(entries.keys.map(::JsonPrimitive)), "bytes" to stored.toByteArray().size,
                                "limit" to storageBytes,
                            )
                            else -> {
                                when (method) {
                                    "setStorage" -> entries[key] = args["data"] ?: JsonNull
                                    "removeStorage" -> entries.remove(key)
                                    else -> entries.clear()
                                }
                                val encoded = JsonObject(entries).toString()
                                if (encoded.toByteArray().size > storageBytes) error("ZAP_STORAGE_LIMIT")
                                if (preview) previewStorage.set(encoded) else preferences.edit().putString(storageKey, encoded).apply()
                                JsonNull
                            }
                        }
                    }
                }
            }
            "connectSocket" -> api.request("$base/socket", "POST", obj(
                "version" to version, "url" to limited(args.text("url"), 2048),
                "messages" to args.array("messages"), "receive" to (args["receive"] ?: JsonPrimitive(1)),
            ), beforeSend = { requireCurrent() })
            "request", "uploadFile", "downloadFile" -> api.request("$base/request", "POST", obj(
                "version" to version, "url" to limited(args.text("url"), 2048),
                "method" to when (method) {
                    "uploadFile" -> "POST"
                    "downloadFile" -> "GET"
                    else -> args.text("method").ifBlank { "GET" }
                },
                "body" to args["body"], "content_type" to args["contentType"],
            ), beforeSend = { requireCurrent() })
            "getUserProfile" -> obj("displayName" to state.third)
            "login" -> {
                val redirect = limited(args.text("redirectUri"), 2048)
                val uri = Uri.parse(redirect)
                if (uri.scheme != "https" || uri.userInfo != null || uri.host.isNullOrBlank()) error("ZAP_INVALID_ARGUMENT")
                val challenge = limited(args.text("codeChallenge"), 43)
                confirm("${translations.getValue("login")}\nhttps://${uri.authority}")
                check("login")
                val nonce = UUID.randomUUID().toString()
                val response = api.request("/api/apps/oauth/authorize", "POST", obj(
                    "app_id" to app.id, "redirect_uri" to redirect, "code_challenge" to challenge,
                    "scopes" to JsonArray(emptyList()), "state" to nonce,
                ), beforeSend = { requireCurrent() }) as Row
                requireCurrent()
                val issued = Uri.parse(response.text("redirect_uri"))
                obj("code" to zapLoginCode(issued, nonce))
            }
            "share" -> {
                val route = verified.canonicalPage(limited(args.text("url"), 2048))
                    ?: error("ZAP_INVALID_ROUTE")
                val url = zapShareUrl(webOrigin.ifBlank { api.config.apiBaseUrl }, app.id, route)
                when (args.text("target")) {
                    "qr" -> withContext(Dispatchers.Default) { obj("url" to url, "qr" to zapShareQr(url)) }
                    "timeline", "channel" -> {
                        val isTimeline = args.text("target") == "timeline"
                        val content = listOf(zapShareText(args.text("text"), isTimeline), url)
                            .filter(String::isNotBlank).joinToString("\n\n")
                        if (isTimeline && !validZapTimelinePost(content)) error("ZAP_INVALID_ARGUMENT")
                        val options = eligibleChannels
                        val channel = if (args.text("target") == "channel") {
                            if (options.isEmpty()) error("ZAP_NO_DESTINATION")
                            val index = choose(app.name, pickChannel, options.map { it.second })
                            options.getOrNull(index) ?: error("ZAP_CANCELLED")
                        } else null
                        val destination = channel?.let { "#${it.second}" } ?: timeline
                        if (choose(app.name, "$destination\n\n$content", listOf(post), UiIcon.Send) != 0) error("ZAP_CANCELLED")
                        check("share")
                        sendZapShare(api, session, channel, content,
                            current = { generation == runtime.state.value.document && isCurrent() && foreground && controls.webView != null },
                            eligible = { eligibleChannels })
                        obj("url" to url)
                    }
                    else -> {
                        if (choose(app.name, url, listOf(copy), UiIcon.Copy) != 0) error("ZAP_CANCELLED")
                        check("share")
                        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("ZAP", url))
                        obj("url" to url)
                    }
                }
            }
            "getClipboardData", "setClipboardData" -> {
                confirm(translations.getValue("clipboard"))
                check("clipboard")
                val clipboard = context.getSystemService(ClipboardManager::class.java)
                if (method == "getClipboardData") {
                    JsonPrimitive(clipboard.primaryClip?.getItemAt(0)?.text?.take(4096)?.toString().orEmpty())
                } else {
                    clipboard.setPrimaryClip(ClipData.newPlainText("ZAP", limited(args.text("data"), 4096)))
                    JsonNull
                }
            }
            "chooseImage" -> readPhoto(mediaBytes) { bytes, type ->
                obj("body" to Base64.encodeToString(bytes, Base64.NO_WRAP), "contentType" to type)
            }
            "scanCode" -> readPhoto(zapScanInputBytes) { bytes, _ -> obj("result" to scanZapCode(bytes)) }
            "previewImage" -> {
                if (args.text("contentType") !in imageTypes) error("ZAP_INVALID_IMAGE")
                val bitmap = withContext(Dispatchers.Default) {
                    decodeZapImage(Base64.decode(limited(args.text("body"), 350000), Base64.DEFAULT))
                }
                requireCurrent()
                runtime.dispatch(ZapRuntimeIntent.Image(bitmap))
                JsonNull
            }
            "vibrateShort" -> {
                view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                JsonNull
            }
            "notify" -> {
                val now = android.os.SystemClock.elapsedRealtime()
                if (now - previousNotice < 10000) error("ZAP_BUSY")
                previousNotice = now
                Toast.makeText(context, "${app.name}\n${limited(args.text("title"), 160)}", Toast.LENGTH_SHORT).show()
                JsonNull
            }
            "getLocation" -> {
                confirm(translations.getValue("location"))
                val permission = Manifest.permission.ACCESS_COARSE_LOCATION
                val allowed = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED ||
                    suspendCancellableCoroutine { result ->
                        if (locationResult != null) result.resume(false)
                        else {
                            locationResult = { if (result.isActive) result.resume(it) }
                            locationPermission.launch(permission)
                        }
                    }
                if (!allowed) error("ZAP_PERMISSION_DENIED")
                awaitForeground()
                check("location")
                val manager = context.getSystemService(LocationManager::class.java)
                val provider = LocationManager.NETWORK_PROVIDER
                val location = if (Build.VERSION.SDK_INT >= 30 && manager.isProviderEnabled(provider)) {
                    withTimeoutOrNull(10000) { manager.awaitZapLocation(provider, context.mainExecutor) }
                } else {
                    manager.getLastKnownLocation(provider)?.takeIf {
                        android.os.SystemClock.elapsedRealtimeNanos() - it.elapsedRealtimeNanos < 60_000_000_000L
                    }
                } ?: error("ZAP_LOCATION_UNAVAILABLE")
                check("location")
                obj("latitude" to location.latitude, "longitude" to location.longitude, "accuracy" to location.accuracy)
            }
            "requestPayment" -> error("ZAP_PAYMENT_UNAVAILABLE")
            else -> error("ZAP_UNSUPPORTED")
        }
    }

    val window = ZapWindow(frame.document, active, dark, language)
    rememberScreenStore<ZapWindow, Nothing, ZapRuntimeRead>(runtime, window, ZapWindow::requests, { read ->
        when (read) {
            ZapRuntimeRead.Start -> {
                delay(8000)
                if (runtime.state.value.document == 0 && isCurrent()) failure()
            }
            is ZapRuntimeRead.Appearance -> controls.send(obj(
                "type" to "appearance", "theme" to if (read.dark) "dark" else "light", "language" to read.language,
            ))
            is ZapRuntimeRead.Foreground -> {
                controls.send(obj("type" to "visibility", "visible" to read.active))
                if (!read.active) wasBackgrounded = true
                else if (wasBackgrounded && !preview) {
                    try {
                        check("runtime")
                        wasBackgrounded = false
                    } catch (denied: ApiException) {
                        if (denied.status in setOf(401, 403, 404) && isCurrent()) failure()
                    } catch (cancelled: CancellationException) { throw cancelled }
                    catch (_: Exception) { /* 再接続中もローカルのページを表示する。 */ }
                }
            }
        }
    }) { _, _ -> }

    Box(Modifier.fillMaxSize()) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { owner ->
                val browser = WebView(owner)
                val runtimeOrigin = "https://${UUID.randomUUID()}.zap-runtime.invalid"
                controls.webView = browser
                val handle: (String) -> Unit = message@{ raw ->
                    if (raw.length > 400000) return@message
                    scope.launch {
                        val message = withContext(zapMessages) {
                            runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()
                        } ?: return@launch
                        if (controls.webView !== browser || !isCurrent()) return@launch
                        when (message.text("type")) {
                            "ready" -> {
                                calls.reset()
                                runtime.dispatch(ZapRuntimeIntent.Ready)
                            }
                            "call" -> {
                                val id = (message["id"] as? JsonPrimitive)?.intOrNull ?: return@launch
                                val token = message.text("token").take(64)
                                val method = message.text("method")
                                val generation = runtime.state.value.document
                                val job = currentCoroutineContext().job
                                if (!calls.begin(token, id, method == "share", job)) {
                                    controls.send(obj("type" to "reply", "id" to id, "token" to token, "error" to "ZAP_BUSY"))
                                    return@launch
                                }
                                val reply = try {
                                    obj("type" to "reply", "id" to id, "token" to token, "result" to invoke(method, message.nested("args")))
                                } catch (cancelled: CancellationException) {
                                    throw cancelled
                                } catch (error: Exception) {
                                    val code = error.message?.takeIf { it.matches(Regex("ZAP_[A-Z_]+")) } ?: "ZAP_FAILED"
                                    obj("type" to "reply", "id" to id, "token" to token, "error" to code)
                                } finally {
                                    calls.end(token, id, job)
                                }
                                val encoded = withContext(Dispatchers.Default) { JsonPrimitive(reply.toString()).toString() }
                                if (controls.webView === browser && isCurrent() && generation == runtime.state.value.document) {
                                    browser.evaluateJavascript("globalThis.zapReceive(JSON.parse($encoded))", null)
                                }
                            }
                        }
                    }
                }
                if (configureZapBundle(browser, runtimeOrigin, verified, document.bridge, { controls.canGoBack = it }, handle)) {
                    val route = launchUrl?.let(verified::canonicalPage) ?: verified.entry
                    browser.loadUrl("$runtimeOrigin/$route")
                } else browser.post { failure() }
                browser
            },
            onRelease = { browser ->
                calls.reset()
                controls.detach()
                browser.stopLoading()
                browser.destroy()
            },
        )
        frame.loading?.let { title ->
            Surface(
                modifier = Modifier.align(Alignment.Center),
                shape = androidx.compose.material3.MaterialTheme.shapes.medium,
                color = colors.background,
            ) {
                Column(
                    Modifier.padding(AndroidControlSize.textInset),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(AndroidControlSize.textVerticalInset),
                ) {
                    CircularProgressIndicator()
                    if (title.isNotBlank()) Text(title, color = colors.foreground)
                }
            }
        }
    }

    frame.prompt?.let { request ->
        fun answer(index: Int) {
            if (isCurrent() && foreground) runtime.dispatch(ZapRuntimeIntent.Answer(request, index))
        }
        val cancel = androidLabel("common.cancel", "キャンセル")
        val icon = request.confirmIcon
        if (icon != null) {
            ZooDialog(
                colors,
                onDismissRequest = { answer(-1) },
                title = { Text(request.title) },
                text = { if (request.description.isNotEmpty()) Text(request.description) },
                dismissButton = { DialogAction(cancel, UiIcon.Close) { answer(-1) } },
                confirmButton = { DialogAction(request.alternatives.single(), icon) { answer(0) } },
            )
        } else ZooDialog(
            colors,
            onDismissRequest = { answer(-1) },
            title = { Text(request.title) },
            text = {
                Column(
                    verticalArrangement = Arrangement.spacedBy(AndroidControlSize.textVerticalInset),
                ) {
                    if (request.description.isNotEmpty()) Text(request.description)
                    request.alternatives.forEachIndexed { index, label ->
                        TextAction(label, colors, style = TextActionStyle.Neutral) { answer(index) }
                    }
                }
            },
            confirmButton = {
                TextAction(cancel, colors, style = TextActionStyle.Plain, icon = UiIcon.Close) {
                    answer(-1)
                }
            },
        )
    }
    frame.image?.let { bitmap ->
        ZooDialog(
            colors, onDismissRequest = { runtime.dispatch(ZapRuntimeIntent.Image(null)) },
            text = { Image(bitmap.asImageBitmap(), translations.getValue("media")) },
            confirmButton = { DialogAction(androidLabel("apps.close", "閉じる"), UiIcon.Close) { runtime.dispatch(ZapRuntimeIntent.Image(null)) } },
        )
    }
}

@RequiresApi(30)
@RequiresPermission(anyOf = [Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION])
private suspend fun LocationManager.awaitZapLocation(provider: String, executor: Executor): Location? =
    suspendCancellableCoroutine { result ->
        val cancellation = CancellationSignal()
        result.invokeOnCancellation { cancellation.cancel() }
        getCurrentLocation(provider, cancellation, executor) {
            if (result.isActive) result.resume(it)
        }
    }

internal fun readZapPhotoBytes(input: InputStream, maxBytes: Int): ByteArray {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(8 * 1024)
    while (true) {
        val count = input.read(buffer, 0, minOf(buffer.size, maxBytes + 1 - output.size()))
        if (count < 0) return output.toByteArray()
        if (count > maxBytes - output.size()) error("ZAP_PAYLOAD_LIMIT")
        output.write(buffer, 0, count)
    }
}

internal fun scanZapCode(bytes: ByteArray): String {
    val bitmap = decodeZapImage(bytes, maxBytes = zapScanInputBytes, maxSide = scanMaxSide)
    return try {
        val pixels = IntArray(bitmap.width * bitmap.height)
        bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        val source = RGBLuminanceSource(bitmap.width, bitmap.height, pixels)
        MultiFormatReader().decode(BinaryBitmap(HybridBinarizer(source))).text
    } finally {
        bitmap.recycle()
    }
}

private fun decodeZapImage(bytes: ByteArray, maxBytes: Int = mediaBytes, maxSide: Int = 1024): Bitmap {
    if (bytes.size > maxBytes) error("ZAP_PAYLOAD_LIMIT")
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
    if (options.outWidth <= 0 || options.outHeight <= 0 || options.outMimeType !in imageTypes) error("ZAP_INVALID_IMAGE")
    if (options.outWidth.toLong() * options.outHeight > maxSourcePixels) error("ZAP_INVALID_IMAGE")
    options.inSampleSize = 1
    while (maxOf(options.outWidth, options.outHeight).toLong() > maxSide.toLong() * options.inSampleSize) {
        options.inSampleSize *= 2
    }
    options.inJustDecodeBounds = false
    val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: error("ZAP_INVALID_IMAGE")
    if (bitmap.width > maxSide || bitmap.height > maxSide) {
        bitmap.recycle()
        error("ZAP_INVALID_IMAGE")
    }
    return bitmap
}
