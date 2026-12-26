package zoo.android.ui

import android.content.Context
import android.util.Base64
import android.view.View
import android.webkit.*
import android.widget.FrameLayout
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.delay

internal class HtmlClient(private val loaded: () -> Unit, private val failed: () -> Unit) : WebViewClient() {
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
        WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), null)

    override fun onPageFinished(view: WebView, url: String) = loaded()

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (request.isForMainFrame) failed()
    }

    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        failed()
        return true
    }
}

@Suppress("DEPRECATION")
internal fun htmlWebView(context: Context, client: HtmlClient) = WebView(context).apply {
    settings.apply {
        javaScriptEnabled = false
        javaScriptCanOpenWindowsAutomatically = false
        domStorageEnabled = false
        databaseEnabled = false
        allowFileAccess = false
        allowContentAccess = false
        allowFileAccessFromFileURLs = false
        allowUniversalAccessFromFileURLs = false
        blockNetworkLoads = true
        blockNetworkImage = true
        loadsImagesAutomatically = false
        cacheMode = WebSettings.LOAD_NO_CACHE
        saveFormData = false
        setGeolocationEnabled(false)
        safeBrowsingEnabled = true
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    }
    // Cookie の全体設定はログインやほかの WebView と共有するので変更しない。
    CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
    importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    isSaveEnabled = false
    setOnLongClickListener { true }
    webViewClient = client
}

@Composable
internal fun HtmlPage(markup: String, failed: () -> Unit) {
    var loaded by remember { mutableStateOf(false) }
    LaunchedEffect(loaded) {
        if (!loaded) {
            delay(15_000)
            failed()
        }
    }
    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { context ->
            FrameLayout(context).apply {
                try {
                    val web = htmlWebView(context, HtmlClient({ loaded = true }, failed))
                    addView(web)
                    // 署名付き URL やアプリのオリジンを継承しない。
                    web.loadData(Base64.encodeToString(markup.encodeToByteArray(), Base64.NO_WRAP), "text/html;charset=utf-8", "base64")
                } catch (_: RuntimeException) {
                    failed()
                }
            }
        },
        onRelease = { frame ->
            val web = frame.getChildAt(0) as? WebView
            frame.removeAllViews()
            web?.destroy()
        },
    )
}

@Composable
internal fun HtmlViewer(
    name: String, dark: Boolean, source: String?, failed: Boolean, canExport: Boolean,
    dismiss: () -> Unit, share: () -> Unit, save: () -> Unit, rendered: @Composable () -> Unit,
) {
    DocumentDialog(name, dark, dismiss, share, canExport, save, canExport) { colors ->
        if (source == null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                if (failed) Text(androidLabel("attachments.loadError", "プレビューを表示できません"), color = colors.foreground)
                else CircularProgressIndicator(color = colors.accent)
            }
        } else {
            var showSource by remember { mutableStateOf(false) }
            Row(Modifier.fillMaxWidth().selectableGroup()) {
                ScopeTab(androidLabel("attachments.htmlRendered", "表示"), !showSource, colors, Modifier.weight(1f)) { showSource = false }
                ScopeTab(androidLabel("attachments.htmlSource", "ソース"), showSource, colors, Modifier.weight(1f)) { showSource = true }
            }
            if (showSource) {
                // 長い一行でも一度に全文をレイアウトしない。
                val chunks = remember(source) {
                    buildList {
                        var start = 0
                        while (start < source.length) {
                            var end = minOf(start + 2048, source.length)
                            if (end < source.length && source[end].isLowSurrogate()) end--
                            add(source.substring(start, end))
                            start = end
                        }
                    }
                }
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(PopupDesign.inset)) {
                    items(chunks.size) { Text(chunks[it], color = colors.foreground, fontFamily = FontFamily.Monospace) }
                }
            } else if (failed) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(androidLabel("attachments.loadError", "プレビューを表示できません"), color = colors.foreground)
                }
            } else rendered()
        }
    }
}
