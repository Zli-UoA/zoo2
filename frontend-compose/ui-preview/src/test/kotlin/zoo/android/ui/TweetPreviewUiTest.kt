package zoo.android.ui

import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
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
import zoo.PreviewPlayer

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h900dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TweetPreviewUiTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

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
            tweetWebView().also {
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
            assertSame(webView, tweetWebView())
            assertTrue(webView.isFocusable)
            assertEquals(ViewGroup.FOCUS_BEFORE_DESCENDANTS, webView.descendantFocusability)
        }
        close.performClick()
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
    }

    @Test
    fun closeCancelsLoadingAndKeepsPreview() {
        val tweet = "https://twitter.com/ZliOfficial/status/2116553910358049058"
        ui.setContent {
            TimelineLinkPreview(tweet, EntryCard("ZliOfficial", "Zoo !", tweet, summaly = true), AndroidColors(dark = false)) {}
        }
        ui.onNodeWithText("埋め込みを開く").performClick()
        val webView = ui.runOnIdle { tweetWebView() }
        ui.onNodeWithText("閉じる").performClick()
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
        ui.onNodeWithContentDescription("読み込み中…").assertDoesNotExist()
        ui.onNodeWithText("埋め込みを開く").assertIsEnabled()
        ui.runOnIdle {
            assertNull(webView.parent)
            assertTrue(shadowOf(webView).wasDestroyCalled())
        }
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
            val view = tweetWebView()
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

    @Test
    fun summalyPlayerUsesTheSamePreviewAndRejectsUntrustedPlayers() {
        val url = "https://www.youtube.com/watch?v=NMIEAhH_fTU"
        val player = "https://www.youtube.com/embed/NMIEAhH_fTU?a=|"
        val untrusted = "https://example.org/article"
        ui.setContent {
            val colors = AndroidColors(dark = false)
            Column {
                TimelineLinkPreview(url, EntryCard("YouTube", "", url, summaly = true,
                    player = PreviewPlayer(player, 1280, 720)), colors) {}
                TimelineLinkPreview(untrusted, EntryCard("Example", "", untrusted, summaly = true,
                    player = PreviewPlayer("https://www.youtube.com.example.org/embed/NMIEAhH_fTU", 1280, 720)), colors) {}
            }
        }
        ui.onNodeWithText("埋め込みを開く").performClick()
        ui.onNodeWithText("YouTube").assertIsDisplayed()
        ui.onNodeWithText("Example").assertIsDisplayed()
        ui.runOnIdle {
            val view = tweetWebView()
            val document = shadowOf(view).lastLoadDataWithBaseURL
            assertEquals("https://${view.context.packageName.lowercase()}/", document.baseUrl)
            val html = document.data
            assertTrue(html.contains(player))
            assertTrue(html.contains("onReady: ready"))
            assertTrue(html.contains("min-height: 200px"))
            assertTrue(html.contains("width < minimumSize"))
            assertFalse(html.contains("onload=\"playerReady"))
            checkNotNull(view.webChromeClient).onReceivedTitle(view, "160")
        }
        ui.onNodeWithText("YouTube").assertDoesNotExist()
        ui.onNodeWithText("閉じる").performClick()
        ui.onNodeWithText("YouTube").assertIsDisplayed()
    }

    @Test
    fun usesVimeoSdkForAnUppercaseHostWithAFragment() {
        val url = "https://vimeo.com/76979871"
        val player = "https://PLAYER.VIMEO.COM/video/76979871#part 1"
        ui.setContent {
            TimelineLinkPreview(url, EntryCard("Vimeo", "", url, summaly = true,
                player = PreviewPlayer(player, 1280, 720)), AndroidColors(dark = false)) {}
        }
        ui.onNodeWithText("埋め込みを開く").performClick()
        ui.runOnIdle {
            val html = shadowOf(tweetWebView()).lastLoadDataWithBaseURL.data
            assertTrue(html.contains("https://player.vimeo.com/api/player.js"))
            assertTrue(html.contains("player.ready().then"))
        }
        ui.onNodeWithText("Vimeo").assertIsDisplayed()
    }

    private fun tweetWebView() = ui.activity.window.decorView.allViews.filterIsInstance<WebView>().single()
}
