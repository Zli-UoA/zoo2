package zoo.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.platform.LocalContext
import zoo.Session
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import zoo.RequestApi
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
import zoo.android.ui.MaterialIconAction
import zoo.android.ui.androidLabel
import zoo.android.ui.selectionSlide

@Composable
fun ZapDialog(
    api: RequestApi,
    dark: Boolean,
    language: String,
    displayName: String = "",
    launch: ZapLaunchLink? = null,
    shareChannels: List<Pair<String, String>> = emptyList(),
    visible: Boolean = true, session: Session? = null, current: () -> Boolean = { true },
    close: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current.applicationContext
    val dismiss by rememberUpdatedState(close)
    val store = remember(api, session, launch?.requestId) {
        ZapStore(scope, AndroidZapSource(api, context, session), launch) { dismiss() }
    }
    DisposableEffect(store) { onDispose { store.close() } }
    val online = session?.env?.online ?: true
    val connection = session?.networkRevision ?: 0
    SideEffect { store.dispatch(ZapIntent.Visible(visible, online, connection)) }
    val state by store.state.collectChannelState()
    val catalog = state.catalog
    val catalogFailed = state.catalogFailed
    val opened = state.opened
    val busy = state.busy
    val failed = state.failed
    val position = rememberLazyListState()
    val runtimeControls = remember(store, state.document) { ZapRuntimeControls() }
    fun back() {
        if (runtimeControls.canGoBack && current()) runtimeControls.back()
        else store.dispatch(ZapIntent.Back(opened))
    }
    fun closeApp() = store.dispatch(ZapIntent.Back(opened, force = true))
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
        ZapShell(dark, language, opened != null) { colors ->
            val app = opened
            if (app == null) {
                PageHeader("ZAP", colors, onBack = ::back)
                LazyColumn(state = position) {
                    if (catalogFailed || (launch != null && failed)) item {
                        ZapStatus(colors, androidLabel("apps.loadError", "Appを読み込めませんでした")) {
                            store.dispatch(ZapIntent.Retry)
                        }
                    }
                    if (catalog == null && !catalogFailed && !failed) item {
                        ZapStatus(colors, androidLabel("apps.loading", "読み込み中…"))
                    }
                    if (catalog?.isEmpty == true) item {
                        ZapStatus(colors, androidLabel("apps.ui.empty", "該当するAppはありません。"))
                    }
                    items(catalog?.items.orEmpty(), key = ZapApp::id) { row ->
                        LabeledRow(
                            row.name, row.description.ifBlank { null }, colors,
                            modifier = Modifier.clickable(enabled = !busy, role = Role.Button) {
                                store.dispatch(ZapIntent.Open(row))
                            },
                            leading = { UiGlyph(UiIcon.Zap, colors.foreground) },
                            trailing = { UiGlyph(UiIcon.Next, colors.secondary) },
                        )
                    }
                    catalog?.next?.let { cursor ->
                        item { ZapStatus(colors, null, androidLabel("zap.more", "さらに表示")) { store.dispatch(ZapIntent.More(cursor)) } }
                    }
                }
            } else {
                val palette = runtimeControls.barColor?.let(::PageHeaderPalette)
                PageHeader(app.name, colors, description = runtimeControls.title.ifBlank { null },
                    onBack = ::back, palette = palette) {
                    MaterialIconAction(UiIcon.Close, androidLabel("apps.close", "閉じる"), palette?.foreground ?: colors.foreground, ::closeApp)
                }
                val document = state.document
                if (app.consented && document != null && !failed) {
                    key(app.id, app.version, document) {
                        ZapRuntime(
                            api, app, document, runtimeControls, colors, dark, language, displayName, shareChannels,
                            launch?.takeIf { it.appId == app.id }?.page, preview = launch?.preview != null,
                            session = session, visible = visible, current = { current() && store.state.value.document === document },
                        ) { store.dispatch(ZapIntent.RuntimeFailed(document)) }
                    }
                } else Column(
                    Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(AndroidControlSize.textInset),
                    verticalArrangement = Arrangement.spacedBy(AndroidControlSize.textVerticalInset),
                ) {
                    if (failed) ZapStatus(colors, androidLabel("apps.actionError", "Appの操作に失敗しました")) {
                        store.dispatch(ZapIntent.Retry)
                    }
                    when {
                        failed && (!state.hasDetails || app.consented) -> Unit
                        !state.hasDetails && state.request is ZapRead.Details -> Text(androidLabel("apps.loading", "読み込み中…"), color = colors.secondary)
                        !app.consented -> {
                            Text(androidLabel("apps.permissions", "要求する権限"), color = colors.foreground)
                            Text(androidLabel("zap.uiPermission", "ミニアプリ内に画面を表示する（ui:write）"), color = colors.foreground)
                            app.scopes.forEach {
                                Text(zapScopeLabel(it), color = colors.foreground)
                            }
                            app.origins.forEach {
                                Text(it, color = colors.secondary)
                            }
                            TextAction(androidLabel("apps.allow", "許可する"), colors, enabled = !busy && !failed && state.request == null && online) {
                                store.dispatch(ZapIntent.Consent(app))
                            }
                        }
                        else -> Text(androidLabel("apps.loading", "読み込み中…"), color = colors.secondary)
                    }
                }
            }
        }
    }
}

@Composable
private fun ZapShell(
    dark: Boolean, language: String, viewingApp: Boolean, content: @Composable ColumnScope.(AndroidColors) -> Unit,
) {
    AndroidShell(selected = null, dark = dark, onSelect = {}, language = language, allowRail = false) { colors ->
        Column(Modifier.fillMaxSize().selectionSlide(if (viewingApp) 1 else 0)) { content(colors) }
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
