package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest

class DisplayUpdatesTest {
    @Test fun delayedConversionAndRestorationCannotUndoNewerSuccessOrRevocation() = runTest {
        val pages = DisplayUpdates<String>()
        val screen = mutableListOf<String>()
        val saved = mutableListOf<String>()
        val stop = pages.observe { key, value -> screen += "$key=$value" }
        val slow = CompletableDeferred<Unit>()
        val old = launch {
            pages.read("one") { request ->
                slow.await()
                assertFalse(request.canRestore)
                assertFalse(request.current)
                request.publish("古い本文")
                request.save { saved += "古い本文" }
            }
        }
        testScheduler.runCurrent()
        pages.read("one") { request ->
            pages.read("one") { /* 後発が失敗しても先の結果を使う */ }
            assertTrue(request.current)
            request.publish("確定空")
            request.save { saved += "確定空" }
        }
        pages.read("two") { request ->
            assertTrue(request.canRestore)
            pages.invalidate("two")
            request.publish("失効")
        }
        slow.complete(Unit)
        old.join()
        stop()
        pages.read("one") { request ->
            assertTrue(request.canRestore)
            request.publish("次の訪問")
        }
        assertEquals(listOf("one=確定空"), screen)
        assertEquals(listOf("確定空"), saved)
    }
}
