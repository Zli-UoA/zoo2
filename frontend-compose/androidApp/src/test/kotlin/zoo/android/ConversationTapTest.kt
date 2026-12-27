package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.After
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
class ConversationTapTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val controller by lazy { Robolectric.buildActivity(ComponentActivity::class.java).setup() }

    @After fun destroyActivity() {
        controller.pause().stop().destroy()
    }

    @Test fun onlyTappingTheConfirmedParentInTheConversationOpensAThread() {
        val root = TimelineItem("root", "Alice", "資料です", "12:00", attachments = listOf("file" to "sample.pdf"))
        val failed = TimelineItem("local", "Bob", "未送信", "12:01", delivery = EntryDelivery.Failed)
        val actions = mutableListOf<AndroidUiAction>()
        val conversation = AndroidScreen.Conversation("team", "Team", "", listOf(root, failed), InputState())
        var screen by mutableStateOf<AndroidScreen>(
            conversation.copy(entries = listOf(root.copy(attachments = emptyList()), failed))
        )
        controller.get().setContent {
            AndroidScreens(screen, dark = false, foreground = true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText(failed.body).performTouchInput { click() }
        ui.onNodeWithText("sample.pdf").assertDoesNotExist()
        ui.runOnIdle { screen = conversation }
        ui.onNodeWithText("sample.pdf").performTouchInput { click() }
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.ActOnEntry(root, EntryOperation.AttachmentPreview, "file")),
                actions.filterIsInstance<AndroidUiAction.ActOnEntry>())
            assertEquals(emptyList(), actions.filterIsInstance<AndroidUiAction.OpenThread>())
        }
        ui.onNodeWithText(root.body).performTouchInput { click() }
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.OpenThread(root.id)), actions.filterIsInstance<AndroidUiAction.OpenThread>())
            screen = AndroidScreen.Thread("Team", root, emptyList(), InputState())
        }
        ui.onNodeWithText(root.body).performTouchInput { click() }
        ui.runOnIdle {
            assertEquals(listOf(AndroidUiAction.OpenThread(root.id)), actions.filterIsInstance<AndroidUiAction.OpenThread>())
        }
        ui.onNodeWithText(root.body).performTouchInput { longClick() }
        ui.onNodeWithText("本文をコピー").assertIsDisplayed()
        ui.onNodeWithText("スレッドを開く").assertDoesNotExist()
    }

    @Test fun draggingInsideTheRowIsNotATapWhenSwipeReplyIsOff() {
        val root = TimelineItem("root", "Alice", "資料です", "12:00")
        val opened = mutableListOf<String>()
        controller.get().setContent {
            AndroidScreens(AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState()),
                dark = false, foreground = true, interaction = AndroidInteractionSettings(swipeReply = false),
                dispatch = { if (it is AndroidUiAction.OpenThread) opened += it.id }) { _, _ -> }
        }
        val row = ui.onNodeWithTag("timeline-entry-root")
        row.performTouchInput { swipe(center, center.copy(x = center.x - 80.dp.toPx()), durationMillis = 200) }
        ui.runOnIdle { assertEquals(emptyList(), opened) }
        row.performTouchInput { click() }
        ui.runOnIdle { assertEquals(listOf(root.id), opened) }
    }

    @Test fun longPressOnBodyOpensActionsWithoutEnteringThread() {
        val root = TimelineItem("root", "Alice", "資料です", "12:00")
        val actions = mutableListOf<AndroidUiAction>()
        controller.get().setContent {
            AndroidScreens(AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState()),
                dark = false, foreground = true, dispatch = { actions += it }, language = "ja") { _, _ -> }
        }
        ui.onNodeWithText(root.body).performTouchInput { longClick() }
        ui.onNodeWithText("スレッドを開く").assertIsDisplayed()
        ui.runOnIdle { assertEquals(emptyList(), actions.filterIsInstance<AndroidUiAction.OpenThread>()) }
    }
}
