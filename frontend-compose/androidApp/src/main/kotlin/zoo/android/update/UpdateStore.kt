package zoo.android.update

import kotlinx.coroutines.*
import zoo.mvi.ScreenStore
import zoo.mvi.Store

internal data class UpdateView(
    val visible: Boolean = false,
    val language: String = "",
    val enabled: Boolean = false,
    val status: String = "",
    val running: Boolean = false,
    val ready: Boolean = false,
    val granting: Boolean = false,
    val fetching: Boolean = false,
    val error: String = "",
)

internal sealed interface UpdateIntent {
    data object Grant : UpdateIntent
    data object Guide : UpdateIntent
    data class Auto(val enabled: Boolean) : UpdateIntent
    data object Check : UpdateIntent
    data object Download : UpdateIntent
}

internal sealed interface UpdateSignal {
    data class Preferences(val enabled: Boolean, val status: String) : UpdateSignal
    data class Service(val running: Boolean, val ready: Boolean) : UpdateSignal
    data class Permission(val ready: Boolean, val error: String) : UpdateSignal
}

internal interface UpdateDevice {
    val automatic: Boolean
    fun initial(): UpdateView
    suspend fun observe(report: (UpdateSignal) -> Unit)
    fun grant(): String
    fun configure(enabled: Boolean)
    fun check()
    fun guide(): String
    suspend fun releaseUrl(): String
    fun open(url: String): String
    fun error(failure: Exception): String
}

/** 表示中だけ端末の変更と手動ダウンロード先を観測する。予約済みの WorkManager の仕事は取り消さない。 */
internal class UpdateStore(
    owner: CoroutineScope, private val device: UpdateDevice, private val current: () -> Boolean,
) : Store<UpdateView, UpdateIntent> {
    private sealed interface Read {
        data class Watch(val language: String) : Read
        data object Download : Read
    }

    private val screen = ScreenStore<UpdateView, UpdateIntent, Read>(owner, device.initial(), { view ->
        buildSet {
            if (view.visible) {
                add(Read.Watch(view.language))
                if (view.fetching) add(Read.Download)
            }
        }
    }, ::observe, ::act)

    override val state = screen.state
    override fun dispatch(intent: UpdateIntent) = screen.dispatch(intent)
    override fun close() = screen.close()

    fun display(visible: Boolean, language: String) {
        val view = state.value
        screen.display(view.copy(visible = visible, language = language,
            granting = visible && view.granting, fetching = visible && view.fetching))
    }

    private suspend fun observe(read: Read) {
        val job = currentCoroutineContext().job
        when (read) {
            is Read.Watch -> device.observe { signal ->
                if (job.isActive && current()) {
                    val view = state.value
                    screen.display(when (signal) {
                        is UpdateSignal.Preferences -> view.copy(enabled = signal.enabled, status = signal.status)
                        is UpdateSignal.Service -> view.copy(running = signal.running, ready = signal.ready,
                            granting = view.granting && signal.running && !signal.ready,
                            error = if (signal.running) "" else view.error)
                        is UpdateSignal.Permission -> if (view.granting)
                            view.copy(granting = false, ready = signal.ready, error = signal.error) else view
                    })
                }
            }
            Read.Download -> {
                val result = try {
                    val url = device.releaseUrl()
                    job.ensureActive()
                    if (!current()) return
                    device.open(url)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    job.ensureActive()
                    device.error(error)
                }
                screen.display(state.value.copy(fetching = false, error = result))
            }
        }
    }

    private fun act(view: UpdateView, intent: UpdateIntent) {
        if (!view.visible || !current()) return
        when (intent) {
            UpdateIntent.Grant -> if (device.automatic && view.running && !view.ready && !view.granting) {
                val error = device.grant()
                screen.display(view.copy(granting = error.isEmpty(), error = error))
            }
            UpdateIntent.Guide -> if (!view.ready) {
                val error = device.guide()
                if (error.isNotEmpty()) screen.display(view.copy(error = error))
            }
            is UpdateIntent.Auto -> if (device.automatic && (view.ready || view.enabled) && view.enabled != intent.enabled) {
                device.configure(intent.enabled)
            }
            UpdateIntent.Check -> if (device.automatic && view.ready) device.check()
            UpdateIntent.Download -> if (!view.fetching) screen.display(view.copy(fetching = true, error = ""))
        }
    }
}
