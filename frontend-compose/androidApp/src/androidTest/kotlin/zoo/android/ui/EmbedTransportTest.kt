package zoo.android.ui

import android.annotation.SuppressLint
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import zoo.EMBED_CSP

class EmbedTransportTest {
    @SuppressLint("SetJavaScriptEnabled")
    @Test fun locksIndexedBlankFramesBeforeInsertionReturnsAndBlocksBlobWorkers() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val results = ArrayBlockingQueue<String>(1)
        lateinit var view: WebView
        instrumentation.runOnMainSync {
            assertTrue(WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
            view = WebView(instrumentation.targetContext).apply {
                settings.javaScriptEnabled = true
                settings.blockNetworkLoads = true
                WebViewCompat.addDocumentStartJavaScript(this, disableDirectTransports, setOf("*"))
                webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                        WebResourceResponse("text/html", "UTF-8", 200, "OK",
                            mapOf("Content-Security-Policy" to EMBED_CSP), page.byteInputStream())
                }
                webChromeClient = object : WebChromeClient() {
                    override fun onReceivedTitle(view: WebView, title: String) {
                        if (title.startsWith("result:")) results.offer(title)
                    }
                }
                loadUrl("https://player.invalid/")
            }
        }
        try {
            assertEquals("result:locked,blocked", results.poll(15, TimeUnit.SECONDS))
        } finally {
            instrumentation.runOnMainSync { view.destroy() }
        }
    }

    // Read indexed windows in the same turn, before any observer or contentWindow getter runs.
    private val page = """
        <!doctype html><body><script>
        const exposed = [];
        function check(win, label) {
          for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'WebTransport']) {
            if (win[key] !== undefined) exposed.push(label + '.' + key);
          }
        }
        check(window, 'player');
        document.body.appendChild(document.createElement('iframe'));
        check(window[0], 'child');
        const child = window[0].document;
        child.body.insertBefore(child.createElement('iframe'), null);
        check(window[0][0], 'grandchild');
        window[0].Node = null;
        Node.prototype.appendChild.call(child.body, child.createElement('iframe'));
        check(window[0][1], 'borrowed');
        document.body.replaceChild(document.createElement('iframe'), document.querySelector('iframe'));
        check(window[0], 'replacement');
        document.body.insertAdjacentHTML('beforeend', '<iframe></iframe>');
        check(window[1], 'html');
        const frames = 'result:' + (exposed.join('|') || 'locked');
        const url = URL.createObjectURL(new Blob(["postMessage('ran')"], {type:'text/javascript'}));
        document.addEventListener('securitypolicyviolation', event => {
          if (event.effectiveDirective === 'worker-src' && event.disposition === 'enforce') {
            document.title = frames + ',blocked';
          }
        });
        try {
          const worker = new Worker(url);
          worker.onmessage = () => document.title = frames + ',ran';
        } catch (e) {
          if (e.name !== 'SecurityError') throw e;
        }
        </script>
    """.trimIndent()
}
