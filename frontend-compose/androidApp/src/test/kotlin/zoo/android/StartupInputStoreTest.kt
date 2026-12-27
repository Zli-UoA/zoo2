package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.InputTool
import zoo.android.ui.TopPage

class StartupInputStoreTest {
    private val account = ShareAccount("https://example.test", "a")
    private val first = StartupInputTarget("first", 1, TopPage.Channels, "room", null)
    private val send = AndroidUiAction.UseInputTool(InputTool.Send)

    private class Source : StartupInputActions {
        var active = true
        val answers = mutableListOf<CompletableDeferred<SavedStartupDraft>>()
        override suspend fun readDraft(channel: String): SavedStartupDraft {
            val answer = CompletableDeferred<SavedStartupDraft>()
            answers += answer
            return withContext(NonCancellable) { answer.await() }
        }
        override fun current(target: StartupInputTarget) = active
        override fun canQueue(channel: String) = active
        val navigation = mutableListOf<AndroidUiAction>()
        override fun navigate(action: AndroidUiAction) { navigation += action }
        override fun unavailable() = error("Unexpected operation")
    }

    @Test fun recoveredSendAndSubsequentInputHaveASingleAccountBoundHandoff() = runTest {
        val source = Source()
        val store = StartupInputStore(backgroundScope, account, source)
        store.dispatch(StartupInputIntent.Display(first))
        yield()
        source.answers.single().complete(SavedStartupDraft("復元", RecoveredSend("original", "復元", emptyList(), emptySet())))
        yield()
        assertEquals("復元", store.state.value.draft("room").text)
        store.dispatch(StartupInputIntent.Action(first, send))
        store.dispatch(StartupInputIntent.Action(first, send))
        store.dispatch(StartupInputIntent.Action(first, AndroidUiAction.TextChanged("次")))
        val handoff = checkNotNull(store.forAccount(account))
        assertEquals(StartupAction.Send("room", "復元", "original", true), handoff.pending.single())
        assertEquals("次", handoff.drafts.getValue("room").text)
        assertNull(handoff.recovered.getValue("room"))
        assertNull(store.forAccount(account.copy(userId = "b")))
        store.dispatch(StartupInputIntent.Consumed)
        store.dispatch(StartupInputIntent.Action(first, send))
        assertNull(store.forAccount(account))
        assertTrue(store.state.value.pending.isEmpty())
        store.close()
    }

    @Test fun staleDraftAndHiddenOrRevokedSendsCannotAffectTheNextVisit() = runTest {
        val source = Source()
        val store = StartupInputStore(backgroundScope, account, source)
        val next = first.copy(visit = "next", revision = 3)
        store.dispatch(StartupInputIntent.Display(first))
        yield()
        store.dispatch(StartupInputIntent.Display(null))
        store.dispatch(StartupInputIntent.Action(first, send))
        store.dispatch(StartupInputIntent.Display(next))
        yield()
        store.dispatch(StartupInputIntent.Action(next, AndroidUiAction.TextChanged("入力中")))
        source.answers[0].complete(SavedStartupDraft("以前", null))
        source.answers[1].complete(SavedStartupDraft("保存済み", null))
        yield()
        store.dispatch(StartupInputIntent.Action(first, send))
        source.active = false
        store.dispatch(StartupInputIntent.Action(next, send))
        assertEquals("入力中", store.state.value.draft("room").text)
        assertTrue(store.state.value.pending.isEmpty())
        store.close()
    }

    @Test fun cachedThreadOpensImmediatelyWithoutReplayingTheTapAfterReconnect() = runTest {
        val source = Source()
        val store = StartupInputStore(backgroundScope, account, source)
        val open = AndroidUiAction.OpenThread("root")
        val thread = first.copy(thread = "root")
        store.dispatch(StartupInputIntent.Display(first))
        store.dispatch(StartupInputIntent.Action(first, open))
        store.dispatch(StartupInputIntent.Display(thread))
        store.dispatch(StartupInputIntent.Action(first, open))
        store.dispatch(StartupInputIntent.Action(thread, AndroidUiAction.OpenThread("reply")))
        store.dispatch(StartupInputIntent.Display(null))
        store.dispatch(StartupInputIntent.Action(first, open))
        assertEquals(listOf<AndroidUiAction>(open), source.navigation)
        assertTrue(store.forAccount(account)!!.pending.isEmpty())
        store.close()
    }

    @Test fun recreationRetainsAcceptedSendsAndEditsOnlyForTheOriginalLogin() {
        val window = StartupWindowInputs()
        val login = PushBinding.Identity(account.server, account.userId, "binding")
        val accepted = StartupAction.Send("room", "送信", "once")
        val inputs = StartupInputs(target = first, drafts = mapOf("room" to InputState(text = "続き")),
            pending = listOf(accepted, StartupAction.Screen(1, AndroidUiAction.ComposePost)))
        window.retain(account, login, inputs)
        assertEquals(StartupInputs(), window.forLogin(account, login.copy(binding = "new-login")))
        assertEquals(StartupInputs(), window.forLogin(account.copy(userId = "b"), login))
        val restored = window.forLogin(account, login)
        assertNull(restored.target)
        assertEquals("続き", restored.draft("room").text)
        assertEquals(accepted, restored.pending.single())
        window.clearPending()
        assertEquals(StartupInputs(), window.forLogin(account, login))
        window.retain(account, login, inputs.copy(consumed = true))
        assertEquals(StartupInputs(), window.forLogin(account, login))
    }
}
