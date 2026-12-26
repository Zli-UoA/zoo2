package zoo.android

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.webkit.WebResourceRequest
import androidx.compose.runtime.mutableStateOf
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.obj
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertSame
import kotlin.test.assertNull
import kotlin.test.assertTrue

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
class ZapWebBundleTest {
    private val origin = "https://test-session.zap-runtime.invalid"

    @Test
    fun failedPhotoLaunchDoesNotBlockRetryAndRevocationDiscardsReadResult() = runBlocking {
        val picker = ZapPhotoPicker()
        assertFailsWith<IllegalStateException> { picker.pick { error("unavailable") } }
        val uri = Uri.parse("content://test/photo")
        assertEquals(uri, picker.pick { picker.complete(uri) })
        val events = mutableListOf<String>()
        assertFailsWith<IllegalStateException> {
            checkedZapPhoto({
                events.add("check")
                if ("read" in events) error("revoked")
            }) { events.add("read") }
        }
        assertEquals(listOf("check", "read", "check"), events)
    }

    @Test
    fun usesAppendedLoginFieldsAndRejectsMismatchedState() {
        val uri = Uri.parse("https://example.org/?code=old&state=old&code=new&state=nonce")
        assertEquals("new", zapLoginCode(uri, "nonce"))
        assertFailsWith<IllegalStateException> { zapLoginCode(uri, "old") }
    }

    @Test
    fun checksOriginalShareTextBeforeTrimmingInUtf16Units() {
        for ((timeline, limit) in listOf(false to 280, true to 500)) {
            for (text in listOf("あ".repeat(limit), "🐘".repeat(limit / 2), "e\u0301".repeat(limit / 2))) {
                assertEquals(text, zapShareText(text, timeline))
                for (suffix in listOf("a", " ")) {
                    val failure = assertFailsWith<IllegalArgumentException> { zapShareText(text + suffix, timeline) }
                    assertEquals("ZAP_INVALID_ARGUMENT", failure.message)
                }
            }
            assertFailsWith<IllegalArgumentException> { zapShareText("x\u0000", timeline) }
            assertEquals("", zapShareText("", timeline))
        }
    }

    @Test
    fun validatesCombinedTimelineContentAndClearsBackState() {
        assertTrue(validZapTimelinePost("🦁".repeat(1000)))
        assertFalse(validZapTimelinePost("x".repeat(1001)))
        assertFalse(validZapTimelinePost("x\u0000"))
        val controls = ZapRuntimeControls()
        controls.canGoBack = true
        controls.detach()
        assertFalse(controls.canGoBack)
    }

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
    fun readsOnlyVerifiedJsonAndWasmAtValidOffsets() {
        val verified = assertNotNull(ZapWebBundle.parse(obj(
            "manifest" to obj(
                "api" to 2, "entry" to "index.html", "bytes" to 22,
                "sha256" to "2d29013bdf21f2e33d73d3835c1130617c6dd4fb71535e493883f4b8d23a7996",
            ),
            "files" to obj(
                "index.html" to JsonPrimitive("PGgxPlpBUDwvaDE+"),
                "data.json" to JsonPrimitive("e30="),
                "module.wasm" to JsonPrimitive("AGFzbQEAAAA="),
            ),
        )))
        assertEquals("e30=", verified.assetChunk("data.json", 0))
        assertEquals("AQAAAA==", verified.assetChunk("module.wasm", 4))
        assertEquals("", verified.assetChunk("module.wasm", 8))
        for (path in listOf("index.html", "../data.json", "https://example.org/data.json", "missing.json")) {
            assertFailsWith<IllegalStateException> { verified.assetChunk(path, 0) }
        }
        assertFailsWith<IllegalStateException> { verified.assetChunk("data.json", -1) }
        assertFailsWith<IllegalStateException> { verified.assetChunk("data.json", 3) }
    }

    @Test
    fun shareAndLaunchUseVerifiedPathsWithoutChangingQueryOrFragment() {
        val verified = assertNotNull(ZapWebBundle.parse(bundle()))
        assertEquals(true, verified.containsPage("index.html"))
        assertEquals(false, verified.containsPage("missing.html"))
        assertEquals(false, verified.containsPage("main.js"))
        val suffix = "?via=share&next=./a%20b#C + D%2B"
        for (path in listOf("./index.html", "/index.html", "././index.html", "index.html")) {
            assertEquals("index.html$suffix", verified.canonicalPage(path + suffix))
        }
        for (path in listOf("//index.html", "https://example.org/index.html", "../index.html",
            "%2e/index.html", "missing.html", "assets/theme.css", "index.html/.")) {
            assertNull(verified.canonicalPage(path))
        }
    }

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
    fun reopeningTheSameLinkReplacesTheLaunchButReadingStateKeepsItsIdentity() {
        val workspace = Uri.parse("https://api.zoo.test")
        val app = "96f706ae-daa2-41b9-b35d-14eaf3c8c340"
        val version = "fd4a90b5-11e1-4343-9c32-d3283e3f2fe3"
        val link = Uri.parse("$workspace/zap/$app?page=index.html&preview=$version")
        val first = assertNotNull(ZapLaunchLink.parse(link, workspace))
        val launch = mutableStateOf(first)
        assertSame(first, launch.value)

        // The running WebView may have navigated to probe.html before the next intent.
        val reopened = assertNotNull(ZapLaunchLink.parse(link, workspace))
        launch.value = reopened
        assertSame(reopened, launch.value)
        assertNotEquals(first.requestId, launch.value.requestId)
        assertEquals(app, launch.value.appId)
        assertEquals("index.html", launch.value.page)
        assertEquals(version, launch.value.preview)
    }

    @Test
    fun browserGuideConsumesOnlySuccessfulLaunchesAndAllowsNewIntents() {
        val app = "96f706ae-daa2-41b9-b35d-14eaf3c8c340"
        val url = Uri.parse("https://web.zoo.test/zap/$app?page=probe.html%3Fa%3D1&preview=$app")
        val intent = Intent(Intent.ACTION_VIEW, url)
        val guide = assertNotNull(ZapLaunchLink.webGuide(url, "web.zoo.test"))
        val history = ViewIntentHistory()
        assertTrue(history.receive(intent))
        assertFalse(history.openGuide(intent, guide) { false })
        val failed = Bundle().also(history::save)
        assertTrue(ViewIntentHistory().receive(intent, failed))

        assertTrue(history.openGuide(intent, guide) { it == url })
        val saved = Bundle().also(history::save)
        val restored = ViewIntentHistory()
        assertFalse(restored.receive(Intent(intent), saved))
        assertFalse(ViewIntentHistory().receive(intent, Bundle().also(restored::save)))
        assertTrue(restored.receive(Intent(intent)))
        assertTrue(ViewIntentHistory().receive(intent, Bundle().also(restored::save)))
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
        assertTrue(response.responseHeaders.getValue("Content-Security-Policy").contains("connect-src 'none'"))
        assertEquals("(response-origin); redirects=block; webrtc=block", response.responseHeaders["Connection-Allowlist"])
    }

}
