package zoo.android

import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals

class RecentEmojisTest {
    @Test fun twoPickersRestoreOnceAndNewSelectionsSurviveAReopen() = runTest {
        var saved = List(24) { "emoji-$it" }
        var reads = 0
        fun open() = RecentEmojis(read = { reads++; saved }, write = { saved = it })
        val shared = open()
        val window = launch { shared.restore() }
        shared.select("emoji-2")
        window.join()
        shared.select("added")
        assertEquals(1, reads)
        assertEquals(listOf("added", "emoji-2", "emoji-0"), shared.values.take(3))
        assertEquals(24, shared.values.distinct().size)
        val reopened = open()
        reopened.restore()
        assertEquals(shared.values, reopened.values)
    }
}
