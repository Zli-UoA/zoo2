package zoo.android

import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 28, 35])
class SharedDraftNavigationTest {

    @Test @Config(sdk = [35])
    fun showingTheDraftClosesZapAndPreventsUnreadHistoryFromReopening() {
        val zap = ZapPresentation().apply { open() }
        val unread = UnreadVisit().apply { id = "visit"; pending = true }
        unread.showSharedDraft(zap)
        assertFalse(zap.visible)
        assertNull(unread.id)
        assertFalse(unread.pending)
    }
}
