package zoo.android.phone

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import androidx.annotation.RequiresApi
import zoo.android.AndroidEntry
import zoo.android.PushBinding
import zoo.android.zooNotification
import zoo.phone.PhoneCall

private const val CALL_NOTIFICATION = 600
// Reuse the existing channel to preserve notification settings across upgrades.

/** The foreground service exists only while a call needs access to the microphone. */
abstract class CallAudioService : Service() {
    private var host: AndroidPhoneHost? = null
    private var callId: String? = null

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val current = AndroidPhoneHost.current
        val id = intent?.getStringExtra(PHONE_CALL)
        if (current == null || id == null ||
            !current.matches(intent.getStringExtra(PHONE_SESSION), id) || current.audioCall(id) == null
        ) {
            if (host !== current || current?.audioCall(callId) == null) {
                runCatching { acknowledgeStart() }
                stopSelf(startId)
            }
            return START_NOT_STICKY
        }

        host = current
        callId = id
        if (refresh()) current.audioStarted(this, id)
        return START_NOT_STICKY
    }

    private fun acknowledgeStart() {
        val manager = getSystemService(NotificationManager::class.java)
        if (manager.getNotificationChannel(CALL_CHANNEL) == null) {
            manager.createNotificationChannel(NotificationChannel(
                CALL_CHANNEL, "Zoo", NotificationManager.IMPORTANCE_LOW,
            ))
        }
        val builder = zooNotification(this, CALL_CHANNEL)
            .setContentTitle("Zoo")
            .setCategory(Notification.CATEGORY_CALL)
            .setGroup("zoo.phone.starting")
            .setGroupSummary(true)
            .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_DEFERRED)
        }
        val notification = builder.build()
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(CALL_NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
        } else startForeground(CALL_NOTIFICATION, notification)
    }

    internal fun refresh(): Boolean {
        val current = host?.takeIf { it === AndroidPhoneHost.current } ?: return false
        val call = current.audioCall(callId) ?: return false
        val manager = getSystemService(NotificationManager::class.java)
        return try {
            manager.createNotificationChannel(NotificationChannel(
                CALL_CHANNEL, current.app.t("androidPhone.nativeCalls"), NotificationManager.IMPORTANCE_LOW,
            ))
            val end = endCall(this, current, call.id)
            val builder = callNotification(this, current, call, CALL_CHANNEL)
            if (Build.VERSION.SDK_INT >= 31) builder.setStyle(Notification.CallStyle.forOngoingCall(person(call), end))
            else builder.addAction(action(current.app.t("sip.hangup"), end))

            val notification = builder.build()
            if (Build.VERSION.SDK_INT >= 30) startForeground(
                CALL_NOTIFICATION, notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
            else if (Build.VERSION.SDK_INT >= 29) {
                startForeground(CALL_NOTIFICATION, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
            } else startForeground(CALL_NOTIFICATION, notification)
            true
        } catch (_: RuntimeException) {
            // While-in-use microphone access may be denied for a background answer.
            runCatching { acknowledgeStart() }
            try {
                current.audioFailed(call.id)
            } finally {
                stopSelf()
            }
            false
        }
    }

    override fun onDestroy() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        host?.serviceDestroyed(this)
        super.onDestroy()
    }
}

internal fun showIncomingCall(context: Context, host: AndroidPhoneHost, call: PhoneCall, tag: String? = null, needsMicrophone: Boolean = false) {
    val manager = context.getSystemService(NotificationManager::class.java)
    ensureIncomingChannel(context, host.app.t("sip.status.incoming"))
    val answer = callActivity(context, host, call.id, "ANSWER")
    val end = endCall(context, host, call.id)
    val answerAction = action(host.app.t("sip.answer"), answer)
    val endAction = action(host.app.t("sip.hangup"), end)
    val builder = callNotification(context, host, call, INCOMING_CHANNEL)
    if (needsMicrophone) {
        val hint = phoneLabel(context, "androidPhone.answerMicPermission", "Tap to allow microphone access and answer.")
        builder.setContentIntent(answer).setSubText(hint).setContentText(hint)
    }
    incomingPresentation(context, builder, tag, call.id, answer, end, endAction.title.toString(),
        callerName = call.label.takeIf { call.kind != "sip" }, nativeSession = host.token, incomingChannel = call.channelLabel)
    if (Build.VERSION.SDK_INT >= 31) {
        builder.setStyle(Notification.CallStyle.forIncomingCall(person(call), end, answer))
    } else builder.setActions(answerAction, endAction)

    synchronized(PushBinding.lock) {
        if (tag != null && PushBinding(context).dmInviteEnded(tag.substringAfterLast(':'))) return
        postIncomingNotification(builder, answerAction, endAction) { manager.notify(tag, INCOMING_NOTIFICATION, it) }
    }
}

@RequiresApi(28)
private fun person(call: PhoneCall) = Person.Builder().setName(call.presentationLabel.ifBlank { "Zoo" }).build()

private fun action(label: String, intent: PendingIntent) =
    Notification.Action.Builder(null as Icon?, label, intent).build()

private fun callNotification(context: Context, host: AndroidPhoneHost, call: PhoneCall, channel: String) =
    zooNotification(context, channel)
        .setContentTitle(call.presentationLabel.ifBlank { "Zoo" })
        .setContentText(host.app.t("sip.status.${call.status}"))
        .setContentIntent(callActivity(context, host, call.id, "OPEN"))
        .setCategory(Notification.CATEGORY_CALL)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setVisibility(Notification.VISIBILITY_PRIVATE)
        .setPublicVersion(zooNotification(context, channel)
            .setContentTitle("Zoo").setContentText(host.app.t("sip.title")).build())

private fun callIntent(context: Context, component: AndroidEntry, host: AndroidPhoneHost, id: String, action: String) =
    component.intent(context).setAction("zoo.phone.$action")
        .setData(Uri.parse("zoo-phone://${host.token}/$id/$action"))
        .putExtra(PHONE_SESSION, host.token).putExtra(PHONE_CALL, id)

fun callActivity(context: Context, host: AndroidPhoneHost, id: String, action: String): PendingIntent =
    PendingIntent.getActivity(context, 0, callIntent(context, AndroidEntry.Main, host, id, action)
        .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP), PendingIntent.FLAG_IMMUTABLE)

fun endCall(context: Context, host: AndroidPhoneHost, id: String): PendingIntent =
    PendingIntent.getBroadcast(context, 0, callIntent(context, AndroidEntry.PhoneAction, host, id, "END"),
        PendingIntent.FLAG_IMMUTABLE)
