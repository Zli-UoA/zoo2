package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import kotlin.test.Test
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.GlobalSearchType
import zoo.android.ui.InputState
import zoo.android.ui.TopPage
import zoo.shapeCacheKey

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class StartupNotificationBadgeTest {
    @get:Rule val ui = createEmptyComposeRule()
    private lateinit var controller: ActivityController<ComponentActivity>
    private val activity get() = controller.get()

    @Before fun launchActivity() {
        controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    }

    @After fun destroyActivity() {
        if (::controller.isInitialized) controller.pause().stop().destroy()
    }

    @Test fun restoringShowsCachedUnreadOnBottomNavigation() {
        showStartup(restoring = true)
        ui.onNodeWithTag("navigation-rail").assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w600dp-h760dp-xhdpi")
    fun offlineShowsCachedUnreadOnRail() {
        showStartup(restoring = false)
        ui.onNodeWithTag("navigation-rail").assertIsDisplayed()
    }

    private fun showStartup(restoring: Boolean) {
        val account = ShareAccount("https://startup.test", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val cache = AccountCache(accountCacheDirectory(activity, account.server, account.userId))
        cache.write(shapeCacheKey(config, "notifications"), """[
            {"id":"1","actor_id":"a","notification_type":"reaction","channel_id":"c","message_id":"m","is_read":false},
            {"id":"2","actor_id":"b","notification_type":"reaction","channel_id":"c","message_id":"m","is_read":false},
            {"id":"3","actor_id":"c","notification_type":"reply","channel_id":"c","message_id":"n","is_read":true}
        ]""")
        val startup = StartupChannels(activity, account)
        val scroll = HomeScrollState()
        activity.setContent {
            SignInRoute(
                dark = false, language = "ja", restoring = restoring, savedHomeDisplay = null,
                selectedPage = TopPage.Settings, selectPage = {}, channelId = null, dispatch = {},
                draft = InputState(), startupSends = emptyList(), searchText = "",
                searchType = GlobalSearchType.entries.first(), cachedLinkPreviews = emptyMap(), restoreLinkPreview = {},
                error = "", homeScroll = scroll, startupChannels = startup, restoredImages = null,
                retry = {}, restoreDiagnostics = "", connect = { _, _ -> },
            )
        }
        ui.waitUntil(5000) {
            ui.onAllNodesWithContentDescription("未読通知 2 件").fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithContentDescription("未読通知 2 件").assertIsDisplayed()
    }
}
