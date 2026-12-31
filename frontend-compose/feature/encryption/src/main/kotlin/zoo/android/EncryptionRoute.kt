package zoo.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.*
import zoo.android.ui.*

@Composable
fun EncryptionRoute(
    session: Session,
    platform: ScreenPlatform,
    back: () -> Unit,
    navigate: (TopPage) -> Unit,
    visible: Boolean = platform.env.visible,
) {
    val manager = platform.e2ee ?: return
    val setup = manager.setup
    // ストアの失効は非表示中も受け取り、保存前の鍵を別の端末・ログインに渡さない。
    val store by manager.readyStore.collectChannelState()
    val screen = LocalActivityActions.current
    val owner = rememberCoroutineScope()
    val binding = remember(session, manager, store, screen) {
        EncryptionStore(owner, AndroidEncryptionOperations(session, platform, manager, store, screen))
    }
    DisposableEffect(binding) { onDispose { binding.close() } }
    val state by binding.state.collectChannelState()
    val active = store != null && visible && platform.env.online
    val changes = manager.directory?.changes?.collectChannelState()?.value ?: zoo.crypto.DeviceChange()
    val connection = session.networkRevision
    SideEffect { binding.dispatch(EncryptionIntent.Active(active, connection, changes)) }
    val dispatch = binding::dispatch
    val updated = state.devicesRevision == changes.revision
    val summary = state.summary?.takeIf { updated || !changes.denied }
    val status = summary?.status
    val recovery = state.recovery
    val passkeyAdded = state.passkeyAdded
    val confirmed = state.confirmed
    val failure = state.failed
    val devices = summary?.devices.orEmpty()
    val deviceName = state.deviceName
    val passkey = screen?.passkey
    val reauthenticate = screen?.reauth
    DisposableEffect(screen, state.sensitive) {
        val release = if (state.sensitive) screen?.protectScreen() else null
        onDispose { release?.invoke() }
    }
    val revocation = manager.revocation
    val pendingRevocation = revocation?.summary?.collectChannelState()?.value
    rememberScreenStore<Boolean, Nothing, Unit>(binding, visible && store != null && revocation != null,
        { if (it) setOf(Unit) else emptySet() }, {
            try { withContext(Dispatchers.IO) { revocation?.status() } }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { }
        }) { _, _ -> }
    val peers = rememberEncryptionPeers(session, visible && store != null && status == KeyStatus.Unlocked && manager.sas != null)
    // 幅の広い画面では、ほかの設定の子画面と同じくレールを出し、設定を選択中にする。
    AndroidShell(null, platform.env.dark, navigate, platform.env.locale, section = TopPage.Settings, settingsSurface = true) { colors ->
        SettingsFrame(session.t("e2ee.title"), colors, onBack = back) {
            Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(session.t("settings.scopeAccount"), color = colors.secondary)
                val enabled = state.enabled && active && updated && connection == state.connection
                val setupStart = state.recoveryKey
                val unfinished = state.needsReauth
                when {
                    setup == null || store == null -> Text(session.t("android.encryption.preparing"), color = colors.secondary)
                    setupStart != null -> {
                        Text(session.t("android.encryption.saveRecoveryKey"), color = colors.foreground)
                        Text(setupStart, Modifier.fillMaxWidth().padding(12.dp),
                            color = colors.foreground, fontSize = 18.sp, textAlign = TextAlign.Center)
                        TextAction(if (confirmed) session.t("android.encryption.recoveryKeySaved") else session.t("android.encryption.recoveryKeyNoted"), colors, icon = UiIcon.Check, style = TextActionStyle.Neutral) {
                            dispatch(EncryptionIntent.ConfirmKey)
                        }
                        if (passkey != null) TextAction(if (passkeyAdded) session.t("android.encryption.passkeyAdded") else session.t("e2ee.addPasskey"), colors,
                            enabled && !passkeyAdded, icon = UiIcon.Key, style = TextActionStyle.Neutral) {
                            dispatch(EncryptionCommand.AddPasskey)
                        }
                        if (reauthenticate != null) TextAction(session.t("common.save"), colors, confirmed && enabled, icon = UiIcon.Save) {
                            dispatch(EncryptionCommand.Complete)
                        }
                    }
                    unfinished && reauthenticate != null -> TextAction(session.t("android.encryption.continueSetup"), colors, enabled, icon = UiIcon.Next) {
                        dispatch(EncryptionCommand.Continue)
                    }
                    status == KeyStatus.NotSetUp -> TextAction(session.t("android.encryption.setUp"), colors, enabled, icon = UiIcon.Lock) {
                        dispatch(EncryptionCommand.Begin)
                    }
                    status == KeyStatus.Locked -> {
                        if (passkey != null) TextAction(session.t("e2ee.unlockWithPasskey"), colors, enabled, icon = UiIcon.Key) {
                            dispatch(EncryptionCommand.UnlockPasskey)
                        }
                        RecoveryKeyField(session.t("e2ee.recoveryKeyInput"), recovery, enabled, colors) { dispatch(EncryptionIntent.Recovery(it)) }
                        TextAction(session.t("e2ee.unlockWithRecoveryKey"), colors, enabled && recovery.isNotBlank(), icon = UiIcon.Key) {
                            dispatch(EncryptionCommand.Unlock(recovery))
                        }
                    }
                    status == KeyStatus.Unlocked -> {
                        Text(session.t("e2ee.unlockedTitle"), color = colors.foreground)
                        TextAction(session.t("android.encryption.uploadBackup"), colors, enabled, icon = UiIcon.Upload, style = TextActionStyle.Neutral) {
                            dispatch(EncryptionCommand.Backup)
                        }
                        SettingsActionRow(session.t("android.encryption.restoreBackup"), UiIcon.Download, colors,
                            detail = session.t("settings.scopeDevice"), enabled = enabled) {
                            dispatch(EncryptionCommand.Restore)
                        }
                    }
                }
                if (state.command != null) TextAction(session.t("common.cancel"), colors, icon = UiIcon.Close, style = TextActionStyle.Neutral) { dispatch(EncryptionIntent.Cancel) }
                if (failure) Text(session.t("android.encryption.operationFailed"), color = colors.foreground)
                if (failure || (status == null && setup != null && store != null && state.command == null)) {
                    TextAction(session.t("android.encryption.reload"), colors, active && state.canLoad, icon = UiIcon.Refresh, style = TextActionStyle.Neutral) { dispatch(EncryptionCommand.Load) }
                }
                if (devices.isNotEmpty()) {
                    Text(session.t("e2ee.devices.title"), color = colors.foreground, fontWeight = AndroidWeights.label)
                    Text(session.t("e2ee.devices.description"), color = colors.secondary, fontSize = 14.sp)
                    devices.forEach { device ->
                        val id = device.id
                        val current = id == manager.currentDeviceId
                        Column(Modifier.fillMaxWidth()) {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp),
                                verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                                TextAction(device.name.ifBlank { session.t("e2ee.devices.unnamed") }, colors, enabled,
                                    style = TextActionStyle.Plain, modifier = Modifier.weight(1f), icon = UiIcon.Format) {
                                    dispatch(EncryptionIntent.SelectDevice(device, delete = false))
                                }
                                if (current) Text(session.t("e2ee.devices.current"), color = colors.secondary, fontSize = 14.sp)
                                else TextAction(session.t("e2ee.devices.delete"), colors, enabled && manager.currentDeviceId != null,
                                    icon = UiIcon.Delete, style = TextActionStyle.Neutral) { dispatch(EncryptionIntent.SelectDevice(device, delete = true)) }
                            }
                            Text(device.details, Modifier.padding(start = 4.dp), color = colors.secondary, fontSize = 12.sp)
                        }
                    }
                    Text(session.t("e2ee.devices.deleteIsNotRevocation"), color = colors.secondary, fontSize = 14.sp)
                }
                // 終わっていない失効は、解錠していなくても続けられるようにする（SSSS を保存したあと、クロス署名鍵を保存する
                // 前に止まると、secrets_revision が変わって解錠し直しが要る状態になるため。Web と同じ）。
                // 一度出した失効の画面は、この設定の画面を閉じるまで残す（解錠していない状態から続けて終えたとき、記録が
                // 消えて親の状態が読み直されるまでのあいだに、結果（未署名の端末、AuthZ の後の手順）を消さないため）。
                var revocationShown by remember(binding) { mutableStateOf(false) }
                if (!revocationShown && revocation != null && (status == KeyStatus.Unlocked || pendingRevocation != null)) {
                    SideEffect { revocationShown = true }
                }
                if (revocation != null && (status == KeyStatus.Unlocked || pendingRevocation != null || revocationShown)) {
                    RevocationSection(session, platform, revocation, manager.currentDeviceId, colors, enabled,
                        unlocked = status == KeyStatus.Unlocked, devices = summary?.options?.takeIf { enabled }) {
                        dispatch(EncryptionCommand.Load)
                    }
                } else if (revocation != null && status == KeyStatus.Locked) {
                    Text(session.t("e2ee.revocation.needsUnlock"), color = colors.secondary, fontSize = 14.sp)
                }
                val sas = manager.sas
                if (status == KeyStatus.Unlocked && sas != null) {
                    // 他のユーザーの検証：暗号化チャンネル（削除されていないもの）を共有する相手（Web の `DevicesSettings`）。
                    Text(session.t("e2ee.verification.title"), color = colors.foreground, fontWeight = AndroidWeights.label)
                    Text(session.t("e2ee.verification.description"), color = colors.secondary, fontSize = 14.sp)
                    if (peers.isEmpty()) Text(session.t("e2ee.verification.empty"), color = colors.secondary, fontSize = 14.sp)
                    peers.forEach { (id, name) ->
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp),
                            verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                            Text(name, Modifier.weight(1f), color = colors.foreground)
                            TextAction(session.t("e2ee.sas.start"), colors, enabled, icon = UiIcon.Check, style = TextActionStyle.Neutral) {
                                dispatch(EncryptionCommand.Verify(id))
                            }
                        }
                    }
                }
            }
        }
    }
    state.rename?.takeIf { updated && active && connection == state.connection }?.let { device ->
        ZooDialog(
            AndroidColors(platform.env.dark),
            onDismissRequest = { dispatch(EncryptionIntent.Dismiss) },
            title = { Text(session.t("e2ee.devices.rename")) },
            text = { LabeledField(session.t("android.encryption.deviceName"), deviceName, AndroidColors(platform.env.dark)) { dispatch(EncryptionIntent.DeviceName(it)) } },
            confirmButton = {
                DialogAction(session.t("common.save"), UiIcon.Save, enabled = deviceName.isNotBlank() && deviceName.codePointCount() <= 100) {
                    dispatch(EncryptionCommand.Rename(device, deviceName.trim()))
                }
            },
            dismissButton = { DialogAction(session.t("common.cancel"), UiIcon.Close) { dispatch(EncryptionIntent.Dismiss) } },
        )
    }
    state.remove?.takeIf { updated && active && connection == state.connection }?.let { device ->
        ZooDialog(
            AndroidColors(platform.env.dark),
            destructive = true,
            onDismissRequest = { dispatch(EncryptionIntent.Dismiss) },
            title = { Text(session.t("e2ee.devices.deleteConfirmTitle")) },
            text = { Text(listOf(device.name.ifBlank { session.t("e2ee.devices.unnamed") },
                session.t("e2ee.devices.deleteConfirmDescription")).joinToString("\n\n")) },
            confirmButton = {
                DialogAction(session.t("e2ee.devices.deleteOnly"), UiIcon.Delete) {
                    dispatch(EncryptionCommand.Delete(device))
                }
            },
            dismissButton = { DialogAction(session.t("common.cancel"), UiIcon.Close) { dispatch(EncryptionIntent.Dismiss) } },
        )
    }
}
