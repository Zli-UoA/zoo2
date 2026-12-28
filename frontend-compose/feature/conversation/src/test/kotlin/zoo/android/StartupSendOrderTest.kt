package zoo.android

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest

class StartupSendOrderTest {
    @Test
    fun normalSendWaitsForAllOlderSendsToTheSameChannel() = runTest {
        val order = StartupSendOrder(listOf(StartupAction.Send("channel", "A"), StartupAction.Send("channel", "B")))
        val newer = async(start = CoroutineStart.UNDISPATCHED) { order.await("channel") }
        order.await("another-channel")
        assertFalse(newer.isCompleted)
        order.complete("channel")
        assertFalse(newer.isCompleted)
        order.complete("channel")
        newer.await()
    }

}
