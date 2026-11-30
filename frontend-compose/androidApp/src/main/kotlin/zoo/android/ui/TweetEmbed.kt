package zoo.android.ui

import android.annotation.SuppressLint
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import java.net.URI
import kotlinx.coroutines.delay
import zoo.publicUrlString

private val tweetHosts = setOf(
    "x.com", "www.x.com", "mobile.x.com",
    "twitter.com", "www.twitter.com", "mobile.twitter.com",
)
private val tweetPath = Regex("/(?:[A-Za-z0-9_]+/status|i/web/status|i/status)/([0-9]{1,20})/?")

internal fun tweetId(url: String): String? {
    val public = publicUrlString(url) ?: return null
    val parsed = runCatching { URI(public) }.getOrNull() ?: return null
    if (parsed.host?.lowercase() !in tweetHosts) return null
    val defaultPort = if (parsed.scheme == "https") 443 else 80
    if (parsed.port != -1 && parsed.port != defaultPort) return null
    return tweetPath.matchEntire(parsed.rawPath)?.groupValues?.get(1)
}

@Composable
internal fun TimelineLinkPreview(
    url: String?,
    card: EntryCard?,
    colors: AndroidColors,
    open: (String) -> Unit,
) {
    val id = remember(url) { url?.let(::tweetId) }
    if (id == null) {
        if (card != null) EntryCards(listOf(card), colors, open)
        return
    }

    var expanded by remember(url) { mutableStateOf(false) }
    var failed by remember(url) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        if (expanded) {
            TextAction(androidLabel("common.close", "閉じる"), colors, style = TextActionStyle.Plain) {
                expanded = false
            }
            TweetEmbed(colors, id, open) {
                failed = true
                expanded = false
            }
        } else {
            if (card != null) EntryCards(listOf(card), colors, open)
            if (failed) Text(
                androidLabel("tweetEmbed.unavailable", "ツイートの埋め込みを表示できませんでした。"),
                color = colors.secondary,
            )
            TextAction(androidLabel("tweetEmbed.open", "ツイートを開く"), colors, style = TextActionStyle.CompactWhite) {
                failed = false
                expanded = true
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun TweetEmbed(colors: AndroidColors, id: String, open: (String) -> Unit, onFailure: () -> Unit) {
    val dark = colors.background == Color.Black
    var height by remember(id, dark) { mutableStateOf<Int?>(null) }
    LaunchedEffect(id, height != null) {
        if (height == null) {
            delay(15_000)
            onFailure()
        }
    }
    if (height == null) Text(androidLabel("common.loading", "読み込み中…"), color = colors.secondary)
    key(id, dark) {
        var rendererGone by remember { mutableStateOf(false) }
        AndroidView(
            modifier = Modifier.fillMaxWidth().height(height?.dp ?: AndroidControlSize.target),
            factory = { context ->
                WebView(context).apply {
                    setBackgroundColor(android.graphics.Color.TRANSPARENT)
                    settings.javaScriptEnabled = true
                    settings.allowFileAccess = false
                    settings.allowContentAccess = false
                    webViewClient = object : WebViewClient() {
                        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                            if (!rendererGone) {
                                rendererGone = true
                                onFailure()
                            }
                            return true
                        }


                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            if (!request.isForMainFrame && request.url.scheme == "https") return false
                            if (request.hasGesture() && request.url.scheme == "https") {
                                open(request.url.toString())
                            }
                            return true
                        }
                    }
                    webChromeClient = object : WebChromeClient() {
                        override fun onReceivedTitle(view: WebView, title: String) {
                            if (title == "unavailable") onFailure()
                            title.toIntOrNull()?.takeIf { it > 0 }?.let { height = it }
                        }
                    }
                    loadDataWithBaseURL("https://tweet-embed.invalid/", tweetHtml(id, dark), "text/html", "UTF-8", null)
                }
            },
            onRelease = {
                (it.parent as? android.view.ViewGroup)?.removeView(it)
                if (!rendererGone) {
                    it.webChromeClient = null
                    it.stopLoading()
                    it.webViewClient = WebViewClient()
                }
                it.destroy()
            },
        )
    }
}

private fun tweetHtml(id: String, dark: Boolean) = """
    <!doctype html>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>body { margin: 0; } #tweet { display: flow-root; }</style>
    <div id="tweet"></div>
    <script>
      async function loadTweet() {
        const container = document.getElementById("tweet");
        try {
          const tweet = await twttr.widgets.createTweet("$id", container, {
            theme: "${if (dark) "dark" else "light"}",
            dnt: true
          });
          if (!tweet) {
            document.title = "unavailable";
            return;
          }
          const updateHeight = () => {
            document.title = String(Math.ceil(container.getBoundingClientRect().height));
          };
          new ResizeObserver(updateHeight).observe(container);
          updateHeight();
        } catch {
          document.title = "unavailable";
        }
      }
      window.twttr = { _e: [loadTweet], ready(callback) { this._e.push(callback); } };
    </script>
    <script async src="https://platform.twitter.com/widgets.js"
      onerror="document.title = 'unavailable'"></script>
""".trimIndent()
