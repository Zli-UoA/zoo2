package zoo.android.ui

import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.core.view.allViews
import org.junit.Assert.assertNull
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
    fun expandsOnlyTheTweetPreviewAndRestoresItOnClose() {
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
        ui.onNodeWithText("ツイートを開く").assertIsDisplayed().performClick()
        ui.onNodeWithText("ZliOfficial").assertDoesNotExist()
        ui.onNodeWithText("ツイートを開く").assertDoesNotExist()
        ui.onNodeWithText("Example").assertIsDisplayed()
        ui.onNodeWithText("閉じる").assertIsDisplayed().performClick()
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
    }

    @Test
    fun rendererExitRestoresPreviewAndReleasesWebView() {
        val tweet = "https://twitter.com/ZliOfficial/status/2116553910358049058"
        ui.setContent {
            val colors = AndroidColors(dark = false)
            TimelineLinkPreview(tweet, EntryCard("ZliOfficial", "Zoo !", tweet, summaly = true), colors) {}
        }
        ui.onNodeWithText("ツイートを開く").performClick()
        val webView = ui.runOnIdle {
            val view = ui.activity.window.decorView.allViews.filterIsInstance<WebView>().single()
            val detail = object : RenderProcessGoneDetail() {
                override fun didCrash() = true
                override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_BOUND
            }
            assertTrue(view.webViewClient.onRenderProcessGone(view, detail))
            view
        }
        ui.onNodeWithText("ZliOfficial").assertIsDisplayed()
        ui.onNodeWithText("ツイートの埋め込みを表示できませんでした。").assertIsDisplayed()
        ui.runOnIdle {
            assertNull(webView.parent)
            assertTrue(shadowOf(webView).wasDestroyCalled())
        }
        ui.onNodeWithText("ツイートを開く").performClick()
        ui.onNodeWithText("閉じる").assertIsDisplayed()
    }
}
