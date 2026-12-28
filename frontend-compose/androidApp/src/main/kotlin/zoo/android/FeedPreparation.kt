package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

internal val feedDispatcher = Dispatchers.Default.limitedParallelism(2)

/** 再構成のたびに JSON や行配列の中身を Main で比較しない。 */
internal class FeedRef(private val value: Any?) {
    override fun equals(other: Any?) = other is FeedRef && value === other.value
    override fun hashCode() = System.identityHashCode(value)
}

/** 1 回の入力は不変のスナップショット。入力が同じ間は準備済みの行を再利用する。 */
internal fun interface FeedInput<T> {
    suspend fun prepare(previous: T?): T
}

internal class PreparedFeed<T>(val input: FeedInput<T>, val content: T)

/** 表示の準備だけを取り消し可能にする。送信と既読はこの経路に流さない。 */
internal class FeedPreparation<T>(
    scope: CoroutineScope, dispatcher: CoroutineDispatcher = feedDispatcher,
) : Store<PreparedFeed<T>?, FeedInput<T>?> {
    private class Model<T>(val input: FeedInput<T>?, val ready: PreparedFeed<T>?)
    private sealed interface Event<T> {
        class Request<T>(val input: FeedInput<T>?) : Event<T>
        class Ready<T>(val value: PreparedFeed<T>) : Event<T>
    }

    private var running: Job? = null
    private val machine = StateMachine<Model<T>, PreparedFeed<T>?, Event<T>, Model<T>>(
        scope, Model(null, null), Model<T>::ready, { current, event ->
            when (event) {
                is Event.Request -> if (event.input === current.input) Transition(current)
                else {
                    val next = Model(event.input, current.ready)
                    Transition(next, next)
                }
                is Event.Ready -> if (event.value.input === current.input)
                    Transition(Model(current.input, event.value)) else Transition(current)
            }
        },
    ) { next, emit ->
        running?.cancel()
        running = next.input?.let { input ->
            launch {
                val value = withContext(dispatcher) { input.prepare(next.ready?.content) }
                emit(Event.Ready(PreparedFeed(input, value)))
            }
        }
    }
    override val state = machine.state
    override fun dispatch(intent: FeedInput<T>?) = machine.dispatch(Event.Request(intent))
    override fun close() = machine.close()
}

@Composable
internal fun <T> rememberPreparedFeed(visit: Any, input: FeedInput<T>?): PreparedFeed<T>? {
    val scope = rememberCoroutineScope()
    val store = remember(visit) { FeedPreparation<T>(scope) }
    DisposableEffect(store) { onDispose { store.close() } }
    SideEffect { store.dispatch(input) }
    val prepared by store.state.collectChannelState()
    return prepared
}
