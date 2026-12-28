package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals

class FeedReadTest {
    @Test fun aProfileUsesOneSubscriptionForRestoringAndRefreshingBothSources() {
        val profile = Feed(4, "actor", true, true, true, false, 2, 0)
        assertEquals(setOf<FeedRead>(FeedRead.Profile(4, "actor", true, 0, 0)), profile.subscriptions())
        val ready = profile.copy(restored = true)
        val retry = ready.copy(retryAccount = 1)
        assertEquals(setOf<FeedRead>(FeedRead.Profile(4, "actor", true, 0, 1)), retry.subscriptions() - ready.subscriptions())
        assertEquals(setOf<FeedRead>(FeedRead.Profile(4, "actor", false, 0, 1)), retry.copy(online = false).subscriptions())
        assertEquals(emptySet(), retry.copy(visible = false).subscriptions())
    }
}
