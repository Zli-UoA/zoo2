package zoo.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextRange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ConversationEditingTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()
    private val root = TimelineItem("r", "はる", "本文", "12:00")
    private var draft by mutableStateOf(InputState())
    private val tools = mutableListOf<InputTool>()
    private val field get() = ui.onNode(hasSetTextAction())

    private fun show(screen: (InputState) -> AndroidScreen) {
        ui.setContent {
            AndroidScreens(screen(draft), false, true, dispatch = {
                when (it) {
                    is AndroidUiAction.TextChanged -> draft = draft.copy(text = it.text)
                    is AndroidUiAction.SelectInput -> draft = draft.copy(selection = it.range)
                    is AndroidUiAction.UseInputTool -> {
                        tools += it.tool
                        if (it.tool == InputTool.Send) draft = draft.copy(canSend = false)
                    }
                    else -> Unit
                }
            }) { _, _ -> }
        }
    }

    @Test fun tapRestoresTheDraftSelectionAndAcceptsTheFirstKey() {
        draft = InputState("前選択後", selection = TextRange(1, 3))
        show { AndroidScreen.Conversation("dev", "開発", "", listOf(root), it) }
        field.assertIsNotFocused().performTouchInput { click() }
        field.assertIsFocused().performTextInput("中")
        ui.runOnIdle { assertEquals("前中後", draft.text) }
    }

    @Test fun threadSupportsDirectAccessibilityEditingWithoutAnExtraTap() {
        show { AndroidScreen.Thread("開発", root, emptyList(), it) }
        field.performSemanticsAction(SemanticsActions.SetText) { it(AnnotatedString("返信")) }
        field.assertIsFocused().performTextInput("です")
        ui.runOnIdle { assertEquals("返信です", draft.text) }
    }

    @Test fun keyboardFocusOpensThePostReplyAndKeepsTheRestoredDraft() {
        draft = InputState("途中")
        show { AndroidScreen.Post(root, emptyList(), it) }
        field.assertIsNotFocused().performSemanticsAction(SemanticsActions.RequestFocus)
        field.assertIsFocused().performKeyInput { pressKey(Key.A) }
        ui.runOnIdle { assertEquals("途中a", draft.text) }
    }

    @Test fun openingALongDraftExpandsOnlyTheEditorAndKeepsTheLastMessageVisible() {
        val body = (1..16).joinToString("\n") { "下書き $it" }
        draft = InputState(body)
        val entries = (1..30).map { TimelineItem("e$it", "はる", "本文 $it", "12:00") }
        show { AndroidScreen.Conversation("dev", "開発", "", entries, it) }
        val last = ui.onNodeWithTag("timeline-entry-e30")
        val surface = ui.onNodeWithTag("composer-surface")
        val waitingHeight = surface.fetchSemanticsNode().size.height
        last.assertIsDisplayed()
        field.performSemanticsAction(SemanticsActions.OnClick)
        field.assertIsFocused().performTextInput("続き")
        ui.waitForIdle()
        last.assertIsDisplayed()
        val editingBounds = surface.fetchSemanticsNode().boundsInRoot
        assertTrue(editingBounds.height > waitingHeight)
        assertTrue(last.fetchSemanticsNode().boundsInRoot.bottom <= editingBounds.top + 1f)
        ui.runOnIdle { assertEquals(body + "続き", draft.text) }
    }

    @Test fun aWaitingDraftCanBeSentOnceWithoutStartingAnEdit() {
        draft = InputState("保存した返信")
        show { AndroidScreen.Post(root, emptyList(), it) }
        val send = ui.onNodeWithContentDescription("送信")
        send.assertIsEnabled().performTouchInput { click() }
        field.assertIsNotFocused()
        send.assertIsNotEnabled().performTouchInput { click() }
        ui.runOnIdle { assertEquals(listOf(InputTool.Send), tools) }
    }

    @Test fun failedAttachmentsBlockSendingUntilReadyEvenWithNoText() {
        draft = InputState(hasAttachments = true, canSend = false, files = listOf("f" to "写真"),
            failedFiles = setOf("f"))
        show { AndroidScreen.Thread("開発", root, emptyList(), it) }
        val send = ui.onNodeWithContentDescription("送信")
        send.assertIsNotEnabled()
        ui.runOnIdle { draft = draft.copy(canSend = true, failedFiles = emptySet()) }
        send.assertIsEnabled().performClick()
        ui.runOnIdle { assertEquals(listOf(InputTool.Send), tools) }
    }

    @Test fun replyActionDirectlyFocusesThePostEditor() {
        draft = InputState("下書き", focusRequest = 1)
        show { AndroidScreen.Post(root, emptyList(), it) }
        field.assertIsFocused().performTextInput("続き")
        ui.runOnIdle { assertEquals("下書き続き", draft.text) }
    }

    @Test fun restoringHistoryKeepsTheEditorAndPositionsTheFirstVisibleMessagesAtTheSavedRow() {
        var restoring by mutableStateOf(true)
        val entries = (1..40).map { TimelineItem("e$it", "はる", "本文 $it", "12:00") }
        show {
            AndroidScreen.Conversation("dev", "開発", "", if (restoring) emptyList() else entries, it,
                awaitingViewport = restoring, historyReady = !restoring,
                initialViewport = if (restoring) null else zoo.ConversationViewport("e15", 0, false))
        }
        field.performTouchInput { click() }
        field.assertIsFocused().performTextInput("途中")
        ui.onNodeWithTag("conversation-timeline").assertDoesNotExist()
        ui.runOnIdle { restoring = false }
        field.assertIsFocused().performTextInput("です")
        ui.onNodeWithTag("timeline-entry-e15").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e40").assertDoesNotExist()
        ui.runOnIdle { assertEquals("途中です", draft.text) }
    }

    @Test fun threadUsesTheSavedReplyWhenItBecomesAvailable() {
        var restoring by mutableStateOf(true)
        val replies = (1..40).map { TimelineItem("r$it", "はる", "返信 $it", "12:00") }
        draft = InputState("下書き")
        show {
            AndroidScreen.Thread("開発", root, if (restoring) emptyList() else replies, it,
                awaitingViewport = restoring, historyReady = !restoring,
                initialViewport = if (restoring) null else zoo.ConversationViewport("r25", 0, false))
        }
        field.assertIsNotFocused()
        ui.onNodeWithTag("timeline-entry-r").assertDoesNotExist()
        ui.runOnIdle { restoring = false }
        field.assertIsNotFocused()
        ui.onNodeWithTag("timeline-entry-r25").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-r").assertDoesNotExist()
    }
}
