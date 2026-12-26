package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.*
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.TopPage

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WindowNavigationTest {
    @Test fun twoWindowsCanNavigateAndGoBackIndependentlyOnOneSession() = runTest {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val repo = Repository(config, transport, http, backgroundScope, synchronize = false)
        val session = Session(repo, backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val first = ConnectedScreenState(session, platform, phone.controller, navigation = NavigationHistory())
        val second = ConnectedScreenState(session, platform, phone.controller, navigation = NavigationHistory("/"))
        try {
            val thread = "12345678-1234-1234-1234-123456789abc"
            first.openChannelLink(ChannelLinkTarget("one", threadId = thread), null)
            val firstPath = first.navigation.environment(platform.env).path
            second.openChannelLink(ChannelLinkTarget("two"), null)
            assertEquals("two", second.navigation.channelId)
            assertNull(second.navigation.thread)
            second.navigateTab(TopPage.Settings)
            assertEquals("/settings", second.navigation.environment(platform.env).path)
            assertEquals("two", channelIdFromPath(second.navigation.back()!!.path))
            second.navigation.visible = false
            assertFalse(second.navigation.environment(platform.env).visible)
            assertTrue(first.navigation.environment(platform.env).visible)
            assertEquals(firstPath, first.navigation.environment(platform.env).path)
            assertEquals("one", first.navigation.channelId)
            assertEquals(thread, first.navigation.thread)
            assertEquals("/home", first.navigation.back()!!.path)
            assertEquals("two", second.navigation.channelId)
            assertNotSame(first.globalSearch, second.globalSearch)
        } finally {
            first.close()
            second.close()
            phone.close()
            repo.close()
        }
    }
}
