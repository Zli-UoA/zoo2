package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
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
import zoo.android.ui.AndroidUiAction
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

    @Test fun offlineStartupCanOpenThePostFromTheSavedActivityPubInbox() {
        showStartup(restoring = false, page = TopPage.Notifications)
        ui.onNodeWithText("連合の通知の抜粋").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("保存済みの投稿本文").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithText("保存済みの投稿本文").assertIsDisplayed()
        ui.onNodeWithContentDescription("戻る").performClick()
        ui.onNodeWithText("連合の通知の抜粋").assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "ja-rJP-w840dp-h760dp-xhdpi")
    fun startupPostClosesWhenTheNavigationRailOpensAnotherPage() {
        showStartup(restoring = false, page = TopPage.Notifications)
        ui.onNodeWithText("連合の通知の抜粋").performClick()
        ui.waitUntil(5000) { ui.onAllNodesWithText("保存済みの投稿本文").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithTag("navigation-rail").assertIsDisplayed()
        ui.onNodeWithContentDescription("未読通知 3 件").assertIsDisplayed()
        ui.onNodeWithText("設定").performClick()
        ui.onNodeWithText("保存済みの投稿本文").assertDoesNotExist()
        ui.onNodeWithText("チャンネル").performClick()
        ui.onNodeWithText("offline_team").performClick()
        ui.onNodeWithText("offline_team").assertIsDisplayed()
        ui.onNodeWithText("保存済みの投稿本文").assertDoesNotExist()

    }

    @Test fun startupHomeShowsTheSelectedTimelineBeforeAnyWindowHasBeenSaved() {
        val account = ShareAccount("https://startup.test", "me")
        val preference = zoo.homePreferenceKey(account.server, account.userId, zoo.homeTimelinePreferencePrefix)
        activity.getSharedPreferences("preferences", android.content.Context.MODE_PRIVATE).edit()
            .putString("${account.server}:${account.userId}:$preference", "local")
            .putInt("navigation-cache-limit", 0).commit()

        showStartup(restoring = true, page = TopPage.Home)
        ui.onNodeWithText("ローカル").assertIsDisplayed().assertIsSelected()
    }

    private fun showStartup(restoring: Boolean, page: TopPage = TopPage.Settings) {
        val account = ShareAccount("https://startup.test", "me")
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val cache = AccountCache(accountCacheDirectory(activity, account.server, account.userId))
        cache.write(shapeCacheKey(config, "notifications"), """[
            {"id":"1","actor_id":"a","notification_type":"reaction","channel_id":"c","message_id":"m","is_read":false},
            {"id":"2","actor_id":"b","notification_type":"reaction","channel_id":"c","message_id":"m","is_read":false},
            {"id":"3","actor_id":"c","notification_type":"reply","channel_id":"c","message_id":"n","is_read":true}
        ]""")
        val display = DisplayCache(activity, account)
        val generation = display.activityPubGeneration()
        val post = "https://example.test/post/1"
        display.writeActivityPub(zoo.ActivityPubDisplay.notifications, """{"unread_count":1,"items":[
            {"id":"f","actor_id":"https://example.test/user","kind":"like","post_id":"$post","is_read":false,"content":"連合の通知の抜粋"}
        ]}""", generation)
        display.writeActivityPub(zoo.ActivityPubDisplay.thread(post),
            """{"posts":[{"id":"$post","content":"保存済みの投稿本文"}]}""", generation)
        cache.write(shapeCacheKey(config, "channels"), """[{"id":"room","channel_name":"offline_team"}]""")
        cache.write(shapeCacheKey(config, "channel_users"), """[{"channel_id":"room","user_id":"me"}]""")
        val startup = StartupChannels(activity, account, zoo.crypto.AndroidCachedMessages)
        val scroll = HomeScrollState()
        val savedHome = if (page == TopPage.Home) readSavedHomeDisplay(activity, account) else null
        activity.setContent {
            val navigation = remember { NavigationHistory(page.path()) }
            var postId by remember { mutableStateOf<String?>(null) }
            SignInRoute(
                dark = false, language = "ja", restoring = restoring,
                savedHomeDisplay = savedHome,
                selectedPage = topPage(navigation.current.path), selectPage = { navigation.navigate(it.path()) },
                channelId = navigation.channelId,
                dispatch = {
                    when (it) {
                        is AndroidUiAction.Navigate -> navigation.navigate(it.page.path())
                        is AndroidUiAction.OpenChannel -> navigation.navigate("/channels/${it.id}")
                        is AndroidUiAction.OpenChannelThread -> navigation.openChannelThread(it.channelId, it.threadId)
                        AndroidUiAction.Back -> navigation.back()
                        else -> Unit
                    }
                },
                draft = InputState(), startupSends = emptyList(), searchText = "",
                searchType = GlobalSearchType.entries.first(), cachedLinkPreviews = emptyMap(), restoreLinkPreview = {},
                error = "", homeScroll = scroll, startupChannels = startup, restoredImages = null,
                retry = {}, restoreDiagnostics = "", connect = { _, _ -> },
                startupPostId = postId, openStartupPost = { postId = it },
            )
        }
        ui.waitUntil(5000) {
            ui.onAllNodesWithContentDescription("未読通知 3 件").fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithContentDescription("未読通知 3 件").assertIsDisplayed()
    }
}
