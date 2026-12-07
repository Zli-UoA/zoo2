package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlin.test.assertNull
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.EntryOperation
import zoo.android.ui.InputTool
import zoo.android.ui.TimelineItem

class StartupActionTest {
    @Test
    fun capturesEachSendWithItsOwnDestinationAndText() {
        val send = AndroidUiAction.UseInputTool(InputTool.Send)
        val queue = ArrayDeque<StartupAction>()
        queue.addLast(checkNotNull(captureStartupAction(send, 1, "first", "one")))
        queue.addLast(checkNotNull(captureStartupAction(send, 2, "second", "two")))
        val first = queue.removeFirst() as StartupAction.Send
        val second = queue.removeFirst() as StartupAction.Send
        assertEquals("first" to "one", first.channelId to first.text)
        assertEquals("second" to "two", second.channelId to second.text)
        assertNotEquals(first.id, second.id)
        assertEquals(first.id, first.timelineItem("you").id)
        assertEquals(second.id, second.timelineItem("you").id)
        assertNull(captureStartupAction(send, 2, "second", " "))
        assertNull(captureStartupAction(send, 2, null, "two"))
    }

    @Test
    fun capturesExplicitReactionIntentAndKeepsThePickerAsAScreenAction() {
        val item = TimelineItem("entry", "author", "", "")
        val openPicker = AndroidUiAction.ActOnEntry(item, EntryOperation.React)
        val add = openPicker.copy(value = "⭐", removeReaction = false)
        val remove = add.copy(removeReaction = true)

        assertEquals(StartupAction.Reaction(add, post = false), captureStartupAction(add, 4, "channel", ""))
        assertEquals(StartupAction.Reaction(remove, post = true), captureStartupAction(remove, 5, null, ""))
        assertEquals(StartupAction.Screen(5, openPicker), captureStartupAction(openPicker, 5, null, ""))
        assertNull(captureStartupAction(add.copy(removeReaction = null), 5, null, ""))
    }
    @Test
    fun normalSendWaitsForAllOlderSendsToTheSameChannel() = runTest {
        val order = StartupSendOrder(listOf(StartupAction.Send("channel", "A"), StartupAction.Send("channel", "B")))
        val newer = async(start = CoroutineStart.UNDISPATCHED) { order.await("channel") }
        order.await("another-channel")
        assertFalse(newer.isCompleted)
        order.complete("channel")
        assertFalse(newer.isCompleted)
        order.complete("channel")
        newer.await()
    }

}
