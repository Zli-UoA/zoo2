package zoo.android.ui

import android.annotation.SuppressLint
import android.text.TextUtils
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebSettings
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
import androidx.compose.runtime.compositionLocalOf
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
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.net.URI
import kotlinx.coroutines.delay
import zoo.EmbedPolicy
import zoo.EmbedRequests
import zoo.PreviewPlayer
import zoo.PreviewPlayerProvider
import zoo.interceptEmbedRequest
import zoo.publicUrlString

val LocalEmbedPolicy = compositionLocalOf { EmbedPolicy() }

@Composable
fun rememberEmbedPolicy(sessionPolicy: EmbedPolicy?, startupServer: String?): EmbedPolicy =
    remember(sessionPolicy, startupServer) { sessionPolicy ?: EmbedPolicy(startupServer.orEmpty()) }

// These transports bypass both shouldInterceptRequest and blockNetworkLoads.
val disableDirectTransports = """
    (() => {
      const define = Object.defineProperty;
      const descriptor = Object.getOwnPropertyDescriptor;
      const apply = Reflect.apply;
      // Parent and child document-start scripts have independent closures.
      // Share the marker across same-origin realms, but not across navigations.
      const installed = Symbol.for("zoo.embed.transports");
      // A page can call a parent's DOM method on a child's node, or vice versa.
      // Check the same-origin tree, regardless of which realm supplied the method.
      const root = globalThis;
      const length = descriptor(root, "length").get;
      function scan(win) {
        const count = apply(length, win, []);
        for (let i = 0; i < count; i++) {
          const child = win[i];
          if (restrict(child)) scan(child);
        }
      }
      function lockChildren() { scan(root); }
      function restrict(win) {
        // WindowProxy survives navigation and the page can replace window.Node.
        // Track the document, which is read-only and changes on navigation.
        let doc;
        try { doc = win.document; } catch { return false; } // Cross-origin frames run their own hook.
        if (descriptor(doc, installed)) return true;
        define(doc, installed, { value: true });
        const disabled = { value: undefined, writable: false, configurable: false };
        define(win, "RTCPeerConnection", disabled);
        define(win, "webkitRTCPeerConnection", disabled);
        define(win, "mozRTCPeerConnection", disabled);
        define(win, "WebTransport", disabled);

        // Initial about:blank can skip document-start. Lock indexed children and
        // install the same hooks in their realms before returning to page code.
        const frame = win.HTMLIFrameElement.prototype;
        const child = descriptor(frame, "contentWindow").get;
        for (const name of ["contentWindow", "contentDocument"]) {
          const get = descriptor(frame, name).get;
          define(frame, name, { get() {
            const nested = apply(child, this, []);
            if (nested) restrict(nested);
            return apply(get, this, []);
          }});
        }
        function wrap(proto, ...methods) {
          for (const name of methods) {
            const original = descriptor(proto, name)?.value;
            if (!original) continue;
            // Preserve the native descriptor flags so players can override
            // methods on individual elements, including in strict mode.
            define(proto, name, { value: function(...args) {
              try { return apply(original, this, args); } finally { lockChildren(); }
            }});
          }
        }
        wrap(win.Node.prototype, "appendChild", "insertBefore", "replaceChild");
        wrap(win.Range.prototype, "insertNode", "surroundContents");
        wrap(win.Document.prototype, "write", "writeln");
        for (const proto of [win.Document.prototype, win.DocumentFragment.prototype, win.Element.prototype]) {
          wrap(proto, "append", "prepend", "replaceChildren", "moveBefore");
        }
        for (const proto of [win.Element.prototype, win.CharacterData.prototype, win.DocumentType.prototype]) {
          wrap(proto, "before", "after", "replaceWith");
        }
        wrap(win.Element.prototype, "insertAdjacentElement", "insertAdjacentHTML", "setHTMLUnsafe");
        wrap(win.ShadowRoot.prototype, "setHTMLUnsafe");
        function wrapSetter(proto, name) {
          const setter = descriptor(proto, name).set;
          define(proto, name, { set(value) {
            try { apply(setter, this, [value]); } finally { lockChildren(); }
          }});
        }
        wrapSetter(win.Element.prototype, "innerHTML");
        wrapSetter(win.Element.prototype, "outerHTML");
        wrapSetter(win.ShadowRoot.prototype, "innerHTML");
        // Also cover frames created by the HTML parser.
        win.addEventListener("load", lockChildren, true);
        new win.MutationObserver(lockChildren).observe(doc, { childList: true, subtree: true });
        return true;
      }
      restrict(root);
      lockChildren();
    })();
""".trimIndent()

