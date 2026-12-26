package zoo.android

import android.net.Uri
import android.webkit.*
import kotlin.test.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.android.ui.HtmlClient
import zoo.android.ui.htmlWebView

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 35])
class HtmlWebViewTest {
    @Suppress("DEPRECATION")
    @Test fun blocksActiveContentRequestsAndNavigation() {
        val web = htmlWebView(RuntimeEnvironment.getApplication(), HtmlClient({}, {}))
        try {
            with(web.settings) {
                assertFalse(javaScriptEnabled || domStorageEnabled || databaseEnabled)
                assertFalse(allowFileAccess || allowContentAccess || allowFileAccessFromFileURLs || allowUniversalAccessFromFileURLs)
                assertTrue(blockNetworkLoads && blockNetworkImage)
                assertTrue(loadsImagesAutomatically)
                assertFalse(saveFormData)
                assertEquals(WebSettings.LOAD_NO_CACHE, cacheMode)
                // RoboWebSettings の Safe Browsing は setter が空で getter が常に false。実機で確認する。
            }
            assertFalse(CookieManager.getInstance().acceptThirdPartyCookies(web))
            for (scheme in listOf("http", "https", "ws", "file", "content", "intent", "data")) {
                fun request(main: Boolean) = object : WebResourceRequest {
                    override fun getUrl(): Uri = Uri.parse("$scheme://example.org/path")
                    override fun isForMainFrame() = main
                    override fun isRedirect() = true
                    override fun hasGesture() = true
                    override fun getMethod() = if (main) "POST" else "GET"
                    override fun getRequestHeaders() = mutableMapOf<String, String>()
                }
                assertTrue(web.webViewClient.shouldOverrideUrlLoading(web, request(true)))
                assertEquals(403, web.webViewClient.shouldInterceptRequest(web, request(true))?.statusCode)
                val resource = web.webViewClient.shouldInterceptRequest(web, request(false))
                if (scheme == "data") assertNull(resource) else assertEquals(403, resource?.statusCode)
            }
        } finally { web.destroy() }
    }
}
