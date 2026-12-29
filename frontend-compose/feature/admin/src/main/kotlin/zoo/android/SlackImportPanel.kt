package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.android.ui.*

@Composable
internal fun SlackImportPanel(model: AdminPanel, colors: AndroidColors) {
    val app = model.app
    val history = (model.state.data as? AdminDocument.Slack)?.jobs.orEmpty()
    val current = model.current
    val jobs = if (current != null && history.none { it.id == current.id }) listOf(current) + history else history
    val export = model.state.mapping
    if (export != null) {
        key(export.id) { MappingEditor(model, colors, export) { model.dispatch(AdminIntent.ShowMapping(null)) } }
        return
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(SettingsDesign.inset),
        verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
        item {
            TextAction(app.t("slackImport.chooseFile"), colors, !model.busy &&
                jobs.none { it.status in setOf("uploading", "analyzing") }, icon = UiIcon.Upload) {
                model.dispatch(AdminIntent.ChooseExport)
            }
            Text(app.t("slackImport.history"), color = colors.secondary)
        }
        items(jobs, key = { it.id }) { job ->
            val status = job.status
            val name = job.name
            val source = job.source
            var confirm by remember(job) { mutableStateOf(false) }
            Text(if (source) name else app.t("slackImport.runTitle", "name" to name), color = colors.foreground,
                fontWeight = AndroidWeights.emphasis)
            Text(app.t("slackImport.status.$status") + " · " + job.created, color = colors.secondary)
            if (!source) {
                for ((kind, progress) in job.progress) {
                    Text(app.t(if (kind == "messages") "slackImport.progressMessages" else "slackImport.progressFiles",
                        "done" to progress.first, "total" to progress.second), color = colors.secondary)
                }
            }
            if (status == "failed") Text(job.error, color = colors.destructive)
            if (job.canMap) {
                TextAction(app.t("slackImport.title"), colors, !model.busy, icon = UiIcon.Download) { model.dispatch(AdminIntent.ShowMapping(job)) }
            }
            if (job.canFetch) {
                TextAction(app.t("slackImport.fetchFiles"), colors, !model.busy, icon = UiIcon.Download) {
                    model.dispatch(AdminIntent.FetchFiles(job))
                }
            }
            if (job.canCancel) {
                val label = app.t(if (source) "slackImport.cancel" else "slackImport.dismiss")
                val sending = status == "uploading" && current?.id == job.id
                val canCancel = sending && model.canRefresh && !model.cancelling
                TextAction(label, colors, !model.busy || canCancel, TextActionStyle.Plain, icon = if (source) UiIcon.Delete else UiIcon.Archive) {
                    confirm = true
                }
                if (confirm) AdminConfirm(app, colors, label,
                    if (source) name + "\n" + app.t("slackImport.cancelDescription") else name, source, { confirm = false }) {
                    model.dispatch(AdminIntent.Cancel(job))
                }
            }
        }
    }
}

