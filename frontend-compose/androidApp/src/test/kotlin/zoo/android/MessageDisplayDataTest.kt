package zoo.android

import zoo.pageCovers

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class MessageDisplayDataTest {
    @Test
    fun pageCoversATargetOnlyWhenTheOldestLoadedRowIsNotNewerThanIt() {
        assertFalse(pageCovers(null, "2026-11-01", "b"))
        assertTrue(pageCovers("2026-10-01" to "z", "2026-11-01", "b"))
        assertFalse(pageCovers("2026-12-01" to "a", "2026-11-01", "b"))
        // 同じ時刻は id で決める。
        assertTrue(pageCovers("2026-11-01" to "a", "2026-11-01", "b"))
        assertFalse(pageCovers("2026-11-01" to "c", "2026-11-01", "b"))
    }
}
