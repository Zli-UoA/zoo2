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
    @Test fun closingTheBubbleKeepsTheMainWindowsSubscriptionAndThread() = runTest {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val binding = PushIdentity(config.apiBaseUrl, config.userId, "login")
        val sessions = SharedSession<Session>(backgroundScope, { binding }, Session::close)
        val main = sessions.acquire {
            Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        }.second.await()!!
        val bubble = sessions.acquire { error("A second login was started") }.second.await()!!
        val first = NavigationHistory("/channels/main")
        val second = ConversationTarget("login", "main").navigation()
        val releaseMain = main.repo.retainChannel("main")
        val releaseBubble = bubble.repo.retainChannel("main")
        try {
            first.thread = "first"
            second.thread = "second"
            val table = bubble.repo.messages("main")
            releaseBubble()
            assertSame(table, main.repo.messages("main"))
            assertEquals("first", first.thread)
            releaseMain()
            assertNotSame(table, main.repo.messages("main"))
        } finally {
            sessions.clear()
            http.close()
            activity.finish()
        }
    }

    @Test fun reconnectSelectsTheFrontWindowsChannelWithoutSharingItsPath() = runTest {
        val http = HttpClient(MockEngine { awaitCancellation() })
        val screens = SessionScreens<ActivityActions>()
        fun open(id: String) = testActivityActions(Robolectric.buildActivity(Activity::class.java).setup().get()).also {
            it.navigation.navigate("/channels/$id")
            screens.attach(it, calls = true)
            screens.update(it, visible = true, resumed = true)
        }
        val first = open("one")
        open("two")
        val config = zoo.Config("https://reconnect.zoo.test", "/api/shapes", "me", false)
        val platform = AndroidPlatform(first.activity.applicationContext, http, DeviceAuth(http),
            config.apiBaseUrl, config.userId, {}, screens, unexpectedKeywordRpc)
        val priorities = mutableListOf<String?>()
        val transport = object : Platform by platform {
            override fun activeChannelId(env: Environment) = platform.activeChannelId(env).also { priorities.add(it) }
        }
        val repo = Repository(config, transport, http, backgroundScope, synchronize = false)
        val session = Session(repo, backgroundScope, platform.env)
        try {
            session.update(platform.env, reconnect = true)
            screens.update(first, visible = true, resumed = true)
            session.update(platform.env, reconnect = true)
            first.navigation.navigate("/settings")
            session.update(platform.env, reconnect = true)
            assertEquals(listOf("two", "one", null), priorities)
            assertEquals("/home", session.env.path)
        } finally {
            session.close()
        }
    }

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
            assertNotSame(first.search.results, second.search.results)
        } finally {
            first.close()
            second.close()
            phone.close()
            repo.close()
        }
    }
}
