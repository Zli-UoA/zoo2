package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.android.ui.AndroidUiAction

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class InteractionSettingsTest {
    @Test
    fun reversingBeforeSessionUpdateRestoresTheSavedPreference() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val http = HttpClient(MockEngine { error("Local settings require no network") })
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        try {
            val binding = InteractionSettingsBinding(platform)
            binding.dispatch(AndroidUiAction.Toggle("swipe", false))
            assertFalse(binding.snapshot().swipeReply)
            binding.dispatch(AndroidUiAction.Toggle("swipe", true))
            assertTrue(platform.env.swipeReply)
            assertTrue(activity.getSharedPreferences("preferences", 0).getBoolean("swipe-reply", false))
        } finally {
            platform.close()
            http.close()
            activity.finish()
        }
    }
}
