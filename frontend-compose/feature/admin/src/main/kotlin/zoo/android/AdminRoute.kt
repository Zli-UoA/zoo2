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
import zoo.*
import zoo.Row
import zoo.android.ui.*

@Composable
internal fun AdminRoute(page: AdminPage, app: Session, visible: Boolean, platform: ScreenPlatform, registry: ThemeTopicRegistry,
    topics: TopicRegistry?, users: List<Row>, channels: List<Row>, back: () -> Unit,
    navigate: (TopPage) -> Unit) =
    AdminRoute(page, app, visible, platform, registry, topics, remember(users) { DisplaySources(current = users) },
        channels, back, { true }, navigate)

@Composable
internal fun AdminRoute(page: AdminPage, app: Session, visible: Boolean, platform: ScreenPlatform, registry: ThemeTopicRegistry,
    topics: TopicRegistry?, users: DisplaySources<List<Row>>?, channels: List<Row>, back: () -> Unit,
    current: () -> Boolean, navigate: (TopPage) -> Unit) {
    if (!app.canAdminister) return
    key(app, page) {
        val scope = rememberCoroutineScope()
        val active by rememberUpdatedState(visible && app.env.visible)
        val here by rememberUpdatedState(current)
        val store = remember { AdminSettings(page, app, platform, registry, scope) { active && here() } }
        DisposableEffect(store) { onDispose(store::close) }
        val model = rememberAdminPanel(store, app, visible, platform, users, channels, topics, registry.failed.value)
        fun allowed() = active && here() && app.canAdminister
        AndroidShell(null, app.env.dark, { if (allowed()) navigate(it) }, app.env.locale, section = TopPage.Settings,
            settingsSurface = true) { colors ->
            AdminContent(model, colors) { if (allowed()) back() }
        }
    }
}

