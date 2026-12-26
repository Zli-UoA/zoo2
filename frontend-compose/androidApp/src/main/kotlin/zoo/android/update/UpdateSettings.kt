package zoo.android.update

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.ktor.client.*
import io.ktor.client.engine.okhttp.*
import io.ktor.client.plugins.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import rikka.shizuku.Shizuku
import works.zli.zoo.BuildConfig
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.unit.sp
import zoo.android.appText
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
    val prefs = remember { UpdatePreferences(context) }
    var enabled by remember { mutableStateOf(prefs.enabled) }
    // 保存した状態は表示言語で文にするので、言語が変わったら読み直す。
    var status by remember(language) { mutableStateOf(prefs.status) }
    var running by remember { mutableStateOf(Shizuku.pingBinder()) }
    var ready by remember { mutableStateOf(shizukuReady()) }
    var granting by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var fetching by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    DisposableEffect(Unit) {
        val changed =
            SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
                enabled = prefs.enabled
                status = prefs.status
            }
        val received = Shizuku.OnBinderReceivedListener { running = true; ready = shizukuReady(); error = "" }
        val dead =
            Shizuku.OnBinderDeadListener {
                running = false
                ready = false
                granting = false
            }
        val permission =
            Shizuku.OnRequestPermissionResultListener { request, grant ->
                if (request == 314) {
                    granting = false
                    ready = grant == PackageManager.PERMISSION_GRANTED && shizukuReady()
                    if (!ready) error = context.appText("android.update.permissionDenied")
                }
            }
        prefs.values.registerOnSharedPreferenceChangeListener(changed)
        Shizuku.addBinderReceivedListenerSticky(received)
        Shizuku.addBinderDeadListener(dead)
        Shizuku.addRequestPermissionResultListener(permission)
        onDispose {
            prefs.values.unregisterOnSharedPreferenceChangeListener(changed)
            Shizuku.removeBinderReceivedListener(received)
            Shizuku.removeBinderDeadListener(dead)
            Shizuku.removeRequestPermissionResultListener(permission)
        }
    }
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
                        error = ""
                        try {
                            check(Shizuku.pingBinder() && !Shizuku.isPreV11())
                            granting = true
                            Shizuku.requestPermission(314)
                        } catch (_: Exception) {
                            granting = false
                            error = context.appText("android.update.startShizukuFirst")
                        }
                    }
                }
                if (!ready) TextAction(androidLabel("android.update.shizukuGuide", "Shizuku の導入方法"), colors, icon = UiIcon.External, style = TextActionStyle.Neutral) {
                    try {
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://shizuku.rikka.app/ja/")))
                    } catch (_: android.content.ActivityNotFoundException) {
                        error = context.appText("android.update.browserFailed")
                    }
                }
                val autoUpdate = androidLabel("android.update.autoUpdate", "自動更新")
                LabeledRow(autoUpdate, null, colors, Modifier.settingsSegment(colors).heightIn(min = SettingsDesign.rowHeight),
                    titleWeight = AndroidWeights.label) {
                    SettingsSwitch(
                        checked = enabled,
                        onCheckedChange = {
                            UpdateScheduler.configure(context, it)
                        },
                        enabled = !BuildConfig.DEBUG && (ready || enabled),
                        modifier = Modifier.semantics { contentDescription = autoUpdate },
                    )
                }
                TextAction(androidLabel("android.update.checkNow", "今すぐ更新を確認"), colors, icon = UiIcon.Refresh, enabled = ready && !BuildConfig.DEBUG) {
                    UpdateScheduler.checkNow(context)
                }
                TextAction(androidLabel("android.update.downloadLatest", "最新の APK をダウンロード"), colors, icon = UiIcon.External, style = TextActionStyle.Neutral, enabled = !fetching) {
                    error = ""
                    fetching = true
                    scope.launch {
                        try {
                            val release =
                                withContext(Dispatchers.IO) {
                                    HttpClient(OkHttp) {
                                        engine { config { followSslRedirects(false) } }
                                        install(HttpTimeout) { requestTimeoutMillis = 30_000 }
                                    }.use { fetchUpdateRelease(it) }
                                }
                            context.startActivity(
                                Intent(Intent.ACTION_VIEW, Uri.parse(release.url))
                                    .addCategory(Intent.CATEGORY_BROWSABLE)
                            )
                        } catch (_: android.content.ActivityNotFoundException) {
                            error = context.appText("android.update.browserFailed")
                        } catch (e: kotlinx.coroutines.CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            error = context.updateFailureText(e).ifBlank { context.appText("android.update.feedFailed") }
                        } finally {
                            fetching = false
                        }
                    }
                }
                Text(androidLabel("android.update.manualInstall", "Shizuku を使わない場合は、APK をダウンロードして開き、手動でインストールしてください。"),
                    color = colors.secondary, fontSize = 13.sp)
                if (status.isNotBlank()) Text(status, color = colors.secondary, fontSize = 13.sp)
                if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            }
        }
    }
}
