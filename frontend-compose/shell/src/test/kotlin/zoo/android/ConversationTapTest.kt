package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*
import zoo.obj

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

    @Test fun forwardingOpensTheDestinationSheetOnlyWhileTheMessageIsAvailable() {
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = draftSession(platform, config, http, scope) { emptyMap() }
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        val channel = obj("id" to "room", "channel_name" to "開発")
        val item = TimelineItem("original", "Alice", "この本文を転送します", "12:00", canForward = true)
        val screen = AndroidScreen.Conversation("room", "開発", "", listOf(item), InputState())
        val source = obj("id" to item.id, "channel_id" to "room", "content" to item.body)
        var available by mutableStateOf(true)
        try {
            state.navigation.navigate("/channels/room")
            activity.setContent {
                AndroidScreens(screen, dark = false, foreground = true, language = "ja", dispatch = { action ->
                    state.dispatch(action, screen, channel, listOf(source), null, null) {}
                }) { _, _ -> }
                val lists = rememberChannelLinkLists(session, { emptyMap() }, {})
                ForwardRoute(session, state, platform.env, channel, listOf(channel), lists, emptyList(),
                    mapOf(item.id to source)) { id -> available && id == item.id }
            }
            ui.onNodeWithText(item.body).performTouchInput { longClick() }
            val forward = ui.onNodeWithText("メッセージを転送…")
            ui.mainClock.autoAdvance = false
            try {
                forward.performClick()
                ui.mainClock.advanceTimeByFrame()
                ui.onNodeWithTag("share-targets").assertExists()
                forward.assertDoesNotExist()
            } finally {
                ui.mainClock.autoAdvance = true
            }
            ui.onNodeWithTag("share-targets").assertIsDisplayed()
            ui.runOnIdle { available = false }
            ui.onNodeWithTag("share-targets").assertDoesNotExist()
            ui.runOnIdle { available = true }
            ui.onNodeWithTag("share-targets").assertDoesNotExist()
        } finally {
            activity.setContent {}
            state.close()
            phone.close()
            session.close()
            platform.close()
            scope.cancel()
            http.close()
        }
    }

    @Test fun aShortReplySwipeReturnsWithoutOpeningAndCanBeInterrupted() {
        val root = TimelineItem("root", "Alice", "資料です", "12:00")
        val opened = mutableListOf<String>()
        var reduced by mutableStateOf(false)
        val feedback = mutableListOf<HapticFeedbackType>()
        val haptics = object : HapticFeedback {
            override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
                feedback.add(hapticFeedbackType)
            }
        }
        controller.get().setContent {
            CompositionLocalProvider(LocalHapticFeedback provides haptics) {
                AndroidScreens(AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState()),
                    dark = false, foreground = true, interaction = AndroidInteractionSettings(reducedMotion = reduced),
                    dispatch = { if (it is AndroidUiAction.OpenThread) opened += it.id }) { _, _ -> }
            }
        }
        val row = ui.onNodeWithTag("timeline-entry-root")
        fun left() = ui.onNodeWithText(root.body, useUnmergedTree = true).fetchSemanticsNode().positionInRoot.x
        val origin = left()
        ui.mainClock.autoAdvance = false
        try {
            row.performTouchInput { down(center); moveTo(center.copy(x = center.x - 54.dp.toPx())) }
            ui.mainClock.advanceTimeByFrame()
            val held = left()
            assertTrue(held < origin)
            row.performTouchInput { up() }
            ui.mainClock.advanceTimeBy(48)
            assertTrue(left() > held && left() < origin)
            assertTrue(opened.isEmpty())
            // 戻りきっていない分を次のスワイプの距離に足さない。
            row.performTouchInput { swipe(center, center.copy(x = center.x - 54.dp.toPx()), 90) }
            ui.mainClock.advanceTimeBy(300)
            assertEquals(origin, left(), 1f)
            assertTrue(opened.isEmpty())
        } finally {
            ui.mainClock.autoAdvance = true
        }
        row.performTouchInput {
            down(center)
            moveTo(center.copy(x = center.x - 98.dp.toPx()))
            moveTo(center)
            up()
        }
        ui.runOnIdle {
            assertTrue(opened.isEmpty())
            assertTrue(feedback.isEmpty())
            reduced = true
        }
        row.performTouchInput { swipe(center, center.copy(x = center.x - 98.dp.toPx()), 160) }
        ui.runOnIdle {
            assertEquals(listOf(root.id), opened)
            assertEquals(listOf(HapticFeedbackType.LongPress), feedback)
        }
        assertEquals(origin, left(), 1f)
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
