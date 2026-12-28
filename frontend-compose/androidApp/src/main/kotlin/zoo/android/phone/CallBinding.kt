package zoo.android

import android.view.View
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import zoo.*
import zoo.android.phone.*
import zoo.android.ui.*
import zoo.phone.PhoneController

internal val phoneDisplayDispatcher = Dispatchers.Default.limitedParallelism(2)

private val ConnectedScreenState.callVisit get() = "${navigation.visitId}:$feedScreenRevision"

private fun PhoneController.frame(
    window: ConnectedScreenState, env: Environment, presentation: Int,
    fullScreenAllowed: Boolean?, pip: Boolean,
): CallFrame {
    val navigation = window.navigation
    val overlay = window.overlay
    val main = navigation.conversation == null
    val current = call.takeIf { main }
    val audio = if (current?.status == "active" || overlay == "call" || overlay == "call-audio")
        CallAudio(audioProcessing, deepFilter?.state, denoiseStatus, audioProcessingFailed, audioProcessingUnconfirmed) else null
    val video = current?.takeUnless { it.kind == "sip" }?.let {
        CallVideo(videoAvailable && cameraSupported, cameraOn, cameraBusy, cameraSwitchable, cameraError,
            sfuRoom, videoQuality, videoVisible, videoFullscreen)
    }
    val status = current?.takeUnless { it.kind == "sip" || it.status == "incoming" }?.let {
        CallStatus(roomConnected, micTrackState, heartbeatAgeSeconds, heartbeatFailures, iceServerKinds,
            participants.size, inviteBusy, inviteError)
    }
    return CallFrame(window.callVisit, navigation.channelId, overlay, presentation, main && env.visible,
        env.online, current, main && error, main && roomFull, pip, fullScreenAllowed, audio, video, status)
}

private fun AndroidUiAction.callIntent(): CallIntent? = when (this) {
    AndroidUiAction.StartCall -> CallIntent.Start
    AndroidUiAction.MinimizeCall -> CallIntent.Minimize
    AndroidUiAction.FloatCall -> CallIntent.Float
    AndroidUiAction.Answer -> CallIntent.Answer
    AndroidUiAction.HangUp -> CallIntent.End
    AndroidUiAction.MuteCall -> CallIntent.Mute
    AndroidUiAction.SpeakerCall -> CallIntent.Speaker
    AndroidUiAction.ToggleCamera -> CallIntent.ToggleCamera
    AndroidUiAction.SwitchCamera -> CallIntent.SwitchCamera
    AndroidUiAction.ExitVideoFullscreen -> CallIntent.ExitFullscreen
    AndroidUiAction.DismissCameraError -> CallIntent.ClearCameraError
    is AndroidUiAction.SetCallQuality -> CallIntent.Quality(mode)
    is AndroidUiAction.WatchCallDiagnostics -> CallIntent.Diagnostics(on)
    is AndroidUiAction.InviteToCall -> CallIntent.Invite(userId)
    is AndroidUiAction.CancelCallInvite -> CallIntent.CancelInvite(id)
    else -> callSetting()
}

private class CallActions(
    val app: Session, val phone: PhoneController, val window: ConnectedScreenState,
    val presentation: Int, val openIncoming: (() -> Unit)?, val openPip: ((String) -> Unit)?, val background: () -> Unit,
) {
    fun current(frame: CallFrame): Boolean {
        val navigation = window.navigation
        return phone.isOpen && app.scope.isActive && navigation.conversation == null && navigation.visible && app.env.visible &&
            frame.visit == window.callVisit && frame.overlay == window.overlay && frame.channel == navigation.channelId &&
            frame.presentation == presentation && frame.call?.id == phone.call?.id && frame.call?.status == phone.call?.status
    }

    fun perform(scope: CoroutineScope, frame: CallFrame, intent: CallIntent, currentVisit: () -> Boolean) {
        if (!current(frame)) return
        when (intent) {
            CallIntent.Start, is CallIntent.Invite -> scope.launch {
                val channel = if (intent is CallIntent.Invite) frame.call?.target else frame.channel
                if (channel == null || !app.env.online) return@launch
                val data = PhoneDirectory(app)
                val target = withContext(phoneDisplayDispatcher) { data.target(channel, (intent as? CallIntent.Invite)?.user) }
                    ?: return@launch
                if (!currentVisit() || !current(frame) || !app.env.online || !data.current(app) ||
                    channel in app.repo.channelsWithoutAccess.value || app.isEncryptedChannel(channel)) return@launch
                when {
                    intent is CallIntent.Invite -> phone.inviteToChannelCall(intent.user)
                    target.dm -> phone.callDm(channel, target.title, target.peer)
                    else -> phone.callChannel(channel, target.title)
                }
            }
            CallIntent.Answer -> phone.answer()
            CallIntent.End -> phone.hangup()
            CallIntent.Mute -> phone.mute()
            CallIntent.Speaker -> phone.speaker()
            CallIntent.Back -> background()
            CallIntent.Float -> frame.call?.id?.let { openPip?.invoke(it) }
            CallIntent.ClearError -> phone.clearError()
            CallIntent.ToggleCamera -> phone.toggleCamera()
            CallIntent.SwitchCamera -> phone.switchCamera()
            CallIntent.ExitFullscreen -> phone.exitVideoFullscreen()
            CallIntent.ClearCameraError -> phone.clearCameraError()
            is CallIntent.Quality -> phone.changeVideoQuality(intent.mode)
            is CallIntent.CancelInvite -> if (app.env.online) phone.cancelChannelInvite(intent.id)
            is CallIntent.Audio -> phone.applyCallAudio(intent)
            is CallIntent.Setting -> when (intent.id) {
                "incoming-screen" -> openIncoming?.invoke()
                "call-audio", "sip" -> { window.query = ""; window.overlay = intent.id }
            }
            CallIntent.Minimize, CallIntent.Restore, is CallIntent.Diagnostics -> Unit
        }
    }
}

