package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import zoo.Config

internal fun testActivityActions(activity: Activity) =
    ActivityActions(activity, { emptyList() }, {}, { true }, { _, _, _ -> }, {}, {})

internal fun testAndroidPlatform(activity: Activity, http: HttpClient, config: Config): AndroidPlatform {
    val screens = SessionScreens<ActivityActions>()
    val window = testActivityActions(activity)
    screens.attach(window, calls = true)
    screens.update(window, visible = true, resumed = true)
    return AndroidPlatform(activity.applicationContext, http, DeviceAuth(http), config.apiBaseUrl, config.userId, {}, screens)
}
