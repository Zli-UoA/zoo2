package zoo.android.phone

import android.app.*
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class PhoneService : CallAudioService()

class PhoneActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == DM_PUSH_DISMISS_ACTION) {
            dismissPushedDmCall(context, intent)
            return
        }
        if (intent.action != "zoo.phone.END") return
        val host = AndroidPhoneHost.current ?: return
        val id = intent.getStringExtra(PHONE_CALL) ?: return
        if (host.matches(intent.getStringExtra(PHONE_SESSION), id)) host.end(id)
    }
}
