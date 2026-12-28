package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collect
import kotlinx.serialization.json.*
import zoo.*
import zoo.android.ui.AdminPage
import zoo.mvi.*

/** 訪問を離れると読み取りと画面への発行を止める。受理済みの変更だけはセッションに引き渡す。 */
internal class AdminSettings(
    val page: AdminPage, private val app: Session, private val platform: ScreenPlatform,
    private val registry: ThemeTopicRegistry, owner: CoroutineScope,
    private val access: AdminAccess = AdminData(app, platform, registry),
    private val current: () -> Boolean = { true },
) : Store<AdminState, AdminIntent> {
    private sealed interface Event {
        data class Action(val intent: AdminIntent) : Event
        data object Loading : Event
        data object Denied : Event
        data class Read(val document: AdminDocument?) : Event
        data class Stopped(val failed: Boolean) : Event
        data class People(val people: List<AdminPerson>, val roles: Session.Roles?) : Event
        data class Channels(val targets: SlackTargets) : Event
        data class Transfer(val job: SlackJob) : Event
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
    private val changes = owner.launch(start = CoroutineStart.LAZY) {
        // 別の窓で権限を失った場合は通信を待たず、表示と選択済みの操作対象を同時に破棄する。
        access.changes?.collect { update ->
            if (closed || update.number == access.version) return@collect
            when {
                update.denied -> machine.dispatch(Event.Denied)
                !state.value.writing && !state.value.loading -> machine.dispatch(Event.Action(AdminIntent.Refresh))
            }
        }
    }
    private var roster: DisplayFrame<RoleRoster>? = null
    private var activeRead: Job? = null
    private var consumedRevision = 0
    private var refreshPending = false
    private var closed = false
    private val available get() = !closed && app.scope.isActive && current() && app.env.visible && app.canAdminister
    val canRefresh get() = available && app.env.online && !state.value.loading && !state.value.writing &&
        !(page == AdminPage.Topics && registry.saving.value)
    // 承認後の一覧は次の GET が揃うまで表示用。直前のリビジョンを再度承認させない。
    val enabled get() = canRefresh && upload?.running != true && upload?.cancelling != true &&
        (page != AdminPage.Apps || state.value.revision == consumedRevision && state.value.failure != "apps.actionError")

    val canUpload get() = enabled && upload != null &&
        (state.value.data as? AdminDocument.Slack)?.jobs.orEmpty().none { it.status == "uploading" || it.status == "analyzing" }

    override fun close() {
        closed = true
        changes.cancel()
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
            if (state.value.roles !== app.roleSources.current) return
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
        val connection = app.networkRevision
        val requested = state.value.revision != consumedRevision
        consumedRevision = state.value.revision
        machine.dispatch(Event.Loading)
        try {
            val value = access.read(page, requested)
            currentCoroutineContext().ensureActive()
            if (available && app.env.online && connection == app.networkRevision) {
                machine.dispatch(Event.Read(value))
                changes.start()
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            currentCoroutineContext().ensureActive()
            if (available && connection == app.networkRevision) {
                machine.dispatch(if (failure.deniesDisplayAccess) Event.Denied else Event.Stopped(true))
                if (page != AdminPage.Roles && page != AdminPage.Topics) app.refreshAdmins()
            }
        } finally {
            if (activeRead === reader) {
                activeRead = null
                if (state.value.loading) machine.dispatch(Event.Stopped(false))
            }
        }
    }

    suspend fun people(input: DisplaySources<RoleRoster>) {
        val next = input.select(roster)
        if (next === roster && !input.denied) return
        val result = withContext(Dispatchers.Default) {
            next?.value?.users.orEmpty().asSequence().filterNot { it.flag("is_bot") || it.flag("is_deactivated") }
                .map { AdminPerson(it.text("id"), author(it), it.text("user_name")) }.sortedBy { it.name }.toList()
        }
        if (available && input.valid()) {
            roster = next
            machine.dispatch(Event.People(result, next?.value?.roles))
        }
    }

    suspend fun channels(rows: List<Row>) {
        val result = withContext(Dispatchers.Default) { slackTargets(rows) }
        if (available) machine.dispatch(Event.Channels(result))
    }

    suspend fun transfer(row: Row) {
        val job = withContext(Dispatchers.Default) { row.slackJob() }
        if (available && upload?.current === row) machine.dispatch(Event.Transfer(job))
    }

    private fun reduce(model: AdminState, event: Event): Transition<AdminState, AdminWrite> {
        val next = when (event) {
            is Event.Action -> {
                val write = model.write(event.intent)
                if (write != null) return Transition(model.copy(writing = true, failure = null), write)
                model.edit(event.intent)
            }
            Event.Denied -> AdminState(page, revision = model.revision, failure = "common.errors.forbidden")
            Event.Loading -> model.copy(loading = true, failure = model.failure?.takeUnless { it == "apps.actionError" })
            is Event.Read -> model.loaded(event.document)
            is Event.Stopped -> model.copy(loading = false, failure = if (event.failed) "apps.actionError" else model.failure)
            is Event.People -> model.copy(people = event.people, roles = event.roles)
            is Event.Channels -> model.copy(targets = event.targets)
            is Event.Transfer -> model.copy(transfer = event.job)
            is Event.Written -> {
                val reload = event.refresh || event.error != null || event.write is AdminWrite.App ||
                    event.write is AdminWrite.Slack || event.write is AdminWrite.Start
                // Slack の操作失敗は再訪時にも見せ、次の送信開始で消える共有のエラーだけに置く。
                val done = model.copy(writing = false, failure = event.error.takeUnless { page == AdminPage.Slack },
                    revision = model.revision + if (reload) 1 else 0)
                when {
                    event.error != null -> done
                    event.write is AdminWrite.Topics -> done.copy(topics = null)
                    event.write is AdminWrite.App -> done.copy(selectedApp = null)
                    event.write is AdminWrite.Start -> done.copy(selectedImport = null, drafts = emptyMap())
                    event.result != null -> done.loaded(event.result).copy(pattern = null, selected = null)
                    else -> done
                }
            }
        }
        return Transition(next)
    }
}
