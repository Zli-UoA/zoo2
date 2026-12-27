package zoo.android.update

import android.content.Context
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import works.zli.zoo.BuildConfig
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.unit.sp
import zoo.android.ui.AndroidShell
import zoo.android.ui.AndroidWeights
import zoo.android.ui.LabeledRow
import zoo.android.ui.SettingsDesign
import zoo.android.ui.SettingsFrame
import zoo.android.ui.SettingsSwitch
import zoo.android.ui.TextAction
import zoo.android.ui.TextActionStyle
import zoo.android.ui.TopPage
import zoo.android.ui.UiIcon
import zoo.android.ui.androidLabel
import zoo.android.ui.settingsSegment

@Composable
internal fun UpdateSettings(context: Context, dark: Boolean, language: String, back: () -> Unit,
    navigate: (TopPage) -> Unit) {
    UpdateSettings(context, dark, language, true, { true }, back, navigate)
}

@Composable
internal fun UpdateSettings(
    context: Context, dark: Boolean, language: String, visible: Boolean, current: () -> Boolean,
    back: () -> Unit, navigate: (TopPage) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val here by rememberUpdatedState(current)
    val store = remember(context) { UpdateStore(scope, AndroidUpdateDevice(context)) { here() } }
    DisposableEffect(store) { onDispose(store::close) }
    SideEffect { store.display(visible, language) }
    val view by store.state.collectAsState()
    val enabled = view.enabled
    val status = view.status
    val running = view.running
    val ready = view.ready
    val granting = view.granting
    val fetching = view.fetching
    val error = view.error
    // 幅の広い画面では、ほかの設定の子画面と同じくレールを出し、設定を選択中にする。
    AndroidShell(null, dark, navigate, language, section = TopPage.Settings, settingsSurface = true) { colors ->
        SettingsFrame(androidLabel("androidUpdate.title", "アプリの更新"), colors, onBack = back) {
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(androidLabel("settings.scopeDevice", "この端末"), color = colors.secondary)
                Text(androidLabel("android.update.version", "バージョン ${BuildConfig.VERSION_NAME}", "version" to BuildConfig.VERSION_NAME), color = colors.secondary, fontSize = 13.sp)
                Text(androidLabel("android.update.description", "自動更新は Wi-Fi などの従量制でない接続で確認します。インストールが終わると Zoo が開き直ります。"),
                    color = colors.foreground)
                Text(when {
                    ready -> androidLabel("android.update.shizukuGranted", "Shizuku の使用を許可済み")
                    running -> androidLabel("android.update.shizukuPermissionNeeded", "Shizuku の使用許可が必要です")
                    else -> androidLabel("android.update.shizukuStopped", "Shizuku のサービスが停止しています")
                },
                    color = colors.secondary)
                if (BuildConfig.DEBUG) Text(androidLabel("android.update.debugBuild", "自動更新は署名付きの配布版で利用できます。"), color = colors.secondary)
                if (!ready && !BuildConfig.DEBUG) {
                    TextAction(androidLabel("android.update.grantShizuku", "Shizuku の使用を許可"), colors, icon = UiIcon.Key, enabled = running && !granting) {
                        store.dispatch(UpdateIntent.Grant)
                    }
                }
                if (!ready) TextAction(androidLabel("android.update.shizukuGuide", "Shizuku の導入方法"), colors, icon = UiIcon.External, style = TextActionStyle.Neutral) {
                    store.dispatch(UpdateIntent.Guide)
                }
                val autoUpdate = androidLabel("android.update.autoUpdate", "自動更新")
                LabeledRow(autoUpdate, null, colors, Modifier.settingsSegment(colors).heightIn(min = SettingsDesign.rowHeight),
                    titleWeight = AndroidWeights.label) {
                    SettingsSwitch(
                        checked = enabled,
                        onCheckedChange = {
                            store.dispatch(UpdateIntent.Auto(it))
                        },
                        enabled = !BuildConfig.DEBUG && (ready || enabled),
                        modifier = Modifier.semantics { contentDescription = autoUpdate },
                    )
                }
                TextAction(androidLabel("android.update.checkNow", "今すぐ更新を確認"), colors, icon = UiIcon.Refresh, enabled = ready && !BuildConfig.DEBUG) {
                    store.dispatch(UpdateIntent.Check)
                }
                TextAction(androidLabel("android.update.downloadLatest", "最新の APK をダウンロード"), colors, icon = UiIcon.External, style = TextActionStyle.Neutral, enabled = !fetching) {
                    store.dispatch(UpdateIntent.Download)
                }
                Text(androidLabel("android.update.manualInstall", "Shizuku を使わない場合は、APK をダウンロードして開き、手動でインストールしてください。"),
                    color = colors.secondary, fontSize = 13.sp)
                if (status.isNotBlank()) Text(status, color = colors.secondary, fontSize = 13.sp)
                if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            }
        }
    }
}
