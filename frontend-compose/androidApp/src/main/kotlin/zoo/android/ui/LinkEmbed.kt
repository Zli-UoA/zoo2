package zoo.android.ui

import android.annotation.SuppressLint
import android.text.TextUtils
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import java.net.URI
import kotlinx.coroutines.delay
import zoo.PreviewPlayer
import zoo.PreviewPlayerProvider
import zoo.publicUrlString
import zoo.trustedPlayerUrl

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

private sealed interface EmbedSource {
    data class Tweet(val id: String) : EmbedSource
    data class Player(val data: PreviewPlayer, val provider: PreviewPlayerProvider) : EmbedSource
}

@Composable
internal fun TimelineLinkPreview(
    url: String?,
    card: EntryCard?,
    colors: AndroidColors,
    open: (String) -> Unit,
) {
    val source = remember(url, card?.player) {
        card?.player?.let { player ->
            trustedPlayerUrl(player.url)?.let { EmbedSource.Player(player.copy(url = it.url), it.provider) }
        } ?: url?.let(::tweetId)?.let { EmbedSource.Tweet(it) }
    }
    if (source == null) {
        if (card != null) EntryCards(listOf(card), colors, open)
        return
    }

    val dark = colors.background == Color.Black
    var requested by remember(url, source) { mutableStateOf(false) }
    var failed by remember(url, source) { mutableStateOf(false) }
    var height by remember(url, source, dark) { mutableStateOf<Int?>(null) }
    val ready = requested && height != null
    Column(Modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth()) {
            if (requested) {
                val embedModifier = if (ready) {
                    Modifier.fillMaxWidth().padding(vertical = AndroidControlSize.entryCardVerticalInset)
                        .height(checkNotNull(height).dp)
                } else {
                    Modifier.matchParentSize().alpha(0f).clearAndSetSemantics {}
                }
                LinkEmbed(source, dark, ready, embedModifier, open, onHeight = { height = it }) {
                    failed = true
                    requested = false
                    height = null
                }
            }
            if (!ready && card != null) EntryCards(listOf(card), colors, open)
        }

        val label = if (requested) androidLabel("common.close", "閉じる")
            else androidLabel("linkEmbed.open", "埋め込みを開く")
        Row(
            horizontalArrangement = Arrangement.spacedBy(AndroidControlSize.compactTextInset),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextAction(label, colors, style = TextActionStyle.CompactWhite) {
                if (requested) {
                    requested = false
                    height = null
                } else {
                    failed = false
                    requested = true
                }
            }
            if (requested && !ready) {
                val loading = androidLabel("common.loading", "読み込み中…")
                CircularProgressIndicator(
                    Modifier.size(AndroidControlSize.inlineIcon).semantics { contentDescription = loading },
                    color = colors.secondary, strokeWidth = 2.dp,
                )
            }
        }
        if (failed) Text(
            androidLabel("linkEmbed.unavailable", "埋め込みを表示できませんでした。"),
            color = colors.secondary,
        )
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun LinkEmbed(
    source: EmbedSource,
    dark: Boolean,
    ready: Boolean,
    modifier: Modifier,
    open: (String) -> Unit,
    onHeight: (Int) -> Unit,
    onFailure: () -> Unit,
) {
    LaunchedEffect(source, dark, ready) {
        if (!ready) {
            delay(15_000)
            onFailure()
        }
    }
    key(source, dark) {
        var rendererGone by remember { mutableStateOf(false) }
        AndroidView(
            modifier = modifier,
            factory = { context ->
                WebView(context).apply {
                    setBackgroundColor(android.graphics.Color.TRANSPARENT)
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = source is EmbedSource.Player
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

                        override fun onReceivedError(
                            view: WebView, request: WebResourceRequest, error: WebResourceError,
                        ) {
                            if (request.isForMainFrame || isPlayerDocument(request)) onFailure()
                        }

                        override fun onReceivedHttpError(
                            view: WebView, request: WebResourceRequest, response: WebResourceResponse,
                        ) {
                            if (request.isForMainFrame || isPlayerDocument(request)) onFailure()
                        }

                        private fun isPlayerDocument(request: WebResourceRequest): Boolean =
                            source is EmbedSource.Player &&
                                trustedPlayerUrl(request.url.toString())?.url?.substringBefore('?')?.substringBefore('#') ==
                                    source.data.url.substringBefore('?').substringBefore('#')

                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            if (!request.isForMainFrame && request.url.scheme == "https" &&
                                (source is EmbedSource.Tweet || trustedPlayerUrl(request.url.toString()) != null)
                            ) return false
                            if (request.hasGesture() && request.url.scheme == "https") {
                                open(request.url.toString())
                            }
                            return true
                        }
                    }
                    webChromeClient = object : WebChromeClient() {
                        override fun onReceivedTitle(view: WebView, title: String) {
                            if (title == "unavailable") onFailure()
                            title.toIntOrNull()?.takeIf { it in 1..4096 }?.let(onHeight)
                        }
                    }
                    val html = when (source) {
                        is EmbedSource.Tweet -> tweetHtml(source.id, dark)
                        is EmbedSource.Player -> playerHtml(source.data, source.provider)
                    }
                    // YouTube identifies Android clients with an HTTPS referrer using the installed app ID.
                    val baseUrl = if (source is EmbedSource.Player && source.provider == PreviewPlayerProvider.YouTube)
                        "https://${context.packageName.lowercase()}/"
                    else "https://link-embed.invalid/"
                    loadDataWithBaseURL(baseUrl, html, "text/html", "UTF-8", null)
                }
            },
            update = {
                it.isFocusableInTouchMode = ready
                it.isFocusable = ready
                it.descendantFocusability = if (ready) ViewGroup.FOCUS_BEFORE_DESCENDANTS
                    else ViewGroup.FOCUS_BLOCK_DESCENDANTS
                it.importantForAccessibility =
                    if (ready) View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                    else View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            },
            onRelease = {
                (it.parent as? ViewGroup)?.removeView(it)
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


private fun playerHtml(player: PreviewPlayer, provider: PreviewPlayerProvider): String {
    val vimeo = provider == PreviewPlayerProvider.Vimeo
    val width = player.width ?: 16
    val height = player.height ?: 9
    val ratio = if (player.width != null && player.height != null)
        (width.toDouble() / height).takeIf { it in 0.25..4.0 } ?: (16.0 / 9)
        else 16.0 / 9
    val sdk = if (vimeo) "https://player.vimeo.com/api/player.js" else "https://www.youtube.com/iframe_api"
    val minimumSize = if (vimeo) 0 else 200
    return """
        <!doctype html>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>
          body { margin: 0; }
          iframe { display: block; border: 0; width: 100%; min-height: ${minimumSize}px; aspect-ratio: $ratio; }
        </style>
        <iframe id="player" referrerpolicy="strict-origin-when-cross-origin" data-src="${TextUtils.htmlEncode(player.url)}"
          sandbox="allow-scripts allow-same-origin allow-presentation"></iframe>
        <script>
          const frame = document.getElementById("player");
          const minimumSize = $minimumSize;
          const failed = () => { document.title = "unavailable"; };
          function startPlayer() {
            if (frame.getBoundingClientRect().width < minimumSize) {
              failed();
              return;
            }
            const destination = new URL(frame.dataset.src);
            const vimeo = $vimeo;
            const ready = () => {
              const updateHeight = () => {
                const dimensions = frame.getBoundingClientRect();
                if (dimensions.width < minimumSize) failed();
                else document.title = String(Math.ceil(dimensions.height));
              };
              new ResizeObserver(updateHeight).observe(frame);
              updateHeight();
            };
            if (!vimeo) {
              destination.searchParams.set("enablejsapi", "1");
              destination.searchParams.set("origin", location.origin);
              window.onYouTubeIframeAPIReady = () => {
                new YT.Player(frame, {events: {onReady: ready, onError: failed}});
              };
            }
            frame.src = destination.href;
            const script = document.createElement("script");
            script.src = "$sdk";
            script.onerror = failed;
            if (vimeo) script.onload = () => {
              const player = new Vimeo.Player(frame);
              player.on("error", failed);
              player.ready().then(ready, failed);
            };
            document.head.append(script);
          }
          requestAnimationFrame(startPlayer);
        </script>
    """.trimIndent()
}
