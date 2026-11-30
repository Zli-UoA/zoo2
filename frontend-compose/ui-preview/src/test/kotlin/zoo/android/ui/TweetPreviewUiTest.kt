package zoo.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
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
}
