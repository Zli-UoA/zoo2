package zoo.android.ui

import android.content.Context
import android.util.Base64
import android.view.View
import android.webkit.*
import android.widget.FrameLayout
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.delay

internal class HtmlClient(private val loaded: () -> Unit, private val failed: () -> Unit) : WebViewClient() {
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
        if (!request.isForMainFrame && request.url.scheme.equals("data", ignoreCase = true)) null
        else WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), null)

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
        loadsImagesAutomatically = true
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
