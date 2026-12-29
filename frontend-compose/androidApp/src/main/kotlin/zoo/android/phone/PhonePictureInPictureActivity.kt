package zoo.android.phone

import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.drawable.Icon
import android.os.Bundle
import android.util.Rational
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import works.zli.zoo.R
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.launch
import zoo.android.callPeerId
import zoo.android.phoneDisplayDispatcher
import zoo.text
import zoo.android.ui.*

/** A separate activity keeps the caller display and controls independent of the chat UI. */
class PhonePictureInPictureActivity : ComponentActivity() {
    private var store: DeviceCallStore? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val host = AndroidPhoneHost.current
        val id = intent.getStringExtra(PHONE_CALL)
        if (host == null || id == null || !host.matches(intent.getStringExtra(PHONE_SESSION), id) ||
            host.controller.call?.status != "active"
        ) {
            finish()
            return
        }
        val call = checkNotNull(host.controller.call)
        val small = isInPictureInPictureMode
        val hangup = host.app.t("sip.hangup")
        val open = callActivity(this, host, id, "OPEN")
        val end = endCall(this, host, id)
        val parameters = PictureInPictureParams.Builder()
            .setAspectRatio(Rational(1, 1))
            .setActions(listOf(RemoteAction(Icon.createWithResource(this, R.drawable.ic_phone_hangup), hangup, hangup, end)))
            .build()
        val session = intent.getStringExtra(PHONE_SESSION)
        fun valid() = !isFinishing && host.matches(session, id) && host.controller.call?.status == "active"
        val surface = DeviceCallStore(lifecycleScope, DeviceCall(
            id, call.label, incoming = false, hasUser = call.kind == "dm", channelRoom = call.kind == "channel",
            small = small, enterOnResume = savedInstanceState == null && !small,
        ), ::valid, avatars = {
            if (call.kind != "dm") flowOf(null) else {
                val members = if (call.peerUserId == null) host.app.repo.members.rows else flowOf(emptyList())
                combine(host.app.repo.users.replicatedRows, members) { users, rows ->
                    val peer = call.peerUserId ?: callPeerId(call.target, host.app.config.userId, rows)
                    users.firstOrNull { it.text("id") == peer }?.text("avatar_url")
                }.flowOn(phoneDisplayDispatcher)
            }
        }, finish = ::finish, enter = {
            val entered = runCatching { enterPictureInPictureMode(parameters) }.getOrDefault(false)
            if (!entered) Toast.makeText(this, phoneLabel(this, "androidPhone.pipUnavailable",
                "Check Picture-in-picture in Android settings."), Toast.LENGTH_LONG).show()
            entered
        }) { action -> runCatching { (if (action == DeviceControl.Expand) open else end).send() } }
        store = surface
        // Ending the call must also remove an obscured PiP task. Only directory/image reads stop on hide.
        lifecycleScope.launch {
            snapshotFlow { host.valid(id) && host.controller.call?.status == "active" }.collect { active ->
                if (!active) surface.dispatch(DeviceIntent.Closed)
            }
        }
        setContent {
            val state by surface.state.collectAsState()
            val visit = state.visit
            val avatar = rememberCallImage(host.app, state.avatar, state.visible)
            val colors = AndroidColors(dark = true)
            val motion = state.visible && !windowReducedMotion()
            BoxWithConstraints(Modifier.fillMaxSize().background(colors.background)
                .contentArrival(state.small, enabled = motion), contentAlignment = Alignment.Center) {
                val portraitSize = if (state.small) minOf(maxWidth, maxHeight) * .64f
                    else minOf(CallDesign.avatarSize, maxHeight / 4)
                Column(
                    if (state.small) Modifier else Modifier.safeDrawingPadding().padding(CallDesign.sectionGap),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(CallDesign.identityGap),
                ) {
                    CallPortrait(AndroidScreen.Call(state.label, incoming = false, active = true, avatar = avatar,
                        hasUser = state.hasUser, channelRoom = state.channelRoom), colors, portraitSize)
                    if (!state.small) {
                        Text(host.app.t("sip.status.active"), color = colors.foreground)
                        TextAction(host.app.t("androidPhone.expandCall"), colors, icon = UiIcon.Phone) {
                            surface.dispatch(DeviceIntent.Action(visit, DeviceControl.Expand))
                        }
                        TextAction(hangup, colors, style = TextActionStyle.Neutral, icon = UiIcon.PhoneOff) {
                            surface.dispatch(DeviceIntent.Action(visit, DeviceControl.End))
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val session = intent.getStringExtra(PHONE_SESSION)
        val id = intent.getStringExtra(PHONE_CALL)
        val host = AndroidPhoneHost.current ?: return
        if (session != this.intent.getStringExtra(PHONE_SESSION) || id != this.intent.getStringExtra(PHONE_CALL) ||
            !host.matches(session, id) || host.controller.call?.status != "active"
        ) return

        setIntent(intent)
        store?.dispatch(DeviceIntent.Reopen(isInPictureInPictureMode))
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
        super.onDestroy()
    }

    override fun onPostResume() {
        super.onPostResume()
        store?.dispatch(DeviceIntent.Resume(isInPictureInPictureMode))
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        store?.dispatch(DeviceIntent.Mode(isInPictureInPictureMode))
    }

    companion object {
        internal fun open(context: Context, host: AndroidPhoneHost, id: String) {
            if (!host.valid(id) || host.controller.call?.status != "active") return
            context.startActivity(Intent(context, PhonePictureInPictureActivity::class.java)
                .putExtra(PHONE_SESSION, host.token).putExtra(PHONE_CALL, id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }
}
