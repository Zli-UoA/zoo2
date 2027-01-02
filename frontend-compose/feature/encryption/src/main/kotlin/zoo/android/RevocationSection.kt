package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import zoo.Session
import zoo.android.ui.*
import zoo.crypto.AuthzRevocationStep
import zoo.crypto.AuthzRevocationUrls
import zoo.crypto.DeviceRevocations
import zoo.crypto.UnlockMethod
import zoo.crypto.ffi.ResignNote
import zoo.crypto.ffi.RevocationStage

private fun stageKey(stage: RevocationStage) = "e2ee.revocation.stage." + stage.name.lowercase()

private fun noteKey(note: ResignNote) = "e2ee.revocation.note." + note.name.lowercase()

/**
 * 端末と鍵の失効（docs/e2ee.md の「失効の手順」「失効と検証の実装（#362）」。Web の `DevicesSettings` の失効）。
 * 削除する端末と範囲を選ぶ、AuthZ のセッションとサービス接続を止める、SSSS を開け直す、（全体なら）新しい
 * リカバリーキーを控える、署名し直さない相手を確かめる、再認証して実行する、の順。
 */
@Composable
internal fun RevocationSection(
    session: Session,
    platform: ScreenPlatform,
    revocation: DeviceRevocations,
    currentDeviceId: String?,
    colors: AndroidColors,
    enabled: Boolean,
    /** 解錠しているか。解錠していなくても、終わっていない失効は続けられる（Web の `DevicesSettingsView` と同じ）。 */
    unlocked: Boolean,
    devices: List<DeviceOption>?,
    onFinished: () -> Unit,
) {
    val store = rememberRevocationStore(session, platform, revocation, currentDeviceId, enabled, unlocked, devices, onFinished)
    val view by key(store) { store.state.collectAsState() }
    val step = view.step
    val selected = view.selected
    val fullScope = view.fullScope
    val authzDone = view.authzDone
    val keyNoted = view.keyNoted
    fun dispatch(intent: RevocationIntent) = store.dispatch(RevocationCommand(step, intent))
    val screen = LocalActivityActions.current
    fun t(key: String, vararg args: Pair<String, String>) = session.t(key, *args)
    // AuthZ の画面は issuer と同じ origin にある（Web の `accountRevocationUrls`）。
    val links = platform.issuer?.let { AuthzRevocationUrls.fromIssuer(it) }
    // リカバリーキーを入力する段と、新しいリカバリーキーを出す段では、画面のキャプチャーを止める（初回設定と同じ）。
    val showsSecret = step is RevocationStep.Unlock || (step as? RevocationStep.Review)?.recoveryKey != null
    DisposableEffect(showsSecret) {
        val release = if (showsSecret) screen?.protectScreen() ?: {} else ({})
        onDispose { release() }
    }
    @Composable fun body(text: String) = Text(text, color = colors.secondary, fontSize = 14.sp)
    @Composable fun heading(text: String) = Text(text, color = colors.foreground, fontWeight = AndroidWeights.label)
    @Composable fun authzSteps(steps: List<AuthzRevocationStep>, titleKey: String) {
        heading(t(titleKey))
        steps.forEach { body("・" + t(it.translationKey)) }
        body(t("e2ee.authz.note"))
        if (links != null) {
            TextAction(t("e2ee.authz.open.security"), colors, true, TextActionStyle.Neutral, icon = UiIcon.External) {
                dispatch(RevocationIntent.Authz(services = false))
            }
            TextAction(t("e2ee.authz.open.services"), colors, true, TextActionStyle.Neutral, icon = UiIcon.External) {
                dispatch(RevocationIntent.Authz(services = true))
            }
        }
    }
    val can = view.can
    Column(Modifier.fillMaxWidth().testTag("revocation"), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        heading(t("e2ee.revocation.title"))
        when (val current = step) {
            RevocationStep.Idle -> {
                body(t("e2ee.revocation.description"))
                val unfinished = view.pending
                if (unfinished != null) {
                    heading(t("e2ee.revocation.pendingTitle"))
                    body(t("e2ee.revocation.pendingDescription"))
                    TextAction(t("e2ee.revocation.resume"), colors, can, icon = UiIcon.Next) {
                        dispatch(RevocationIntent.Resume(unfinished.revocationId))
                    }
                } else if (!unlocked) body(t("e2ee.revocation.needsUnlock"))
                else TextAction(t("e2ee.revocation.start"), colors, can, TextActionStyle.Neutral, icon = UiIcon.Key) {
                    dispatch(RevocationIntent.Start)
                }
            }
            is RevocationStep.Select -> {
                heading(t("e2ee.revocation.selectTitle"))
                body(t("e2ee.revocation.selectDescription"))
                current.devices.forEach { device ->
                    val checked = device.deviceId in selected
                    Row(Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                        .toggleable(checked, enabled = !device.current, role = Role.Checkbox) { on ->
                            dispatch(RevocationIntent.Device(device.deviceId, on))
                        }, verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked, null, enabled = !device.current)
                        Column(Modifier.weight(1f)) {
                            Text(device.displayName?.ifBlank { null } ?: t("e2ee.devices.unnamed"), color = colors.foreground)
                            Text(listOfNotNull(
                                if (device.current) t("e2ee.devices.current") else null,
                                if (!device.signed) t("e2ee.devices.unsigned") else null,
                                t("e2ee.devices.created", "date" to device.created),
                                device.lastSeen?.let { t("e2ee.devices.lastSeen", "date" to it) },
                                device.deviceId,
                            ).joinToString(" · "), color = colors.secondary, fontSize = 12.sp)
                        }
                    }
                }
                heading(t("e2ee.revocation.scopeTitle"))
                Column(Modifier.selectableGroup()) {
                    for (full in listOf(true, false)) {
                        val key = if (full) "full" else "device_only"
                        Row(Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                            .selectable(fullScope == full, role = Role.RadioButton) { dispatch(RevocationIntent.Scope(full)) },
                            verticalAlignment = Alignment.CenterVertically) {
                            RadioButton(fullScope == full, null)
                            Column(Modifier.weight(1f)) {
                                Text(t("e2ee.revocation.scope.$key"), color = colors.foreground)
                                body(t("e2ee.revocation.scopeDescription.$key"))
                            }
                        }
                    }
                }
                body(t("e2ee.revocation.irreversible"))
                authzSteps(AuthzRevocationStep.BEFORE, "e2ee.authz.beforeTitle")
                Row(Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                    .toggleable(authzDone, role = Role.Checkbox) { dispatch(RevocationIntent.Acknowledge(it)) }, verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(authzDone, null)
                    Text(t("e2ee.authz.acknowledge"), color = colors.foreground)
                }
                ConfirmationActions {
                    TextAction(t("e2ee.sas.cancel"), colors, can, TextActionStyle.Neutral, icon = UiIcon.Close) {
                        dispatch(RevocationIntent.Dismiss)
                    }
                    TextAction(t("e2ee.revocation.next"), colors, can && authzDone, icon = UiIcon.Next) {
                        dispatch(RevocationIntent.Next)
                    }
                }
            }
            is RevocationStep.Unlock -> {
                var recovery by remember(store, current) { mutableStateOf("") }
                body(t(if (current.resumeId != null) "e2ee.revocation.unlockResume" else "e2ee.revocation.unlockDescription"))
                fun open(method: UnlockMethod) = dispatch(RevocationIntent.Open(method))
                screen?.passkey?.let { passkey ->
                    TextAction(t("e2ee.unlockWithPasskey"), colors, can, icon = UiIcon.Key) { open(passkey) }
                }
                RecoveryKeyField(t("e2ee.recoveryKeyInput"), recovery, can, colors) { recovery = it }
                ConfirmationActions {
                    TextAction(t("e2ee.sas.cancel"), colors, can, TextActionStyle.Neutral, icon = UiIcon.Close) {
                        dispatch(RevocationIntent.Dismiss)
                    }
                    TextAction(t("e2ee.unlockWithRecoveryKey"), colors, can && recovery.isNotBlank(), icon = UiIcon.Key) {
                        open(UnlockMethod.Recovery(recovery))
                    }
                }
            }
            is RevocationStep.Review -> {
                val summary = current.summary
                current.recoveryKey?.let { key ->
                    body(t("e2ee.revocation.newRecoveryKey"))
                    Text(key, Modifier.fillMaxWidth().padding(12.dp), color = colors.foreground, fontSize = 18.sp, textAlign = TextAlign.Center)
                    Row(Modifier.fillMaxWidth().heightIn(min = AndroidControlSize.target)
                        .toggleable(keyNoted, role = Role.Checkbox) { dispatch(RevocationIntent.Noted(it)) }, verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(keyNoted, null)
                        Text(t("e2ee.recoveryKeyConfirm"), color = colors.foreground)
                    }
                    if (screen?.passkey != null) {
                        body(t("e2ee.revocation.passkeyDescription", "section" to t("settings.security")))
                        TextAction(t("e2ee.addPasskey"), colors, can, TextActionStyle.Neutral, icon = UiIcon.Key) {
                            dispatch(RevocationIntent.AddPasskey)
                        }
                    }
                    body(t("e2ee.revocation.fullWarning"))
                }
                val notes = current.notes
                if (notes.isNotEmpty()) {
                    heading(t("e2ee.revocation.notesTitle"))
                    body(t("e2ee.revocation.notesDescription"))
                    notes.forEach { note ->
                        val name = view.names[note.userId] ?: note.userId
                        body("・" + t("android.encryption.revocation.noteLine", "name" to name,
                            "reasons" to note.reasons.joinToString(t("android.encryption.revocation.reasonSeparator")) { t(noteKey(it)) }))
                    }
                }
                if (summary.versionsWithoutKey.isNotEmpty()) {
                    body(t("e2ee.revocation.versionsWithoutKey", "versions" to summary.versionsWithoutKey.joinToString(", ")))
                }
                body(t("e2ee.revocation.executeDescription"))
                TextAction(t("e2ee.revocation.execute"), colors, can && (current.recoveryKey == null || keyNoted), icon = UiIcon.Check) {
                    dispatch(RevocationIntent.Execute)
                }
            }
            is RevocationStep.Running -> body(t(stageKey(current.stage)))
            is RevocationStep.Done -> {
                Text(t("e2ee.revocation.done"), color = colors.foreground)
                val result = current.result
                if (result.droppedSessions > 0) {
                    body(session.tCount("e2ee.revocation.droppedSessions", result.droppedSessions.toInt()))
                }
                if (result.unsignedDevices.isNotEmpty()) {
                    heading(t("e2ee.revocation.unsignedTitle"))
                    body(t("e2ee.revocation.unsignedDescription"))
                    result.unsignedDevices.forEach {
                        body("・" + t("android.encryption.revocation.deviceLine",
                            "name" to (it.displayName?.ifBlank { null } ?: t("e2ee.devices.unnamed")), "id" to it.deviceId))
                    }
                }
                authzSteps(AuthzRevocationStep.AFTER, "e2ee.authz.afterTitle")
                TextAction(t("e2ee.revocation.finish"), colors, can, TextActionStyle.Neutral) { dispatch(RevocationIntent.Dismiss) }
            }
            is RevocationStep.Conflict -> {
                body(t("e2ee.revocation.conflict"))
                TextAction(t("e2ee.revocation.restart"), colors, can, icon = UiIcon.Refresh) {
                    dispatch(RevocationIntent.Restart)
                }
            }
        }
        if (view.failed) Text(t("e2ee.errors.revocationFailed"), color = colors.foreground, fontSize = 14.sp)
    }
}
