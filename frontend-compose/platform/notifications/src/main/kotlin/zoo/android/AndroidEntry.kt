package zoo.android

import android.content.ComponentName
import android.content.Context
import android.content.Intent

/** 通知と Telecom がプロセスの起動前にも指定できる、マニフェスト上の送信先。 */
enum class AndroidEntry(private val className: String) {
    Main("zoo.android.MainActivity"),
    Bubble("zoo.android.BubbleActivity"),
    NotificationAction("zoo.android.NotificationActionReceiver"),
    IncomingCall("zoo.android.phone.IncomingCallActivity"),
    PhoneAction("zoo.android.phone.PhoneActionReceiver"),
    Audio("zoo.android.phone.PhoneService"),
    Connection("zoo.android.phone.ZooConnectionService");

    fun component(context: Context) = ComponentName(context, className)
    fun intent(context: Context): Intent = Intent().setComponent(component(context))
}
