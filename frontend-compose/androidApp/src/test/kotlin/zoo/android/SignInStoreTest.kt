package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield

class SignInStoreTest {
    private class Source : SignInActions {
        val attempts = mutableListOf<Pair<LoginConnection, Boolean>>()
        val answers = mutableListOf<CompletableDeferred<SignInProblem?>>()
        val settings = mutableListOf<CompletableDeferred<LoginConnection>>()
        override suspend fun load(): LoginConnection {
            val answer = CompletableDeferred<LoginConnection>()
            settings += answer
            return withContext(NonCancellable) { answer.await() }
        }
        override suspend fun login(connection: LoginConnection, allowPortal: Boolean): SignInProblem? {
            attempts += connection to allowPortal
            val answer = CompletableDeferred<SignInProblem?>()
            answers += answer
            return withContext(NonCancellable) { answer.await() }
        }
        override fun retry() = Unit
        override suspend fun copy(diagnostics: String) = Unit
    }

    @Test fun cancelledBrowserCannotOverrideTheNextAttempt() = runTest {
        val source = Source()
        var visible = true
        val store = SignInStore(backgroundScope, SignInState(loaded = true), source, { visible }, { "" })
        store.dispatch(SignInIntent.Visibility(true))
        store.dispatch(SignInIntent.Submit)
        store.dispatch(SignInIntent.Submit)
        yield()
        assertEquals(1, source.attempts.size)
        store.dispatch(SignInIntent.Cancel)
        store.dispatch(SignInIntent.Edit(true))
        store.dispatch(SignInIntent.Change(SignInIntent.Field.Client, "changed"))
        store.dispatch(SignInIntent.Submit)
        yield()
        assertEquals("changed", source.attempts.last().first.client)
        visible = false
        store.dispatch(SignInIntent.Visibility(false))
        source.answers.first().complete(SignInProblem("expired", false, "old"))
        yield()
        assertTrue(store.state.value.busy)
        source.answers.last().complete(SignInProblem("portal", true, "new"))
        yield()
        assertEquals("new", store.state.value.diagnostics)
        assertFalse(store.state.value.busy)
        store.dispatch(SignInIntent.Submit)
        assertFalse(store.state.value.busy)
        visible = true
        store.dispatch(SignInIntent.Visibility(true))
        store.dispatch(SignInIntent.Submit)
        yield()
        assertTrue(source.attempts.last().second)
        source.answers.last().complete(null)
        store.close()
    }

    @Test fun returningToTheLoginWindowDiscardsAnOldSettingsReadAndPreservesEdits() = runTest {
        val source = Source()
        val store = SignInStore(backgroundScope, SignInState(), source, { true }, { "" })
        store.dispatch(SignInIntent.Visibility(true))
        store.dispatch(SignInIntent.Visibility(true))
        yield()
        assertEquals(1, source.settings.size)
        store.dispatch(SignInIntent.Visibility(false))
        store.dispatch(SignInIntent.Visibility(true))
        yield()
        source.settings.first().complete(LoginConnection.Default.copy(client = "old"))
        yield()
        assertFalse(store.state.value.loaded)
        source.settings.last().complete(LoginConnection.Default.copy(client = "current"))
        yield()
        assertEquals("current", store.state.value.connection.client)
        store.dispatch(SignInIntent.Edit(true))
        store.dispatch(SignInIntent.Change(SignInIntent.Field.Client, "edited"))
        store.dispatch(SignInIntent.Visibility(false))
        store.dispatch(SignInIntent.Visibility(true))
        yield()
        assertEquals("edited", store.state.value.connection.client)
        assertEquals(2, source.settings.size)
        store.close()
    }
}