@Composable
internal fun rememberCallBinding(
    app: Session, phone: PhoneController, window: ConnectedScreenState, env: Environment,
    presentation: Int, fullScreenAllowed: Boolean?, openIncoming: (() -> Unit)?,
    openPip: ((String) -> Unit)?, videoView: () -> View?, background: () -> Unit,
): CallBinding {
    val frame = phone.frame(window, env, presentation, fullScreenAllowed, openPip != null)
    val scope = rememberCoroutineScope()
    val actions by rememberUpdatedState(CallActions(app, phone, window, presentation, openIncoming, openPip, background))
    val store = remember(window, phone) {
        val diagnosticOwner = Any()
        CallStore(scope, frame, { observeCallRoster(app, phone, it) },
            { phone.watchDiagnostics(it, diagnosticOwner) }) { input, intent, valid ->
            actions.perform(this, input, intent, valid)
        }
    }
    DisposableEffect(store) { onDispose { store.close() } }
    SideEffect { store.display(frame) }
    val published by key(store) { store.state.collectAsState() }
    // Do not show the previous caller, or allow their actions, during the composition that changes the target.
    val display = published.display(frame)
    val screen = frame.call?.let { call ->
        val roster = display.roster
        val avatar = rememberCallImage(app, roster?.avatar, frame.visible)
        val video = frame.video
        val status = frame.status
        val active = call.status == "active"
        AndroidScreen.Call(
            roster?.name ?: call.label, call.status == "incoming", active, call.muted, call.speaker,
            avatar = avatar, hasUser = roster?.hasUser ?: (call.peerUserId != null), minimize = !frame.error,
            pictureInPicture = active && frame.pip, status = app.t("sip.status.${call.status}"),
            connection = status?.let {
                CallConnection(it.connected, roster?.peers.orEmpty(), active, it.mic, it.age, it.failures, it.servers,
                    video?.quality?.takeIf { video.available && !video.sfu })
            },
            invites = if (call.kind == "channel" && active && status != null)
                CallInvites(roster?.candidates.orEmpty(), roster?.pending.orEmpty(), roster?.slots ?: 0,
                    status.inviting, status.inviteError) else null,
            participantCount = status?.participants?.takeIf { call.kind == "channel" && active },
            channelRoom = call.kind == "channel",
            incomingChannel = call.channelLabel.takeIf { call.status == "incoming" }.orEmpty(),
            audioProcessing = if (active) callAudioGroups(app, checkNotNull(frame.audio)) else null,
            camera = if (active && video?.available == true) CallCamera(
                video.on, video.busy, !video.sfu, video.error, app.t("call.videoUnavailableSfu").takeIf { video.sfu },
                video.switchable,
            ) else null,
            video = if (active && video?.visible == true) videoView()?.let { view -> { CallVideoSurface(view) } } else null,
            videoFullscreen = video?.fullscreen == true, connectedAt = call.connectedAt,
            mutePending = call.muteRequested != null, muteUnconfirmed = call.muteUnconfirmed, muteFailed = call.muteFailed,
            speakerPending = call.speakerRequested != null, speakerFailed = call.speakerFailed,
        )
    }
    return CallBinding(app, phone, display, screen, env.dark) { intent ->
        if (actions.current(frame)) store.dispatch(CallCommand(display.revision, intent))
    }
}

internal class CallBinding(
    private val app: Session, private val phone: PhoneController, private val state: CallState,
    val screen: AndroidScreen.Call?, private val dark: Boolean, private val send: (CallIntent) -> Unit,
) {
    val call = state.frame.call
    val showFull = state.full
    fun back() = send(CallIntent.Back)
    fun restore() = send(CallIntent.Restore)
    fun audioLevel() = if (showFull && state.frame.visible && phone.call?.id == call?.id) phone.remoteAudioLevel else 0f
    fun dispatch(action: AndroidUiAction): Boolean {
        val intent = action.callIntent() ?: return false
        send(intent)
        return true
    }

    fun settings() = callCategory(app, checkNotNull(state.frame.audio).processing, state.frame.fullScreenAllowed)
    fun audioSettings() = AndroidScreen.SettingsDetail(
        app.t("call.audioProcessingTitle"), callAudioGroups(app, checkNotNull(state.frame.audio)),
        scopeNote = app.t("settings.scopeDevice"), settingsId = "call-audio",
        microphoneTest = if (call == null) { colors ->
            key(phone, state.frame.visit) { MicrophoneTest(colors, phone::prepareMicTest, state.frame.visible) }
        } else null,
    )

    @Composable
    fun ErrorDialog() {
        if (!state.frame.error) return
        val clear = { send(CallIntent.ClearError) }
        ZooDialog(
            AndroidColors(dark), onDismissRequest = clear,
            title = { Text(app.t(if (state.frame.roomFull) "call.full" else "androidPhone.callError")) },
            confirmButton = { DialogAction(app.t("common.close"), UiIcon.Close, click = clear) },
        )
    }
}
