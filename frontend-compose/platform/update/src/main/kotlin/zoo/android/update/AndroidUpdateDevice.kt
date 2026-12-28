package zoo.android.update

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpTimeout
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import rikka.shizuku.Shizuku
import zoo.android.platform.update.BuildConfig
import zoo.android.appText

internal class AndroidUpdateDevice(private val context: Context) : UpdateDevice {
    private companion object {
        val nextRequest = AtomicInteger(314)
    }

    private var permissionRequest: Int? = null
    override val automatic get() = !BuildConfig.DEBUG

    // MainActivity が起動時に開いた端末設定を初回描画にも使う。復帰時は再取得する。
    private val prefs = UpdatePreferences(context)
    override fun initial() = UpdateView(enabled = prefs.enabled, status = prefs.status,
        running = Shizuku.pingBinder(), ready = shizukuReady())

    override suspend fun observe(report: (UpdateSignal) -> Unit): Unit = coroutineScope {
        val updates = Channel<Unit>(Channel.CONFLATED)
        val changed = SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> updates.trySend(Unit) }
        val received = Shizuku.OnBinderReceivedListener {
            launch { report(UpdateSignal.Service(Shizuku.pingBinder(), shizukuReady())) }
        }
        val dead = Shizuku.OnBinderDeadListener {
            launch { report(UpdateSignal.Service(false, false)) }
        }
        val permission = Shizuku.OnRequestPermissionResultListener { request, grant ->
            launch {
                if (request != permissionRequest) return@launch
                permissionRequest = null
                val ready = grant == PackageManager.PERMISSION_GRANTED && shizukuReady()
                report(UpdateSignal.Permission(ready, if (ready) "" else context.appText("android.update.permissionDenied")))
            }
        }
        prefs.values.registerOnSharedPreferenceChangeListener(changed)
        Shizuku.addBinderReceivedListenerSticky(received)
        Shizuku.addBinderDeadListener(dead)
        Shizuku.addRequestPermissionResultListener(permission)
        try {
            report(UpdateSignal.Service(Shizuku.pingBinder(), shizukuReady()))
            updates.trySend(Unit)
            for (update in updates) {
                report(withContext(Dispatchers.IO) { UpdateSignal.Preferences(prefs.enabled, prefs.status) })
            }
        } finally {
            prefs.values.unregisterOnSharedPreferenceChangeListener(changed)
            Shizuku.removeBinderReceivedListener(received)
            Shizuku.removeBinderDeadListener(dead)
            Shizuku.removeRequestPermissionResultListener(permission)
            updates.close()
        }
    }

    override fun grant(): String = try {
        check(Shizuku.pingBinder() && !Shizuku.isPreV11())
        // 同じ画面を隠して再度要求した場合も、前の許可ダイアログの応答を受け取らない。
        val request = nextRequest.getAndIncrement()
        permissionRequest = request
        Shizuku.requestPermission(request)
        ""
    } catch (_: Exception) {
        permissionRequest = null
        context.appText("android.update.startShizukuFirst")
    }

    override fun configure(enabled: Boolean) {
        if (!enabled || shizukuReady()) UpdateScheduler.configure(context, enabled)
    }

    override fun check() {
        if (shizukuReady()) UpdateScheduler.checkNow(context)
    }

    override fun guide() = browse(Intent(Intent.ACTION_VIEW, Uri.parse("https://shizuku.rikka.app/ja/")))

    override suspend fun releaseUrl() = withContext(Dispatchers.IO) {
        HttpClient(OkHttp) {
            engine { config { followSslRedirects(false) } }
            install(HttpTimeout) { requestTimeoutMillis = 30_000 }
        }.use { fetchUpdateRelease(it).url }
    }

    override fun open(url: String) = browse(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE))

    private fun browse(intent: Intent): String = try {
        context.startActivity(intent)
        ""
    } catch (_: ActivityNotFoundException) {
        context.appText("android.update.browserFailed")
    }

    override fun error(failure: Exception) = context.updateFailureText(failure).ifBlank { context.appText("android.update.feedFailed") }
}
