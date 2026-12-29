package zoo.android.phone

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.JsonArray
import zoo.DisplaySources
import zoo.android.SipDirectories
import zoo.android.sipDirectory
import zoo.obj
import zoo.phone.*
import zoo.text

@OptIn(ExperimentalCoroutinesApi::class)
class SipStoreTest {
    private val shared = obj("id" to "shared", "name" to "Office", "shared" to true,
        "can_connect" to true, "can_manage" to true)
    private val frame = SipFrame(visible = true, online = true, enabled = true, loading = false, error = false,
        writing = false, writeError = false, busy = false, inCall = false, registration = SipRegistration(), connectionError = null)

    private fun SipStore.command(intent: SipIntent) = SipCommand(state.value.visit, state.value.operation, intent)

    @Test fun sharedLinesWaitForTheCurrentMemberNamesButRemovalsDoNotWait() {
        val original = SipLines(true, listOf(shared))
        val current = SipLines(true, listOf(obj("id" to "shared", "name" to "Support", "shared" to true,
            "can_connect" to true, "can_manage" to true)))
        val prior = listOf(obj("id" to "a", "display_name" to "旧名"))
        val people = listOf(obj("id" to "a", "display_name" to "新名"))
        for (linesFirst in listOf(true, false)) {
            val display = SipDirectories(shared = true)
            fun prepare(lines: SipLines?, users: List<zoo.Row>?) = assertNotNull(
                display.prepare(DisplaySources(original, lines), DisplaySources(prior, users)) { true },
            )
            val initial = prepare(null, null)
            assertEquals("Office", initial.lines.single().name)
            assertFalse(initial.current())
            val partial = if (linesFirst) prepare(current, null) else prepare(null, people)
            assertEquals("Office" to "旧名", partial.lines.single().name to partial.members["a"])
            assertFalse(partial.current())
            val complete = prepare(current, people)
            assertEquals("Support" to "新名", complete.lines.single().name to complete.members["a"])
            assertTrue(complete.current())
            val removed = prepare(SipLines(true, emptyList()), null)
            assertTrue(removed.lines.isEmpty())
            assertFalse(removed.current())
            assertTrue(prepare(null, null).lines.isEmpty())
            assertNull(display.prepare(DisplaySources(denied = true), DisplaySources(current = people)) { true })
        }
    }

    @Test fun administrationRechecksTheLineAfterARefreshAndRejectsOldConfirmations() = runTest {
        val rows = MutableStateFlow(sipDirectory(listOf(shared), emptyList(), shared = true))
        val writes = mutableListOf<SipIntent>()
        val store = SipStore(backgroundScope, true, frame, { rows }, {}) { intent, _ -> writes += intent }
        store.display(frame)
        runCurrent()
        store.dispatch(store.command(SipIntent.Delete("shared")))
        val old = store.command(SipIntent.Confirm("shared"))
        assertNotNull(store.state.value.deleting)
        rows.value = sipDirectory(listOf(obj("id" to "shared", "shared" to true, "can_manage" to false)), emptyList(), true)
        runCurrent()
        assertNull(store.state.value.deleting)
        store.dispatch(old)
        rows.value = sipDirectory(listOf(shared), emptyList(), true)
        runCurrent()
        store.dispatch(store.command(SipIntent.Delete("shared")))
        store.dispatch(old)
        assertTrue(writes.isEmpty())
        store.dispatch(store.command(SipIntent.Confirm("shared")))
        assertEquals(listOf<SipIntent>(SipIntent.Confirm("shared")), writes)
        store.close()
    }

    @Test fun deletingAnotherLineKeepsTheUnsubmittedDraft() = runTest {
        val rows = flowOf(sipDirectory(listOf(shared), emptyList(), true))
        val store = SipStore(backgroundScope, true, frame, { rows }, {}) { _, done -> done() }
        store.display(frame)
        runCurrent()
        store.dispatch(store.command(SipIntent.Edit(null)))
        val draft = assertNotNull(store.state.value.editor)
        store.dispatch(store.command(SipIntent.Delete("shared")))
        store.dispatch(store.command(SipIntent.Confirm("shared")))
        assertNull(store.state.value.deleting)
        assertSame(draft, store.state.value.editor)
        store.close()
    }

    @Test fun personalScreenCanConnectButCannotEditSharedLinesOrReplayDialOnResume() = runTest {
        val active = frame.copy(registration = SipRegistration("shared", "ready"))
        val intents = mutableListOf<SipIntent>()
        val store = SipStore(backgroundScope, false, frame,
            { flowOf(sipDirectory(listOf(shared), emptyList(), false)) }, {}) { intent, _ -> intents += intent }
        store.display(frame)
        runCurrent()
        store.dispatch(store.command(SipIntent.Edit("shared")))
        assertNull(store.state.value.editor)
        store.dispatch(store.command(SipIntent.Connect("shared")))
        store.display(active)
        val dial = store.command(SipIntent.Dial("shared", "1234"))
        store.display(active.copy(visible = false))
        store.display(active)
        runCurrent()
        store.dispatch(dial)
        store.dispatch(store.command(SipIntent.Dial("shared", "1234")))
        assertEquals(listOf<SipIntent>(SipIntent.Connect("shared"), SipIntent.Dial("shared", "1234")), intents)
        store.close()
    }

    @Test fun twoWindowsShareTheReadAndLateResponseCannotReplaceARevisitedDirectory() = runTest {
        val old = CompletableDeferred<Unit>()
        var reads = 0
        val phone = PhoneController(backgroundScope, request = { _, _, _ ->
            val id = if (++reads == 1) { withContext(NonCancellable) { old.await() }; "old" } else "new"
            obj("enabled" to true, "lines" to JsonArray(listOf(obj("id" to id))))
        }, stream = { _, _, _ -> }, media = { _, _ -> error("No call") }, telecom = object : PhoneTelecom {
            override suspend fun outgoing(call: PhoneCall) = Unit
            override fun incoming(call: PhoneCall) = Unit
            override suspend fun startAudio(id: String) = Unit
            override fun ended(id: String) = Unit
            override fun speaker(id: String, enabled: Boolean) = Unit
        }, prepare = {}, waiting = {}, uuid = { "unused" })
        val first = launch { phone.readLinesForScreen() }
        val second = launch { phone.readLinesForScreen() }
        runCurrent()
        first.cancelAndJoin()
        assertTrue(phone.loading)
        assertEquals(1, reads)
        second.cancelAndJoin()
        assertFalse(phone.loading)
        phone.readLinesForScreen()
        old.complete(Unit)
        runCurrent()
        assertEquals(2, reads)
        assertEquals("new", phone.lines.single().text("id"))
        phone.close()
    }
}
