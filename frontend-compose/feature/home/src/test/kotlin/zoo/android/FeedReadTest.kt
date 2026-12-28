package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals

class FeedReadTest {
    @Test fun aProfileRestoresBeforeLiveReadsAndRetryingTheAccountLeavesItsTimelineAlone() {
        val profile = Feed(4, "actor", true, true, true, false, 2, 0)
        assertEquals(setOf<FeedRead>(FeedRead.Restore(4)), profile.subscriptions())
        val ready = profile.copy(restored = true)
        val retry = ready.copy(retryAccount = 1)
        assertEquals(setOf<FeedRead>(FeedRead.Account(4, "actor", 1)), retry.subscriptions() - ready.subscriptions())
        assertEquals(setOf<FeedRead>(FeedRead.Restore(4)), retry.copy(visible = false).subscriptions())
    }
}
