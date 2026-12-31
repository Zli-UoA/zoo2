package zoo.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import zoo.GlobalSearchType
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.InputTool
import zoo.android.ui.TopPage
import zoo.globalSearchPath
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

data class StartupInputTarget(
    val visit: String, val revision: Long, val page: TopPage, val channel: String?, val thread: String?,
)

class SavedStartupDraft(val text: String, val recovered: RecoveredSend?)

/** Edited drafts include intentional clears. Unchanged disk values need no write at handoff. */
data class StartupInputs(
    val target: StartupInputTarget? = null,
    val awaitingDisplay: Boolean = false,
    val saved: SavedStartupDraft? = null,
    val drafts: Map<String, InputState> = emptyMap(),
    val recovered: Map<String, RecoveredSend?> = emptyMap(),
    val postDraft: InputState? = null,
    val bubble: InputState = InputState(),
    val bubbleEdit: Long? = null,
    val search: String = "",
    val searchType: GlobalSearchType = GlobalSearchType.All,
    val pending: List<StartupAction> = emptyList(),
    val consumed: Boolean = false,
) {
    /** 作成を選んだ訪問だけで開く。本文は同じウィンドウで閉じても書き直せる。 */
    fun composer(at: StartupInputTarget): InputState? = postDraft?.takeIf {
        at.page == TopPage.Home && pending.any { action ->
            action is StartupAction.Screen && action.revision == at.revision && action.action == AndroidUiAction.ComposePost
        }
    }

    fun draft(id: String) = drafts[id] ?: InputState(text = saved?.takeIf { target?.channel == id }?.text.orEmpty())

    val searchRoute get() = if (search.isNotBlank() || searchType != GlobalSearchType.All)
        globalSearchPath(search.trim(), searchType) else null

    fun edit(id: String, next: InputState): StartupInputs {
        val changed = next.text != draft(id).text
        return copy(drafts = drafts + (id to next), recovered = if (changed) recovered + (id to null) else recovered)
    }
}

sealed interface StartupInputIntent {
    data class Display(val target: StartupInputTarget?) : StartupInputIntent
    data class Action(val target: StartupInputTarget, val action: AndroidUiAction) : StartupInputIntent
    data class Shared(val channel: String, val input: InputState) : StartupInputIntent
    data class NewDestination(val checkingNotification: Boolean) : StartupInputIntent
    data object ClosePost : StartupInputIntent
    data object Consumed : StartupInputIntent
}

interface StartupInputActions {
    suspend fun readDraft(channel: String): SavedStartupDraft
    fun current(target: StartupInputTarget): Boolean
    fun canQueue(channel: String): Boolean
    fun navigate(action: AndroidUiAction)
    fun unavailable()
}

