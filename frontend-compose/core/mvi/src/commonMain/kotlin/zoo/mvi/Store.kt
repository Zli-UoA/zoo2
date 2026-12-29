package zoo.mvi

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive

interface Store<out State, in Intent> {
    val state: StateFlow<State>
    fun dispatch(intent: Intent)
    fun close()
}

data class Transition<State, out Effect>(val state: State, val effect: Effect? = null)

/**
 * 呼び出し元の単一のディスパッチャー（Android では Main）で操作と処理結果を順番に反映する。
 * 副作用から同期的に戻るイベントも現在の遷移の後に扱う。書き込みを含む操作は集約しない。
 * 画面を離れても続ける送信などは、処理を開始する時点でセッションに渡す。
 */
class StateMachine<Model, State, Event, Effect>(
    owner: CoroutineScope,
    initial: Model,
    private val view: (Model) -> State,
    private val reduce: (Model, Event) -> Transition<Model, Effect>,
    private val execute: CoroutineScope.(Effect, (Event) -> Unit) -> Unit,
) : Store<State, Event> {
    private val scope = CoroutineScope(owner.coroutineContext + Job(owner.coroutineContext[Job]))
    private val events = ArrayDeque<Event>()
    private var model = initial
    private val current = MutableStateFlow(view(initial))
    override val state = current.asStateFlow()
    private var reducing = false

    override fun dispatch(intent: Event) {
        if (!scope.isActive) return
        events.addLast(intent)
        if (reducing) return
        reducing = true
        try {
            while (events.isNotEmpty() && scope.isActive) {
                val next = reduce(model, events.removeFirst())
                model = next.state
                current.value = view(model)
                if (scope.isActive) next.effect?.let { scope.execute(it, ::dispatch) }
            }
        } finally {
            reducing = false
        }
    }

    override fun close() {
        events.clear()
        scope.cancel()
    }
}
