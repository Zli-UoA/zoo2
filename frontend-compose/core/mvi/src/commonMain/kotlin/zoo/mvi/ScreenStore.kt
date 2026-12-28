package zoo.mvi

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * 画面ごとの表示条件から必要な購読を選ぶ。すでに動いている同じ要求は維持する。
 * 読み取りの結果は取得元が発行し、保存や送信は購読の切り替えと独立して受け付ける。
 */
class ScreenStore<State, Action, Request : Any>(
    owner: CoroutineScope,
    initial: State,
    private val requests: (State) -> Set<Request>,
    private val observe: suspend (Request) -> Unit,
    private val act: (State, Action) -> Unit,
) : Store<State, Action> {
    private class Model<S, R>(val state: S, val requests: Set<R>)
    private sealed interface Event<out S, out A> {
        class Display<S>(val state: S) : Event<S, Nothing>
        class Action<A>(val value: A) : Event<Nothing, A>
    }

    private sealed interface Effect<out S, out A, out R> {
        class Subscribe<R>(val requests: Set<R>) : Effect<Nothing, Nothing, R>
        class Perform<S, A>(val state: S, val action: A) : Effect<S, A, Nothing>
    }

    private val jobs = mutableMapOf<Request, Job>()
    private val machine = StateMachine(owner, Model(initial, emptySet<Request>()), Model<State, Request>::state,
        ::reduce) { effect, _ ->
        when (effect) {
            is Effect.Subscribe -> {
                for (key in jobs.keys - effect.requests) jobs.remove(key)?.cancel()
                // 完了済みの単発読み取りも、要求が外れるまでは同じ画面で再実行しない。
                for (key in effect.requests) jobs.getOrPut(key) { launch { observe(key) } }
            }
            is Effect.Perform -> act(effect.state, effect.action)
        }
    }

    override val state = machine.state
    fun display(value: State) = machine.dispatch(Event.Display(value))
    override fun dispatch(intent: Action) = machine.dispatch(Event.Action(intent))
    override fun close() {
        machine.close()
        jobs.clear()
    }

    private fun reduce(
        model: Model<State, Request>, event: Event<State, Action>,
    ): Transition<Model<State, Request>, Effect<State, Action, Request>> = when (event) {
        is Event.Display -> {
            val next = requests(event.state)
            Transition(Model(event.state, next), if (next == model.requests) null else Effect.Subscribe(next))
        }
        is Event.Action -> Transition(model, Effect.Perform(model.state, event.value))
    }
}
