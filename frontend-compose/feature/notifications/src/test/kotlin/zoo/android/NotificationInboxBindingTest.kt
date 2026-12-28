package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.*
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class NotificationInboxBindingTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test fun notificationListAndBadgeShareOneOfflineHeadAndRevokeItsActionsTogether() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://feed.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(controller.get(), http, config)
        platform.online(false)
        var reads = 0
        val transport = object : Platform by platform {
            override suspend fun activityPubDisplayGeneration() = 0L
            override suspend fun readCache(key: String): String? {
                if (key != ActivityPubDisplay.notifications) return null
                reads++
                return """{"unread_count":1,"items":[{"id":"first","kind":"like","actor_id":"other",
                    "post_id":"post","content":"saved","is_read":false}]}"""
            }
        }
        val app = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env, activityPubDisplayDispatcher = StandardTestDispatcher(testScheduler))
        val inbox = NotificationInboxBinding(app)
        val showingList = mutableStateOf(true)
        var screen: AndroidScreen.Notifications? = null
        var count = -1
        try {
            app.activityPubNotifications.ensureLoaded()
            runCurrent()
            controller.get().setContent {
                val shown = if (showingList.value) {
                    inbox.screen(app.repo.notifications.rows.collectChannelState().value, emptyMap(), app.env.visible)
                } else null
                val badge = notificationBadgeCount(app)
                SideEffect {
                    screen = shown
                    count = badge
                }
            }
            ui.waitUntil(5000) { count == 1 && screen?.items?.size == 1 }
            val open = AndroidUiAction.OpenNotification(assertNotNull(screen?.items?.single()?.target))
            ui.runOnIdle {
                assertTrue(inbox.accepts(open))
                showingList.value = false
            }
            ui.runOnIdle {
                assertFalse(inbox.accepts(open))
                assertEquals(open.path, inbox.preview(emptyMap())?.items?.single()?.target)
                app.activityPubNotifications.discardPost("post")
                assertNull(inbox.preview(emptyMap()))
                assertFalse(inbox.accepts(open))
                showingList.value = true
            }
            ui.waitForIdle()
            assertEquals(0, count)
            assertTrue(assertNotNull(screen).items.isEmpty())
            assertEquals(1, reads)
        } finally {
            controller.pause().stop().destroy()
            app.close()
            http.close()
        }
    }
}
