package zoo.android

import zoo.TopicRegistry
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import kotlinx.coroutines.isActive
import zoo.DisplaySources
import zoo.Environment
import zoo.Row
import zoo.Session
import zoo.text
import zoo.android.ui.AdminPage

private sealed interface AdminRequest {
    data class Page(val revision: Int, val completed: Int, val connection: Int) : AdminRequest
    class People(val source: DisplaySources<RoleRoster>) : AdminRequest
    class Channels(val rows: List<Row>) : AdminRequest
    class Transfer(val row: Row) : AdminRequest
}

private data class AdminFrame(
    val state: AdminState, val visible: Boolean, val online: Boolean, val completed: Int, val connection: Int,
    val directory: AdminRequest?, val transfer: AdminRequest.Transfer?, val shared: AdminShared,
) {
    fun requests(): Set<AdminRequest> = buildSet {
        if (!visible) return@buildSet
        if (online) add(AdminRequest.Page(state.revision, completed, connection))
        if (directory != null) add(directory)
        if (transfer != null) add(transfer)
    }
}

internal data class AdminShared(
    val topics: TopicRegistry?, val topicsFailed: Boolean,
    val uploading: Boolean, val cancelling: Boolean, val current: SlackJob?, val failure: String?,
)

internal class AdminPanel(
    val app: Session, val state: AdminState, val canRefresh: Boolean, val enabled: Boolean,
    val shared: AdminShared, val dispatch: (AdminIntent) -> Unit,
) {
    val busy get() = !enabled
    val uploading get() = shared.uploading
    val cancelling get() = shared.cancelling
    val current get() = shared.current
    val failure get() = shared.failure ?: state.failure
    val page get() = state.page
}

@Composable
fun ConnectedAdminRoute(
    page: AdminPage, app: Session, visible: Boolean, platform: ScreenPlatform, registry: ThemeTopicRegistry,
    topics: TopicRegistry?, channels: List<Row>, state: SettingsWindow, back: () -> Unit,
) {
    val visit = SettingsVisit(state)
    key(visit) {
        val users = if (page == AdminPage.Roles) app.repo.users.displaySources.collectAsState().value else null
        AdminRoute(page, app, visible, platform, registry, topics, users, channels, back,
            current = { visit.current(state) && state.overlay == page.id }, navigate = state::navigateTab)
    }
}

@Composable
internal fun rememberAdminPanel(
    model: AdminSettings, app: Session, visible: Boolean, platform: ScreenPlatform, users: DisplaySources<List<Row>>?, channels: List<Row>,
    topics: TopicRegistry?, topicsFailed: Boolean,
): AdminPanel {
    val view by model.state.collectAsState()
    val upload = platform.slackUpload.takeIf { model.page == AdminPage.Slack }
    // 再描画のたびに全行をハッシュ化しない。ディレクトリの差し替え時だけ再変換する。
    val directory = when (model.page) {
        AdminPage.Roles -> {
            val roles = app.roleSources
            remember(users, roles) { AdminRequest.People(roles.and(checkNotNull(users), ::RoleRoster)) }
        }
        AdminPage.Slack -> remember(channels) { AdminRequest.Channels(channels) }
        else -> null
    }
    var prepared by remember(directory) { mutableStateOf(directory == null) }
    val pick = if (model.page == AdminPage.Slack) rememberExportPicker(model) else null
    val topicPage = model.page == AdminPage.Topics
    val active = upload?.current
    val transfer = remember(active) { active?.let(AdminRequest::Transfer) }
    val shared = AdminShared(
        topics.takeIf { topicPage }, topicPage && topicsFailed, upload?.running == true, upload?.cancelling == true,
        view.transfer?.takeIf { it.id == active?.text("id") }, upload?.error?.value)
    val frame = AdminFrame(view, visible && app.canAdminister && app.env.visible, app.env.online, upload?.completed ?: 0,
        app.networkRevision, directory, transfer, shared)
    val binding = rememberScreenStore<AdminFrame, AdminIntent, AdminRequest>(
        model, frame, AdminFrame::requests, { request ->
            when (request) {
                is AdminRequest.Page -> model.load()
                is AdminRequest.People -> model.people(request.source)
                is AdminRequest.Channels -> model.channels(request.rows)
                is AdminRequest.Transfer -> model.transfer(request.row)
            }
            if (directory === request) prepared = true
        },
    ) { shown, intent ->
        if (shown.visible && shown.state.page == model.page) {
            when {
                intent == AdminIntent.ChooseExport -> if (model.canUpload) pick?.invoke()
                intent is AdminIntent.Role && directory is AdminRequest.People &&
                    (!prepared || directory.source.current == null || !directory.source.valid()) -> Unit
                !prepared && (intent is AdminIntent.EditMapping ||
                    intent == AdminIntent.StartImport) -> Unit
                else -> model.dispatch(intent)
            }
        }
    }
    val published by binding.state.collectAsState()
    return AdminPanel(app, view, frame.visible && model.canRefresh, frame.visible && model.enabled,
        published.shared, binding::dispatch)
}

@Composable
private fun rememberExportPicker(model: AdminSettings): () -> Unit {
    var pending by remember { mutableStateOf<Uri?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { pending = it }
    // 選択中に背面になっても、同じ訪問での復帰後に一度だけ受け付ける。
    val selected = pending?.takeIf { model.enabled }
    rememberScreenStore<Uri?, Nothing, Uri>(picker, selected, { setOfNotNull(it) }, { uri ->
        if (pending == uri) {
            pending = null
            model.dispatch(AdminIntent.Upload(uri.toString()))
        }
    }) { _, _ -> }
    return { picker.launch(arrayOf("application/zip", "application/x-zip-compressed")) }
}

private data class RoleCheck(val active: Boolean, val connection: Int, val denied: SettingsVisit?) {
    fun requests(): Set<RoleRead> = buildSet {
        if (active) add(RoleRead.Refresh(connection))
        if (denied != null) add(RoleRead.Leave(denied))
    }
}

private sealed interface RoleRead {
    data class Refresh(val connection: Int) : RoleRead
    data class Leave(val visit: SettingsVisit) : RoleRead
}

@Composable
fun ObserveAdminRole(app: Session, state: SettingsWindow, route: String, env: Environment) {
    val denied = state.overlay?.startsWith("admin") == true && (!app.canAdminister || route != "/settings")
    val role = RoleCheck(route == "/settings" && env.online && env.visible, app.networkRevision, if (denied) SettingsVisit(state) else null)
    rememberScreenStore<RoleCheck, Nothing, RoleRead>(state, role, RoleCheck::requests, { request ->
        when (request) {
            is RoleRead.Refresh -> if (app.scope.isActive) app.refreshAdmins()
            is RoleRead.Leave -> if (request.visit == SettingsVisit(state) && (!app.canAdminister || route != "/settings")) {
                state.overlay = null
            }
        }
    }) { _, _ -> }
}
