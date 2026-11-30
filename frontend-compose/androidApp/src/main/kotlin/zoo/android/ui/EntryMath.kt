package zoo.android.ui

import android.annotation.SuppressLint
import android.content.Context
import android.text.TextUtils
import android.view.MotionEvent
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.viewinterop.AndroidView

private const val katexAssets = "file:///android_asset/katex/"

@Composable
internal fun EntryMath(
    source: String,
    display: Boolean,
    size: TextUnit,
    color: Color,
    ready: Boolean,
    onSize: (IntSize) -> Unit,
) {
    val density = LocalDensity.current
    val fontSize = with(density) { size.toDp().value }
    val foreground = "#%06x".format(color.toArgb() and 0xffffff)
    key(source, display, fontSize, foreground) {
        val measured = remember { mutableStateOf(false) }
        Box(Modifier.fillMaxSize()) {
            if (!ready || !measured.value) {
                Text(source, Modifier.clearAndSetSemantics {}, color = color, fontSize = size,
                    fontFamily = FontFamily.Monospace)
            }
            AndroidView(
                factory = { context ->
                    // Some devices have disabled or removed the system WebView.
                    val view = try { FormulaView(context) } catch (_: RuntimeException) { null }
                    if (view == null) View(context).apply { post { onSize(IntSize.Zero) } }
                    else view.apply {
                        showFormula(source, display, fontSize, foreground) { dimensions ->
                            measured.value = dimensions != IntSize.Zero
                            onSize(dimensions)
                        }
                    }
                },
                modifier = Modifier.matchParentSize(),
                update = { it.alpha = if (ready && measured.value) 1f else 0f },
                onRelease = { (it as? WebView)?.destroy() },
            )
        }
    }
}

private class FormulaView(context: Context) : WebView(context) {
    @SuppressLint("SetJavaScriptEnabled")
    fun showFormula(
        source: String,
        display: Boolean,
        fontSize: Float,
        foreground: String,
        onSize: (IntSize) -> Unit,
    ) {
        setBackgroundColor(android.graphics.Color.TRANSPARENT)
        settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = true
            textZoom = 100
            useWideViewPort = true
        }
        isVerticalScrollBarEnabled = false
        isFocusableInTouchMode = false
        isFocusable = false
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) onSize(IntSize.Zero)
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                onSize(IntSize.Zero)
                return true
            }
        }
        webChromeClient = object : WebChromeClient() {
            override fun onReceivedTitle(view: WebView, title: String) {
                if (!title.startsWith("katex:")) return
                val parts = title.split(':')
                val width = parts.getOrNull(1)?.toIntOrNull() ?: return
                val height = parts.getOrNull(2)?.toIntOrNull() ?: return
                onSize(IntSize(width.coerceIn(1, 8192), height.coerceIn(1, 1024)))
            }
        }
        val mode = if (display) "data-display" else ""
        // TeX is a text node. Only the bundled renderer can produce markup.
        val formula = TextUtils.htmlEncode(source)
        loadDataWithBaseURL(katexAssets, """
            <!doctype html>
            <meta name="viewport" content="width=device-width,initial-scale=1">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src file:; style-src file: 'unsafe-inline'; font-src file:">
            <link rel="stylesheet" href="katex.min.css">
            <style>
              body { margin: 0; color: $foreground; font-size: ${fontSize}px; }
              #output { display: inline-block; vertical-align: top; white-space: nowrap; }
            </style>
            <span id="formula" hidden $mode>$formula</span><span id="output"></span>
            <script src="katex.min.js"></script><script src="formula.js"></script>
        """.trimIndent(), "text/html", "UTF-8", null)
    }

    // Short formulae leave touch handling to the Compose text and its containing entry.
    override fun onTouchEvent(event: MotionEvent): Boolean =
        (canScrollHorizontally(1) || canScrollHorizontally(-1)) && super.onTouchEvent(event)
}
