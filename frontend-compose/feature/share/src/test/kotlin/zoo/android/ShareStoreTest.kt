package zoo.android

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import org.junit.Test
import zoo.obj
import kotlin.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class ShareStoreTest {
    @Test fun staleOrRepeatedDestinationDoesNotSubmitAndRetryReusesTheAcceptedId() = runTest {
        val sent = mutableListOf<Pair<String, String>>()
        val callbacks = mutableListOf<(Boolean) -> Unit>()
        var closed = 0
        val store = forwardStore(backgroundScope, { draft, id, reply ->
            sent += requireNotNull(draft.destination) to id
            callbacks += reply
        }) { closed++ }
        store.dispatch(ForwardIntent.Choose("old"))
        val stale = store.state.value
        store.dispatch(ForwardIntent.Choose("room"))
        store.dispatch(ForwardIntent.Submit(stale, "old"))
        val submit = ForwardIntent.Submit(store.state.value, "first")
        store.dispatch(submit)
        store.dispatch(submit)
        store.dispatch(ForwardIntent.Choose("other"))
        assertEquals(listOf("room" to "first"), sent)
        callbacks.first()(false)
        assertTrue(store.state.value.failed)
        store.dispatch(ForwardIntent.Submit(store.state.value, "second"))
        callbacks.last()(true)
        store.dispatch(submit)
        assertEquals(listOf("room" to "first", "room" to "first"), sent)
        assertEquals(1, closed)
    }

    @Test fun lateDeliveryCannotCloseAnotherVisitOrStartASecondDraft() = runTest {
        val result = CompletableDeferred<Unit>()
        val destinations = mutableListOf<String>()
        var closed = 0
        val picker = incomingShareStore(backgroundScope, "failed", {
            destinations += requireNotNull(it.channel)
            withContext(NonCancellable) { result.await() }
            null
        }) { closed++ }
        picker.dispatch(ShareIntent.Select(ShareChoice("room")))
        picker.dispatch(ShareIntent.Select(ShareChoice("other")))
        runCurrent()
        picker.close()
        result.complete(Unit)
        runCurrent()
        assertEquals(listOf("room"), destinations)
        assertEquals(0, closed)
    }

    @Test fun hiddenDirectoryStopsReadingAndALateResultCannotRestoreLostRights() = runTest {
        val delayed = CompletableDeferred<Unit>()
        val directory = ShareDirectory(backgroundScope)
        var reads = 0
        val request = ShareDirectoryRead {
            if (++reads == 1) withContext(NonCancellable) {
                delayed.await()
                ShareTargets(channels = listOf("old" to "Previously writable"))
            } else ShareTargets()
        }
        directory.display(request)
        directory.display(request)
        runCurrent()
        directory.display(null)
        runCurrent()
        assertEquals(1, reads)
        directory.display(request)
        runCurrent()
        delayed.complete(Unit)
        runCurrent()
        assertEquals(2, reads)
        assertTrue(assertNotNull(directory.state.value.targets).channels.isEmpty())
        directory.close()
    }

    @Test fun cancelledDirectShareReleasesThePickerForManualSelection() = runTest {
        var completed = 0
        val store = incomingShareStore(backgroundScope, "unavailable", {
            if (it.channel == "old") throw kotlinx.coroutines.CancellationException()
            null
        }) { completed++ }
        store.dispatch(ShareIntent.Select(ShareChoice("old")))
        runCurrent()
        assertNull(store.state.value.opening)
        assertEquals("unavailable", store.state.value.error)
        store.dispatch(ShareIntent.Select(ShareChoice("new")))
        runCurrent()
        assertEquals(1, completed)
    }

    @Test fun aDeletionOrEncryptionDuringAuthenticationPreventsForwarding() {
        val source = obj("id" to "message", "parent_id" to "thread")
        assertTrue(forwardSourceAvailable(source, emptyList()))
        assertFalse(forwardSourceAvailable(source, listOf(obj("id" to "message", "parent_id" to "thread", "deleted_at" to "now"))))
        assertFalse(forwardSourceAvailable(source, listOf(obj("id" to "message", "parent_id" to "thread", "ciphertext" to "opaque"))))
        assertFalse(forwardSourceAvailable(source, listOf(obj("id" to "message", "parent_id" to "new-thread"))))
    }

    @Test fun membershipAndPostingRightsAreCheckedAgainForTheSelectedChannel() {
        val channel = obj("id" to "room", "channel_name" to "general")
        val joined = listOf(obj("user_id" to "me", "channel_id" to "room"))
        assertSame(channel, shareDestination("room", listOf(channel), joined, "me", false, emptySet()))
        assertNull(shareDestination("room", listOf(channel), emptyList(), "me", false, emptySet()))
        val left = obj("user_id" to "me", "channel_id" to "room", "deleted_at" to "now")
        assertNull(shareDestination("room", listOf(channel), listOf(left), "me", false, emptySet()))
        val restricted = obj("id" to "room", "posting_policy" to "managers", "created_user_id" to "owner")
        assertNull(shareDestination("room", listOf(restricted), joined, "me", false, emptySet()))
    }
}