@Composable
private fun MappingEditor(model: AdminPanel, colors: AndroidColors, export: SlackJob, close: () -> Unit) {
    val app = model.app
    val sources = export.channels
    val drafts = model.state.drafts
    val enabled = !model.busy
    val creates = drafts.values.filter { it.name != null }
    val allArchive = creates.isNotEmpty() && creates.all { it.archive }
    Column(Modifier.fillMaxSize().imePadding().padding(SettingsDesign.inset)) {
        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
            item {
                Text(export.name, color = colors.foreground)
                Text(app.t("slackImport.summary", "channels" to sources.size.toString(),
                    "users" to export.userCount), color = colors.secondary)
                EqualWidthActionGroup {
                    TextAction(app.t("slackImport.bulkCreate"), colors, enabled, TextActionStyle.Outlined, icon = UiIcon.Add) {
                        model.dispatch(AdminIntent.CreateAll)
                    }
                    TextAction(app.t("slackImport.bulkSkip"), colors, enabled, TextActionStyle.Outlined, icon = UiIcon.Close) {
                        model.dispatch(AdminIntent.SkipAll)
                    }
                }
                AdminToggle(app.t("slackImport.bulkArchive"), allArchive, colors, enabled && creates.isNotEmpty()) { archive ->
                    model.dispatch(AdminIntent.ArchiveAll(archive))
                }
            }
            items(sources, key = { it.id }) { source ->
                val id = source.id
                val name = source.name
                val draft = drafts[id] ?: Mapping()
                val targets = model.state.targets.forSource(source)
                fun edit(value: Mapping) = model.dispatch(AdminIntent.EditMapping(id, value))
                Text("#$name" + if (source.isPrivate) " · " + app.t("slackImport.private") else "",
                    color = colors.foreground, fontWeight = AndroidWeights.emphasis)
                Text(app.t("slackImport.channelStats", "messages" to source.messages,
                    "members" to source.members), color = colors.secondary)
                if (source.deleted != null) Text(app.t("slackImport.deletedTarget",
                    "name" to source.deleted), color = colors.secondary)
                val fixed = source.fixed
                if (fixed != null) Text(app.t(when (source.importKind) {
                    "created" -> "slackImport.importedToCreated"
                    "existing" -> "slackImport.importedToExisting"
                    else -> "slackImport.importedTo"
                }, "name" to fixed.name, "date" to source.importedAt), color = colors.secondary)
                Column(Modifier.selectableGroup()) {
                    ImportChoice(app.t("slackImport.actionSkip"), draft == Mapping(), enabled, colors) { edit(Mapping()) }
                    if (source.canCreate) ImportChoice(app.t("slackImport.actionCreate"), draft.name != null, enabled, colors) {
                        edit(Mapping(name = source.suggested))
                    }
                    if (targets.isNotEmpty()) ImportChoice(app.t("slackImport.actionExisting"), draft.target != null, enabled, colors) {
                        edit(Mapping(target = targets.first().id))
                    }
                }
                if (draft.name != null) {
                    LabeledField(app.t("slackImport.channelName", "name" to name), draft.name, colors, enabled = enabled) {
                        edit(draft.copy(name = it))
                    }
                    if (draft.name.isBlank()) Text(app.t("common.errors.badRequest"), color = colors.destructive)
                    AdminToggle(app.t("slackImport.archive"), draft.archive, colors, enabled) { edit(draft.copy(archive = it)) }
                }
                if (draft.target != null) {
                    var query by remember { mutableStateOf("") }
                    LabeledField(app.t("slackImport.targetChannel", "name" to name), query, colors, enabled = enabled) { query = it }
                    Column(Modifier.selectableGroup()) {
                        matchingChannels(targets, draft.target, query, enabled).forEach { target ->
                            ImportChoice("#" + target.name, draft.target == target.id, enabled, colors) {
                                edit(Mapping(target = target.id))
                            }
                        }
                    }
                }
            }
        }
        ConfirmationActions {
            TextAction(app.t("common.cancel"), colors, enabled, TextActionStyle.Neutral, icon = UiIcon.Close, click = close)
            TextAction(app.tCount("slackImport.start", drafts.size), colors,
                enabled && drafts.isNotEmpty() && creates.none { it.name.isNullOrBlank() }, icon = UiIcon.Download) {
                model.dispatch(AdminIntent.StartImport)
            }
        }
    }
}

@Composable
private fun ImportChoice(label: String, selected: Boolean, enabled: Boolean, colors: AndroidColors, choose: () -> Unit) {
    LabeledRow(label, null, colors, Modifier.selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = { if (!selected) choose() })) {
        if (selected) UiGlyph(UiIcon.Check, colors.foreground)
    }
}

private class TargetFilter(val channels: List<AdminChannel>, val selected: String, val query: String)

@Composable
private fun matchingChannels(
    channels: List<AdminChannel>, selected: String, query: String, enabled: Boolean,
): List<AdminChannel> {
    var shown by remember { mutableStateOf(emptyList<AdminChannel>()) }
    val filter = remember(channels, selected, query) { TargetFilter(channels, selected, query) }
    rememberScreenStore<TargetFilter?, Nothing, TargetFilter>(
        Unit, filter.takeIf { enabled }, { setOfNotNull(it) }, { request ->
            shown = withContext(Dispatchers.Default) {
                val selection = request.channels.firstOrNull { it.id == request.selected }
                (listOfNotNull(selection) + request.channels.asSequence().filter {
                    it.id != request.selected && it.name.contains(request.query, true)
                }.take(10).toList()).take(10)
            }
        },
    ) { _, _ -> }
    return shown
}
