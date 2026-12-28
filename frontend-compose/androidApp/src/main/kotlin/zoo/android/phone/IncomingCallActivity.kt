package zoo.android.phone

import android.app.KeyguardManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.setContent
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import zoo.android.phoneDisplayDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import zoo.takeGraphemes
import zoo.text
import zoo.android.ui.AndroidColors
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.CallPage
import zoo.android.ui.IncomingCallFrame

internal fun incomingCallerInitials(name: String): String =
    takeGraphemes(name.trim().takeWhile { !it.isWhitespace() }, 2).uppercase()

/** A lock-screen surface contains call controls only. The main app opens after unlocking. */
class IncomingCallActivity : ComponentActivity() {
    private var store: DeviceCallStore? = null
    private val closed = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.getStringExtra("tag") == this@IncomingCallActivity.intent.getStringExtra("tag")) store?.dispatch(DeviceIntent.Closed)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val answer = IntentCompat.getParcelableExtra(intent, "answer", PendingIntent::class.java)
        val dismiss = IntentCompat.getParcelableExtra(intent, "dismiss", PendingIntent::class.java)
        if (answer == null || dismiss == null) {
            finish()
            return
        }
        if (Build.VERSION.SDK_INT < 27) {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        ContextCompat.registerReceiver(this, closed, IntentFilter(INCOMING_CLOSED_ACTION), ContextCompat.RECEIVER_NOT_EXPORTED)
        if (!hasIncomingNotification()) {
            finish()
            return
        }
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
        )
        val deadline = intent.getLongExtra("deadline", 0)
        val title = phoneLabel(this, "sip.status.incoming", "Incoming call")
        val answerLabel = phoneLabel(this, "sip.answer", "Answer")
        val dismissLabel = intent.getStringExtra("dismissLabel") ?: phoneLabel(this, "common.close", "Close")
        val callerName = intent.getStringExtra("callerName")?.trim()?.takeIf { it.isNotEmpty() }
        val callId = intent.getStringExtra(PHONE_CALL) ?: return finish()
        val session = intent.getStringExtra(PHONE_SESSION)
        val host = AndroidPhoneHost.current?.takeIf { it.matches(session, callId) }
        fun valid() = !isFinishing && (deadline <= 0L || deadline > System.currentTimeMillis()) &&
            (session == null || host != null && host.matches(session, callId) && host.controller.call?.status == "incoming") &&
            hasIncomingNotification()
        val surface = DeviceCallStore(lifecycleScope, DeviceCall(
            callId, callerName ?: "Zoo", incoming = true, hasUser = callerName != null,
            channel = intent.getStringExtra("incomingChannel").orEmpty(),
        ), ::valid, avatars = {
            val peer = host?.controller?.call?.peerUserId
            if (host == null || peer == null) flowOf(null) else host.app.repo.users.replicatedRows.map { rows ->
                rows.firstOrNull { it.text("id") == peer }?.text("avatar_url")
            }.flowOn(phoneDisplayDispatcher)
        }, finish = ::finish, unlock = ::unlock) { action ->
            try { (if (action == DeviceControl.Answer) answer else dismiss).send() }
            catch (_: PendingIntent.CanceledException) { }
        }
        store = surface
        if (deadline > 0L) lifecycleScope.launch {
            delay((deadline - System.currentTimeMillis()).coerceAtLeast(0L))
            surface.dispatch(DeviceIntent.Closed)
        }
        // MainActivity の翻訳と文字スタイルはこの Activity に届かないので、応答ボタンと同じ表示言語の辞書と
        // localeList を渡す（招待文などを表示言語にし、漢字の字形も表示言語に合わせる）。
        val translate = phoneTranslation(this)
        val language = phoneDictionaryLocale(this)
        setContent {
            val state by surface.state.collectAsState()
            val visit = state.visit
            val avatar = rememberCallImage(host?.app, state.avatar, state.visible)
            val colors = AndroidColors(dark = true)
            val motion = android.provider.Settings.Global.getFloat(
                contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f,
            ) != 0f
            IncomingCallFrame(language, translate, colors) {
                CallPage(
                    AndroidScreen.Call(state.label, incoming = true, avatar = avatar,
                        hasUser = state.hasUser, status = title,
                        incomingChannel = state.channel),
                    colors, motion, { 0f }, dispatch = { action ->
                        when (action) {
                            AndroidUiAction.Answer -> surface.dispatch(DeviceIntent.Action(visit, DeviceControl.Answer))
                            AndroidUiAction.HangUp -> surface.dispatch(DeviceIntent.Action(visit, DeviceControl.Dismiss))
                            else -> Unit
                        }
                    }, answerLabel = answerLabel, dismissLabel = dismissLabel,
                )
            }
        }
    }

    private fun hasIncomingNotification(): Boolean {
        val tag = intent.getStringExtra("tag")
        return getSystemService(NotificationManager::class.java).activeNotifications.any {
            it.id == INCOMING_NOTIFICATION && it.tag == tag &&
                it.notification.extras.getString(PHONE_CALL) == intent.getStringExtra(PHONE_CALL) &&
                it.notification.extras.getString(PHONE_SESSION) == intent.getStringExtra(PHONE_SESSION)
        }
    }

    private fun unlock(done: (Boolean) -> Unit) {
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (!keyguard.isKeyguardLocked) done(true)
        else keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() = done(true)
            override fun onDismissCancelled() = done(false)
            override fun onDismissError() = done(false)
        })
    }

    override fun onStart() {
        super.onStart()
        store?.dispatch(DeviceIntent.Visible(true))
    }

    override fun onStop() {
        store?.dispatch(DeviceIntent.Visible(false))
        super.onStop()
    }

    override fun onDestroy() {
        store?.close()
        runCatching { unregisterReceiver(closed) }
        super.onDestroy()
    }
}
