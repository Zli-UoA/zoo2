package zoo.android

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class ZooMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) { AndroidPushRegistration.tokenChanged() }
    override fun onMessageReceived(message: RemoteMessage) = receivePush(message.data, message.sentTime)
}
