package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest

class ConversationHostActivityTest {
    @Test fun cancelledPickerResultCannotBeDeliveredToAnotherAccount() = runTest {
        val request = WindowRequest<String>()
        val previous = launch(start = CoroutineStart.UNDISPATCHED) { request.await {} }
        previous.cancelAndJoin()
        assertFailsWith<IllegalStateException> { request.await { request.complete("wrong") } }
        request.complete("stale")
        assertEquals("current", request.await { request.complete("current") })
    }
}
