package zoo.android

import android.content.Intent
import android.net.Uri
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-xhdpi")
class StartupLoginWindowTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun latestStartupLinkAndEditedServerSurviveStoppingAndResumingTheLoginWindow() {
        val url = "https://chat.example.test/home/posts/42"
        ui.mainClock.autoAdvance = false
        val controller = Robolectric.buildActivity(MainActivity::class.java, Intent(Intent.ACTION_VIEW,
            Uri.parse("https://chat.example.test/channels/first"))).create()
        controller.newIntent(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        controller.start().resume().visible()
        val activity = controller.get()
        try {
            ui.onNodeWithText(activity.appText("android.post.title")).assertIsDisplayed()
            ui.mainClock.autoAdvance = true
            val settings = activity.appText("android.signIn.connectionSettings")
            ui.waitUntil(5_000) { ui.onAllNodesWithText(settings).fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithText(settings).performClick()
            ui.onAllNodes(hasSetTextAction())[0].performTextReplacement("https://chat.example.test")
            ui.waitForIdle()
            controller.pause().stop()
            assertFalse(activity.canLaunchAuthentication())
            controller.restart().start().resume()
            assertTrue(activity.canLaunchAuthentication())
            ui.onNodeWithText("https://chat.example.test").assertIsDisplayed()
            assertEquals(ContentAppLink.Post("42", url), activity.takeContentLink("https://chat.example.test"))
        } finally {
            controller.pause().stop().destroy()
        }
    }
}
