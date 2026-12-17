package zoo.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import io.ktor.http.encodeURLPathPart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import zoo.Row
import zoo.ZooApi
import zoo.array
import zoo.flag
import zoo.obj
import zoo.rows
import zoo.text
import zoo.android.ui.AndroidColors
import zoo.android.ui.AndroidControlSize
import zoo.android.ui.AndroidShell
import zoo.android.ui.LabeledRow
import zoo.android.ui.PageHeader
import zoo.android.ui.PageHeaderPalette
import zoo.android.ui.TextAction
import zoo.android.ui.TextActionStyle

import zoo.android.ui.UiGlyph
import zoo.android.ui.UiIcon
import zoo.android.ui.UiIconButton
import zoo.android.ui.androidLabel

@Composable
internal fun ZapDialog(
    api: ZooApi,
    dark: Boolean,
    language: String,
    displayName: String = "",
    launch: ZapLaunchLink? = null,
    shareChannels: List<Pair<String, String>> = emptyList(),
    close: () -> Unit,
) {
    var catalog by remember { mutableStateOf<ZapCatalogPage?>(null) }
    var after by remember { mutableStateOf("") }
    var opened by remember { mutableStateOf<Row?>(null) }
    var screen by remember { mutableStateOf<Row?>(null) }
    var allowed by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var pendingDetails by remember { mutableStateOf<Row?>(null) }
    var linkDetailsLoading by remember { mutableStateOf(launch != null) }
    var catalogFailed by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var catalogRetry by remember { mutableIntStateOf(0) }
    var retry by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    val position = rememberLazyListState()
    var runtimeControls by remember { mutableStateOf(ZapRuntimeControls()) }
    var launchJob by remember { mutableStateOf<Job?>(null) }

    LaunchedEffect(api, after, catalogRetry, launch) {
        if (opened != null || launch != null) return@LaunchedEffect
        catalogFailed = false
        try {
            val suffix = if (after.isEmpty()) "" else "?after=${after.encodeURLPathPart()}"
            val data = api.request("/api/zap$suffix") as JsonObject
            currentCoroutineContext().ensureActive()
            catalog = ZapCatalogPage.from(data, previous = catalog.takeIf { after.isNotEmpty() })
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: Exception) {
            catalogFailed = true
        }
    }

    fun updatePublished(previous: Row, current: Row) {
        opened = current
        allowed = current.flag("consented")
        if (launch == null) catalog = catalog?.updated(previous, current)
    }

    fun perform(app: Row, consent: Boolean = false) {
        if (busy) return
        val base = "/api/zap/${app.text("id").encodeURLPathPart()}"
        val version = app.text("version")
        val preview = launch?.preview
        screen = null
        runtimeControls = ZapRuntimeControls()
        busy = true
        failed = false
        launchJob = scope.launch {
            try {
                if (consent) {
                    api.request("$base/consent", "POST", obj("version" to version))
                    currentCoroutineContext().ensureActive()
                    if (opened != app) return@launch
                    updatePublished(app, JsonObject(app + ("consented" to JsonPrimitive(true))))
                }
                val result = if (preview == null) api.request("$base/run", "POST", obj("version" to version)) as JsonObject
                else api.request("$base/versions/${preview.encodeURLPathPart()}/preview", "POST") as JsonObject
                currentCoroutineContext().ensureActive()
                screen = result
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                currentCoroutineContext().ensureActive()
                failed = true
            } finally {
                busy = false
            }
        }
    }

    fun closeApp() {
        launchJob?.cancel()
        if (launch != null) {
            close()
            return
        }
        pendingDetails = null
        opened = null
        screen = null
        failed = false
        runtimeControls = ZapRuntimeControls()
    }

    fun back() {
        val app = opened
        if (app == null) close()
        else if (runtimeControls.canGoBack) runtimeControls.back()
        else if (!busy) closeApp()
    }

    LaunchedEffect(api, launch, retry) {
        if (launch == null) return@LaunchedEffect
        linkDetailsLoading = true
        failed = false
        val row = try {
            if (launch.preview != null) obj("id" to launch.appId, "name" to "ZAP", "version" to launch.preview, "consented" to true)
            else api.request("/api/zap/${launch.appId.encodeURLPathPart()}") as Row
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: Exception) {
            failed = true
            return@LaunchedEffect
        } finally {
            linkDetailsLoading = false
        }
        opened = row
        allowed = row.flag("consented")
        if (allowed) perform(row)
    }

    LaunchedEffect(api, pendingDetails, retry) {
        val row = pendingDetails ?: return@LaunchedEffect
        failed = false
        try {
            val details = api.request("/api/zap/${row.text("id").encodeURLPathPart()}") as Row
            currentCoroutineContext().ensureActive()
            if (pendingDetails !== row || opened != row) return@LaunchedEffect
            require(details.text("id") == row.text("id"))
            updatePublished(row, details)
            pendingDetails = null
            if (allowed) perform(details)
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            if (pendingDetails === row && opened == row) failed = true
        }
    }

    Dialog(
        onDismissRequest = ::back,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        SideEffect {
            window?.let {
                WindowCompat.getInsetsController(it, it.decorView).apply {
                    isAppearanceLightStatusBars = !dark
                    isAppearanceLightNavigationBars = !dark
                }
            }
        }
        AndroidShell(selected = null, dark = dark, onSelect = {}, language = language, allowRail = false) { colors ->
            val app = opened
            if (app == null) {
                PageHeader("ZAP", colors, onBack = close)
                LazyColumn(state = position) {
                    if (catalogFailed || (launch != null && failed)) item {
                        ZapStatus(colors, androidLabel("apps.loadError", "Appを読み込めませんでした")) {
                            if (launch == null) catalogRetry++ else retry++
                        }
                    }
                    if (catalog == null && !catalogFailed && !failed) item {
                        ZapStatus(colors, androidLabel("apps.loading", "読み込み中…"))
                    }
                    if (catalog?.isEmpty == true) item {
                        ZapStatus(colors, androidLabel("apps.ui.empty", "該当するAppはありません。"))
                    }
                    items(catalog?.items.orEmpty(), key = { it.text("id") }) { row ->
                        LabeledRow(
                            row.text("name"), row.text("description").ifBlank { null }, colors,
                            modifier = Modifier.clickable(enabled = !busy, role = Role.Button) {
                                opened = row
                                allowed = row.flag("consented")
                                if (allowed) perform(row)
                                else pendingDetails = row
                            },
                            leading = { UiGlyph(UiIcon.Zap, colors.foreground) },
                            trailing = { UiGlyph(UiIcon.Next, colors.secondary) },
                        )
                    }
                    catalog?.next?.let { cursor ->
                        item { ZapStatus(colors, null, androidLabel("zap.more", "さらに表示")) { after = cursor } }
                    }
                }
            } else {
                val palette = runtimeControls.barColor?.let(::PageHeaderPalette)
                PageHeader(app.text("name"), colors, description = runtimeControls.title.ifBlank { null },
                    onBack = ::back, palette = palette) {
                    UiIconButton(UiIcon.Close, androidLabel("apps.close", "閉じる"), palette?.foreground ?: colors.foreground, ::closeApp)
                }
                val document = screen
                val bundle = document?.get("package") as? Row
                if (allowed && bundle != null && !failed) {
                    key(app.text("id"), app.text("version")) {
                        ZapRuntime(
                            api, app, bundle, runtimeControls, colors, dark, language, displayName, shareChannels,
                            launch?.takeIf { it.appId == app.text("id") }?.page,
                            preview = launch?.preview != null,
                            webOrigin = document?.text("web_origin").orEmpty(),
                        ) {
                            screen = null
                            failed = true
                        }
                    }
                } else Column(
                    Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(AndroidControlSize.textInset),
                    verticalArrangement = Arrangement.spacedBy(AndroidControlSize.textVerticalInset),
                ) {
                    when {
                        failed -> ZapStatus(colors, androidLabel("apps.actionError", "Appの操作に失敗しました")) {
                            screen = null
                            allowed = false
                            runtimeControls = ZapRuntimeControls()
                            if (launch == null) pendingDetails = app else linkDetailsLoading = true
                            retry++
                        }
                        linkDetailsLoading || pendingDetails != null -> Text(androidLabel("apps.loading", "読み込み中…"), color = colors.secondary)
                        !allowed -> {
                            Text(androidLabel("apps.permissions", "要求する権限"), color = colors.foreground)
                            Text(androidLabel("zap.uiPermission", "ミニアプリ内に画面を表示する（ui:write）"), color = colors.foreground)
                            app.array("scopes").forEach {
                                Text(zapScopeLabel((it as JsonPrimitive).content), color = colors.foreground)
                            }
                            app.array("origins").forEach {
                                Text((it as JsonPrimitive).content, color = colors.secondary)
                            }
                            TextAction(androidLabel("apps.allow", "許可する"), colors, enabled = !busy) {
                                perform(app, consent = true)
                            }
                        }
                        else -> Text(androidLabel("apps.loading", "読み込み中…"), color = colors.secondary)
                    }
                }
            }
        }
    }
}

internal data class ZapCatalogPage(val items: List<Row>, val next: String?) {
    val isEmpty: Boolean get() = items.isEmpty() && next == null

    // Don't replace a newer version or consent state with a late response.
    fun updated(previous: Row, current: Row): ZapCatalogPage {
        if (previous.text("id") != current.text("id")) return this
        return copy(items = items.map { if (it == previous) current else it })
    }

    companion object {
        fun from(response: Row, previous: ZapCatalogPage? = null): ZapCatalogPage {
            val items = (previous?.items.orEmpty() + response.array("items").rows()).distinctBy { it.text("id") }
            return ZapCatalogPage(items, response.text("next").takeIf(String::isNotBlank))
        }
    }
}

@Composable
private fun ZapStatus(
    colors: AndroidColors,
    label: String?,
    button: String = androidLabel("offline.retry", "再試行"),
    retry: (() -> Unit)? = null,
) {
    Column(Modifier.padding(AndroidControlSize.textInset)) {
        if (label != null) Text(label, color = colors.secondary)
        if (retry != null) TextAction(button, colors, style = TextActionStyle.Neutral, click = retry)
    }
}