@Composable
private fun AdminContent(model: AdminPanel, colors: AndroidColors, back: () -> Unit) {
    val topics = model.shared.topics
    val app = model.app
    val page = model.page
    val mapping = page == AdminPage.Slack && model.state.mapping != null
    val goBack: () -> Unit = if (mapping) ({ model.dispatch(AdminIntent.ShowMapping(null)) }) else back
    if (mapping) androidx.activity.compose.BackHandler(enabled = LocalPageActive.current, onBack = goBack)
    SettingsFrame(page.title { app.t(it) }, colors, onBack = goBack, actions = {
        UiIconButton(UiIcon.Refresh, app.t("attachments.retry"), colors.foreground, { model.dispatch(AdminIntent.Refresh) }, enabled = model.canRefresh)
    }) {
        Text(app.t("settings.scopeWorkspace"), Modifier.padding(horizontal = SettingsDesign.inset), color = colors.secondary)
        val error = model.failure ?: when {
            page == AdminPage.Topics && model.shared.topicsFailed -> "common.writeError"
            !app.env.online -> "apps.actionError"
            else -> null
        }
        if (error != null) Text(app.t(error), Modifier.padding(horizontal = SettingsDesign.inset), color = colors.destructive)
        if (model.uploading) Text(app.t("slackImport.uploading"), Modifier.padding(horizontal = SettingsDesign.inset), color = colors.secondary)
        if (model.state.loading || model.state.writing) Text(app.t("common.loading"), Modifier.padding(horizontal = SettingsDesign.inset), color = colors.secondary)
        val data = model.state.data
        when (page) {
            AdminPage.Roles -> RoleList(model, colors)
            AdminPage.Topics -> if (topics != null) TopicEditor(model, colors, topics.topics)
            AdminPage.Slack -> SlackImportPanel(model, colors)
            AdminPage.SharedSip -> Unit // PhoneController が管理する専用画面。
            else -> if (data != null) when (data) {
                is AdminDocument.Defaults -> DefaultChannels(model, colors, data)
                is AdminDocument.Apps -> AppApproval(model, colors, data.apps)
                else -> LazyColumn(Modifier.fillMaxSize().imePadding(), contentPadding = PaddingValues(SettingsDesign.inset),
                    verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
                    when (data) {
                        is AdminDocument.Posting -> item {
                            Text(app.t("appPostingSettings.description"), color = colors.secondary)
                            AdminToggle(app.t("appPostingSettings.toggle"), data.enabled, colors, !model.busy) {
                                model.dispatch(AdminIntent.Posting(it))
                            }
                        }
                        is AdminDocument.Timeline -> item {
                            if (!data.canManage) {
                                Text(app.t("common.errors.forbidden"), color = colors.destructive)
                            } else {
                                val original = data.pattern
                                val pattern = model.state.pattern ?: original
                                Text(app.t("home.ruleHint"), color = colors.secondary)
                                LabeledField(app.t("home.channelRule"), pattern, colors, enabled = !model.busy) { model.dispatch(AdminIntent.Pattern(it)) }
                                if (pattern.length > 200) Text(app.t("common.errors.badRequest"), color = colors.destructive)
                                FormActions(model, colors, pattern != original && pattern.length <= 200, { model.dispatch(AdminIntent.Discard) }) {
                                    model.dispatch(AdminIntent.Save)
                                }
                            }
                        }
                        is AdminDocument.Integrations -> {
                            if (data.items.isEmpty()) item { Text(app.t("integrationStatus.empty"), color = colors.secondary) }
                            items(data.items) { integration -> IntegrationStatus(app, colors, integration) }
                        }
                        else -> Unit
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
    if (!LocalPageActive.current) return
    ZooDialog(colors, onDismissRequest = dismiss, title = { Text(title) }, text = { Text(description) },
        destructive = destructive, dismissButton = { DialogAction(app.t("common.cancel"), UiIcon.Close, click = dismiss) },
        confirmButton = { DialogAction(title, UiIcon.Check) { dismiss(); confirm() } })
}

@Composable
private fun FormActions(model: AdminPanel, colors: AndroidColors, valid: Boolean, cancel: () -> Unit, save: () -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(SettingsDesign.actionGap)) {
        TextAction(model.app.t("common.save"), colors, valid && !model.busy, icon = UiIcon.Save, click = save)
        TextAction(model.app.t("common.cancel"), colors, !model.busy, TextActionStyle.Neutral, icon = UiIcon.Close, click = cancel)
    }
}

@Composable
private fun RoleList(model: AdminPanel, colors: AndroidColors) {
    val app = model.app
    val roles = model.state.roles ?: return
    val admins = roles.admins
    var target by remember { mutableStateOf<Pair<AdminPerson, Boolean>?>(null) }
    val people = model.state.people
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(SettingsDesign.inset),
        verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
        items(people, key = { it.id }) { user ->
            val id = user.id
            val admin = id in admins
            Text(user.name + " · @" + user.username, color = colors.foreground, fontWeight = AndroidWeights.emphasis)
            Text(app.t(if (admin) "settings.admin" else "settings.member"), color = colors.secondary)
            TextAction(app.t(if (admin) "settings.removeAdmin" else "settings.makeAdmin"), colors,
                !model.busy && roles === app.roleSources.current && id !in roles.protected && (!admin || admins.size > 1),
                TextActionStyle.Neutral, icon = UiIcon.Person) { target = user to !admin }
        }
    }
    target?.let { (user, grant) ->
        AdminConfirm(app, colors, app.t(if (grant) "settings.makeAdmin" else "settings.removeAdmin"),
            app.t("settings.roleConfirm", "name" to user.name, "role" to app.t(if (grant) "settings.admin" else "settings.member")),
            !grant, { target = null }) { model.dispatch(AdminIntent.Role(user.id, grant)) }
    }
}

@Composable
private fun DefaultChannels(model: AdminPanel, colors: AndroidColors, data: AdminDocument.Defaults) {
    val app = model.app
    val channels = data.channels
    val original = data.selected
    val selected = model.state.selected ?: original
    Column(Modifier.fillMaxSize().padding(SettingsDesign.inset)) {
        Text(app.t("defaultChannels.description"), color = colors.secondary)
        if (channels.isEmpty()) Text(app.t("defaultChannels.empty"), color = colors.secondary)
        if (selected.size >= 100) Text(app.t("defaultChannels.limit"), color = colors.secondary)
        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(SettingsDesign.segmentGap)) {
            itemsIndexed(channels, key = { _, channel -> channel.id }) { index, channel ->
                val id = channel.id
                val enabled = !model.busy && (id in selected || selected.size < 100)
                LabeledRow("#" + channel.name, null, colors,
                    Modifier.settingsSegment(colors, first = index == 0, last = index == channels.lastIndex)
                        .toggleable(id in selected, enabled = enabled, role = Role.Checkbox) {
                            model.dispatch(AdminIntent.CheckChannel(id, it))
                        }.heightIn(min = SettingsDesign.rowHeight),
                    titleWeight = AndroidWeights.label) { Checkbox(id in selected, null, enabled = enabled) }
            }
        }
        FormActions(model, colors, selected != original, { model.dispatch(AdminIntent.Discard) }) {
            model.dispatch(AdminIntent.Save)
        }
    }
}

@Composable
private fun TopicEditor(model: AdminPanel, colors: AndroidColors, original: List<ThemeTopic>) {
    val app = model.app
    val draft = model.state.topics ?: TopicDraft(original, original)
    fun edit(value: List<ThemeTopic>?) {
        model.dispatch(if (value == null) AdminIntent.Discard else AdminIntent.Topics(original, value))
    }
    val conflict = draft.base != original
    val rows = draft.rows
    val valid = draft.valid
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
            model.dispatch(AdminIntent.Save)
        }
    }
}

