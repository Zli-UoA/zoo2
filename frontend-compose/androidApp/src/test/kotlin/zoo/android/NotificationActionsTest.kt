package zoo.android

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import zoo.*

@OptIn(ExperimentalCoroutinesApi::class)
class NotificationActionsTest {
    @Test fun receiverFinishesWhileCancelledTokenRotationStillPersists() = runTest {
        var persisted = false
        val action = launch {
            withTimeoutOrNull(8_000) {
                withContext(NonCancellable) { delay(30_000); persisted = true }
            }
        }
        var finishes = 0
        launch { finishNotificationBroadcast(action) { finishes++ } }
        advanceTimeBy(9_001)
        assertEquals(1, finishes)
        assertFalse(persisted)
        advanceUntilIdle()
        assertTrue(persisted)
        assertEquals(1, finishes)
    }

    @Test fun synchronizedRetryUsesTheSamePostIdAsTheTimedOutPush() = runTest {
        val f = Fixture(backgroundScope, "render")
        f.actions.receive("notice", "reply", " hello ")
        assertEquals(pushReplyId("render", "hello"), f.calls.first().third.text("id"))
    }

    private class Fixture(owner: CoroutineScope, render: String? = null) {
        val shown = mutableMapOf("notice" to obj("id" to "notice", "channel_id" to "channel"))
        val calls = mutableListOf<Triple<String, String, Row>>()
        val errors = mutableListOf<String>()
        private var sequence = 0
        var response: suspend (String, String, Row) -> Unit = { _, _, _ -> }
        var onError: () -> Unit = {}
        var canReply = true
        /** 認証ヘッダーを待つ間に起きることを、`beforeSend` の前に差し込む。 */
        var beforeHeaders: () -> Unit = {}
        var requirePlaintext: suspend (String) -> Unit = {}
        var current = true
        var parent = "root"
        val actions = NotificationActions(shown, owner, "session", { current },
            request = { path, method, body, beforeSend ->
                beforeHeaders()
                beforeSend?.invoke()
                calls += Triple(path, method, body); response(path, method, body)
            },
            pushRender = { render },
            uuid = { "reply-${++sequence}" }, canReply = { canReply },
            requirePlaintext = { requirePlaintext(it) }, replyParent = { parent },
            showError = { _, key -> errors += key; onError() }, dismiss = { shown.remove(it) })
    }

    @Test fun successfulReplyDoesNotAcceptAnotherReplyAfterReadFailure() = runTest {
        val f = Fixture(backgroundScope)
        f.response = { _, method, _ -> if (method == "PATCH") error("read failed") }
        f.onError = { assertTrue(f.actions.hasReplied("notice"), "The read error must rebuild without a reply action") }
        f.actions.receive("notice", "reply", "reply A")
        assertTrue(f.actions.hasReplied("notice"), "The notification must hide its reply action")
        assertEquals(listOf("notifications.readError"), f.errors)
        f.actions.receive("notice", "reply", "reply B from stale PendingIntent")
        assertEquals(2, f.calls.size, "A stale action must neither resend nor mark B as sent")
        assertTrue("notice" in f.shown)
        f.response = { _, _, _ -> }
        f.actions.receive("notice", "read", null)
        assertTrue(f.shown.isEmpty())
        assertEquals(1, f.calls.count { it.second == "POST" })
    }

    @Test fun changingTheReplyParentDuringAuthorizationDoesNotRedirectTheReply() = runTest {
        val f = Fixture(backgroundScope)
        f.requirePlaintext = { f.parent = "different-root" }
        f.actions.receive("notice", "reply", "message")
        assertTrue(f.calls.isEmpty())
        assertFalse(f.actions.hasReplied("notice"))
        assertTrue(f.actions.state.value.pending.isEmpty())
    }

    @Test fun retiringTheSessionDuringHeadersCannotPostOrChangeTheReplacementNotification() = runTest {
        val f = Fixture(backgroundScope)
        f.beforeHeaders = { f.current = false }
        f.actions.receive("notice", "reply", "message")
        assertTrue(f.calls.isEmpty())
        assertTrue(f.errors.isEmpty())
        assertTrue("notice" in f.shown)
    }

    @Test fun concurrentReadAndDuplicateReplyCannotOvertakeTheAcceptedPost() = runTest {
        val f = Fixture(backgroundScope)
        val release = CompletableDeferred<Unit>()
        f.response = { _, method, _ -> if (method == "POST") release.await() }
        val post = launch { f.actions.receive("notice", "reply", "text") }
        runCurrent()
        f.actions.readConversation("notice", listOf("earlier", "notice")) { fail("Read before reply") }
        f.actions.receive("notice", "reply", "text")
        assertEquals(listOf("/api/messages"), f.calls.map { it.first })
        release.complete(Unit)
        post.join()
        assertEquals(listOf("/api/messages", "/api/notifications/notice/read"), f.calls.map { it.first })
        assertTrue(f.actions.state.value.pending.isEmpty())
    }

