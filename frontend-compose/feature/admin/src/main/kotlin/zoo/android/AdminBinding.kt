package zoo.android

import zoo.TopicRegistry
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.*
import kotlinx.coroutines.isActive
import zoo.Environment
import zoo.Row
import zoo.Session
import zoo.android.ui.AdminPage

private sealed interface AdminRequest {
    data class Page(val revision: Int, val completed: Int, val connection: Int) : AdminRequest
    class People(val rows: List<Row>) : AdminRequest
    class Channels(val rows: List<Row>) : AdminRequest
}

private data class AdminFrame(
    val state: AdminState, val visible: Boolean, val online: Boolean, val completed: Int, val connection: Int,
    val directory: AdminRequest?, val shared: AdminShared,
) {
    fun requests(): Set<AdminRequest> = buildSet {
        if (!visible) return@buildSet
        if (online) add(AdminRequest.Page(state.revision, completed, connection))
        if (directory != null) add(directory)
    }
}

internal data class AdminShared(
    val admins: Set<String>?, val protectedAdmins: Set<String>, val topics: TopicRegistry?, val topicsFailed: Boolean,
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
    topics: TopicRegistry?, users: List<Row>, channels: List<Row>, state: SettingsWindow, back: () -> Unit,
) {
    val visit = SettingsVisit(state)
    key(visit) {
        AdminRoute(page, app, visible, platform, registry, topics, users, channels, back,
            current = { visit.current(state) && state.overlay == page.id }, navigate = state::navigateTab)
    }
}

@Composable
internal fun rememberAdminPanel(
    model: AdminSettings, app: Session, visible: Boolean, platform: ScreenPlatform, users: List<Row>, channels: List<Row>,
    topics: TopicRegistry?, topicsFailed: Boolean,
): AdminPanel {
    val view by model.state.collectAsState()
    val upload = platform.slackUpload.takeIf { model.page == AdminPage.Slack }
    // 再描画のたびに全行をハッシュ化しない。ディレクトリの差し替え時だけ再変換する。
    val directory = when (model.page) {
        AdminPage.Roles -> remember(users) { AdminRequest.People(users) }
        AdminPage.Slack -> remember(channels) { AdminRequest.Channels(channels) }
        else -> null
    }
    var prepared by remember(directory) { mutableStateOf(directory == null) }
    val pick = if (model.page == AdminPage.Slack) rememberExportPicker(model) else null
    val roles = model.page == AdminPage.Roles
    val topicPage = model.page == AdminPage.Topics
    val shared = AdminShared(if (roles) app.admins else null, if (roles) app.protectedAdmins else emptySet(),
        topics.takeIf { topicPage }, topicPage && topicsFailed, upload?.running == true, upload?.cancelling == true,
        upload?.current?.slackJob(), upload?.error?.value)
    val frame = AdminFrame(view, visible && app.canAdminister && app.env.visible, app.env.online, upload?.completed ?: 0,
        app.networkRevision, directory, shared)
    val binding = rememberScreenStore<AdminFrame, AdminIntent, AdminRequest>(
        model, frame, AdminFrame::requests, { request ->
            when (request) {
                is AdminRequest.Page -> model.load()
                is AdminRequest.People -> model.people(request.rows)
                is AdminRequest.Channels -> model.channels(request.rows)
            }
            if (directory === request) prepared = true
        },
    ) { shown, intent ->
        if (shown.visible && shown.state.page == model.page) {
            when {
                intent == AdminIntent.ChooseExport -> if (model.canUpload) pick?.invoke()
                !prepared && (intent is AdminIntent.Role || intent is AdminIntent.EditMapping ||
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
