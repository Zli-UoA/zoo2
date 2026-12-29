package zoo.android

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.SaverScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.encodedPath
import kotlin.test.assertEquals
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadows.ShadowToast
import zoo.DecodedImageCache
import zoo.GlobalSearchType
import zoo.Platform
import zoo.PreviewData
import zoo.Repository
import zoo.SavedHome
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.ShareDestinationListState
import zoo.android.ui.TimelineItem
import zoo.android.ui.TimelineMedia
import zoo.android.ui.TimelineMediaKind
import zoo.android.ui.TopPage
import zoo.obj

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w411dp-h891dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@OptIn(ExperimentalCoroutinesApi::class)
class ActivityPubHomeGestureTest {
    @get:Rule val ui = createEmptyComposeRule()

    @Test
    fun savedHomeChoiceIsTheFirstConnectedScreen() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://feeds.zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val pending = mutableStateListOf<StartupAction>()
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        var connected by mutableStateOf(false)
        try {
            activity.setContent {
                if (connected) ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                    startupActions = pending, homeScroll = scroll, shareList = share, navigation = navigation)
            }
            for ((choice, title) in listOf(AndroidUiAction.OpenPost("43") to "投稿", AndroidUiAction.ComposePost to "新しい投稿")) {
                ui.mainClock.autoAdvance = false
                ui.runOnIdle {
                    pending.add(StartupAction.Screen(navigation.revision, choice))
                    connected = true
                    androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
                }
                ui.mainClock.advanceTimeByFrame()
                ui.onNodeWithTag("home-timeline").assertDoesNotExist()
                ui.onNodeWithText(title).assertIsDisplayed()
                ui.mainClock.autoAdvance = true
                ui.runOnIdle { assertEquals(emptyList(), pending.toList()) }
                ui.onNodeWithContentDescription("戻る").performClick()
                ui.onNodeWithTag("home-timeline").assertIsDisplayed()
                ui.runOnIdle { connected = false }
                ui.waitForIdle()
            }
        } finally {
            ui.mainClock.autoAdvance = true
            controller.pause().stop().destroy()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test fun bothSavedNotificationsAreInEachFrameWhileTheConnectedPageIsBeingPrepared() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://inbox-startup.test", "/api/shapes", "me", false)
        val account = ShareAccount(config.apiBaseUrl, config.userId)
        val cache = DisplayCache(activity, account)
        cache.write(zoo.shapeCacheKey(config, "users"), """[{"id":"actor","user_name":"保存した名前"}]""")
        cache.write(zoo.shapeCacheKey(config, "notifications"), """[{"id":"mention","channel_id":"room",
            "message_id":"m","actor_id":"actor","notification_type":"mention","is_read":false,
            "created_at":"2026-12-12T12:00:00Z"}]""")
        cache.writeActivityPub(zoo.ActivityPubDisplay.notifications, """{"items":[{"id":"like",
            "actor_id":"remote","display_name":"投稿への反応","post_id":"p","kind":"like"}],"unread_count":1}""",
            cache.activityPubGeneration())
        val startup = StartupChannels(activity, account, zoo.crypto.AndroidCachedMessages)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/notifications")
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        var connected by mutableStateOf(false)
        var frame: StartupFrame? = null
        try {
            activity.setContent {
                if (connected) ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                    startupFrame = frame, homeScroll = scroll, shareList = share, navigation = navigation)
                else SignInRoute(false, "ja", true, null, TopPage.Notifications, {}, null, {}, InputState(), emptyList(),
                    "", GlobalSearchType.entries.first(), emptyMap(), {}, "", scroll, startup, null, {}, "", { _, _ -> },
                    visit = navigation.visitId, onFrame = { frame = it })
            }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("保存した名前").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithText("投稿への反応").assertIsDisplayed()
            ui.mainClock.autoAdvance = false
            ui.runOnIdle {
                connected = true
                androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            }
            repeat(3) {
                ui.mainClock.advanceTimeByFrame()
                ui.onNodeWithText("保存した名前").assertIsDisplayed()
                ui.onNodeWithText("投稿への反応").assertIsDisplayed()
            }
        } finally {
            ui.mainClock.autoAdvance = true
            controller.pause().stop().destroy()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test fun retryingLoginKeepsTheSavedNotificationReplyReadOnlyAndVisible() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        try {
            val navigation = NavigationHistory("/notifications")
            val saved = AndroidScreen.Thread("開発", TimelineItem("parent", "me", "親の投稿", ""),
                listOf(TimelineItem("reply", "me", "通知の返信", "")), InputState(),
                focusMessage = "reply", historicalWindow = true)
            val frame = StartupFrame(ShareAccount("https://saved-push.test", "me"),
                StartupDestination(navigation.visitId, TopPage.Channels, "c", null, "reply", null, null), saved)
            var failure by mutableStateOf(StartupFailure(retry = true, onReconnect = true, error = "接続エラー"))
            var attempts = 0
            controller.get().setContent {
                OpeningContent(OpeningPage.Conversation, false, "ja", navigation, { error("宛先を閉じた") }, frame,
                    sessionActions = failure.detailActions { attempts++; failure = StartupFailure() })
            }
            ui.onNodeWithText("通知の返信").assertIsDisplayed()
            ui.onAllNodes(hasSetTextAction()).assertCountEquals(0)
            val retry = ui.onNodeWithText("自動ログインを再試行")
            retry.assertDoesNotExist()
            ui.runOnIdle { failure = failure.copy(onReconnect = false) }
            ui.onNodeWithText("接続エラー").assertIsDisplayed()
            ui.onNodeWithText("通知の返信").assertIsDisplayed()
            retry.performClick()
            ui.runOnIdle { assertEquals(1, attempts) }
            retry.assertDoesNotExist()
            ui.onNodeWithText("通知の返信").assertIsDisplayed()
            ui.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test fun openingAnUnavailablePostActionExplainsWhenToTryAgain() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val navigation = NavigationHistory("/home")
        val article = "https://article.example/story"
        val item = TimelineItem("p", "me", "旅の記録", "", link = article)
        val saved = mapOf(article to PreviewData("旅のしおり", "", "", "", ""))
        var restoring by mutableStateOf(true)
        val frame = StartupFrame(ShareAccount("https://offline.test", "me"),
            StartupDestination(navigation.visitId, TopPage.Home, null, null, null, null, "p"),
            AndroidScreen.Post(item.startupPost(), emptyList(), InputState()))
        try {
            activity.setContent {
                OpeningContent(OpeningPage.Post, false, "ja", navigation, {}, frame, restoring = restoring,
                    cachedLinkPreviews = saved)
            }
            ui.onNodeWithText("旅のしおり").assertIsDisplayed()
            ui.onNodeWithContentDescription("ブラウザーで投稿を開く").performClick()
            ui.runOnIdle {
                assertEquals(activity.appText("android.message.retryAfterConnect"), ShadowToast.getTextOfLatestToast())
                restoring = false
            }
            ui.onNodeWithContentDescription("ブラウザーで投稿を開く").performClick()
            ui.runOnIdle {
                assertEquals(activity.appText("android.message.retryAfterReconnect"), ShadowToast.getTextOfLatestToast())
            }
            ui.onNodeWithText("旅の記録").assertIsDisplayed()
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test fun linksAndPushesUseTheRestoredAttachmentUntilTheAccountChanges() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val images = DecodedImageCache(backgroundScope)
        val account = ShareAccount("https://saved-media.test", "me")
        val navigation = NavigationHistory("/home")
        val media = TimelineMedia("original", "旅の写真", TimelineMediaKind.Image, attachmentId = "photo")
        val item = TimelineItem("p", "me", "旅の記録", "", media = listOf(media))
        val post = StartupFrame(account, StartupDestination(navigation.visitId, TopPage.Home, null, null, null, null, "p"),
            AndroidScreen.Post(item.startupPost(), emptyList(), InputState()))
        val room = StartupFrame(account, StartupDestination(navigation.visitId, TopPage.Channels, "c", null, "p", null, null),
            AndroidScreen.Conversation("c", "開発", "", listOf(item), InputState(), historicalWindow = true))
        var frame by mutableStateOf(post)
        var restored by mutableStateOf<DecodedImageCache?>(images)
        try {
            images.restoredPreview(DecodedImageCache.attachmentKey(0, "photo:thumbnail")) { ImageBitmap(32, 32) }
            controller.get().setContent {
                val opening = if (frame.destination.post == null) OpeningPage.Conversation else OpeningPage.Post
                OpeningContent(opening, false, "ja", navigation, {}, frame, restored)
            }
            ui.onNodeWithContentDescription("旅の写真").assertIsDisplayed()
            ui.runOnIdle { frame = room }
            ui.onNodeWithContentDescription("旅の写真").assertIsDisplayed()
            ui.runOnIdle {
                restored = null
                frame = StartupFrame(account.copy(userId = "other"), room.destination, room.screen)
            }
            ui.onNodeWithContentDescription("旅の写真").assertDoesNotExist()
        } finally {
            controller.pause().stop().destroy()
            images.close()
        }
    }

    @Test fun openingAParentFromAReplyRestoresItsSavedLinkCardBeforeConnecting() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val account = ShareAccount("https://saved-parent.test", "me")
        val startup = StartupChannels(activity, account, zoo.crypto.AndroidCachedMessages)
        val article = "https://article.example/story"
        val parent = obj("id" to "parent", "content" to "旅先を決めよう", "user_id" to "me", "visibility" to "public")
        val reply = obj("id" to "reply", "content" to "読んだよ", "user_id" to "me", "visibility" to "public",
            "parent_id" to "parent", "parent" to parent)
        val home = SavedHomeDisplay("home", SavedHome("home", listOf(reply)), emptyMap())
        val cache = DisplayCache(activity, account)
        val detail = obj("id" to "parent", "content" to "行き先を決めたよ $article", "visibility" to "public",
            "user_id" to "me", "updated_at" to "2026-12-25T12:00:00Z")
        cache.writeActivityPub(zoo.ActivityPubDisplay.thread("parent"), """{"posts":[$detail]}""", cache.activityPubGeneration())
        val previews = mutableStateMapOf<String, PreviewData?>()
        val read = StartupLinkPreviews(previews) { url ->
            assertEquals(article, url)
            PreviewData("旅のしおり", "", "", "", "")
        }
        val scroll = HomeScrollState()
        var selected by mutableStateOf<String?>(null)
        try {
            activity.setContent {
                SignInRoute(false, "ja", true, home, TopPage.Home, {}, null, {}, InputState(), emptyList(),
                    "", GlobalSearchType.All, previews, { read.restore(it) { true } }, "", scroll, startup, null, {}, "", { _, _ -> },
                    startupPostId = selected, openStartupPost = { selected = it })
            }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("読んだよ").fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithText("旅先を決めよう").performClick()
            ui.waitUntil(5_000) { ui.onAllNodesWithText("行き先を決めたよ", substring = true).fetchSemanticsNodes().isNotEmpty() }
            ui.onNodeWithContentDescription("戻る").assertIsDisplayed()
            ui.onNodeWithText("旅のしおり").assertIsDisplayed()
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun selectingAPostOnSavedHomeKeepsItsBodyAcrossTheFirstConnectedFrames() =
        savedPostHandoff(removedInAnotherWindow = false)

    @Test fun aSecondWindowNeverHandsOffAPostRemovedByTheFirst() =
        savedPostHandoff(removedInAnotherWindow = true)

    private fun savedPostHandoff(removedInAnotherWindow: Boolean) = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://saved-selection.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val startup = StartupChannels(activity, ShareAccount(config.apiBaseUrl, config.userId), zoo.crypto.AndroidCachedMessages)
        val row = obj("id" to "p", "content" to "朝の散歩", "user_id" to "me", "visibility" to "public")
        val saved = SavedHomeDisplay("home", SavedHome("home", listOf(row)), emptyMap())
        val cache = DisplayCache(activity, startup.folders.account)
        cache.writeActivityPub(zoo.ActivityPubDisplay.thread("p"),
            """{"posts":[{"id":"p","content":"古い本文","user_id":"me"},{"id":"r","content":"保存した返信","user_id":"me"}]}""",
            cache.activityPubGeneration())
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        var frame: StartupFrame? = null
        var post by mutableStateOf<String?>(null)
        var link by mutableStateOf<ContentAppLink.Post?>(null)
        var connected by mutableStateOf(false)
        try {
            activity.setContent {
                if (connected) {
                    ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                        contentLink = link, consumeContentLink = { link = null }, startupFrame = frame,
                        savedHomeDisplay = saved, homeScroll = scroll, shareList = share, navigation = navigation)
                } else {
                    SignInRoute(false, "ja", true, saved, TopPage.Home, {}, null, {}, InputState(), emptyList(),
                        "", GlobalSearchType.entries.first(), emptyMap(), {}, "", scroll, startup, null, {}, "", { _, _ -> },
                        startupPostId = post, openStartupPost = { post = it }, visit = navigation.visitId, onFrame = { frame = it })
                }
            }
            val body = ui.onNodeWithText("朝の散歩")
            ui.waitUntil(5_000) { ui.onAllNodesWithText("朝の散歩").fetchSemanticsNodes().isNotEmpty() }
            ui.mainClock.autoAdvance = false
            body.performClick()
            ui.mainClock.advanceTimeByFrame()
            ui.onNodeWithTag("home-timeline").assertDoesNotExist()
            body.assertIsDisplayed()
            ui.mainClock.autoAdvance = true
            ui.waitUntil(5_000) { ui.onAllNodesWithText("保存した返信").fetchSemanticsNodes().isNotEmpty() }
            body.assertIsDisplayed()
            ui.onNodeWithText("古い本文").assertDoesNotExist()
            ui.mainClock.autoAdvance = false
            if (removedInAnotherWindow) session.activityPubAccess.revoke(zoo.ActivityPubAccess.Removal.Post("p"))
            ui.runOnIdle {
                link = ContentAppLink.Post(checkNotNull(post), "${config.apiBaseUrl}/home/posts/p")
                connected = true
                androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            }
            repeat(3) {
                ui.mainClock.advanceTimeByFrame()
                if (removedInAnotherWindow) {
                    body.assertDoesNotExist()
                    ui.onNodeWithText("保存した返信").assertDoesNotExist()
                } else body.assertIsDisplayed()
                ui.onNodeWithTag("home-timeline").assertDoesNotExist()
            }
            ui.mainClock.autoAdvance = true
            ui.onNodeWithContentDescription("戻る").performClick()
            if (removedInAnotherWindow) body.assertDoesNotExist()
            ui.onNodeWithTag("home-timeline").assertIsDisplayed()
        } finally {
            ui.mainClock.autoAdvance = true
            controller.pause().stop().destroy()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test fun writingANewPostOnSavedHomeKeepsTheTextAndSelectionOnTheFirstConnectedFrame() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://saved-composer.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val account = ShareAccount(config.apiBaseUrl, config.userId)
        val startup = StartupChannels(activity, account, zoo.crypto.AndroidCachedMessages)
        val target = StartupInputTarget(navigation.visitId, navigation.revision, TopPage.Home, null, null)
        val inputs = StartupInputStore(backgroundScope, account, object : StartupInputActions {
            override suspend fun readDraft(channel: String): SavedStartupDraft = error(channel)
            override fun current(target: StartupInputTarget) = target.visit == navigation.visitId
            override fun canQueue(channel: String) = false
            override fun navigate(action: AndroidUiAction) = error(action)
            override fun unavailable() = error("Unexpected action")
        }, StartupInputs(target = target))
        val saved = SavedHomeDisplay("home", SavedHome("home", emptyList()), emptyMap())
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        val actions = mutableStateListOf<StartupAction>()
        var connected by mutableStateOf(false)
        try {
            activity.setContent {
                if (connected) {
                    ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                        startupActions = actions, startupPostDraft = inputs.forAccount(account)?.postDraft,
                        consumeStartupInputs = { inputs.dispatch(StartupInputIntent.Consumed) },
                        homeScroll = scroll, shareList = share, navigation = navigation)
                } else {
                    val state by inputs.state.collectAsState()
                    SignInRoute(false, "ja", true, saved, TopPage.Home, {}, null,
                        { inputs.dispatch(StartupInputIntent.Action(target, it)) }, InputState(), emptyList(),
                        "", GlobalSearchType.All, emptyMap(), {}, "", scroll, startup, null, null, "", { _, _ -> },
                        visit = target.visit, startupComposer = state.composer(target))
                }
            }
            ui.onNodeWithContentDescription("新しい投稿").performClick()
            val editor = ui.onNodeWithTag("post-body")
            editor.assertIsDisplayed().performTextInput("出かける前に")
            val selection = TextRange(1, 3)
            editor.performTextInputSelection(selection)
            ui.onNodeWithText("投稿").assertIsNotEnabled()
            ui.mainClock.autoAdvance = false
            ui.runOnIdle {
                actions.addAll(checkNotNull(inputs.forAccount(account)).pending)
                connected = true
                androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            }
            repeat(3) {
                ui.mainClock.advanceTimeByFrame()
                ui.onNodeWithTag("home-timeline").assertDoesNotExist()
                editor.assertIsDisplayed().assertTextEquals("出かける前に")
                assertEquals(selection, editor.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange])
            }
            ui.mainClock.autoAdvance = true
            ui.runOnIdle { assertEquals(null, inputs.forAccount(account)) }
        } finally {
            ui.mainClock.autoAdvance = true
            controller.pause().stop().destroy()
            inputs.close()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test fun returningFromAStartupChannelKeepsThePostWhileItsDetailIsLoading() =
        savedPostWhileLoading(returning = true)

    @Test fun postLinkRetainsItsAttachmentWhileTheConnectedHomeRowHasNoFile() =
        savedPostWhileLoading(returning = false)

    private fun savedPostWhileLoading(returning: Boolean) = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://saved-detail.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val reading = CompletableDeferred<Unit>()
        val detail = CompletableDeferred<String>()
        val transport = object : Platform by platform {
            override suspend fun readCache(key: String): String? {
                if (key != zoo.ActivityPubDisplay.thread("p")) return null
                reading.complete(Unit)
                return detail.await()
            }
        }
        val session = Session(Repository(config, transport, http, backgroundScope, synchronize = false),
            backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val home = obj("id" to "p", "content" to "散歩", "user_id" to "me", "visibility" to "public")
        val saved = SavedHomeDisplay("home", SavedHome("home", listOf(home)), emptyMap())
        val article = "https://article.example/story"
        val previews = mapOf(article to PreviewData("散歩コース", "", "", "", ""))
        val entry = TimelineItem("p", "me", "散歩", "", attachments = listOf("file" to "地図.pdf"), link = article)
        val account = ShareAccount(config.apiBaseUrl, config.userId)
        navigation.bindAccount(account)
        val post = AndroidScreen.Post(entry.startupPost(), emptyList(), InputState())
        val frame = StartupFrame(account, StartupDestination(navigation.visitId, TopPage.Home, null, null, null, null, "p"), post)
        var link by mutableStateOf<ContentAppLink.Post?>(null)
        if (returning) {
            val origin = FeedOrigin.Post("p", "", null, 0, null, null, startup = StartupPost(account, post))
            navigation.navigate("/channels/room", origin = NavigationHistory.Origin(null, "post", listOf(origin)))
        } else link = ContentAppLink.Post("p", "${config.apiBaseUrl}/home/posts/p")
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        try {
            activity.setContent {
                ConnectedScreens(session, platform, phone.controller, registry, {}, {}, contentLink = link,
                    consumeContentLink = { link = null }, startupFrame = frame, savedHomeDisplay = saved,
                    homeScroll = scroll, shareList = share, navigation = navigation, cachedLinkPreviews = previews)
            }
            if (returning) ui.runOnIdle { activity.onBackPressedDispatcher.onBackPressed() }
            ui.waitUntil(5_000) { reading.isCompleted }
            ui.onNodeWithText("散歩").assertIsDisplayed()
            val card = ui.onNodeWithText("散歩コース")
            card.assertIsDisplayed()
            val file = ui.onNodeWithText("地図.pdf")
            file.assertIsDisplayed()
            file.performClick()
            ui.runOnIdle { assertEquals(session.t("common.loading"), session.toast) }
            detail.complete("""{"posts":[
                {"id":"p","content":"散歩","user_id":"me","attachments":[{"id":"file","file_name":"地図.pdf"}]},
                {"id":"r","content":"近道","user_id":"me"}
            ]}""")
            ui.waitUntil(5_000) { ui.onAllNodesWithText("近道").fetchSemanticsNodes().isNotEmpty() }
            file.assertIsDisplayed()
            card.assertDoesNotExist()
        } finally {
            controller.pause().stop().destroy()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test
    fun acceptedNotificationOpensBeforeSavedHomeCanReplayTheComposer() = runTest {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        val http = HttpClient(MockEngine { awaitCancellation() })
        val config = zoo.Config("https://feeds.zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val request = LaunchRequest(Intent("zoo.notification.OPEN"), StartupPhase.Waiting)
        val selected = StartupAction.Screen(navigation.revision, AndroidUiAction.ComposePost)
        val pending = mutableStateListOf<StartupAction>(selected)
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        try {
            entries.receive(request, navigation.startupLocation, null)
            activity.setContent {
                val entry by entries.state.collectAsState()
                ConnectedScreens(session, platform, phone.controller, registry, {}, {},
                    startupActions = pending, startupEntry = entry,
                    homeScroll = scroll, shareList = share, navigation = navigation)
            }
            ui.runOnIdle {
                assertEquals(selected, pending.singleOrNull())
                navigation.openNotification("/channels/room?message=42")
                entries.dispatch(ActivityEntryIntent.Resolve(request))
            }
            ui.runOnIdle { assertEquals(emptyList(), pending.toList()) }
            ui.onNodeWithText("新しい投稿").assertDoesNotExist()
        } finally {
            controller.pause().stop().destroy()
            entries.close()
            phone.close()
            session.close()
            http.close()
        }
    }

    @Test
    fun recreatedHomeKeepsTheSameVisiblePostsAcrossInsertionAndDeletion() {
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val startup = StartupChannels(controller.get(), ShareAccount("https://feeds.zoo.test", "me"), zoo.crypto.AndroidCachedMessages)
        fun feed(ids: List<Int>) = SavedHomeDisplay("home", SavedHome("home", ids.map { id ->
            obj("id" to "post-$id", "user_name" to "はる", "user_id" to "haru", "content" to "投稿 $id", "visibility" to "public")
        }), emptyMap())
        var saved by mutableStateOf(feed((1..35).toList()))
        var scroll by mutableStateOf(HomeScrollState())
        fun position(id: Int) = ui.onNodeWithText("投稿 $id").assertIsDisplayed().getUnclippedBoundsInRoot().top
        fun recreate(ids: List<Int>) {
            ui.runOnIdle {
                val parcel = with(HomeScrollState.Saver) { SaverScope { true }.save(scroll) }
                scroll = checkNotNull(HomeScrollState.Saver.restore(checkNotNull(parcel)))
                saved = feed(ids)
            }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("投稿 14").fetchSemanticsNodes().isNotEmpty() }
        }
        try {
            controller.get().setContent {
                androidx.compose.runtime.key(scroll) {
                    SignInRoute(false, "ja", true, saved, TopPage.Home, {}, null, {}, InputState(), emptyList(),
                        "", GlobalSearchType.entries.first(), emptyMap(), {}, "", scroll, startup, null, {}, "", { _, _ -> })
                }
            }
            ui.waitUntil(5_000) { ui.onAllNodesWithText("投稿 1").fetchSemanticsNodes().isNotEmpty() }
            ui.onNode(hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("home-timeline"))).performScrollToIndex(12)
            val top = position(13)
            val next = position(14)
            recreate((-1..35).toList())
            assertEquals(top, position(13))
            recreate((-3..35).filterNot { it == 13 })
            assertEquals(next, position(14))
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun homeSwipesAndTabsRestoreTheFeedAndItsPositionAfterComposing() = runTest {
        val labels = mapOf("home" to "ホーム", "local" to "ローカル", "social" to "ソーシャル")
        fun posts(feed: String) = (1..35).map { n ->
            obj("id" to "$feed-$n", "user_id" to "haru", "user_name" to "はる",
                "content" to "${labels.getValue(feed)}の投稿 $n", "visibility" to "public")
        }
        val http = HttpClient(MockEngine) {
            engine {
                dispatcher = StandardTestDispatcher(testScheduler)
                addHandler { request ->
                    if (request.url.encodedPath != "/api/home") awaitCancellation()
                    respond(JsonArray(posts(checkNotNull(request.url.parameters["timeline"]))).toString())
                }
            }
        }
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity = controller.get()
        activity.getSharedPreferences("preferences", 0).edit().putString("locale", "ja").commit()
        val config = zoo.Config("https://feeds.zoo.test", "/api/shapes", "me", false)
        val platform = testAndroidPlatform(activity, http, config)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        val session = Session(Repository(config, transport, http, backgroundScope), backgroundScope, platform.env)
        val phone = AndroidPhoneHost(activity, session, http) {}
        val registry = ThemeTopicRegistry(backgroundScope, session.api, platform.folders, MutableStateFlow(0L))
        val navigation = NavigationHistory("/home")
        val scroll = HomeScrollState()
        val share = ShareDestinationListState()
        val saved = SavedHomeDisplay("home", SavedHome("home", posts("home")), emptyMap())
        val startup = StartupChannels(activity, ShareAccount(config.apiBaseUrl, config.userId), zoo.crypto.AndroidCachedMessages)
        var connected by mutableStateOf(false)
        try {
            ui.runOnIdle { platform.online(true); session.update(platform.env) }
            activity.setContent {
                if (connected) {
                    ConnectedScreens(session, platform, phone.controller, registry, {}, {}, savedHomeDisplay = saved,
                        homeScroll = scroll, shareList = share, navigation = navigation)
                } else {
                    SignInRoute(false, "ja", true, saved, TopPage.Home, {}, null, {}, InputState(), emptyList(),
                        "", GlobalSearchType.entries.first(), emptyMap(), {}, "", scroll, startup, null, {}, "", { _, _ -> })
                }
            }
            val first = ui.onNodeWithText("ホームの投稿 1")
            ui.waitUntil(5_000) { ui.onAllNodesWithText("ホームの投稿 1").fetchSemanticsNodes().isNotEmpty() }
            first.assertIsDisplayed()
            ui.mainClock.autoAdvance = false
            ui.runOnIdle {
                connected = true
                androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            }
            ui.mainClock.advanceTimeByFrame()
            first.assertIsDisplayed()
            ui.mainClock.autoAdvance = true
            val timeline = ui.onNodeWithTag("home-timeline")
            fun feed(label: String) = ui.onNode(hasText(label) and
                SemanticsMatcher.keyIsDefined(androidx.compose.ui.semantics.SemanticsProperties.Selected))
            // 表示する行はメインスレッドの外で準備する。タブの選択だけでは一覧の完成を判定できない。
            fun awaitPost(text: String) {
                ui.waitUntil(timeoutMillis = 10_000) {
                    runCurrent()
                    ui.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
                }
                ui.onNodeWithText(text).assertIsDisplayed()
            }
            val home = feed("ホーム")
            val local = feed("ローカル")
            val social = feed("ソーシャル")
            home.assertIsSelected()
            timeline.performTouchInput { swipeRight(startX = width * .25f, endX = width * .79f) }
            home.assertIsSelected()
            timeline.performTouchInput { swipeLeft(startX = width - 2f, endX = width * .22f) }
            home.assertIsSelected()
            timeline.performTouchInput {
                down(Offset(width * .8f, height * .52f))
                moveTo(Offset(width * .3f, height * .52f))
                cancel()
            }
            timeline.performTouchInput {
                down(Offset(width * .8f, height * .52f))
                moveTo(Offset(width * .3f, height * .52f))
                moveTo(Offset(width * .78f, height * .52f))
                up()
            }
            home.assertIsSelected()

            awaitPost("ホームの投稿 1")
            val list = ui.onNode(hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("home-timeline")))
            list.performScrollToIndex(12)
            val item = ui.onNodeWithText("ホームの投稿 13")
            item.assertIsDisplayed()
            val originalTop = item.getUnclippedBoundsInRoot().top
            timeline.performTouchInput { swipeLeft(startX = width * .8f, endX = width * .2f) }
            local.assertIsSelected()
            awaitPost("ローカルの投稿 1")

            social.performClick()
            social.assertIsSelected()
            timeline.performTouchInput { swipeLeft(startX = width * .8f, endX = width * .2f) }
            social.assertIsSelected()
            timeline.performTouchInput { swipeRight(startX = width * .2f, endX = width * .8f) }
            local.assertIsSelected()
            home.performClick()
            awaitPost("ホームの投稿 13")
            assertEquals(originalTop, item.getUnclippedBoundsInRoot().top)

            ui.onNodeWithContentDescription("新しい投稿").performClick()
            ui.onNode(hasSetTextAction()).performTextInput("展示の下書き")
            ui.onNodeWithContentDescription("戻る").performClick()
            home.assertIsSelected()
            awaitPost("ホームの投稿 13")
            assertEquals(originalTop, item.getUnclippedBoundsInRoot().top)
            ui.onNodeWithContentDescription("新しい投稿").performClick()
            ui.onNode(hasSetTextAction()).assertTextContains("展示の下書き")
        } finally {
            controller.pause().stop().destroy()
            phone.close()
            session.close()
            http.close()
        }
    }
}