/** Only the initiating visit can edit a destination. Accepted sends, unlike reads, survive tab changes. */
class StartupInputStore(
    owner: CoroutineScope,
    private val account: ShareAccount?,
    private val actions: StartupInputActions,
    initial: StartupInputs = StartupInputs(),
) : Store<StartupInputs, StartupInputIntent> {
    private sealed interface Event {
        class Intent(val value: StartupInputIntent, val queued: StartupAction? = null) : Event
        class Loaded(val target: StartupInputTarget, val draft: SavedStartupDraft) : Event
    }

    private sealed interface Effect {
        class Read(val target: StartupInputTarget?) : Effect
        class Navigate(val action: AndroidUiAction) : Effect
        data object Unavailable : Effect
    }

    private var reading: Job? = null
    private val machine = StateMachine(owner, initial, { it }, ::reduce) { effect, send ->
        when (effect) {
            is Effect.Read -> {
                reading?.cancel()
                val target = effect.target
                val channel = target?.channel
                if (account != null && target != null && channel != null && target.thread == null) {
                    reading = launch {
                        val draft = actions.readDraft(channel)
                        ensureActive()
                        if (actions.current(target)) send(Event.Loaded(target, draft))
                    }
                }
            }
            is Effect.Navigate -> actions.navigate(effect.action)
            Effect.Unavailable -> actions.unavailable()
        }
    }

    override val state = machine.state
    override fun close() = machine.close()

    fun forAccount(connected: ShareAccount): StartupInputs? =
        state.value.takeIf { connected == account && !it.consumed }

    override fun dispatch(intent: StartupInputIntent) {
        if (intent is StartupInputIntent.Action) accept(intent)
        else machine.dispatch(Event.Intent(intent))
    }

    fun accept(intent: StartupInputIntent.Action): Boolean {
        val target = intent.target
        val latest = state.value
        if (latest.consumed || latest.awaitingDisplay || target != latest.target || !actions.current(target)) return false
        val channel = target.channel
        val send = intent.action == AndroidUiAction.UseInputTool(InputTool.Send)
        val queued = when {
            account == null -> null
            send && (channel == null || target.thread != null || !actions.canQueue(channel)) -> null
            send && channel != null -> {
                val original = if (channel in latest.recovered) latest.recovered[channel] else latest.saved?.recovered
                captureStartupAction(intent.action, target.revision, channel, latest.draft(channel).text,
                    StartupRecoveredSends { original })
            }
            else -> captureStartupAction(intent.action, target.revision, channel, "")
        }
        machine.dispatch(Event.Intent(intent, queued))
        return true
    }

    private fun reduce(state: StartupInputs, event: Event): Transition<StartupInputs, Effect> {
        if (state.consumed) return Transition(state)
        if (event is Event.Loaded) {
            if (state.target != event.target || event.target.channel in state.drafts) return Transition(state)
            return Transition(state.copy(saved = event.draft))
        }
        event as Event.Intent
        return when (val intent = event.value) {
            is StartupInputIntent.Display -> {
                val next = intent.target
                val displayed = if (state.awaitingDisplay) state.copy(awaitingDisplay = false) else state
                if (state.target == next) return Transition(displayed)
                val load = next?.takeUnless { it.channel in state.drafts }
                Transition(displayed.copy(target = next, saved = null), Effect.Read(load))
            }
            is StartupInputIntent.Shared -> Transition(state.edit(intent.channel, intent.input))
            // 詳細を閉じた後に本文や返信のタップを再生しない。同時に選んだタブや会話の操作は受け付ける。
            StartupInputIntent.ClosePost -> Transition(state.copy(pending = state.pending.filterNot { it is StartupAction.Screen }))
            // 次の描画まで古い画面の操作は受け付けない。同じ会話を表示する場合に備えて下書きは残す。
            is StartupInputIntent.NewDestination -> {
                // 通知は接続後に宛先を照合する。開けた場合だけ履歴が進み、古い画面操作は引き継がれない。
                val pending = if (intent.checkingNotification) state.pending else state.pending.filterNot { it is StartupAction.Screen }
                Transition(state.copy(awaitingDisplay = true, pending = pending))
            }
            StartupInputIntent.Consumed -> Transition(StartupInputs(consumed = true), Effect.Read(null))
            is StartupInputIntent.Action -> {
                val target = intent.target
                if (target != state.target) return Transition(state)
                val channel = target.channel
                val composer = state.composer(target)
                val bubble = target.page == TopPage.Bubble
                val search = target.page == TopPage.Search
                fun edit(transform: (InputState) -> InputState) = when {
                    composer != null -> state.copy(postDraft = transform(composer))
                    bubble -> state.copy(bubble = transform(state.bubble), bubbleEdit = target.revision)
                    channel != null && target.thread == null -> state.edit(channel, transform(state.draft(channel)))
                    else -> state
                }
                when (val action = intent.action) {
                    AndroidUiAction.ComposePost -> {
                        if (target.page != TopPage.Home || event.queued !is StartupAction.Screen) return Transition(state)
                        Transition(state.copy(postDraft = state.postDraft ?: InputState(canSend = false),
                            pending = state.pending.filterNot { it is StartupAction.Screen } + event.queued))
                    }
                    AndroidUiAction.Back -> if (composer == null) Transition(state, Effect.Navigate(action))
                        else Transition(state.copy(pending = state.pending.filterNot { it is StartupAction.Screen }))
                    is AndroidUiAction.Navigate -> Transition(
                        if (composer == null) state else state.copy(pending = state.pending.filterNot { it is StartupAction.Screen }),
                        Effect.Navigate(action))
                    is AndroidUiAction.OpenChannel, is AndroidUiAction.OpenChannelThread,
                    is AndroidUiAction.OpenNotification -> Transition(state, Effect.Navigate(action))
                    // 保存済みの返信は接続を待たずに開く。再接続時の操作としては残さない。
                    is AndroidUiAction.OpenThread -> if (account != null && channel != null && target.thread == null &&
                        action.id.isNotBlank()) Transition(state, Effect.Navigate(action)) else Transition(state)
                    is AndroidUiAction.TextChanged -> Transition(edit { it.copy(text = action.text) })
                    is AndroidUiAction.SelectInput -> if (channel != null && state.saved == null && channel !in state.drafts)
                        Transition(state) else Transition(edit { it.copy(selection = action.range) })
                    is AndroidUiAction.SearchMessages -> Transition(if (search) state.copy(search = action.text) else state)
                    is AndroidUiAction.SelectSearchType -> Transition(if (search) state.copy(searchType = action.type) else state)
                    AndroidUiAction.UseInputTool(InputTool.Send) -> when {
                        bubble -> Transition(state.copy(bubble = InputState()))
                        event.queued is StartupAction.Send && channel != null -> Transition(
                            state.edit(channel, InputState()).copy(pending = state.pending + event.queued))
                        else -> Transition(state)
                    }
                    AndroidUiAction.SubmitSearch, AndroidUiAction.LoadOlderPosts, AndroidUiAction.LoadOlderMessages,
                    is AndroidUiAction.ProfileViewport, is AndroidUiAction.ViewedNotification -> Transition(state)
                    else -> if (event.queued == null || composer != null) Transition(state, Effect.Unavailable)
                        else Transition(state.copy(pending = state.pending + event.queued))
                }
            }
        }
    }
}
