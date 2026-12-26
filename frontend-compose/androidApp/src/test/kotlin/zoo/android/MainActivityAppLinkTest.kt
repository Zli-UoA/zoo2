package zoo.android

import android.content.ComponentName
import android.content.IntentFilter
import android.content.Intent
import android.net.Uri
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import zoo.Repository
import zoo.Session
import zoo.android.phone.AndroidPhoneHost

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MainActivityAppLinkTest {
    private val server = "https://zoo.example"
    private fun view(url: String) = Intent(Intent.ACTION_VIEW, Uri.parse(url))

    @Test
    fun coldStartWaitsForLoginAndNewIntentOpensReplyOverThePreviousPost() = runTest {
        val controller = Robolectric.buildActivity(MainActivity::class.java, view("$server/home/posts/42")).create()
        val activity = controller.get()
        assertNull(activity.takeContentLink(null))
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config(server, "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val state = ConnectedScreenState(session, platform, phone.controller)
        try {
            state.openContentLink(assertNotNull(activity.takeContentLink(server)))
            assertEquals("post", state.overlay)
            assertEquals("42", state.openedPostId)
            val parent = "019503a2-2290-701b-bf20-1a3338885566"
            val reply = "019503a2-2290-701b-bf20-1a3338885577"
            controller.newIntent(view("$server/channels/general?thread=$parent&message=$reply"))
            state.openContentLink(assertNotNull(activity.takeContentLink(server)))
            assertNull(state.overlay)
            assertEquals("general", state.navigation.channelId)
            assertEquals(parent, state.navigation.thread)
            assertTrue(state.navigation.current.path.startsWith("/channels/general?message=$reply&"))
            assertNull(activity.takeContentLink(server))

            platform.action("toggleHomeVisible")
            controller.newIntent(view("$server/home/posts/43"))
            state.openContentLink(assertNotNull(activity.takeContentLink(server)))
            assertNull(state.overlay)
            assertEquals(parent, state.navigation.thread)
        } finally {
            state.close()
            phone.close()
            http.close()
            controller.destroy()
        }
    }

    @Test
    fun browserActionsAndChannelNotesTargetAnotherPackage() = runTest {
        val controller = Robolectric.buildActivity(MainActivity::class.java).create()
        val activity = controller.get()
        val browser = ComponentName("example.browser", "example.browser.Main")
        val packages = shadowOf(activity.packageManager)
        packages.addActivityIfNotPresent(browser)
        packages.addIntentFilterForActivity(browser, IntentFilter(Intent.ACTION_VIEW).apply {
            addCategory(Intent.CATEGORY_BROWSABLE)
            addCategory(Intent.CATEGORY_DEFAULT)
            addDataScheme("https")
        })
        val host = works.zli.zoo.BuildConfig.REAUTH_HOST
        val http = HttpClient(MockEngine { awaitCancellation() })
        try {
            val config = zoo.Config("https://$host", "/api/shapes", "me", false)
            val platform = testAndroidPlatform(activity, http, config)
            platform.action("open:/home/posts/42")
            val opened = assertNotNull(shadowOf(activity).nextStartedActivity)
            assertEquals(browser.packageName, opened.`package`)
            assertEquals("https://$host/home/posts/42", opened.dataString)

            val note = "https://$host/channels/general?notes=active&note=n-42"
            controller.newIntent(view(note))
            assertNull(activity.takeContentLink("https://other.example"))
            assertNull(shadowOf(activity).nextStartedActivity)

            val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
            val phone = AndroidPhoneHost(activity, session, http) {}
            val state = ConnectedScreenState(session, platform, phone.controller)
            try {
                controller.newIntent(view(note))
                state.openContentLink(assertNotNull(activity.takeContentLink(config.apiBaseUrl)))
                val external = assertNotNull(shadowOf(activity).nextStartedActivity)
                assertEquals(browser.packageName, external.`package`)
                assertEquals(note, external.dataString)
            } finally {
                state.close()
                phone.close()
            }
        } finally {
            http.close()
            controller.destroy()
        }
    }

    @Test
    fun dropsAnotherWorkspaceWithoutRelaunchingOrReplayingAfterAccountSwitch() {
        val controller = Robolectric.buildActivity(MainActivity::class.java, view("$server/channels/general")).create()
        val activity = controller.get()
        assertNull(activity.takeContentLink("https://other.example"))
        assertNull(activity.takeContentLink(server))
        assertNull(shadowOf(activity).nextStartedActivity)
        controller.destroy()
    }
}
