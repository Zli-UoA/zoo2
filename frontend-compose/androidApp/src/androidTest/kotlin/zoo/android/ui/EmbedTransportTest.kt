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
    @Test fun locksIndexedBlankFramesBeforeInsertionReturnsAndBlocksBlobWorkers() {
        assertEquals("result:locked,blocked", runPage(page))
    }

    @Test fun sameOriginChildKeepsItsHooksAndAllowsPlayerOverrides() {
        // The wrapper can load the child. The child has its own document-start
        // invocation and records the hook before the parent scans it.
        val wrapper = """
            <!doctype html><body><script>
            'use strict';
            window.onerror = message => document.title = 'result:' + message;
            const frame = document.createElement('iframe');
            frame.onload = () => {
              const child = frame.contentWindow;
              if (child.Node.prototype.appendChild !== child.originalHook) throw Error('hook replaced');
              const el = child.document.createElement('div');
              const append = el.appendChild;
              let calls = 0;
              el.appendChild = function(node) { calls++; return append.call(this, node); };
              el.appendChild(child.document.createElement('span'));
              document.title = 'result:' + calls + ',' + el.childElementCount;
            };
            frame.src = '/child';
            document.body.appendChild(frame);
            </script>
        """.trimIndent()
        val child = "<!doctype html><script>window.originalHook = Node.prototype.appendChild;</script>"
        assertEquals("result:1,1", runPage(wrapper, child))
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun runPage(html: String, child: String? = null): String? {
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
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                        val wrapper = child != null && request.isForMainFrame
                        val headers = if (wrapper) emptyMap() else mapOf("Content-Security-Policy" to EMBED_CSP)
                        val content = if (request.isForMainFrame) html else child.orEmpty()
                        return WebResourceResponse("text/html", "UTF-8", 200, "OK",
                            headers, content.byteInputStream())
                    }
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
            return results.poll(15, TimeUnit.SECONDS)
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
