package zoo.android

import androidx.compose.runtime.saveable.SaverScope
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame

class HomeScrollStateTest {
    @Test
    fun activityRestoresTheViewportOnlyForItsAccountAndTimeline() {
        val saver = HomeScrollState.Saver
        val original = checkNotNull(saver.restore(listOf("account-a", "home", 5, 24)))
        val saved = with(saver) { SaverScope { true }.save(original) }
        val restored = checkNotNull(saver.restore(checkNotNull(saved)))

        val home = restored.open("account-a", "home")
        assertEquals(5, home.firstVisibleItemIndex)
        assertEquals(24, home.firstVisibleItemScrollOffset)
        assertSame(home, restored.open("account-a", "home"))

        val local = restored.open("account-a", "local")
        assertNotSame(home, local)
        assertEquals(0, local.firstVisibleItemIndex)
        assertEquals(0, local.firstVisibleItemScrollOffset)
        assertEquals(0, restored.open("account-a", "home").firstVisibleItemIndex)
        assertNotSame(restored.open("account-a", "home"), restored.open("account-b", "home"))
    }
}
