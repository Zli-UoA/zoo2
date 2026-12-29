package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals

class FeedReadTest {
    @Test fun aProfileUsesOneSubscriptionForRestoringAndRefreshingBothSources() {
        val profile = Feed(4, "actor", true, true, true, 3, 2, 0)
        assertEquals(setOf<FeedRead>(FeedRead.Profile(4, "actor", true, 0, 0, 3)), profile.subscriptions())
        val retry = profile.copy(retryAccount = 1)
        assertEquals(setOf<FeedRead>(FeedRead.Profile(4, "actor", true, 0, 1, 3)), retry.subscriptions() - profile.subscriptions())
        assertEquals(setOf<FeedRead>(FeedRead.Profile(4, "actor", false, 0, 1, 3)), retry.copy(online = false).subscriptions())
        assertEquals(emptySet(), retry.copy(visible = false).subscriptions())
        val post = profile.copy(profile = false, id = "post", connection = 4)
        assertEquals(setOf<FeedRead>(FeedRead.Timeline(4, "post", true, 2, 0, 4)), post.subscriptions())
    }
}
