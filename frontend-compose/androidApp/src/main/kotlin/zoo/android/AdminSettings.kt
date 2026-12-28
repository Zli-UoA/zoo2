package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.*
import zoo.android.ui.AdminPage
import zoo.mvi.*

internal const val slackImports = "/api/admin/slack-imports"

internal sealed class AdminRead(val path: String) {
    data object Defaults : AdminRead("/api/workspace/default-channels")
    data object Posting : AdminRead("/api/workspace/app-settings")
    data object Timeline : AdminRead("/api/home/settings")
    data object Apps : AdminRead("/api/apps")
    data object Slack : AdminRead(slackImports)
    data object Integrations : AdminRead("/api/integrations/status")
}

internal data class AdminDisplay(val value: JsonElement) : ReadProjection

internal object AdminResource : ReadResource<AdminRead, AdminDisplay>(
    "admin-settings",
    object : ReadCodec<AdminDisplay> {
        override val version = 1
        override fun decode(value: JsonElement) = AdminDisplay(value)
        override fun encode(display: AdminDisplay): String = error("Admin settings are never persisted")
    },
    CachePolicy.Excluded("管理権限の失効後に一覧や App の構成を復元しない"),
) {
    override fun path(params: AdminRead) = params.path
}

/** AndroidPlatform と同じログインセッションで共有し、Activity や表示中の下書きは保持しない。 */
internal class SlackUpload {
    var running by mutableStateOf(false)
        private set
    var completed by mutableIntStateOf(0)
        private set
    // 画面からの操作と ZIP 送信でエラーを共有し、次の操作の開始時にまとめて消す。
    val error = mutableStateOf<String?>(null)
    private var failure by error

    var current by mutableStateOf<Row?>(null)
        private set
    var cancelling by mutableStateOf(false)
        private set
    private var transfer: Job? = null

    fun cancel(app: Session, id: String) {
        val job = transfer ?: return
        if (current?.text("id") != id || cancelling || !app.canAdminister) return
        failure = null
        cancelling = true
        app.scope.launch {
            try {
                app.api.request("$slackImports/${id.encodeURLParameter()}", "DELETE")
                job.cancel()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = adminError(error, AdminPage.Slack)
                if ((error as? ApiException)?.status == 403) app.refreshAdmins()
                completed++
            } finally {
                cancelling = false
            }
        }
    }

    fun start(app: Session, send: suspend ((Row) -> Unit) -> Unit) {
        if (running || cancelling || !app.canAdminister) return
        running = true
        failure = null
        app.scope.launch {
            try {
                transfer = coroutineContext.job
                send { current = it }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = adminError(error, AdminPage.Slack)
                if ((error as? ApiException)?.status == 403) app.refreshAdmins()
            } finally {
                current = null
                transfer = null
                running = false
                completed++
            }
        }
    }
}

private fun adminError(error: Exception, page: AdminPage) = when ((error as? ApiException)?.status) {
    403 -> "common.errors.forbidden"
    409 -> "common.errors.conflict"
    400 -> if (page == AdminPage.Topics) "themeTopics.invalid" else "common.errors.badRequest"
    else -> "common.writeError"
}

