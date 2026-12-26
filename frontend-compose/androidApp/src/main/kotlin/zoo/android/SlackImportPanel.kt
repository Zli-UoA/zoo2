package zoo.android

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import io.ktor.http.encodeURLParameter
import kotlinx.serialization.json.*
import zoo.*
import zoo.Row
import zoo.android.ui.*

@Composable
internal fun SlackImportPanel(model: AdminSettings, colors: AndroidColors, platform: AndroidPlatform, channels: List<Row>) {
    val app = model.app
    var pending by remember { mutableStateOf<Uri?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { pending = it }
    LaunchedEffect(pending, model.enabled) {
        if (model.enabled) pending?.let { uri ->
            pending = null
            platform.uploadSlackExport(app, uri)
        }
    }
    val history = model.data?.jsonObject?.array("imports")?.rows().orEmpty()
    val upload = platform.slackUpload
    val current = upload.current
    val jobs = if (current != null && history.none { it.text("id") == current.text("id") }) listOf(current) + history else history
    val export = model.mapping
    if (export != null) {
        key(model.selectedImport) { MappingEditor(model, colors, export, channels) { model.selectedImport = null } }
        return
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(SettingsDesign.inset),
        verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
        item {
            TextAction(app.t("slackImport.chooseFile"), colors, !model.busy &&
                jobs.none { it.text("status") in setOf("uploading", "analyzing") }, icon = UiIcon.Upload) {
                picker.launch(arrayOf("application/zip", "application/x-zip-compressed"))
            }
            Text(app.t("slackImport.history"), color = colors.secondary)
        }
        items(jobs, key = { it.text("id") }) { job ->
            val status = job.text("status")
            val name = job.text("file_name")
            val source = !job.present("source_id")
            val path = "$slackImports/${job.text("id").encodeURLParameter()}"
            var confirm by remember { mutableStateOf(false) }
            Text(if (source) name else app.t("slackImport.runTitle", "name" to name), color = colors.foreground,
                fontWeight = AndroidWeights.emphasis)
            Text(app.t("slackImport.status.$status") + " · " + job.text("created_at"), color = colors.secondary)
            if (!source) {
                for (kind in listOf("messages", "files")) {
                    Text(app.t(if (kind == "messages") "slackImport.progressMessages" else "slackImport.progressFiles",
                        "done" to job.text("processed_$kind"), "total" to job.text("total_$kind")), color = colors.secondary)
                }
            }
            if (status == "failed") Text(job.text("error"), color = colors.destructive)
            if (status == "ready" && source) {
                TextAction(app.t("slackImport.title"), colors, !model.busy, icon = UiIcon.Download) { model.selectedImport = job.text("id") }
            }
            if (status == "completed" && listOf("pending_files", "failed_files", "skipped_files").any { (job.text(it).toLongOrNull() ?: 0) > 0 }) {
                TextAction(app.t("slackImport.fetchFiles"), colors, !model.busy, icon = UiIcon.Download) {
                    model.execute { app.api.request("$path/fetch-files", "POST"); model.refresh() }
                }
            }
            if (status == "failed" || (source && status in setOf("uploading", "ready"))) {
                val label = app.t(if (source) "slackImport.cancel" else "slackImport.dismiss")
                val sending = status == "uploading" && current?.text("id") == job.text("id")
                val canCancel = sending && model.canRefresh && !upload.cancelling
                TextAction(label, colors, !model.busy || canCancel, TextActionStyle.Plain, icon = if (source) UiIcon.Delete else UiIcon.Archive) {
                    confirm = true
                }
                if (confirm) AdminConfirm(app, colors, label,
                    if (source) name + "\n" + app.t("slackImport.cancelDescription") else name, source, { confirm = false }) {
                    if (sending) upload.cancel(app, job.text("id"))
                    else model.execute { app.api.request(path, "DELETE"); model.refresh() }
                }
            }
        }
    }
}

@Composable
private fun MappingEditor(model: AdminSettings, colors: AndroidColors, export: Row, channels: List<Row>, close: () -> Unit) {
    val app = model.app
    val sources = remember(export) { export.nested("analysis").array("channels").rows() }
    val drafts = remember { mutableStateMapOf<String, Mapping>() }
    val enabled = !model.busy
    val creates = drafts.values.filter { it.name != null }
    val allArchive = creates.isNotEmpty() && creates.all { it.archive }
    Column(Modifier.fillMaxSize().imePadding().padding(SettingsDesign.inset)) {
        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(SettingsDesign.gap)) {
            item {
                Text(export.text("file_name"), color = colors.foreground)
                Text(app.t("slackImport.summary", "channels" to sources.size.toString(),
                    "users" to export.nested("analysis").text("user_count")), color = colors.secondary)
                TextAction(app.t("slackImport.bulkCreate"), colors, enabled, TextActionStyle.Neutral, icon = UiIcon.Add) {
                    sources.filter { it.canCreateTarget() }.forEach {
                        val id = it.text("slack_channel_id")
                        if (drafts[id]?.name == null) drafts[id] = Mapping(name = it.text("suggested_name"))
                    }
                }
                TextAction(app.t("slackImport.bulkSkip"), colors, enabled, TextActionStyle.Plain, icon = UiIcon.Close) { drafts.clear() }
                AdminToggle(app.t("slackImport.bulkArchive"), allArchive, colors, enabled && creates.isNotEmpty()) { archive ->
                    drafts.toMap().forEach { (id, draft) -> if (draft.name != null) drafts[id] = draft.copy(archive = archive) }
                }
            }
            items(sources, key = { it.text("slack_channel_id") }) { source ->
                val id = source.text("slack_channel_id")
                val name = source.text("name")
                val draft = drafts[id] ?: Mapping()
                val targets = remember(source, channels) { slackTargets(source, channels) }
                Text("#$name" + if (source.flag("is_private")) " · " + app.t("slackImport.private") else "",
                    color = colors.foreground, fontWeight = AndroidWeights.emphasis)
                Text(app.t("slackImport.channelStats", "messages" to source.text("message_count"),
                    "members" to source.text("members")), color = colors.secondary)
                if (source.present("deleted_channel")) Text(app.t("slackImport.deletedTarget",
                    "name" to source.text("deleted_channel")), color = colors.secondary)
                val fixed = source.nested("existing_channel")
                if (fixed.isNotEmpty()) Text(app.t(when (fixed.text("import_kind")) {
                    "created" -> "slackImport.importedToCreated"
                    "existing" -> "slackImport.importedToExisting"
                    else -> "slackImport.importedTo"
                }, "name" to fixed.text("name"), "date" to fixed.text("imported_at")), color = colors.secondary)
                Column(Modifier.selectableGroup()) {
                    ImportChoice(app.t("slackImport.actionSkip"), draft == Mapping(), enabled, colors) { drafts.remove(id) }
                    if (source.canCreateTarget()) ImportChoice(app.t("slackImport.actionCreate"), draft.name != null, enabled, colors) {
                        drafts[id] = Mapping(name = source.text("suggested_name"))
                    }
                    if (targets.isNotEmpty()) ImportChoice(app.t("slackImport.actionExisting"), draft.target != null, enabled, colors) {
                        drafts[id] = Mapping(target = targets.first().text("id"))
                    }
                }
                if (draft.name != null) {
                    LabeledField(app.t("slackImport.channelName", "name" to name), draft.name, colors, enabled = enabled) {
                        drafts[id] = draft.copy(name = it)
                    }
                    if (draft.name.isBlank()) Text(app.t("common.errors.badRequest"), color = colors.destructive)
                    AdminToggle(app.t("slackImport.archive"), draft.archive, colors, enabled) { drafts[id] = draft.copy(archive = it) }
                }
                if (draft.target != null) {
                    var query by remember { mutableStateOf("") }
                    LabeledField(app.t("slackImport.targetChannel", "name" to name), query, colors, enabled = enabled) { query = it }
                    Column(Modifier.selectableGroup()) {
                        targets.filter { it.text("id") == draft.target || it.text("channel_name").contains(query, true) }
                            .sortedByDescending { it.text("id") == draft.target }.take(10).forEach { target ->
                                ImportChoice("#" + target.text("channel_name"), draft.target == target.text("id"), enabled, colors) {
                                    drafts[id] = Mapping(target = target.text("id"))
                                }
                            }
                    }
                }
            }
        }
        TextAction(app.tCount("slackImport.start", drafts.size), colors,
            enabled && drafts.isNotEmpty() && creates.none { it.name.isNullOrBlank() }, icon = UiIcon.Download) {
            val mappings = JsonArray(sources.map { (drafts[it.text("slack_channel_id")] ?: Mapping()).body(it) })
            model.execute {
                val id = export.text("id").encodeURLParameter()
                app.api.request("$slackImports/$id/start", "POST", obj("mappings" to mappings))
                close()
                model.refresh()
            }
        }
        TextAction(app.t("common.cancel"), colors, enabled, TextActionStyle.Plain, icon = UiIcon.Close, click = close)
    }
}

@Composable
private fun ImportChoice(label: String, selected: Boolean, enabled: Boolean, colors: AndroidColors, choose: () -> Unit) {
    LabeledRow(label, null, colors, Modifier.selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = { if (!selected) choose() })) {
        if (selected) UiGlyph(UiIcon.Check, colors.foreground)
    }
}
