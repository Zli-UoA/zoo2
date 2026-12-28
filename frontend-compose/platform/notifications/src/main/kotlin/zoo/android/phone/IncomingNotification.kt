package zoo.android.phone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import zoo.android.AndroidEntry

const val PHONE_SESSION = "zoo.phone.session"
const val PHONE_CALL = "zoo.phone.call"

const val INCOMING_NOTIFICATION = 604

const val INCOMING_CLOSED_ACTION = "zoo.phone.INCOMING_CLOSED"

fun ensureIncomingChannel(context: Context, name: String) {
    val manager = context.getSystemService(NotificationManager::class.java)
    manager.createNotificationChannel(NotificationChannel(
        INCOMING_CHANNEL, name, NotificationManager.IMPORTANCE_HIGH,
    ).apply {
        enableVibration(true)
        vibrationPattern = longArrayOf(0, 400, 200, 400)
        setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build())
    })
}

fun incomingPresentation(
    context: Context,
    builder: Notification.Builder,
    tag: String?,
    callId: String,
    answer: PendingIntent,
    dismiss: PendingIntent,
    dismissLabel: String,
    timeoutMillis: Long = 0,
    callerName: String? = null,
    nativeSession: String? = null,
    incomingChannel: String = "",
) {
    builder.setOngoing(true).addExtras(Bundle().apply {
        putString(PHONE_CALL, callId)
        putString(PHONE_SESSION, nativeSession)
    })
    val screen = AndroidEntry.IncomingCall.intent(context)
        .setData(Uri.parse("zoo-phone://incoming/$callId"))
        .putExtra("tag", tag).putExtra("answer", answer).putExtra("dismiss", dismiss)
        .putExtra("dismissLabel", dismissLabel)
        .putExtra("callerName", callerName)
        .putExtra("incomingChannel", incomingChannel)
        .putExtra(PHONE_CALL, callId).putExtra(PHONE_SESSION, nativeSession)
        .putExtra("deadline", if (timeoutMillis > 0) System.currentTimeMillis() + timeoutMillis else 0L)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION)
    builder.setFullScreenIntent(PendingIntent.getActivity(
        context, 0, screen, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    ), true)
}

fun dismissIncomingCall(context: Context, tag: String? = null) {
    context.getSystemService(NotificationManager::class.java).cancel(tag, INCOMING_NOTIFICATION)
    context.sendBroadcast(Intent(INCOMING_CLOSED_ACTION).setPackage(context.packageName).putExtra("tag", tag))
}

/** Some Android builds reject a separate CallStyle notification without a full-screen intent. */
fun postIncomingNotification(builder: Notification.Builder, answer: Notification.Action, end: Notification.Action, post: (Notification) -> Unit) {
    // A silent update (such as replacing a push alert with the live call) stops an insistent alert.
    builder.setOnlyAlertOnce(false)
    fun notification() = builder.build().apply { flags = flags or Notification.FLAG_INSISTENT }
    try { post(notification()) }
    catch (failure: IllegalArgumentException) {
        if (Build.VERSION.SDK_INT < 31) throw failure
        builder.setStyle(null).setActions(answer, end)
        post(notification())
    }
}