    @Test fun asyncFailuresDoNotReviveDismissedOrReadNotifications() = runTest {
        for (action in listOf("reply", "read")) {
            val f = Fixture(backgroundScope)
            val gate = CompletableDeferred<Unit>()
            f.response = { _, _, _ -> gate.await(); error("network failed") }
            val job = launch { f.actions.receive("notice", action, "text") }
            runCurrent()
            f.shown.clear() // Synchronization has marked it read, or the user dismissed it.
            gate.complete(Unit)
            job.join()
            assertTrue(f.errors.isEmpty())
        }
    }

    @Test fun timeoutUpdatesTheNotificationAndReleasesTheBusyState() = runTest {
        val f = Fixture(backgroundScope)
        f.response = { _, _, _ -> awaitCancellation() }
        f.actions.receive("notice", "reply", "text", timeoutMillis = 10)
        assertEquals(listOf("common.writeError"), f.errors)
        f.response = { _, _, _ -> }
        f.actions.receive("notice", "reply", "text")
        assertTrue(f.shown.isEmpty())
        assertEquals(listOf("reply-1", "reply-1"), f.calls.filter { it.second == "POST" }.map { it.third.text("id") })
    }

    @Test fun uncertainRepliesKeepIdsPerBodyWithoutLosingANewlyEnteredReply() = runTest {
        val f = Fixture(backgroundScope)
        val saved = mutableMapOf<String, String>()
        var loseResponse = true
        f.response = { _, method, body ->
            if (method == "POST") {
                val id = body.text("id")
                val content = body.text("content")
                val existing = saved[id]
                // Plain-channel API: matching retries return the saved row; changed bodies conflict.
                if (existing != null && existing != content) throw ApiException(409)
                saved.putIfAbsent(id, content)
                if (loseResponse) awaitCancellation() // Saved by the server, but no response received.
            }
        }
        for (body in listOf("reply A", "reply B", "reply A")) {
            f.actions.receive("notice", "reply", body, timeoutMillis = 10)
            assertFalse(f.actions.hasReplied("notice"))
            assertTrue("notice" in f.shown)
        }
        loseResponse = false
        f.actions.receive("notice", "reply", "reply B")
        assertEquals(mapOf("reply-1" to "reply A", "reply-2" to "reply B"), saved)
        assertEquals(listOf("reply-1", "reply-2", "reply-1", "reply-2"),
            f.calls.filter { it.second == "POST" }.map { it.third.text("id") })
        assertTrue(f.actions.hasReplied("notice"))
        assertTrue(f.shown.isEmpty())
        assertEquals(List(3) { "common.writeError" }, f.errors)
    }

    @Test fun timeoutAfterSendingOnlyOffersReadRetry() = runTest {
        val f = Fixture(backgroundScope)
        f.response = { _, method, _ -> if (method == "PATCH") awaitCancellation() }
        f.actions.receive("notice", "reply", "text", timeoutMillis = 10)
        assertTrue(f.actions.hasReplied("notice"))
        assertEquals(listOf("notifications.readError"), f.errors)
    }

    @Test fun sessionCancellationPropagatesWithoutPostingAnError() = runTest {
        val f = Fixture(backgroundScope)
        f.response = { _, _, _ -> awaitCancellation() }
        val job = launch { f.actions.receive("notice", "reply", "text") }
        runCurrent()
        job.cancelAndJoin()
        assertTrue(job.isCancelled)
        assertTrue(f.errors.isEmpty())
    }

    @Test fun timeoutDoesNotReviveANotificationRemovedWhileWaiting() = runTest {
        val f = Fixture(backgroundScope)
        f.response = { _, _, _ -> awaitCancellation() }
        val job = launch { f.actions.receive("notice", "reply", "text", timeoutMillis = 10) }
        runCurrent()
        f.shown.clear()
        job.join()
        assertTrue(f.errors.isEmpty())
    }

    @Test fun replyIsNotSentWhenTheChannelTurnsOutEncryptedWhileWaitingForHeaders() = runTest {
        val f = Fixture(backgroundScope)
        f.beforeHeaders = { f.canReply = false }
        f.actions.receive("notice", "reply", "secret text")
        assertTrue(f.calls.isEmpty(), "No request may carry the plaintext body: ${f.calls}")
        assertFalse(f.actions.hasReplied("notice"))
        assertEquals(listOf("e2ee.sendUnavailable"), f.errors)
    }

    @Test fun replyToAChannelAlreadyKnownEncryptedIsRejectedBeforeAnyRequest() = runTest {
        val f = Fixture(backgroundScope)
        f.canReply = false
        f.actions.receive("notice", "reply", "secret text")
        assertTrue(f.calls.isEmpty())
        assertEquals(listOf("e2ee.sendUnavailable"), f.errors)
    }

    @Test fun replyIsNotSentWhenTheSavedEncryptionHistoryCannotBeRead() = runTest {
        val f = Fixture(backgroundScope)
        val checked = mutableListOf<String>()
        f.requirePlaintext = { checked += it; error("history unreadable") }
        f.actions.receive("notice", "reply", "secret text")
        assertEquals(listOf("channel"), checked)
        assertTrue(f.calls.isEmpty(), "No request may carry the plaintext body: ${f.calls}")
        assertFalse(f.actions.hasReplied("notice"))
        assertEquals(listOf("e2ee.sendUnavailable"), f.errors)
    }
}