val LocalEmbedScripts = compositionLocalOf<((WebView, Boolean) -> Unit)?> {
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
        { view, nico ->
            WebViewCompat.addDocumentStartJavaScript(view, disableDirectTransports, setOf("*"))
            if (nico) WebViewCompat.addDocumentStartJavaScript(view, nicoFetch, setOf("https://embed.nicovideo.jp"))
        }
    } else null
}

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
fun TimelineLinkPreview(
    url: String?,
    card: EntryCard?,
    colors: AndroidColors,
    open: (String) -> Unit,
) {
    val policy = LocalEmbedPolicy.current
    val motion = Modifier.contentArrival(card != null, enabled = !LocalReducedMotion.current && LocalPageActive.current)
    val source = remember(url, card?.player, policy) {
        url?.let(::tweetId)?.let { EmbedSource.Tweet(it) } ?: card?.player?.let { player ->
            policy.player(player.url)?.let { EmbedSource.Player(player.copy(url = it.url), it.provider) }
        }
    }
    if (source == null || (source is EmbedSource.Player &&
            source.provider == PreviewPlayerProvider.Generic && LocalEmbedScripts.current == null)) {
        if (card != null) EntryCards(listOf(card), colors, open, modifier = motion)
        return
    }

    val dark = colors.background == Color.Black
    var requested by remember(policy, url, source) { mutableStateOf(false) }
    var failed by remember(policy, url, source) { mutableStateOf(false) }
    var height by remember(policy, url, source, dark) { mutableStateOf<Int?>(null) }
    val ready = requested && height != null
    Column(Modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth().contentArrival(ready, enabled = !LocalReducedMotion.current && LocalPageActive.current)) {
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
    val policy = LocalEmbedPolicy.current
    val installScripts = LocalEmbedScripts.current
    LaunchedEffect(policy, source, dark, ready) {
        if (!ready) {
            // Generic frames report load only after their dependent resources finish.
            val generic = source is EmbedSource.Player && source.provider == PreviewPlayerProvider.Generic
            delay(if (generic) 45_000 else 15_000)
            onFailure()
        }
    }
    key(policy, source, dark) {
        val requests = remember { EmbedRequests() }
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
                    // Only the dedicated SDK players need WebView's original POST bodies.
                    val direct = source is EmbedSource.Player &&
                        (source.provider == PreviewPlayerProvider.YouTube || source.provider == PreviewPlayerProvider.Vimeo)
                    settings.blockNetworkLoads = !direct
                    @Suppress("DEPRECATION")
                    settings.allowFileAccessFromFileURLs = false
                    @Suppress("DEPRECATION")
                    settings.allowUniversalAccessFromFileURLs = false
                    settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                    // The user already tapped Open. Niconico creates its video asynchronously,
                    // after the original gesture has expired.
                    val nico = source is EmbedSource.Player &&
                        source.data.url.startsWith("https://embed.nicovideo.jp/watch/")
                    settings.mediaPlaybackRequiresUserGesture = !nico
                    installScripts?.invoke(this, nico)
                    CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                    val html = when (source) {
                        is EmbedSource.Tweet -> tweetHtml(source.id, dark)
                        is EmbedSource.Player -> playerHtml(source.data, source.provider, nico)
                    }
                    // YouTube identifies Android clients with an HTTPS referrer using the installed app ID.
                    val baseUrl = if (source is EmbedSource.Player && source.provider == PreviewPlayerProvider.YouTube)
                        "https://${context.packageName.lowercase()}/"
                    else "https://link-embed.invalid/"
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
                                request.url.toString().substringBefore('?').substringBefore('#') ==
                                    source.data.url.substringBefore('?').substringBefore('#')

                        override fun shouldInterceptRequest(
                            view: WebView, request: WebResourceRequest,
                        ): WebResourceResponse? {
                            // Serve only our own wrapper as the top-level page. loadDataWithBaseURL
                            // would give the interceptor a data: URL indistinguishable from external data.
                            if (request.isForMainFrame) {
                                val allowed = request.url.toString() == baseUrl && request.method == "GET"
                                return if (allowed) WebResourceResponse(
                                    "text/html", "UTF-8", 200, "OK", mapOf("Cache-Control" to "no-store"),
                                    html.byteInputStream(),
                                ) else WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), null)
                            }
                            if (direct && policy.externalHost(request.url.toString()) != null) return null
                            val document = isPlayerDocument(request)
                            val response = policy.interceptEmbedRequest(requests, request)
                            if (document && response.statusCode >= 400) view.post { onFailure() }
                            return response
                        }

                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            val target = request.url.toString()
                            if (policy.externalHost(target) == null) return true
                            if (!request.isForMainFrame && (source is EmbedSource.Tweet || isPlayerDocument(request))) {
                                return false
                            }
                            if (request.hasGesture()) open(target)
                            return true
                        }
                    }
                    webChromeClient = object : WebChromeClient() {
                        override fun onReceivedTitle(view: WebView, title: String) {
                            if (title == "unavailable") onFailure()
                            title.toIntOrNull()?.takeIf { it in 1..4096 }?.let(onHeight)
                        }
                    }
                    loadUrl(baseUrl)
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
                requests.close()
                (it.parent as? ViewGroup)?.removeView(it)
                if (!rendererGone) {
                    it.webChromeClient = null
                    it.stopLoading()
                }
                it.destroy()
            },
        )
    }
}

