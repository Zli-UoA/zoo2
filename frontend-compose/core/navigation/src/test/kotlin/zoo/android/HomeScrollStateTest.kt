package zoo.android

import androidx.compose.runtime.saveable.SaverScope
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import zoo.android.ui.TimelineItem

class HomeScrollStateTest {
    @Test
    fun restoresTheSavedRowWhenItArrivesAfterUnrelatedCachedPosts() {
        val home = checkNotNull(HomeScrollState.Saver.restore(
            listOf("account", 3, "home", 5, 24, 144, false, "saved", "next", -80),
        ))
        val scroll = home.open("account", "home")
        val cached = TimelineItem("cached", "Alice", "Cached post", "12:00")
        val saved = TimelineItem("saved", "Alice", "Saved post", "12:05")

        home.restoreAnchor("account", "home", listOf(cached), header = false)
        home.restoreAnchor("account", "home", listOf(cached, saved), header = false)

        assertEquals(1, scroll.firstVisibleItemIndex)
        assertEquals(24, scroll.firstVisibleItemScrollOffset)
    }

    @Test
    fun switchingTimelinesAndRecreatingTheActivityRetainsEachViewportForTheSameAccount() {
        val saver = HomeScrollState.Saver
        val withHeader = checkNotNull(saver.restore(listOf("account-a", 2, "home", 5, 24, 144, false)))
        assertEquals(24, withHeader.open("account-a", "home").firstVisibleItemScrollOffset)
        assertEquals(false, withHeader.header("account-a", "home").visible)
        val original = checkNotNull(saver.restore(listOf("account-a", "home", 5, 24)))
        val legacyHeader = original.header("account-a", "home")
        assertEquals(true, legacyHeader.visible)
        legacyHeader.visible = false
        legacyHeader.height = 144
        val saved = with(saver) { SaverScope { true }.save(original) }
        val restored = checkNotNull(saver.restore(checkNotNull(saved)))

        val home = restored.open("account-a", "home")
        assertEquals(5, home.firstVisibleItemIndex)
        assertEquals(24, home.firstVisibleItemScrollOffset)
        assertEquals(false, restored.header("account-a", "home").visible)
        assertEquals(144, restored.header("account-a", "home").height)
        assertSame(home, restored.open("account-a", "home"))

        val local = restored.open("account-a", "local")
        assertNotSame(home, local)
        assertEquals(0, local.firstVisibleItemIndex)
        assertEquals(0, local.firstVisibleItemScrollOffset)
        assertSame(home, restored.open("account-a", "home"))
        assertSame(local, restored.open("account-a", "local"))
        assertEquals(5, restored.open("account-a", "home").firstVisibleItemIndex)

        val otherAccount = restored.open("account-b", "home")
        assertNotSame(home, otherAccount)
        assertEquals(0, otherAccount.firstVisibleItemIndex)
        assertEquals(true, restored.header("account-b", "home").visible)
        assertEquals(0, restored.open("account-a", "home").firstVisibleItemIndex)
    }
}
