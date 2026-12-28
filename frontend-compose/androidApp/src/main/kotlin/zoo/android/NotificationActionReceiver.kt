package zoo.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val push = intent.data?.scheme == "zoo-push-action"
        val controller = AndroidNotifications.active
        if (!push && controller == null) return
        val result = goAsync()
        val scope = CoroutineScope(Dispatchers.Main.immediate)
        val action = if (push) scope.launch {
            (context.applicationContext as ZooApplication).sessions.pushAction(intent)
        } else checkNotNull(controller).dispatch(intent)
        scope.launch { finishNotificationBroadcast(action) { result.finish() } }
    }
}
