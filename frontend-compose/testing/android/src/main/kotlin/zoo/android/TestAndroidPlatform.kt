package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import zoo.Config
import zoo.NotificationKeywordRpc

val unexpectedKeywordRpc = NotificationKeywordRpc { _, _, _ -> error("Unexpected keyword request") }

fun testActivityActions(activity: Activity) =
    ActivityActions(activity, { emptyList() }, {}, { true }, { _, _, _ -> }, {}, {})

fun testAndroidPlatform(activity: Activity, http: HttpClient, config: Config): AndroidPlatform {
    val screens = SessionScreens<ActivityActions>()
    val window = testActivityActions(activity)
    screens.attach(window, calls = true)
    screens.update(window, visible = true, resumed = true)
    return AndroidPlatform(activity.applicationContext, http, DeviceAuth(http), config.apiBaseUrl, config.userId,
        {}, screens, unexpectedKeywordRpc, inputWriter = TestInputWriter())
}
