package zoo.android

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.semantics.Role
import kotlinx.serialization.json.*
import zoo.*
import zoo.Row
import zoo.android.ui.*

@Composable
internal fun AdminRoute(page: AdminPage, app: Session, visible: Boolean, platform: AndroidPlatform, registry: ThemeTopicRegistry,
    topics: TopicRegistry?, users: List<Row>, channels: List<Row>, back: () -> Unit, navigate: (TopPage) -> Unit) {
    if (!app.canAdminister || (page == AdminPage.Timeline && !app.env.homeVisible)) return
    val scope = rememberCoroutineScope()
    val model = remember(app, page) { AdminSettings(page, app, platform, registry, scope) }
    val active = app.env.online && visible
    LaunchedEffect(model, active, model.revision, model.upload?.completed) { if (active) model.load() }
    AndroidShell(null, app.env.dark, navigate, app.env.locale, section = TopPage.Settings, settingsSurface = true) { colors ->
        AdminContent(model, colors, topics, registry.failed.value, users, back) {
            SlackImportPanel(model, colors, platform, channels)
        }
    }
}

@Composable
internal fun AdminContent(model: AdminSettings, colors: AndroidColors, topics: TopicRegistry?, topicsFailed: Boolean,
    users: List<Row>, back: () -> Unit, slack: @Composable () -> Unit) {
    val app = model.app
    val page = model.page
    val mapping = page == AdminPage.Slack && model.mapping != null
    val goBack: () -> Unit = if (mapping) ({ model.selectedImport = null }) else back
    if (mapping) androidx.activity.compose.BackHandler(onBack = goBack)
    SettingsFrame(page.title { app.t(it) }, colors, onBack = goBack, actions = {
        UiIconButton(UiIcon.Refresh, app.t("attachments.retry"), colors.foreground, model::refresh, enabled = model.canRefresh)
    }) {
        Text(app.t("settings.scopeWorkspace"), Modifier.padding(horizontal = SettingsDesign.inset), color = colors.secondary)
        val error = model.failure ?: when {
            page == AdminPage.Topics && topicsFailed -> "common.writeError"
            !app.env.online -> "apps.actionError"
            else -> null
        }
        if (error != null) Text(app.t(error), Modifier.padding(horizontal = SettingsDesign.inset), color = colors.destructive)
        if (model.upload?.running == true) Text(app.t("slackImport.uploading"), Modifier.padding(horizontal = SettingsDesign.inset), color = colors.secondary)
        if (model.loading || model.writing) Text(app.t("common.loading"), Modifier.padding(horizontal = SettingsDesign.inset), color = colors.secondary)
        val data = model.data
        when (page) {
            AdminPage.Roles -> RoleList(model, colors, users)
            AdminPage.Topics -> if (topics != null) TopicEditor(model, colors, topics.topics)
            AdminPage.Slack -> slack()
            AdminPage.SharedSip -> Unit // PhoneController が管理する専用画面。
            else -> if (data != null) when (page) {
                AdminPage.Defaults -> DefaultChannels(model, colors, data.jsonObject)
                AdminPage.Apps -> AppApproval(model, colors, data.rows())
                else -> LazyColumn(Modifier.fillMaxSize().imePadding(), contentPadding = PaddingValues(SettingsDesign.inset),
                    verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
                    when (page) {
                        AdminPage.Posting -> item {
                            Text(app.t("appPostingSettings.description"), color = colors.secondary)
                            AdminToggle(app.t("appPostingSettings.toggle"), data.jsonObject.flag("unjoined_posts_enabled"), colors, !model.busy) {
                                model.save(obj("unjoined_posts_enabled" to it))
                            }
                        }
                        AdminPage.Timeline -> item {
                            if (!data.jsonObject.flag("can_manage")) {
                                Text(app.t("common.errors.forbidden"), color = colors.destructive)
                            } else {
                                val original = data.jsonObject.text("ltl_channel_pattern")
                                var pattern by remember(original) { mutableStateOf(original) }
                                Text(app.t("home.ruleHint"), color = colors.secondary)
                                LabeledField(app.t("home.channelRule"), pattern, colors, enabled = !model.busy) { pattern = it }
                                if (pattern.length > 200) Text(app.t("common.errors.badRequest"), color = colors.destructive)
                                FormActions(model, colors, pattern != original && pattern.length <= 200, { pattern = original }) {
                                    model.save(obj("ltl_channel_pattern" to pattern))
                                }
                            }
                        }
                        AdminPage.Integrations -> {
                            if (data.rows().isEmpty()) item { Text(app.t("integrationStatus.empty"), color = colors.secondary) }
                            items(data.rows()) { integration -> IntegrationStatus(app, colors, integration) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun AdminToggle(title: String, value: Boolean, colors: AndroidColors, enabled: Boolean, change: (Boolean) -> Unit) {
    LabeledRow(title, null, colors, Modifier.settingsSegment(colors)
        .toggleable(value, enabled = enabled, role = Role.Switch, onValueChange = change)
        .heightIn(min = SettingsDesign.rowHeight), titleWeight = AndroidWeights.label) {
        SettingsSwitch(value, onCheckedChange = null, enabled = enabled)
    }
}

@Composable
internal fun AdminConfirm(app: Session, colors: AndroidColors, title: String, description: String,
    destructive: Boolean, dismiss: () -> Unit, confirm: () -> Unit) {
    ZooDialog(colors, onDismissRequest = dismiss, title = { Text(title) }, text = { Text(description) },
        destructive = destructive, dismissButton = { DialogAction(app.t("common.cancel"), UiIcon.Close, click = dismiss) },
        confirmButton = { DialogAction(title, UiIcon.Check) { dismiss(); confirm() } })
}

@Composable
private fun FormActions(model: AdminSettings, colors: AndroidColors, valid: Boolean, cancel: () -> Unit, save: () -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap)) {
        TextAction(model.app.t("common.save"), colors, valid && !model.busy, icon = UiIcon.Save, click = save)
        TextAction(model.app.t("common.cancel"), colors, !model.busy, TextActionStyle.Neutral, icon = UiIcon.Close, click = cancel)
    }
}

@Composable
private fun RoleList(model: AdminSettings, colors: AndroidColors, users: List<Row>) {
    val app = model.app
    val admins = app.admins ?: return
    var target by remember { mutableStateOf<Pair<Row, Boolean>?>(null) }
    val people = remember(users) { users.filterNot { it.flag("is_bot") || it.flag("is_deactivated") }.sortedBy(::author) }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(SettingsDesign.inset),
        verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
        items(people, key = { it.text("id") }) { user ->
            val id = user.text("id")
            val admin = id in admins
            Text(author(user) + " · @" + user.text("user_name"), color = colors.foreground, fontWeight = AndroidWeights.emphasis)
            Text(app.t(if (admin) "settings.admin" else "settings.member"), color = colors.secondary)
            TextAction(app.t(if (admin) "settings.removeAdmin" else "settings.makeAdmin"), colors,
                !model.busy && id !in app.protectedAdmins && (!admin || admins.size > 1),
                TextActionStyle.Neutral, icon = UiIcon.Person) { target = user to !admin }
        }
    }
    target?.let { (user, grant) ->
        AdminConfirm(app, colors, app.t(if (grant) "settings.makeAdmin" else "settings.removeAdmin"),
            app.t("settings.roleConfirm", "name" to author(user), "role" to app.t(if (grant) "settings.admin" else "settings.member")),
            !grant, { target = null }) { model.execute { app.changeAdmin(user.text("id"), grant) } }
    }
}

@Composable
private fun DefaultChannels(model: AdminSettings, colors: AndroidColors, data: Row) {
    val app = model.app
    val channels = remember(data) { data.array("channels").rows() }
    val original = remember(data) { data.array("channel_ids").map { it.jsonPrimitive.content }.toSet()
        .intersect(channels.map { it.text("id") }.toSet()) }
    var selected by remember(original) { mutableStateOf(original) }
    Column(Modifier.fillMaxSize().padding(SettingsDesign.inset)) {
        Text(app.t("defaultChannels.description"), color = colors.secondary)
        if (channels.isEmpty()) Text(app.t("defaultChannels.empty"), color = colors.secondary)
        if (selected.size >= 100) Text(app.t("defaultChannels.limit"), color = colors.secondary)
        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(SettingsDesign.segmentGap)) {
            itemsIndexed(channels, key = { _, channel -> channel.text("id") }) { index, channel ->
                val id = channel.text("id")
                val enabled = !model.busy && (id in selected || selected.size < 100)
                LabeledRow("#" + channel.text("channel_name"), null, colors,
                    Modifier.settingsSegment(colors, first = index == 0, last = index == channels.lastIndex)
                        .toggleable(id in selected, enabled = enabled, role = Role.Checkbox) {
                            selected = if (it) selected + id else selected - id
                        }.heightIn(min = SettingsDesign.rowHeight),
                    titleWeight = AndroidWeights.label) { Checkbox(id in selected, null, enabled = enabled) }
            }
        }
        FormActions(model, colors, selected != original, { selected = original }) {
            model.save(obj("channel_ids" to JsonArray(selected.map(::JsonPrimitive))))
        }
    }
}

@Composable
private fun TopicEditor(model: AdminSettings, colors: AndroidColors, original: List<ThemeTopic>) {
    val app = model.app
    var base by remember { mutableStateOf<List<ThemeTopic>?>(null) }
    var draft by remember { mutableStateOf<List<ThemeTopic>?>(null) }
    fun edit(value: List<ThemeTopic>?) {
        base = if (value == null) null else base ?: original
        draft = value
    }
    val conflict = base != null && base != original
    val rows = draft ?: original
    val valid = rows.map { it.prefix }.distinct().size == rows.size && rows.all {
        it.prefix.isNotBlank() && it.prefix.length <= 80 && it.name.isNotBlank() && it.name.trim().length <= 80
    }
    Column(Modifier.fillMaxSize().imePadding().padding(SettingsDesign.inset)) {
        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
            item { Text(app.t("themeTopics.description"), color = colors.secondary) }
            items(rows.size) { index ->
                val row = rows[index]
                fun replace(value: ThemeTopic) { edit(rows.toMutableList().apply { set(index, value) }) }
                LabeledField(app.t("themeTopics.prefix"), row.prefix, colors, enabled = !model.busy) { replace(row.copy(prefix = it)) }
                LabeledField(app.t("themeTopics.displayName"), row.name, colors, enabled = !model.busy) { replace(row.copy(name = it)) }
                FlowRow {
                    for (offset in listOf(-1, 1)) {
                        val next = index + offset
                        UiIconButton(UiIcon.ExpandMore, app.t(if (offset < 0) "androidTabs.up" else "androidTabs.down",
                            "title" to row.name), colors.foreground,
                            { edit(rows.toMutableList().apply { add(next, removeAt(index)) }) },
                            enabled = !model.busy && next in rows.indices,
                            modifier = if (offset < 0) Modifier.rotate(180f) else Modifier)
                    }
                    TextAction(app.t("themeTopics.remove"), colors, !model.busy, TextActionStyle.Plain, icon = UiIcon.Delete) {
                        edit(rows.toMutableList().apply { removeAt(index) })
                    }
                }
            }
            item {
                TextAction(app.t("themeTopics.add"), colors, !model.busy, TextActionStyle.Neutral, icon = UiIcon.Add) {
                    edit(rows + ThemeTopic("", ""))
                }
            }
        }
        if (!valid) Text(app.t("themeTopics.invalid"), color = colors.destructive)
        if (conflict) Text(app.t("common.errors.conflict"), color = colors.destructive)
        FormActions(model, colors, valid && !conflict && rows != original, { edit(null) }) {
            model.save(obj("topics" to JsonArray(rows.map { obj("prefix" to it.prefix, "name" to it.name.trim()) }))) { edit(null) }
        }
    }
}

@Composable
private fun AppApproval(model: AdminSettings, colors: AndroidColors, apps: List<Row>) {
    val app = model.app
    var selectedId by remember(apps) { mutableStateOf<String?>(null) }
    val selected = apps.firstOrNull { it.text("id") == selectedId }
    var disable by remember(selected) { mutableStateOf(false) }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(SettingsDesign.inset),
        verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
        item { Text(app.t("appConsole.install.approvalHelp"), color = colors.secondary) }
        if (apps.isEmpty()) item { Text(app.t("apps.ui.empty"), color = colors.secondary) }
        items(apps, key = { it.text("id") }) { row ->
            val id = row.text("id")
            LabeledRow(row.text("name"), app.t("apps.status." + row.text("status")), colors,
                Modifier.settingsSegment(colors)
                    .clickable(enabled = !model.busy, role = Role.Button) { selectedId = if (selectedId == id) null else id }
                    .heightIn(min = SettingsDesign.rowHeight), titleWeight = AndroidWeights.label) {
                UiGlyph(UiIcon.ExpandMore, colors.secondary)
            }
            if (selected != null && selected.text("id") == id) {
                val manifest = selected.nested("manifest")
                val scopes = manifest.array("scopes").map { it.jsonPrimitive.content }
                Text(selected.text("description"), color = colors.foreground)
                Text(app.t("apps.transport") + " · " + manifest.text("transport"), color = colors.foreground)
                if (manifest.present("event_url")) {
                    Text(app.t("apps.eventEndpoint"), color = colors.secondary)
                    Text(manifest.text("event_url"), color = colors.foreground)
                }
                val redirects = manifest.array("redirect_uris")
                if (redirects.isNotEmpty()) {
                    Text(app.t("appConsole.permissions.redirectUris"), color = colors.secondary)
                    redirects.forEach { Text(it.jsonPrimitive.content, color = colors.foreground) }
                }
                Text(scopes.joinToString(", "), color = colors.secondary)
                if ("messages:read.addressed" in scopes) Text(app.t("appConsole.install.warning_addressed"), color = colors.secondary)
                if ("messages:write.unjoined" in scopes) Text(app.t("appConsole.install.warning_unjoined"), color = colors.secondary)
                if (manifest.text("command_availability") == "workspace") Text(app.t("appConsole.install.warning_workspaceCommands"), color = colors.secondary)
                if (selected.present("system_key")) Text(app.t("appConsole.standard.approvalHelp"), color = colors.secondary)
                if (selected.flag("can_manage") && selected.text("status") == "pending") {
                    TextAction(app.t("appConsole.install.approve", "revision" to selected.text("revision")), colors,
                        !model.busy, icon = UiIcon.Check) { model.appAction(selected, "install") }
                }
                if (selected.flag("can_manage") && selected.text("status") != "disabled") {
                    TextAction(app.t("apps.disable"), colors, !model.busy, TextActionStyle.Plain, icon = UiIcon.Close) { disable = true }
                }
            }
        }
    }
    if (disable && selected != null) AdminConfirm(app, colors, app.t("apps.disable"), selected.text("name") + "\n" +
        app.t(if (selected.present("system_key")) "appConsole.standard.disableHelp" else "apps.ui.disableHelp"),
        true, { disable = false }) { model.appAction(selected, "disable") }
}

@Composable
private fun IntegrationStatus(app: Session, colors: AndroidColors, row: Row) {
    fun label(key: String) = app.t("integrationStatus.$key")
    Text(row.text("name"), color = colors.foreground, fontWeight = AndroidWeights.emphasis)
    Text(label("service") + " · " + label(if (row.flag("enabled")) "enabled" else "disabled"), color = colors.secondary)
    Text(label("configuration") + " · " + label(if (row.flag("configured")) "configured" else "unconfigured"), color = colors.secondary)
    Text(label("worker") + " · " + label(row.text("worker_mode")), color = colors.secondary)
    if (row.text("id") == "slack") {
        val queue = row.nested("queue")
        val due = when {
            queue.isEmpty() -> label("queueUnavailable")
            queue.flag("capped") -> app.t("integrationStatus.queueMore", "limit" to queue.text("due"))
            else -> queue.text("due")
        }
        Text(label("queueDue") + " · " + due, color = colors.foreground)
        Text(label("slackQueueDescription"), color = colors.secondary)
    }
}

@Composable
internal fun ObserveAdminRole(app: Session, state: ConnectedScreenState, route: String, env: Environment) {
    val active = route == "/settings" && env.online && env.visible
    LaunchedEffect(app, active) {
        if (active) app.refreshAdmins()
    }
    val forbidden = state.overlay?.startsWith("admin") == true && (!app.canAdminister || route != "/settings")
    LaunchedEffect(state, forbidden, env.homeVisible) {
        if (forbidden) state.overlay = null
        else if (!env.homeVisible && state.overlay == AdminPage.Timeline.id) state.overlay = "admin"
    }
}
