package zoo.android.phone

import android.telecom.*
import android.telecom.Connection.*

internal interface ConnectionActions {
    fun valid(id: String): Boolean
    fun answer(id: String)
    fun end(id: String)
    fun tone(id: String, tone: String)
    fun incomingUi(id: String)
    fun audio(id: String, speaker: Boolean, muted: Boolean?)
}

class ZooConnection internal constructor(private val actions: ConnectionActions, val id: String, incoming: Boolean) : Connection() {
    private var nativeMuted = false
    var supportedAudioRoutes: Int = 0
        private set
    init {
        connectionProperties = PROPERTY_SELF_MANAGED
        connectionCapabilities = CAPABILITY_MUTE
        audioModeIsVoip = true
        // Telecom does not own the ringback audio of a self-managed call.
        if (incoming) setRinging() else setDialing()
    }
    override fun onAnswer() { if (actions.valid(id)) actions.answer(id) }
    override fun onAnswer(videoState: Int) = onAnswer()
    override fun onReject() { if (actions.valid(id)) actions.end(id) }
    override fun onDisconnect() = onReject()
    override fun onAbort() = onReject()
    override fun onPlayDtmfTone(c: Char) { if (actions.valid(id)) actions.tone(id, c.toString()) }
    override fun onShowIncomingCallUi() { if (actions.valid(id)) actions.incomingUi(id) }
    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onCallAudioStateChanged(state: CallAudioState) {
        if (actions.valid(id)) {
            supportedAudioRoutes = state.supportedRouteMask
            val changed = state.isMuted.takeIf { it != nativeMuted }
            nativeMuted = state.isMuted
            actions.audio(id, state.route == CallAudioState.ROUTE_SPEAKER, changed)
        }
    }
}