/** 訪問を離れると読み取りと画面への発行を止める。受理済みの変更だけはセッションに引き渡す。 */
internal class AdminSettings(
    val page: AdminPage, private val app: Session, private val platform: AndroidPlatform,
    private val registry: ThemeTopicRegistry, owner: CoroutineScope,
    private val access: AdminAccess = AdminData(app, platform, registry),
    private val current: () -> Boolean = { true },
) : Store<AdminState, AdminIntent> {
    private sealed interface Event {
        data class Action(val intent: AdminIntent) : Event
        data object Loading : Event
        data class Read(val document: AdminDocument?) : Event
        data class Stopped(val failed: Boolean) : Event
        data class People(val people: List<AdminPerson>) : Event
        data class Channels(val targets: SlackTargets) : Event
        data class Written(val write: AdminWrite, val result: AdminDocument?, val error: String?, val refresh: Boolean) : Event
    }

    private val machine = StateMachine<AdminState, AdminState, Event, AdminWrite>(
        owner, AdminState(page), { it }, ::reduce,
    ) { change, publish ->
        app.scope.launch {
            var failure: String? = null
            val result = try {
                check(app.canAdminister)
                access.write(change)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = adminError(error, page)
                if ((error as? ApiException)?.status == 403) app.refreshAdmins()
                null
            }
            ensureActive()
            if (!app.canAdminister) return@launch
            if (page == AdminPage.Slack) upload?.error?.value = failure
            publish(Event.Written(change, result, failure, refreshPending))
            refreshPending = false
            if (failure == null && available && (change is AdminWrite.Defaults || change is AdminWrite.Timeline ||
                change is AdminWrite.Posting || change is AdminWrite.Topics)) {
                app.toast = app.t("activitypubSettings.saved")
            }
        }
    }
    override val state = machine.state
    private val upload = platform.slackUpload.takeIf { page == AdminPage.Slack }
    private var activeRead: Job? = null
    private var consumedRevision = 0
    private var refreshPending = false
    private var closed = false
    private val available get() = !closed && app.scope.isActive && current() && app.env.visible && app.canAdminister
    val canRefresh get() = available && app.env.online && !state.value.loading && !state.value.writing &&
        !(page == AdminPage.Topics && registry.saving.value)
    val enabled get() = canRefresh && upload?.running != true && upload?.cancelling != true

    val canUpload get() = enabled && upload != null &&
        (state.value.data as? AdminDocument.Slack)?.jobs.orEmpty().none { it.status == "uploading" || it.status == "analyzing" }

    override fun close() {
        closed = true
        machine.close()
    }

    override fun dispatch(intent: AdminIntent) {
        if (intent is AdminIntent.ShowMapping && intent.job == null && available) {
            machine.dispatch(Event.Action(intent))
            return
        }
        if (!canRefresh) return
        if (intent is AdminIntent.Cancel && upload?.current?.text("id") == intent.job.id) {
            upload.cancel(app, intent.job.id)
            return
        }
        if (intent != AdminIntent.Refresh && !enabled) return
        if (intent is AdminIntent.Upload) {
            if (canUpload) platform.uploadSlackExport(app, android.net.Uri.parse(intent.uri))
            return
        }
        if (intent is AdminIntent.Role) {
            val admins = app.admins ?: return
            if (intent.id in app.protectedAdmins || (intent.id in admins) == intent.grant ||
                !intent.grant && admins.size <= 1) return
        }
        if (intent == AdminIntent.Refresh || intent is AdminIntent.Cancel || intent is AdminIntent.FetchFiles ||
            intent == AdminIntent.StartImport) upload?.error?.value = null
        machine.dispatch(Event.Action(intent))
    }

    suspend fun load() {
        if (!available || !app.env.online) return
        if (state.value.writing) {
            refreshPending = true
            return
        }
        // 非表示で中止した読み取りの後処理を待たず、復帰後の取得を始められるようにする。
        val reader = currentCoroutineContext().job
        reader.ensureActive()
        if (activeRead?.isActive == true) return
        activeRead = reader
        val requested = state.value.revision != consumedRevision
        consumedRevision = state.value.revision
        machine.dispatch(Event.Loading)
        try {
            val value = access.read(page, requested)
            currentCoroutineContext().ensureActive()
            if (available && app.env.online) machine.dispatch(Event.Read(value))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            if (available) {
                machine.dispatch(Event.Stopped(true))
                if (page != AdminPage.Roles && page != AdminPage.Topics) app.refreshAdmins()
            }
        } finally {
            if (activeRead === reader) {
                activeRead = null
                if (state.value.loading) machine.dispatch(Event.Stopped(false))
            }
        }
    }

    suspend fun people(rows: List<Row>) {
        val result = withContext(Dispatchers.Default) {
            rows.asSequence().filterNot { it.flag("is_bot") || it.flag("is_deactivated") }
                .map { AdminPerson(it.text("id"), author(it), it.text("user_name")) }.sortedBy { it.name }.toList()
        }
        if (available) machine.dispatch(Event.People(result))
    }

    suspend fun channels(rows: List<Row>) {
        val result = withContext(Dispatchers.Default) { slackTargets(rows) }
        if (available) machine.dispatch(Event.Channels(result))
    }

    private fun reduce(model: AdminState, event: Event): Transition<AdminState, AdminWrite> {
        val next = when (event) {
            is Event.Action -> {
                val write = model.write(event.intent)
                if (write != null) return Transition(model.copy(writing = true, failure = null), write)
                model.edit(event.intent)
            }
            Event.Loading -> model.copy(loading = true, failure = model.failure?.takeUnless { it == "apps.actionError" })
            is Event.Read -> model.loaded(event.document)
            is Event.Stopped -> model.copy(loading = false, failure = if (event.failed) "apps.actionError" else model.failure)
            is Event.People -> model.copy(people = event.people)
            is Event.Channels -> model.copy(targets = event.targets)
            is Event.Written -> {
                val reload = event.refresh || event.error != null || event.write is AdminWrite.App ||
                    event.write is AdminWrite.Slack || event.write is AdminWrite.Start
                // Slack の操作失敗は再訪時にも見せ、次の送信開始で消える共有のエラーだけに置く。
                val done = model.copy(writing = false, failure = event.error.takeUnless { page == AdminPage.Slack },
                    revision = model.revision + if (reload) 1 else 0)
                when {
                    event.error != null -> done
                    event.write is AdminWrite.Topics -> done.copy(topics = null)
                    event.write is AdminWrite.App -> done.copy(data = null, selectedApp = null)
                    event.write is AdminWrite.Start -> done.copy(selectedImport = null, drafts = emptyMap())
                    event.result != null -> done.loaded(event.result).copy(pattern = null, selected = null)
                    else -> done
                }
            }
        }
        return Transition(next)
    }
}
