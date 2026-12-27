package zoo.conversation

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import zoo.domain.ConversationTarget
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

/** 表示範囲と操作対象は一度に入れ替える。行や索引の比較は準備側で済ませる。 */
interface ConversationBody {
    val isEmpty: Boolean
    val hasThreadRoot: Boolean
    fun confirmedTime(messageId: String): Long?
}

enum class BodyStatus { Loading, Content, Empty, Failed, Denied }

data class ConversationState<B : ConversationBody>(
    val status: BodyStatus = BodyStatus.Loading,
    val body: B? = null,
    val updating: Boolean = false,
    val canSend: Boolean = false,
    val readThrough: String? = null,
)

/** 変更ごとに新しい入力を渡す。DB、セッション、Compose の可変状態を prepare から参照しない。 */
interface ConversationInput<B : ConversationBody> {
    val generation: Int
    val revision: Long
    val loaded: Boolean
    val failed: Boolean
    val writable: Boolean
    val knownRoot: Boolean get() = false
    val positionReady: Boolean get() = true
    /** 未採用の変換は同じ表示条件の行の再利用だけに使い、操作や既読には公開しない。 */
    suspend fun prepare(previous: B?, superseded: B? = null): B
}

sealed interface ConversationIntent {
    data object Send : ConversationIntent
    data object LoadOlder : ConversationIntent
    data class ReadThrough(val id: String?) : ConversationIntent
}

/** 実行時に訪問、参加状態、投稿制限を再確認し、送信はアカウントのキューに引き渡す。 */
interface ConversationActions {
    fun send(target: ConversationTarget)
    suspend fun loadOlder(target: ConversationTarget)
}

private sealed interface Event<out B : ConversationBody> {
    class Changed<B : ConversationBody>(val input: ConversationInput<B>) : Event<B>
    class Prepared<B : ConversationBody>(val input: ConversationInput<B>, val result: B?) : Event<B>
    class Action(val intent: ConversationIntent) : Event<Nothing>
    data object Denied : Event<Nothing>
}

private sealed interface Effect<out B : ConversationBody> {
    class Prepare<B : ConversationBody>(
        val input: ConversationInput<B>, val previous: B?, val superseded: B? = null,
    ) : Effect<B>
    data object Send : Effect<Nothing>
    data object LoadOlder : Effect<Nothing>
}

private data class Model<B : ConversationBody>(
    val view: ConversationState<B> = ConversationState(),
    val latest: ConversationInput<B>? = null,
    val running: ConversationInput<B>? = null,
)

/** 1 ウィンドウの 1 訪問に対応する。別のスレッドや履歴の初期位置には別の Store を使う。 */
class ConversationStore<B : ConversationBody>(
    owner: CoroutineScope,
    private val target: ConversationTarget,
    private val actions: ConversationActions,
    private val worker: CoroutineDispatcher = preparation,
) : Store<ConversationState<B>, ConversationIntent> {
    private companion object {
        val preparation = Dispatchers.Default.limitedParallelism(2)
    }

    private val machine = StateMachine(owner, Model<B>(), Model<B>::view, ::reduce) { effect, emit ->
        when (effect) {
            is Effect.Prepare -> launch {
                val result = try {
                    withContext(worker) { effect.input.prepare(effect.previous, effect.superseded) }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
                emit(Event.Prepared(effect.input, result))
            }
            Effect.Send -> actions.send(target)
            Effect.LoadOlder -> launch { actions.loadOlder(target) }
        }
    }

    override val state = machine.state
    override fun dispatch(intent: ConversationIntent) = machine.dispatch(Event.Action(intent))
    fun update(input: ConversationInput<B>) = machine.dispatch(Event.Changed(input))
    fun deny() = machine.dispatch(Event.Denied)
    override fun close() = machine.close()

    private fun reduce(model: Model<B>, event: Event<B>): Transition<Model<B>, Effect<B>> {
        val view = model.view
        if (view.status == BodyStatus.Denied) return Transition(model)
        return when (event) {
            Event.Denied -> Transition(Model(ConversationState(BodyStatus.Denied)))
            is Event.Changed -> {
                val input = event.input
                val latest = model.latest
                if (input === latest || latest != null && (input.generation < latest.generation ||
                        input.generation == latest.generation && input.revision < latest.revision)) {
                    return Transition(model)
                }
                // 位置の復元中も宛先を確認できる入力欄は使える。送信時には最新の参加状態を再確認する。
                val canSend = input.writable && (target.threadId == null || input.knownRoot)
                val updating = view.copy(updating = true, canSend = canSend)
                when {
                    model.running != null -> Transition(model.copy(view = updating, latest = input))
                    !input.positionReady -> Transition(Model(updating, input))
                    else -> Transition(Model(updating, input, input), Effect.Prepare(input, view.body))
                }
            }
            is Event.Prepared -> {
                if (event.input !== model.running) return Transition(model)
                // 取り直し、削除、権限変更の前に開始した変換結果は表示に渡さない。
                val latest = checkNotNull(model.latest)
                if (latest !== event.input) {
                    if (!latest.positionReady) return Transition(model.copy(running = null))
                    val reusable = event.result.takeIf { latest.generation == event.input.generation }
                    return Transition(model.copy(running = latest), Effect.Prepare(latest, view.body, reusable))
                }
                val body = event.result ?: view.body
                val status = when {
                    event.result == null || latest.failed -> BodyStatus.Failed
                    !event.result.isEmpty -> BodyStatus.Content
                    latest.loaded -> BodyStatus.Empty
                    else -> BodyStatus.Loading
                }
                val canSend = latest.writable && event.result != null &&
                    (target.threadId == null || event.result.hasThreadRoot)
                Transition(Model(ConversationState(status, body, canSend = canSend, readThrough = view.readThrough), latest))
            }
            is Event.Action -> when (val action = event.intent) {
                ConversationIntent.Send -> Transition(model, Effect.Send.takeIf { view.canSend })
                ConversationIntent.LoadOlder -> Transition(model, Effect.LoadOlder.takeIf { view.body != null })
                is ConversationIntent.ReadThrough -> Transition(model.copy(view = view.copy(readThrough = action.id)))
            }
        }
    }
}
