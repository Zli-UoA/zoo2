package zoo.android

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import zoo.mvi.StateMachine
import zoo.mvi.Store
import zoo.mvi.Transition

/** ブラウザーの待機と認証情報は保存しない。画面を作り直したときは入力と診断だけを復元する。 */
internal data class SignInState(
    val connection: LoginConnection = LoginConnection.Default,
    val editing: Boolean = false,
    val error: String = "",
    val portal: Boolean = false,
    val diagnostics: String = "",
    val showDiagnostics: Boolean = false,
    val busy: Boolean = false,
    val loaded: Boolean = false,
)

internal sealed interface SignInIntent {
    data class Visibility(val shown: Boolean) : SignInIntent
    data class Edit(val open: Boolean) : SignInIntent
    data class Diagnostics(val open: Boolean) : SignInIntent
    data class Change(val field: Field, val text: String) : SignInIntent
    enum class Field { Server, Issuer, Client, Resource }
    data object Submit : SignInIntent
    data object Cancel : SignInIntent
    data object Retry : SignInIntent
    data object Copy : SignInIntent
}

internal class SignInProblem(val message: String, val portal: Boolean, val diagnostics: String)

internal interface SignInActions {
    suspend fun load(): LoginConnection
    suspend fun login(connection: LoginConnection, allowPortal: Boolean): SignInProblem?
    fun retry()
    suspend fun copy(diagnostics: String)
}

/** Login is a user action. A browser covering the window must not restart or cancel the exchange. */
internal class SignInStore(
    owner: CoroutineScope,
    initial: SignInState,
    private val actions: SignInActions,
    private val interactive: () -> Boolean,
    private val restoreDiagnostics: () -> String,
) : Store<SignInState, SignInIntent> {
    private data class Model(val form: SignInState, val attempt: Long = 0, val visible: Boolean = false)
    private sealed interface Event {
        data class Loaded(val connection: LoginConnection) : Event
        data class Action(val intent: SignInIntent, val diagnostics: String) : Event
        data class Finished(val attempt: Long, val problem: SignInProblem?) : Event
    }
    private sealed interface Effect {
        data class Settings(val visible: Boolean) : Effect
        data class Submit(val attempt: Long, val form: SignInState) : Effect
        data object Cancel : Effect
        data object Retry : Effect
        data class Copy(val diagnostics: String) : Effect
    }

    private var settings: Job? = null
    private var login: Job? = null
    private val machine = StateMachine(owner, Model(initial), Model::form, ::reduce) { effect, send ->
        when (effect) {
            is Effect.Settings -> {
                settings?.cancel()
                if (effect.visible) settings = launch {
                    val connection = actions.load()
                    ensureActive()
                    send(Event.Loaded(connection))
                }
            }
            is Effect.Submit -> login = launch {
                val problem = try {
                    actions.login(effect.form.connection, effect.form.portal)
                } catch (cancelled: CancellationException) {
                    send(Event.Finished(effect.attempt, null))
                    throw cancelled
                }
                send(Event.Finished(effect.attempt, problem))
            }
            Effect.Cancel -> login?.cancel()
            Effect.Retry -> actions.retry()
            is Effect.Copy -> launch { actions.copy(effect.diagnostics) }
        }
    }

    override val state = machine.state
    override fun dispatch(intent: SignInIntent) {
        if (intent is SignInIntent.Visibility || interactive()) machine.dispatch(Event.Action(intent, restoreDiagnostics()))
    }
    override fun close() = machine.close()

    private fun reduce(model: Model, event: Event): Transition<Model, Effect> {
        val form = model.form
        fun display(value: SignInState, effect: Effect? = null) = Transition(model.copy(form = value), effect)
        when (event) {
            is Event.Loaded -> return display(if (form.loaded) form else form.copy(connection = event.connection, loaded = true))
            is Event.Finished -> {
                if (event.attempt != model.attempt || !form.busy) return Transition(model)
                return display(form.copy(busy = false, error = event.problem?.message.orEmpty(),
                    portal = event.problem?.portal == true, diagnostics = event.problem?.diagnostics.orEmpty()))
            }
            is Event.Action -> {
                val action = event.intent
                if (action !is SignInIntent.Visibility) {
                    if (!model.visible) return Transition(model)
                    if (form.busy) return if (action == SignInIntent.Cancel)
                        display(form.copy(busy = false), Effect.Cancel) else Transition(model)
                }
                val connection = form.connection
                return when (action) {
                    is SignInIntent.Visibility -> if (action.shown == model.visible) Transition(model)
                        else Transition(model.copy(visible = action.shown),
                            if (form.loaded) null else Effect.Settings(action.shown))
                    is SignInIntent.Edit -> display(form.copy(editing = action.open))
                    is SignInIntent.Diagnostics -> display(form.copy(showDiagnostics = action.open))
                    is SignInIntent.Change -> {
                        if (!form.editing) return Transition(model)
                        val changed = when (action.field) {
                            SignInIntent.Field.Server -> connection.copy(base = action.text)
                            SignInIntent.Field.Issuer -> connection.copy(issuer = action.text)
                            SignInIntent.Field.Client -> connection.copy(client = action.text)
                            SignInIntent.Field.Resource -> connection.copy(resource = action.text)
                        }
                        display(form.copy(connection = changed, loaded = true))
                    }
                    SignInIntent.Submit -> when {
                        !form.loaded -> Transition(model)
                        connection.client.isBlank() -> display(form.copy(editing = true))
                        else -> {
                            val next = model.attempt + 1
                            Transition(model.copy(form = form.copy(busy = true, error = "", portal = false, diagnostics = "",
                                showDiagnostics = false), attempt = next), Effect.Submit(next, form))
                        }
                    }
                    SignInIntent.Cancel -> Transition(model)
                    SignInIntent.Retry -> display(form.copy(error = "", portal = false, diagnostics = "",
                        showDiagnostics = false), Effect.Retry)
                    SignInIntent.Copy -> {
                        val text = form.diagnostics.ifBlank { event.diagnostics }
                        if (form.showDiagnostics && text.isNotBlank()) Transition(model, Effect.Copy(text))
                        else Transition(model)
                    }
                }
            }
        }
    }
}
