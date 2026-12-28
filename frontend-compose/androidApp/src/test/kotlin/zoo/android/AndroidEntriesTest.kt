package zoo.android

import android.content.ComponentName
import android.content.pm.PackageManager
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.android.phone.IncomingCallActivity
import zoo.android.phone.PhoneActionReceiver
import zoo.android.phone.PhonePictureInPictureActivity
import zoo.android.phone.PhoneService
import zoo.android.phone.ZooConnectionService

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AndroidEntriesTest {
    @Test fun explicitNotificationAndTelecomDestinationsResolveInTheInstalledApp() {
        val app = RuntimeEnvironment.getApplication()
        val destinations = mapOf(
            AndroidEntry.Main to MainActivity::class.java,
            AndroidEntry.Bubble to BubbleActivity::class.java,
            AndroidEntry.NotificationAction to NotificationActionReceiver::class.java,
            AndroidEntry.IncomingCall to IncomingCallActivity::class.java,
            AndroidEntry.PhoneAction to PhoneActionReceiver::class.java,
            AndroidEntry.Audio to PhoneService::class.java,
            AndroidEntry.Connection to ZooConnectionService::class.java,
        )
        for (entry in AndroidEntry.entries) {
            assertEquals(ComponentName(app, destinations.getValue(entry)), entry.intent(app).component)
        }
        val manager = app.packageManager
        @Suppress("DEPRECATION")
        val installed = manager.getPackageInfo(app.packageName,
            PackageManager.GET_ACTIVITIES or PackageManager.GET_SERVICES or PackageManager.GET_RECEIVERS)
        val activities = installed.activities.orEmpty().associateBy { it.name }
        val services = installed.services.orEmpty().associateBy { it.name }
        val receivers = installed.receivers.orEmpty().associateBy { it.name }
        assertTrue(activities.getValue(MainActivity::class.java.name).exported)
        assertTrue(activities.getValue(ReauthCallbackActivity::class.java.name).exported)
        for (activity in listOf(BubbleActivity::class.java, IncomingCallActivity::class.java, PhonePictureInPictureActivity::class.java)) {
            assertFalse(activities.getValue(activity.name).exported)
        }
        assertFalse(services.getValue(ZooMessagingService::class.java.name).exported)
        assertFalse(services.getValue(PhoneService::class.java.name).exported)
        assertEquals(android.Manifest.permission.BIND_TELECOM_CONNECTION_SERVICE,
            services.getValue(ZooConnectionService::class.java.name).permission)
        assertFalse(receivers.getValue(NotificationActionReceiver::class.java.name).exported)
        assertFalse(receivers.getValue(PhoneActionReceiver::class.java.name).exported)
    }
}
