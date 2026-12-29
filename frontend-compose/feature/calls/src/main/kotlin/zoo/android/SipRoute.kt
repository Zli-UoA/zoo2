package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import zoo.android.phone.*
import zoo.*
import zoo.android.ui.*
import zoo.phone.PhoneController

private class PhoneDraft(val line: SipLine) {
    var name by mutableStateOf(line.name)
    val shared = line.shared
    var domain by mutableStateOf(line.domain)
    var username by mutableStateOf(line.username)
    var password by mutableStateOf("")
    var number by mutableStateOf(line.number)
    val members = line.members.toMutableStateList()
    val selected by derivedStateOf { members.toSet() }
    val phones = line.phones.toMutableStateList()

    fun submission() = SipSubmission(SipLine(line.id, line.shared, name, number, line.path, domain, username,
        members.toList(), phones.toList()), password)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SipRoute(app: Session, controller: PhoneController, users: DisplaySources<List<Row>>?, back: () -> Unit,
    sharedManagement: Boolean = false, navigate: (TopPage) -> Unit) {
    if (sharedManagement && !app.canAdminister) return
    val binding = rememberSipBinding(app, controller, users, sharedManagement, back, navigate)
    val state = binding.state
    val frame = state.frame
    val lines = state.directory.lines
    val send = binding.send
    val canManageLines = state.canManage
    val draft = state.editor?.takeIf { LocalPageActive.current }?.let { remember(it) { PhoneDraft(it) } }
    val editingId = state.editor?.id
    var number by remember(controller, sharedManagement, frame.registration.lineId) { mutableStateOf("") }
    val canDial = state.canDial
    // 幅の広い画面では、ほかの設定の子画面と同じくレールを出し、設定を選択中にする。
    AndroidShell(null, app.env.dark, { send(SipIntent.Navigate(it)) }, app.env.locale, section = TopPage.Settings, settingsSurface = true) { colors ->
        SettingsFrame(app.t(if (sharedManagement) "settings.sharedSip" else "sip.title"), colors, onBack = { send(SipIntent.Navigate(null)) }, actions = {
            UiIconButton(UiIcon.Refresh, app.t("sip.refresh"), colors.foreground,
                { send(SipIntent.Refresh) }, enabled = frame.online && !frame.loading)
            if (state.directory.enabled == true) UiIconButton(UiIcon.Add, app.t("sip.addLine"), colors.foreground,
                { send(SipIntent.Edit(null)) }, enabled = canManageLines)
        }) {
            Column(
                Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(app.t(if (sharedManagement) "settings.scopeWorkspace" else "settings.scopeAccount"), color = colors.secondary)
                when {
                    frame.loading -> Text(app.t("sip.loading"), color = colors.secondary)
                    frame.error -> SipError(app.t("sip.loadError"))
                    state.directory.enabled == null && frame.online -> Text(app.t("sip.loading"), color = colors.secondary)
                    state.directory.enabled == false -> Text(app.t("sip.disabled"), color = colors.secondary)
                    state.directory.enabled == true && lines.isEmpty() -> Text(app.t("sip.empty"), color = colors.secondary)
                }
                if (!sharedManagement && frame.registration.lineId != null) {
                    val status = if (frame.registration.status == "ready") "ready" else "connecting"
                    Text(app.t("sip.status.$status"), color = colors.foreground)
                    SipField(colors, number, app.t("sip.number"), 33, true, KeyboardType.Phone) { number = it }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextAction(app.t("sip.dial"), colors, canDial && dialNumber(number), icon = UiIcon.Phone) {
                            send(SipIntent.Dial(checkNotNull(frame.registration.lineId), number))
                        }
                        TextAction(app.t("sip.disconnect"), colors, style = TextActionStyle.Neutral) { send(SipIntent.Disconnect(checkNotNull(frame.registration.lineId))) }
                    }
                }
                for (line in lines) {
                    val id = checkNotNull(line.id)
                    Text(line.name, color = colors.foreground, fontSize = 16.sp, fontWeight = AndroidWeights.emphasis)
                    Text(listOf(app.t(if (line.shared) "sip.shared" else "sip.personal"), line.number)
                        .filter { it.isNotBlank() }.joinToString(" · "), color = colors.secondary, fontSize = 13.sp)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (!sharedManagement && line.connect) TextAction(app.t("sip.connect"), colors,
                            state.canConnect, icon = UiIcon.Phone) {
                            send(SipIntent.Connect(id))
                        }
                        if (state.manages(line)) {
                            TextAction(app.t("sip.edit"), colors, canManageLines, TextActionStyle.Plain, icon = UiIcon.Format) {
                                send(SipIntent.Edit(id))
                            }
                            TextAction(app.t("sip.delete"), colors, canManageLines, TextActionStyle.Plain, icon = UiIcon.Delete) {
                                send(SipIntent.Delete(id))
                            }
                        }
                    }
                    if (frame.connectionError == id) SipError(app.t("sip.callError"))
                    if (!sharedManagement) for (contact in line.phones) {
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text("${contact.name} · ${contact.extension}", Modifier.weight(1f), color = colors.foreground)
                            UiIconButton(UiIcon.Phone, app.t("sip.dial"), colors.secondary, {
                                send(SipIntent.Dial(id, contact.extension, contact = true))
                            }, enabled = frame.registration.lineId == id && canDial)
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                }
                draft?.let { editor ->
                    val editable = !frame.writing
                    Text(app.t(if (editingId == null) "sip.addLine" else "sip.edit"), color = colors.foreground,
                        fontSize = 18.sp, fontWeight = AndroidWeights.emphasis)
                    SipField(colors, editor.name, app.t("sip.name"), 100, editable) { editor.name = it }
                    SipField(colors, editor.number, app.t("sip.phone_number"), 33, editable, KeyboardType.Phone) { editor.number = it }
                    SipField(colors, editor.domain, app.t("sip.sip_domain"), 128, editable) { editor.domain = it }
                    SipField(colors, editor.username, app.t("sip.username"), 128, editable) { editor.username = it }
                    SipField(colors, editor.password, app.t(if (editingId == null) "sip.password" else "sip.keepPassword"),
                        1024, editable, KeyboardType.Password) { editor.password = it }
                    if (editor.shared) {
                        Text(app.t("sip.membersHelp"), color = colors.secondary)
                        val available = state.directory.members
                        for ((id, label) in available) {
                            SipToggle(label, id in editor.selected, editable, colors) {
                                if (it) editor.members.add(id) else editor.members.remove(id)
                            }
                        }
                        for (id in editor.members.filterNot(available::containsKey)) {
                            SipToggle("${app.t("sip.unavailableMember")} · $id", true, editable, colors) { editor.members.remove(id) }
                        }
                    }
                    Text(app.t("sip.phonesHelp"), color = colors.secondary)
                    editor.phones.toList().forEachIndexed { index, contact ->
                        SipField(colors, contact.name, app.t("sip.phoneName"), 100, editable) {
                            editor.phones[index] = editor.phones[index].copy(name = it)
                        }
                        SipField(colors, contact.extension, app.t("sip.extension"), 33, editable, KeyboardType.Phone) {
                            editor.phones[index] = editor.phones[index].copy(extension = it)
                        }
                        TextAction(app.t("sip.removePhone"), colors, editable, TextActionStyle.Plain, icon = UiIcon.Delete) {
                            editor.phones.removeAt(index)
                        }
                    }
                    TextAction(app.t("sip.addPhone"), colors, editable && editor.phones.size < 100, TextActionStyle.Neutral, icon = UiIcon.Add) {
                        editor.phones.add(SipContact("", ""))
                    }
                    Text(app.t("sip.pbxHelp"), color = colors.secondary)
                    if (frame.writeError) SipError(app.t("sip.writeError"))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextAction(app.t(if (editable) "sip.save" else "sip.saving"), colors,
                            editable && canManageLines && editor.submission().valid(), icon = UiIcon.Save) {
                            send(SipIntent.Save(editor.submission()))
                        }
                        TextAction(app.t("sip.cancel"), colors, editable, TextActionStyle.Neutral) {
                            editor.password = ""
                            send(SipIntent.CancelEdit)
                        }
                    }
                }
            }
            state.deleting?.takeIf { LocalPageActive.current }?.let { line ->
                ZooDialog(
                    colors,
                    destructive = true,
                    onDismissRequest = { send(SipIntent.CancelDelete) },
                    title = { Text(app.t("sip.deleteTitle")) },
                    text = {
                        Column {
                            Text(line.name)
                            Text(app.t("sip.deleteHelp"))
                            if (frame.writeError) SipError(app.t("sip.writeError"))
                        }
                    },
                    confirmButton = {
                        DialogAction(app.t("sip.delete"), UiIcon.Delete, enabled = canManageLines) {
                            send(SipIntent.Confirm(checkNotNull(line.id)))
                        }
                    },
                    dismissButton = {
                        DialogAction(app.t("sip.cancel"), UiIcon.Close, enabled = !frame.writing) { send(SipIntent.CancelDelete) }
                    },
                )
            }
        }
    }
}

@Composable
private fun SipField(
    colors: AndroidColors,
    value: String, label: String, limit: Int, enabled: Boolean,
    keyboard: KeyboardType = KeyboardType.Text, change: (String) -> Unit,
) {
    LabeledField(label, value, colors, enabled = enabled, keyboard = KeyboardOptions(keyboardType = keyboard),
        transformation = if (keyboard == KeyboardType.Password) PasswordVisualTransformation() else VisualTransformation.None) {
        if (it.length <= limit) change(it)
    }
}

@Composable
private fun SipToggle(label: String, checked: Boolean, enabled: Boolean, colors: AndroidColors, change: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
            .toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f), color = colors.foreground)
        SettingsSwitch(checked, onCheckedChange = null, enabled = enabled)
    }
}

@Composable
private fun SipError(label: String) {
    Text(label, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        color = androidx.compose.material3.MaterialTheme.colorScheme.error)
}