// WebView does not expose the request body to shouldInterceptRequest. Carry the
// small payload in a media type parameter removed before sending over HTTPS.
private val nicoFetch = """
    (() => {
      const fetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.method !== "POST") return fetch(request);
        const bytes = new Uint8Array(await request.clone().arrayBuffer());
        if (bytes.length > 49152) throw new TypeError("Payload too large");
        const type = request.headers.get("Content-Type") || "";
        if (!["application/json", "text/plain"].includes(type.split(";")[0])) throw new TypeError("Unsupported body");
        request.headers.set("Content-Type", type + "; zoo-body=" + btoa(String.fromCharCode(...bytes)));
        return fetch(request);
      };
    })();
""".trimIndent()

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


private fun playerHtml(player: PreviewPlayer, provider: PreviewPlayerProvider, nico: Boolean): String {
    val vimeo = provider == PreviewPlayerProvider.Vimeo
    val width = player.width ?: 16
    val height = player.height ?: 9
    val ratio = if (player.width != null && player.height != null)
        (width.toDouble() / height).takeIf { it in 0.25..4.0 } ?: (16.0 / 9)
        else 16.0 / 9
    val sdk = when (provider) {
        PreviewPlayerProvider.YouTube -> "https://www.youtube.com/iframe_api"
        PreviewPlayerProvider.Vimeo -> "https://player.vimeo.com/api/player.js"
        PreviewPlayerProvider.Generic -> ""
    }
    val minimumSize = if (provider == PreviewPlayerProvider.YouTube) 200 else 0
    val framePolicy = if (provider == PreviewPlayerProvider.Generic) {
        val host = android.net.Uri.parse(player.url).host
        """<meta http-equiv="Content-Security-Policy" content="frame-src https://$host">"""
    } else ""
    return """
        <!doctype html>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        $framePolicy
        <style>
          body { margin: 0; }
          iframe { display: block; border: 0; width: 100%; min-height: ${minimumSize}px; aspect-ratio: $ratio; }
        </style>
        <iframe id="player" referrerpolicy="strict-origin-when-cross-origin" data-src="${TextUtils.htmlEncode(player.url)}"
          ${if (nico) "allow=\"autoplay\"" else ""}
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
            if (${provider == PreviewPlayerProvider.Generic}) {
              frame.onload = ready;
              frame.onerror = failed;
              frame.src = destination.href;
              return;
            }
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
