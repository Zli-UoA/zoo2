package zoo.android

import android.net.Uri
import android.webkit.WebResourceRequest
import kotlinx.serialization.json.JsonPrimitive
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.obj
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class ZapWebBundleTest {
    private val origin = "https://test-session.zap-runtime.invalid"

    private fun bundle(css: String = "aDF7Y29sb3I6Z3JlZW59", api: Int = 2) = obj(
        "manifest" to obj(
            "api" to api,
            "entry" to "index.html",
            "bytes" to 28,
            "sha256" to "767838441edcd75eeff7cccbb4c95b8bcf6f54320d962fd05e5be55dec835da5",
        ),
        "files" to obj(
            "index.html" to JsonPrimitive("PGgxPkxJTUU8L2gxPg=="),
            "assets/theme.css" to JsonPrimitive(css),
        ),
    )

    @Test
    fun onlyBundleHtmlOnThisLaunchOriginCanBeOpened() {
        val verified = assertNotNull(ZapWebBundle.parse(bundle()))
        assertTrue(verified.page(Uri.parse("$origin/index.html?tab=overview"), origin))
        assertFalse(verified.page(Uri.parse("$origin/missing.html"), origin))
        assertFalse(verified.page(Uri.parse("$origin/assets/theme.css"), origin))
        assertFalse(verified.page(Uri.parse("https://previous-session.zap-runtime.invalid/index.html"), origin))
        assertFalse(verified.page(Uri.parse("file:///index.html"), origin))
    }

    @Test
    fun launchLinkMatchesWorkspaceHostAndEffectiveHttpsPort() {
        val app = "96f706ae-daa2-41b9-b35d-14eaf3c8c340"
        val address = "https://api.zoo.test/zap/$app"
        val link = Uri.parse("zoo2-zap://open?url=${Uri.encode(address)}")
        assertEquals(app, ZapLaunchLink.parse(link, Uri.parse("https://api.zoo.test:443"))?.appId)
        assertNull(ZapLaunchLink.parse(link, Uri.parse("https://web.zoo.test")))
        assertNull(ZapLaunchLink.parse(link, Uri.parse("https://api.zoo.test:8443")))
    }

    @Test
    fun separateWebOriginUsesTheBrowserGuideWithoutRelaxingApiOriginChecks() {
        val app = "96f706ae-daa2-41b9-b35d-14eaf3c8c340"
        val apiOrigin = Uri.parse("https://api.zoo.test")
        val webHost = "web.zoo.test"
        val guide = Uri.parse("https://web.zoo.test:443/zap/$app?page=probe.html%3Fa%3D1&preview=$app")
        val customPort = Uri.parse("https://web.zoo.test:8443/zap/$app")
        val wrapped = Uri.parse("zoo2-zap://open?url=${Uri.encode(guide.toString())}")
        assertNull(ZapLaunchLink.parse(guide, apiOrigin))
        assertNull(ZapLaunchLink.parse(wrapped, apiOrigin))
        assertEquals(guide, ZapLaunchLink.webGuide(guide, webHost))
        assertEquals(customPort, ZapLaunchLink.webGuide(customPort, webHost))
        assertNull(ZapLaunchLink.parse(customPort, Uri.parse("https://web.zoo.test")))
        assertNull(ZapLaunchLink.webGuide(wrapped, webHost))
        assertNull(ZapLaunchLink.webGuide(Uri.parse("http://web.zoo.test/zap/$app"), webHost))
        assertNull(ZapLaunchLink.webGuide(Uri.parse("https://untrusted.zoo.test/zap/$app"), webHost))
        assertNull(ZapLaunchLink.webGuide(Uri.parse("https://user@web.zoo.test/zap/$app"), webHost))
        assertNull(ZapLaunchLink.webGuide(Uri.parse("https://web.zoo.test/channels/$app"), webHost))
    }

    @Test
    fun changingAnAssetWithoutUpdatingTheDigestRejectsTheWholeBundle() {
        assertNull(ZapWebBundle.parse(bundle(css = "aDF7Y29sb3I6d2hpdGV9")))
        assertNull(ZapWebBundle.parse(bundle(api = 1)))
    }
    @Test
    fun opensOnlyWithAWebViewThatEnforcesConnectionAllowlists() {
        assertFalse(zapConnectionAllowlistSupported(null))
        assertFalse(zapConnectionAllowlistSupported("133.0.6943.137"))
        assertFalse(zapConnectionAllowlistSupported("151.0.0.0"))
        assertTrue(zapConnectionAllowlistSupported("152.0.0.0"))
    }

    @Test
    fun packagedDocumentsBlockWebRTCAndPermitOnlyTheirOwnOrigin() {
        val verified = assertNotNull(ZapWebBundle.parse(bundle()))
        val request = object : WebResourceRequest {
            override fun getUrl(): Uri = Uri.parse("$origin/index.html")
            override fun isForMainFrame(): Boolean = true
            override fun isRedirect(): Boolean = false
            override fun hasGesture(): Boolean = false
            override fun getMethod(): String = "GET"
            override fun getRequestHeaders(): MutableMap<String, String> = mutableMapOf()
        }
        val response = assertNotNull(verified.serve(request, origin))
        assertEquals("(response-origin); redirects=block; webrtc=block", response.responseHeaders["Connection-Allowlist"])
    }

}
