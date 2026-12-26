package zoo.android.ui

import android.net.Uri
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.core.view.allViews
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h900dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TweetPreviewUiTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun unsupportedDocumentStartKeepsOnlyTheCard() {
        val url = "https://video.example.org/watch/9"
        val player = zoo.PreviewPlayer("https://player.example.org/watch/9", 640, 360)
        ui.setContent {
            CompositionLocalProvider(LocalEmbedScripts provides null) {
                TimelineLinkPreview(url, EntryCard("Video", "", url, summaly = true, player = player), AndroidColors(false)) {}
            }
        }
        ui.onNodeWithText("Video").assertIsDisplayed()
        ui.onNodeWithText("埋め込みを開く").assertDoesNotExist()
        ui.runOnIdle { assertFalse(ui.activity.window.decorView.allViews.any { it is WebView }) }
    }

    @Test
    fun restoringAccountBlocksItsServerEvenInsideAnExternalPlayer() {
        val url = "https://video.example.org/watch/9"
        val player = zoo.PreviewPlayer("https://player.example.org/watch/9", 640, 360)
        ui.setContent {
            CompositionLocalProvider(
                LocalEmbedPolicy provides rememberEmbedPolicy(null, "https://zoo.example.org"),
                LocalEmbedScripts provides { _, _ -> },
            ) {
                TimelineLinkPreview(url, EntryCard("Video", "", url, summaly = true, player = player), AndroidColors(false)) {}
            }
        }
        ui.onNodeWithText("埋め込みを開く").performClick()
        ui.runOnIdle {
            val view = embedWebView()
            val image = request("https://zoo.example.org/image", false)
            assertTrue(view.webViewClient.shouldOverrideUrlLoading(view, image))
            assertEquals(403, view.webViewClient.shouldInterceptRequest(view, image)?.statusCode)
        }
    }

    @Test
    fun dedicatedPlayersSendTheirOwnPostsButCannotRequestZoo() {
        val players = listOf(
            "https://www.youtube.com/embed/jNQXAC9IVRw" to "https://www.youtube.com/youtubei/v1/player",
            "https://player.vimeo.com/video/870933" to "https://player.vimeo.com/play",
        )
        val selected = androidx.compose.runtime.mutableStateOf(players.first())
        ui.setContent {
            val player = zoo.PreviewPlayer(selected.value.first, 640, 360)
            CompositionLocalProvider(
                LocalEmbedPolicy provides rememberEmbedPolicy(null, "https://zoo.example.org"),
                LocalEmbedScripts provides null,
            ) {
                TimelineLinkPreview(player.url, EntryCard("Video", "", player.url, summaly = true, player = player),
                    AndroidColors(false)) {}
            }
        }
        for (pair in players) {
            ui.runOnIdle { selected.value = pair }
            ui.onNodeWithText("埋め込みを開く").performClick()
            ui.runOnIdle {
                val view = embedWebView()
                assertFalse(view.settings.blockNetworkLoads)
                assertNull(view.webViewClient.shouldInterceptRequest(view, request(pair.second, false, "POST")))
                val zoo = request("https://zoo.example.org/api", false, "POST")
                assertEquals(403, view.webViewClient.shouldInterceptRequest(view, zoo)?.statusCode)
            }
            ui.onNodeWithText("閉じる").performClick()
        }
    }

    @Test
    fun keepsPreviewUntilReadyAndShowsCloseBelowTheEmbed() {
        val tweet = "https://twitter.com/ZliOfficial/status/2116553910358049058"
        val website = "https://example.org"
        ui.setContent {
            val colors = AndroidColors(dark = false)
            Column {
                TimelineLinkPreview(tweet, EntryCard("ZliOfficial", "Zoo !", tweet, summaly = true), colors) {}
                TimelineLinkPreview(website, EntryCard("Example", "", website, summaly = true), colors) {}
            }
        }
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
        val open = ui.onNodeWithText("埋め込みを開く").assertIsDisplayed()
        val openBounds = open.fetchSemanticsNode().boundsInRoot
        open.performClick()
        ui.onNodeWithContentDescription("読み込み中…").assertIsDisplayed()
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
        val loadingClose = ui.onNodeWithText("閉じる").assertIsDisplayed().assertIsEnabled()
        assertEquals(openBounds.bottom, loadingClose.fetchSemanticsNode().boundsInRoot.bottom)

        val webView = ui.runOnIdle {
            embedWebView().also {
                assertFalse(it.isFocusable)
                assertEquals(ViewGroup.FOCUS_BLOCK_DESCENDANTS, it.descendantFocusability)
                checkNotNull(it.webChromeClient).onReceivedTitle(it, "280")
            }
        }
        ui.onNodeWithText("ZliOfficial").assertDoesNotExist()
        ui.onNodeWithText("Example").assertIsDisplayed()
        val close = ui.onNodeWithText("閉じる").assertIsDisplayed()
        val closeBounds = close.fetchSemanticsNode().boundsInRoot
        assertEquals(openBounds.left, closeBounds.left)
        assertTrue(closeBounds.top > openBounds.top)
        ui.runOnIdle {
            assertSame(webView, embedWebView())
            assertTrue(webView.isFocusable)
            assertEquals(ViewGroup.FOCUS_BEFORE_DESCENDANTS, webView.descendantFocusability)
        }
        close.performClick()
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
    }

    @Test
    fun genericPlayerWaitsForTapAndRestoresCardOnFailure() {
        val url = "https://video.example.org/watch/9"
        val player = zoo.PreviewPlayer("https://player.example.org/watch/9?autoplay=1", 640, 360)
        ui.setContent {
            CompositionLocalProvider(LocalEmbedScripts provides { _, _ -> }) {
                TimelineLinkPreview(url, EntryCard("Video", "", url, summaly = true, player = player), AndroidColors(false)) {}
            }
        }
        ui.runOnIdle { assertFalse(ui.activity.window.decorView.allViews.any { it is WebView }) }
        ui.onNodeWithText("埋め込みを開く").performClick()
        ui.runOnIdle {
            val view = embedWebView()
            val client = view.webViewClient
            val wrapper = checkNotNull(client.shouldInterceptRequest(view, request(checkNotNull(view.url), true)))
            assertEquals(200, wrapper.statusCode)
            assertTrue(wrapper.data.bufferedReader().use { it.readText() }.contains(player.url))
            val local = request("https://127.0.0.1/player", false)
            assertEquals(403, client.shouldInterceptRequest(view, local)?.statusCode)
            assertTrue(client.shouldOverrideUrlLoading(view, local))
            assertFalse(view.settings.allowFileAccess)
            assertFalse(view.settings.allowContentAccess)
            assertTrue(view.settings.mediaPlaybackRequiresUserGesture)
            assertTrue(view.settings.blockNetworkLoads)
            val post = request("https://www.youtube.com/youtubei/v1/player", false, "POST")
            assertEquals(403, client.shouldInterceptRequest(view, post)?.statusCode)
            checkNotNull(view.webChromeClient).onReceivedTitle(view, "200")
        }
        ui.onNodeWithText("Video").assertDoesNotExist()
        ui.runOnIdle {
            val view = embedWebView()
            checkNotNull(view.webChromeClient).onReceivedTitle(view, "unavailable")
        }
        ui.onNodeWithText("Video").assertIsDisplayed()
        ui.onNodeWithText("埋め込みを開く").assertIsEnabled()
    }

    @Test
    fun rendererExitRestoresPreviewAndReleasesWebView() {
        val tweet = "https://twitter.com/ZliOfficial/status/2116553910358049058"
        ui.setContent {
            val colors = AndroidColors(dark = false)
            TimelineLinkPreview(tweet, EntryCard("ZliOfficial", "Zoo !", tweet, summaly = true), colors) {}
        }
        ui.onNodeWithText("埋め込みを開く").performClick()
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
        val webView = ui.runOnIdle {
            val view = embedWebView()
            val detail = object : RenderProcessGoneDetail() {
                override fun didCrash() = true
                override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
            }
            assertTrue(view.webViewClient.onRenderProcessGone(view, detail))
            view
        }
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
        ui.onNodeWithText("埋め込みを表示できませんでした。").assertIsDisplayed()
        ui.runOnIdle {
            assertNull(webView.parent)
            assertTrue(shadowOf(webView).wasDestroyCalled())
        }
        ui.onNodeWithText("埋め込みを開く").performClick()
        ui.onNodeWithContentDescription("読み込み中…").assertIsDisplayed()
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
    }

    private fun request(raw: String, main: Boolean, verb: String = "GET") = object : WebResourceRequest {
        override fun getUrl(): Uri = Uri.parse(raw)
        override fun isForMainFrame() = main
        override fun isRedirect() = false
        override fun hasGesture() = false
        override fun getMethod() = verb
        override fun getRequestHeaders() = mutableMapOf<String, String>()
    }

    private fun embedWebView() = ui.activity.window.decorView.allViews.filterIsInstance<WebView>().single()
}
