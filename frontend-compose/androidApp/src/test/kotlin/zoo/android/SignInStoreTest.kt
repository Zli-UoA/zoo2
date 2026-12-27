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
        override suspend fun load() = LoginConnection.Default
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
        store.dispatch(SignInIntent.Submit)
        yield()
        assertTrue(source.attempts.last().second)
        source.answers.last().complete(null)
        store.close()
    }
}
