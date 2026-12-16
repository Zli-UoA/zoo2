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
class LimeWebBundleTest {
    private val origin = "https://test-session.lime-runtime.invalid"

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
        val verified = assertNotNull(LimeWebBundle.parse(bundle()))
        assertTrue(verified.page(Uri.parse("$origin/index.html?tab=overview"), origin))
        assertFalse(verified.page(Uri.parse("$origin/missing.html"), origin))
        assertFalse(verified.page(Uri.parse("$origin/assets/theme.css"), origin))
        assertFalse(verified.page(Uri.parse("https://previous-session.lime-runtime.invalid/index.html"), origin))
        assertFalse(verified.page(Uri.parse("file:///index.html"), origin))
    }

    @Test
    fun changingAnAssetWithoutUpdatingTheDigestRejectsTheWholeBundle() {
        assertNull(LimeWebBundle.parse(bundle(css = "aDF7Y29sb3I6d2hpdGV9")))
        assertNull(LimeWebBundle.parse(bundle(api = 1)))
    }
    @Test
    fun opensOnlyWithAWebViewThatEnforcesConnectionAllowlists() {
        assertFalse(limeConnectionAllowlistSupported(null))
        assertFalse(limeConnectionAllowlistSupported("133.0.6943.137"))
        assertFalse(limeConnectionAllowlistSupported("151.0.0.0"))
        assertTrue(limeConnectionAllowlistSupported("152.0.0.0"))
    }

    @Test
    fun packagedDocumentsBlockWebRTCAndPermitOnlyTheirOwnOrigin() {
        val verified = assertNotNull(LimeWebBundle.parse(bundle()))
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