@Composable
private fun AppApproval(model: AdminPanel, colors: AndroidColors, apps: List<AdminApp>) {
    val app = model.app
    val selected = model.state.selectedApp
    var disable by remember(selected) { mutableStateOf(false) }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(SettingsDesign.inset),
        verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
        item { Text(app.t("appConsole.install.approvalHelp"), color = colors.secondary) }
        if (apps.isEmpty()) item { Text(app.t("apps.ui.empty"), color = colors.secondary) }
        items(apps, key = { it.id }) { row ->
            val id = row.id
            LabeledRow(row.name, app.t("apps.status." + row.status), colors,
                Modifier.settingsSegment(colors)
                    .clickable(enabled = !model.busy, role = Role.Button) { model.dispatch(AdminIntent.ShowApp(row)) }
                    .heightIn(min = SettingsDesign.rowHeight), titleWeight = AndroidWeights.label) {
                UiGlyph(UiIcon.ExpandMore, colors.secondary)
            }
            if (selected != null && selected.id == id) {
                val scopes = selected.scopes
                Text(selected.description, color = colors.foreground)
                Text(app.t("apps.transport") + " · " + selected.transport, color = colors.foreground)
                if (selected.eventUrl != null) {
                    Text(app.t("apps.eventEndpoint"), color = colors.secondary)
                    Text(selected.eventUrl, color = colors.foreground)
                }
                val redirects = selected.redirects
                if (redirects.isNotEmpty()) {
                    Text(app.t("appConsole.permissions.redirectUris"), color = colors.secondary)
                    redirects.forEach { Text(it, color = colors.foreground) }
                }
                Text(scopes.joinToString(", "), color = colors.secondary)
                if ("messages:read.addressed" in scopes) Text(app.t("appConsole.install.warning_addressed"), color = colors.secondary)
                if ("messages:write.unjoined" in scopes) Text(app.t("appConsole.install.warning_unjoined"), color = colors.secondary)
                if (selected.workspaceCommands) Text(app.t("appConsole.install.warning_workspaceCommands"), color = colors.secondary)
                if (selected.standard) Text(app.t("appConsole.standard.approvalHelp"), color = colors.secondary)
                if (selected.canManage && selected.status == "pending") {
                    TextAction(app.t("appConsole.install.approve", "revision" to selected.revision), colors,
                        !model.busy, icon = UiIcon.Check) { model.dispatch(AdminIntent.App(selected, install = true)) }
                }
                if (selected.canManage && selected.status != "disabled") {
                    TextAction(app.t("apps.disable"), colors, !model.busy, TextActionStyle.Plain, icon = UiIcon.Close) { disable = true }
                }
            }
        }
    }
    if (disable && selected != null) AdminConfirm(app, colors, app.t("apps.disable"), selected.name + "\n" +
        app.t(if (selected.standard) "appConsole.standard.disableHelp" else "apps.ui.disableHelp"),
        true, { disable = false }) { model.dispatch(AdminIntent.App(selected, install = false)) }
}

@Composable
private fun IntegrationStatus(app: Session, colors: AndroidColors, row: Integration) {
    fun label(key: String) = app.t("integrationStatus.$key")
    Text(row.name, color = colors.foreground, fontWeight = AndroidWeights.emphasis)
    Text(label("service") + " · " + label(if (row.enabled) "enabled" else "disabled"), color = colors.secondary)
    Text(label("configuration") + " · " + label(if (row.configured) "configured" else "unconfigured"), color = colors.secondary)
    Text(label("worker") + " · " + label(row.worker), color = colors.secondary)
    if (row.id == "slack") {
        val due = when {
            row.due == null -> label("queueUnavailable")
            row.capped -> app.t("integrationStatus.queueMore", "limit" to row.due)
            else -> row.due
        }
        Text(label("queueDue") + " · " + due, color = colors.foreground)
        Text(label("slackQueueDescription"), color = colors.secondary)
    }
}
