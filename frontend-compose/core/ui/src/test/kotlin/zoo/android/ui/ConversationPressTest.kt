package zoo.android.ui

import androidx.compose.foundation.interaction.Interaction
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.ui.geometry.Offset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertSame
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield

class ConversationPressTest {
    @Test fun earlyDragAndShortThreadTapStaySilentButQuickParentTapGetsFeedback() = runTest {
        val source = MutableInteractionSource()
        val events = mutableListOf<Interaction>()
        backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) { source.interactions.collect { events += it } }

        source.conversationPress(Offset.Zero, tapEnabled = true, delayMillis = 100) { delay(30); false }
        source.conversationPress(Offset.Zero, tapEnabled = false, delayMillis = 500) { delay(150); true }
        delay(500)
        assertEquals(emptyList(), events)

        source.conversationPress(Offset.Zero, tapEnabled = true, delayMillis = 100) { delay(30); true }
        yield()
        assertEquals(2, events.size)
        assertSame(assertIs<PressInteraction.Press>(events.first()), assertIs<PressInteraction.Release>(events.last()).press)
    }

    @Test fun cancellingAfterTheDelayEndsTheVisiblePress() = runTest {
        val source = MutableInteractionSource()
        val events = mutableListOf<Interaction>()
        backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) { source.interactions.collect { events += it } }

        source.conversationPress(Offset.Zero, tapEnabled = false, delayMillis = 500) {
            delay(510)
            assertIs<PressInteraction.Press>(events.single())
            false
        }
        yield()
        assertSame(events.first(), assertIs<PressInteraction.Cancel>(events.last()).press)
    }
}
