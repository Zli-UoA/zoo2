package zoo.android

import android.content.Intent
import android.net.Uri
import androidx.compose.ui.text.TextRange
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.TimelineItem
import zoo.android.ui.TopPage
import zoo.shapeCacheKey

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ActivityEntryStoreTest {
    private val server = "https://zoo.example"
    private fun view(url: String) = Intent(Intent.ACTION_VIEW, Uri.parse(url))

    private fun restoringWithCache() = WindowSession<StartupConnection>(visible = true, cache = StartupSnapshot(
        RestoreProgress(PushIdentity(server, "me", null)),
        StartupChannels(RuntimeEnvironment.getApplication(), ShareAccount(server, "me")) { _, _, _, _ ->
            error("Launch routing does not read message bodies")
        }, images = null))

    @Test fun reconnectKeepsTheOfflineConversationChosenAfterAnUncachedLink() = runTest {
        val history = ViewIntentHistory()
        val entries = ActivityEntryStore(backgroundScope, history)
        val request = LaunchRequest(view("$server/home/posts/42"), StartupPhase.Restoring)
        val navigation = NavigationHistory("/search")
        val restoring = restoringWithCache()
        entries.dispatch(ActivityEntryIntent.Receive(request))
        assertEquals(OpeningPage.Post, entries.state.value.opening(restoring))
        entries.dispatch(ActivityEntryIntent.CacheRead(request, null))
        assertEquals(OpeningPage.Post, entries.state.value.opening(restoring))
        assertNull(entries.state.value.opening(restoring.copy(phase = StartupPhase.Waiting)))
        entries.dispatch(ActivityEntryIntent.ShowingCache(request, navigation))
        assertNull(entries.state.value.opening(restoring.copy(request = 2)))
        navigation.replace("/search?q=fox")
        entries.dispatch(ActivityEntryIntent.ShowingCache(request, navigation))
        assertEquals(request, entries.state.value.request)
        navigation.navigate("/channels/general")
        entries.dispatch(ActivityEntryIntent.ShowingCache(request, navigation))
        assertNull(entries.takeContentLink(server))
        assertFalse(ViewIntentHistory().receive(request.intent, android.os.Bundle().also(history::save)))
        entries.close()
    }

    private fun pushSnapshot(channel: String): StartupSnapshot {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount(server, "me")
        val config = zoo.Config(server, "/api/shapes", account.userId, false)
        val cache = DisplayCache(context, account)
        cache.write(zoo.shapeCacheKey(config, "channels"), """[{"id":"$channel","channel_name":"部屋","is_dm":false,"encrypted":false}]""")
        cache.write(zoo.shapeCacheKey(config, "channel_users"), """[{"channel_id":"$channel","user_id":"me"}]""")
        val attempt = RestoreProgress(PushIdentity(server, account.userId, "current"))
        return StartupSnapshot(attempt, StartupChannels(context, account) { _, _, _, _ -> error("Unexpected decryption") }, null)
    }

    @Test fun onlyTheCurrentAccountsPostOrBoundPushCanReadAStartupBody() {
        val channel = "11111111-1111-4111-8111-111111111111"
        val message = "22222222-2222-4222-8222-222222222222"
        val snapshot = pushSnapshot(channel)
        val account = snapshot.account
        val attempt = snapshot.attempt
        fun target(intent: Intent) = LaunchRequest(intent, StartupPhase.Restoring).cacheTarget(snapshot, "visit", TopPage.Settings)
        val post = assertNotNull(target(view("$server/home/posts/42")))
        assertEquals("42", post.post)
        assertEquals(TopPage.Settings, post.page)
        assertNull(target(view("https://other.example/home/posts/42")))
        val push = Intent(pushOpenAction).putExtra("path", "/channels/$channel?message=$message")
        assertNull(target(push))
        assertNull(target(Intent(push).putExtra("binding", "previous")))
        push.putExtra("binding", "current")
        val destination = assertNotNull(target(push))
        assertEquals(channel, destination.channel)
        assertEquals(message, destination.focus)
        attempt.identity = PushIdentity(server, "other", "current")
        assertNull(target(push))
        attempt.identity = PushIdentity(server, account.userId, "current")
        assertNull(target(Intent(push).putExtra("path", "/channels/$message?message=$message")))
        assertNull(target(Intent("zoo.notification.OPEN").putExtra("path", push.getStringExtra("path"))))
    }

    @Test fun cancellingALaterLinkRestoresThePushOnlyWhileItsBindingAndVisitMatch() = runTest {
        val channel = "11111111-1111-4111-8111-111111111111"
        val message = "22222222-2222-4222-8222-222222222222"
        val snapshot = pushSnapshot(channel)
        val push = LaunchRequest(Intent(pushOpenAction).putExtra("path", "/channels/$channel?message=$message")
            .putExtra("binding", "current"), StartupPhase.Restoring)
        val target = assertNotNull(push.cacheTarget(snapshot, "visit", TopPage.Home))
        val body = AndroidScreen.Conversation(channel, "部屋", "", listOf(TimelineItem(message, "me", "本文", "")),
            InputState(), focusMessage = message)
        val frame = StartupFrame(snapshot.account, target, body)
        val next = LaunchRequest(view("$server/home/posts/42"), StartupPhase.Restoring)
        for ((visit, binding) in listOf("visit" to "current", "next" to "current", "visit" to "replacement")) {
            val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
            entries.receive(push, null, null)
            entries.dispatch(ActivityEntryIntent.CacheRead(push, frame))
            entries.receive(next, null, null)
            entries.dispatch(ActivityEntryIntent.CacheRead(next, null))
            snapshot.attempt.identity = PushIdentity(server, "me", binding)
            entries.dispatch(ActivityEntryIntent.Cancel(next, snapshot, visit))
            entries.dispatch(ActivityEntryIntent.CacheRead(next, null))
            val matches = visit == "visit" && binding == "current"
            assertEquals(push.takeIf { matches }, entries.state.value.request)
            assertEquals(frame.takeIf { matches }, entries.state.value.preview)
            entries.dispatch(ActivityEntryIntent.Cancel(push, snapshot, visit))
            assertNull(entries.state.value.request)
            assertNull(entries.state.value.preview)
            entries.close()
        }
    }

    @Test fun aParentShownAboveAReplyCanOpenFromTheSavedHomeWithoutItsOwnThread() = runTest {
        val cache = assertNotNull(restoringWithCache().cache)
        val reader = StartupCacheReader(cache.channels, "ja") { key, _ -> key }
        val destination = StartupDestination("visit", TopPage.Home, null, null, null, null, "parent")
        val parent = zoo.obj("id" to "parent", "user_id" to "me", "content" to "散歩に行こう", "visibility" to "public")
        fun source(row: zoo.Row): StartupHomeSource {
            val reply = zoo.obj("id" to "reply", "user_id" to "me", "content" to "行こう",
                "visibility" to "public", "parent_id" to "parent", "parent" to row)
            return StartupHomeSource(SavedHomeDisplay("home", zoo.SavedHome("home", listOf(reply)), emptyMap()))
        }
        val home = source(parent)
        val timeline = reader.timeline(home)
        val displayed = StartupPageState(destination, true, home, timeline = timeline)
        val post = assertIs<AndroidScreen.Post>(displayed.displayedDetail("ja"))
        assertEquals("散歩に行こう", post.root.body)
        assertTrue(post.root.readOnlyPost)
        assertEquals(post.root, assertIs<AndroidScreen.Post>(reader.post(destination, home)).root)
        home.display.present("ja", timeline.entries)
        assertNull(home.display.displayed("en"))
        assertEquals(post.root, assertIs<AndroidScreen.Post>(reader.post(destination, home)).root)
        val unavailable = source(kotlinx.serialization.json.JsonObject(parent + zoo.obj("original_visible" to false)))
        assertNull(reader.post(destination, unavailable))
    }

    @Test fun savedDetailKeepsItsLinkCardAndEmbeddedPostWhenOnlyAReplyIsOnHome() = runTest {
        val snapshot = assertNotNull(restoringWithCache().cache)
        val reader = StartupCacheReader(snapshot.channels, "ja") { key, _ -> key }
        val target = StartupDestination("visit", TopPage.Home, null, null, null, null, "parent")
        val article = "https://article.example/story"
        val link = "$server/home/posts/42"
        fun parent(body: String) = zoo.obj("id" to "parent", "user_id" to "me", "content" to body, "visibility" to "public")
        val root = parent("$article $link")
        val reply = zoo.obj("id" to "reply", "visibility" to "public", "content" to "読んだよ",
            "parent_id" to "parent", "parent" to root)
        val cache = DisplayCache(RuntimeEnvironment.getApplication(), snapshot.account)
        cache.writeActivityPub(zoo.ActivityPubDisplay.thread("parent"), """{"posts":[$root,$reply]}""", cache.activityPubGeneration())
        suspend fun displayed(rows: List<zoo.Row>): StartupPageState {
            val home = StartupHomeSource(SavedHomeDisplay("home", zoo.SavedHome("home", rows), emptyMap()))
            val timeline = reader.timeline(home)
            home.display.present("ja", timeline.entries)
            return StartupPageState(target, true, home, timeline = timeline)
        }
        val page = displayed(listOf(reply))
        val first = assertIs<AndroidScreen.Post>(page.displayedDetail("ja"))
        assertEquals("$article $link", first.root.body)
        assertNull(first.root.link)
        val saved = assertIs<AndroidScreen.Post>(reader.post(target, page.home))
        assertEquals(article, saved.root.link)
        assertEquals(listOf(link to "42"), saved.root.postLinks)
        val detail = StartupDetail(saved)
        val openedParent = assertIs<AndroidScreen.Post>(page.copy(detail = detail).displayedDetail("ja"))
        assertEquals(article, openedParent.root.link)
        assertEquals(saved.root.postLinks, openedParent.root.postLinks)
        assertTrue(openedParent.root.readOnlyPost)

        val direct = displayed(listOf(reply, parent("更新した本文")))
        assertEquals("更新した本文", assertIs<AndroidScreen.Post>(reader.post(target, direct.home)).root.body)
        val opened = assertIs<AndroidScreen.Post>(direct.copy(detail = detail).displayedDetail("ja"))
        assertEquals("更新した本文", opened.root.body)
        assertEquals("reply", opened.replies.single().id)
    }

    @Test fun aColdPostLinkKeepsTheSavedAttachmentBeforeHomeIsDisplayed() = runTest {
        val snapshot = assertNotNull(restoringWithCache().cache)
        val reader = StartupCacheReader(snapshot.channels, "ja") { key, _ -> key }
        val target = StartupDestination("visit", TopPage.Home, null, null, null, null, "p")
        val post = zoo.obj("id" to "p", "visibility" to "public", "content" to "散歩")
        val home = StartupHomeSource(SavedHomeDisplay("home", zoo.SavedHome("home", listOf(post)), emptyMap()))
        val cache = DisplayCache(RuntimeEnvironment.getApplication(), snapshot.account)
        cache.writeActivityPub(zoo.ActivityPubDisplay.thread("p"),
            """{"posts":[{"post":$post,"display":{"attachments":[{"id":"file","file_name":"地図.pdf"}]}}]}""",
            cache.activityPubGeneration())
        val detail = assertIs<AndroidScreen.Post>(reader.post(target, home))
        assertEquals(listOf("file" to "地図.pdf"), detail.root.attachments)
    }

    @Test fun anEditedParentKeepsTheNewerBodyWhenOpeningItsSavedDetailOffline() = runTest {
        val snapshot = assertNotNull(restoringWithCache().cache)
        val reader = StartupCacheReader(snapshot.channels, "ja") { key, _ -> key }
        val target = StartupDestination("visit", TopPage.Home, null, null, null, null, "parent")
        val cache = DisplayCache(RuntimeEnvironment.getApplication(), snapshot.account)
        fun post(body: String, edit: String) = zoo.obj("id" to "parent", "content" to body,
            "user_id" to "me", "visibility" to "public", "updated_at" to edit)
        val saved = post("日曜日に変更", "2026-12-25T12:00:00Z")
        cache.writeActivityPub(zoo.ActivityPubDisplay.thread("parent"), """{"posts":[$saved]}""", cache.activityPubGeneration())
        suspend fun open(body: String, edit: String, expected: String) {
            val reply = zoo.obj("id" to "reply", "visibility" to "public", "content" to "了解",
                "parent_id" to "parent", "parent" to post(body, edit))
            val home = StartupHomeSource(SavedHomeDisplay("home", zoo.SavedHome("home", listOf(reply)), emptyMap()))
            val timeline = reader.timeline(home)
            assertEquals(expected, assertIs<AndroidScreen.Post>(reader.post(target, home)).root.body)
            home.display.present("ja", timeline.entries)
            val page = StartupPageState(target, true, home, timeline = timeline)
            assertEquals(body, assertIs<AndroidScreen.Post>(page.displayedDetail("ja")).root.body)
            val detail = assertIs<AndroidScreen.Post>(reader.post(target, home))
            assertEquals(expected, detail.root.body)
            assertEquals(expected, assertIs<AndroidScreen.Post>(page.copy(detail = StartupDetail(detail)).displayedDetail("ja")).root.body)
        }
        open("月曜日に再変更", "2026-12-25T22:00:00+09:00", "月曜日に再変更")
        open("土曜日に集合", "2026-12-25T20:00:00+09:00", "日曜日に変更")
        open("編集前の本文", "", "日曜日に変更")
        open("画面の本文", "2026-12-25T21:00:00+09:00", "画面の本文")
    }

    @Test fun cachedDestinationSurvivesOfflineButCannotCoverANewerRequest() = runTest {
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val waiting = restoringWithCache().copy(phase = StartupPhase.Waiting)
        val snapshot = assertNotNull(waiting.cache)
        val first = LaunchRequest(view("$server/home/posts/42"), waiting)
        entries.receive(first, null, null)
        val destination = assertNotNull(first.cacheTarget(snapshot, "visit", TopPage.Home))
        val post = AndroidScreen.Post(TimelineItem("42", "me", "本文", ""), emptyList(), InputState())
        val saved = ActivityEntryIntent.CacheRead(first, StartupFrame(snapshot.account, destination, post))
        entries.dispatch(saved)
        assertEquals(OpeningPage.Post, entries.state.value.opening(waiting))
        assertEquals(post, entries.state.value.preview?.post("visit", "42"))
        assertNull(entries.state.value.preview?.post("next", "42"))
        val next = LaunchRequest(view("$server/home/posts/43"), waiting)
        entries.receive(next, null, null)
        entries.dispatch(saved)
        assertNull(entries.state.value.preview)
        entries.dispatch(ActivityEntryIntent.CacheRead(next, null))
        assertNull(entries.state.value.opening(waiting))
        assertEquals(ContentAppLink.Post("43", "$server/home/posts/43"), entries.takeContentLink(server))
        entries.close()
    }

    @Test fun cancellingANewerUncachedLinkReturnsToThePostOpenedFromALink() = runTest {
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val restoring = restoringWithCache()
        val snapshot = assertNotNull(restoring.cache)
        val first = LaunchRequest(view("$server/home/posts/42"), restoring)
        entries.receive(first, null, null)
        val destination = assertNotNull(first.cacheTarget(snapshot, "visit", TopPage.Home))
        val post = AndroidScreen.Post(TimelineItem("42", "me", "最初に開いた投稿", ""), emptyList(), InputState())
        entries.dispatch(ActivityEntryIntent.CacheRead(first, StartupFrame(snapshot.account, destination, post)))
        val next = LaunchRequest(view("$server/home/posts/43"), restoring)
        entries.receive(next, null, null)
        entries.dispatch(ActivityEntryIntent.CacheRead(next, null))
        entries.dispatch(ActivityEntryIntent.Cancel(next))
        assertEquals(ContentAppLink.Post("42", "$server/home/posts/42"), entries.state.value.contentLink(snapshot.account) {})
        assertNull(entries.state.value.contentLink(snapshot.account.copy(userId = "other")) {})
        entries.close()
    }

    @Test fun backFromACachedChannelLinkRestoresOnlyTheSameAccountsDisplayedPost() = runTest {
        val restoring = restoringWithCache()
        val snapshot = assertNotNull(restoring.cache)
        val account = snapshot.account
        val other = account.copy(userId = "other")
        for (owner in listOf(account, other)) {
            val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
            val navigation = NavigationHistory("/home")
            navigation.bindAccount(owner)
            val first = LaunchRequest(view("$server/home/posts/42"), restoring)
            entries.receive(first, null, null)
            val target = assertNotNull(first.cacheTarget(snapshot, navigation.visitId, TopPage.Home))
            val post = AndroidScreen.Post(TimelineItem("42", "me", "最初に開いた投稿", ""), emptyList(), InputState())
            val frame = StartupFrame(account, target, post)
            entries.dispatch(ActivityEntryIntent.CacheRead(first, frame))
            val next = LaunchRequest(view("$server/channels/room"), restoring)
            entries.receive(next, null, null)
            entries.openCachedChannel(next, navigation, owner, zoo.ChannelLinkTarget("room"), frame)
            assertEquals("room", navigation.channelId)
            assertNull(entries.state.value.post)
            val origin = navigation.current.origin?.feed?.singleOrNull() as? FeedOrigin.Post
            assertEquals("42".takeIf { owner == account }, origin?.id)
            entries.backFromStartup(navigation, owner)
            assertEquals("/home", navigation.current.path)
            assertEquals((account to "42").takeIf { owner == account }, entries.state.value.post)
            assertEquals(post.takeIf { owner == account }, entries.state.value.preview?.post(navigation.visitId, "42"))
            assertNull(entries.state.value.request)
            entries.close()
        }
    }

    @Test fun editingSavedSearchCancelsThePendingNotification() = runTest {
        val navigation = NavigationHistory("/search")
        val target = StartupInputTarget(navigation.visitId, navigation.revision, TopPage.Search, null, null)
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val inputs = StartupInputStore(backgroundScope, ShareAccount(server, "me"), cachedInput)
        val notification = LaunchRequest(Intent("zoo.notification.OPEN"), StartupPhase.Waiting)
        entries.receive(notification, navigation.startupLocation, inputs)
        inputs.dispatch(StartupInputIntent.Display(target))
        entries.dispatchFromCache(entries.state.value, inputs, navigation,
            StartupInputIntent.Action(target, AndroidUiAction.SearchMessages("福島")))
        assertNull(entries.state.value.request)
        assertEquals("福島", inputs.state.value.search)
        entries.close()
        inputs.close()
    }

    @Test fun aResolvedNotificationIsNotReplayedOnRotationButAnIdenticalNewTapIsAccepted() = runTest {
        val history = ViewIntentHistory()
        val entries = ActivityEntryStore(backgroundScope, history)
        val first = LaunchRequest(view("$server/channels/general"), StartupPhase.Restoring)
        entries.dispatch(ActivityEntryIntent.Receive(first))
        val push = Intent(pushOpenAction).putExtra("path",
            "/channels/11111111-1111-4111-8111-111111111111?message=22222222-2222-4222-8222-222222222222")
        val latest = LaunchRequest(push, StartupPhase.Restoring)
        entries.dispatch(ActivityEntryIntent.Receive(latest))
        entries.dispatch(ActivityEntryIntent.Resolve(first))
        assertEquals(latest, entries.state.value.request)
        assertEquals(OpeningPage.Conversation, entries.state.value.opening(restoringWithCache()))
        entries.dispatch(ActivityEntryIntent.Resolve(latest))
        val restored = ViewIntentHistory()
        assertFalse(restored.receive(Intent(push), android.os.Bundle().also(history::save)))
        assertTrue(restored.receive(Intent(push)))
        assertNull(entries.state.value.request)
        entries.close()
    }

    @Test fun choosingASavedInboxPostReplacesOnlyTheLinkThatWasWaiting() = runTest {
        val history = ViewIntentHistory()
        val entries = ActivityEntryStore(backgroundScope, history)
        val account = ShareAccount(server, "me")
        val link = LaunchRequest(view("$server/home/posts/42"), StartupPhase.Restoring)
        entries.dispatch(ActivityEntryIntent.Receive(link, StartupLocation("inbox", null)))
        entries.dispatch(ActivityEntryIntent.Post(link, account, "43"))
        assertEquals(account to "43", entries.state.value.post)
        assertNull(entries.takeContentLink(server))
        val restoring = restoringWithCache()
        assertNull(entries.state.value.opening(restoring))
        assertEquals(OpeningPage.Post, entries.state.value.opening(restoring.copy(phase = StartupPhase.Connected)))
        assertFalse(ViewIntentHistory().receive(link.intent, android.os.Bundle().also(history::save)))
        val next = LaunchRequest(view("$server/home/posts/44"), StartupPhase.Restoring)
        entries.dispatch(ActivityEntryIntent.Receive(next, StartupLocation("inbox", null)))
        entries.dispatch(ActivityEntryIntent.Post(link, account, "45"))
        assertEquals(account to "43", entries.state.value.post)
        assertEquals(ContentAppLink.Post("44", "$server/home/posts/44"), entries.takeContentLink(server))
        entries.close()
    }

    @Test fun browserLinkLeavesTheSelectedInboxPostForTheSameAccount() = runTest {
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val restoring = restoringWithCache()
        val account = assertNotNull(restoring.cache).account
        entries.dispatch(ActivityEntryIntent.Post(null, account, "43"))
        val url = "https://other.example/home/posts/44"
        entries.receive(LaunchRequest(view(url), restoring), null, null)
        val entry = entries.state.value
        val opened = mutableListOf<String>()
        assertEquals(ContentAppLink.Post("43", "$server/home/posts/43"), entry.contentLink(account) { opened += it.toString() })
        assertEquals(ContentAppLink.Browser(url), entry.contentLink(ShareAccount(server, "other")) { opened += it.toString() })
        assertEquals(listOf(url), opened)
        entries.close()
    }

    @Test fun backWhileResolvingAnotherDestinationRestoresTheSelectedPost() = runTest {
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val restoring = restoringWithCache()
        val account = assertNotNull(restoring.cache).account
        entries.dispatch(ActivityEntryIntent.Post(null, account, "43"))
        val request = LaunchRequest(view("$server/home/posts/44"), restoring)
        entries.receive(request, null, null)
        entries.dispatch(ActivityEntryIntent.Cancel(request))
        assertNull(entries.state.value.opening(restoring))
        assertEquals(ContentAppLink.Post("43", "$server/home/posts/43"), entries.state.value.contentLink(account) {})
        entries.dispatch(ActivityEntryIntent.Cancel(null))
        assertNull(entries.state.value.contentLink(account) {})
        entries.close()
    }

    @Test fun closingTheRestoredPostDiscardsTheOlderOfflineLink() = runTest {
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val account = ShareAccount(server, "me")
        entries.dispatch(ActivityEntryIntent.Post(null, account, "43"))
        val request = LaunchRequest(view("$server/home/posts/44"), StartupPhase.Waiting)
        entries.receive(request, StartupLocation("inbox", null), null)
        entries.dispatch(ActivityEntryIntent.CacheRead(request, null))
        entries.dispatch(ActivityEntryIntent.Post(request, account, null))
        assertNull(entries.state.value.contentLink(account) {})
        entries.close()
    }

    @Test fun launcherKeepsTheSavedPostVisibleUnlessANewerChannelLinkArrives() = runTest {
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val restoring = restoringWithCache()
        val connected = restoring.copy(phase = StartupPhase.Connected)
        val launcher = LaunchRequest(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), restoring.phase)
        entries.dispatch(ActivityEntryIntent.Receive(launcher))
        entries.dispatch(ActivityEntryIntent.Post(launcher, ShareAccount(server, "me"), "43"))
        assertEquals(launcher, entries.state.value.request)
        assertNull(entries.state.value.opening(restoring))
        assertEquals(OpeningPage.Post, entries.state.value.opening(connected))

        val channel = LaunchRequest(view("$server/channels/general"), restoring.phase)
        entries.dispatch(ActivityEntryIntent.Receive(channel))
        assertEquals(OpeningPage.Conversation, entries.state.value.opening(connected))
        assertTrue(entries.takeContentLink(server) is ContentAppLink.Channel)
        entries.close()
    }

    private val cachedInput = object : StartupInputActions {
        override suspend fun readDraft(channel: String): SavedStartupDraft = error("Already loaded")
        override fun current(target: StartupInputTarget) = true
        override fun canQueue(channel: String) = true
        override fun navigate(action: AndroidUiAction) = error("Unexpected navigation")
        override fun unavailable() = error("Unexpected operation")
    }

    @Test fun closingAPostCancelsItsPendingNavigationButKeepsTheDraftAndSend() = runTest {
        val account = ShareAccount(server, "me")
        val home = StartupInputTarget("visit", 1, TopPage.Home, null, null)
        val send = StartupAction.Send("room", "送信")
        val inputs = StartupInputStore(backgroundScope, account, cachedInput, StartupInputs(target = home,
            drafts = mapOf("room" to InputState("下書き")), pending = listOf(send)))
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        entries.selectPost(null, account, "42", inputs)
        inputs.dispatch(StartupInputIntent.Display(home))
        for (id in listOf("42", "reply")) {
            inputs.dispatch(StartupInputIntent.Action(home, AndroidUiAction.OpenPost(id)))
        }
        assertEquals(3, inputs.state.value.pending.size)
        entries.selectPost(null, account, null, inputs)
        assertNull(entries.state.value.post)
        val connected = assertNotNull(inputs.forAccount(account))
        assertEquals(listOf<StartupAction>(send), connected.pending)
        assertEquals("下書き", connected.draft("room").text)
        assertFalse(connected.awaitingDisplay)
        inputs.close()
        entries.close()
    }

    @Test fun homePostAndComposerReplaceTheWaitingLaunchOnlyWhenAccepted() = runTest {
        val account = ShareAccount(server, "me")
        val navigation = NavigationHistory("/home")
        val home = StartupInputTarget(navigation.visitId, navigation.revision, TopPage.Home, null, null)
        for (choice in listOf(AndroidUiAction.OpenPost("43"), AndroidUiAction.ComposePost)) {
            val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
            val link = LaunchRequest(view("$server/home/posts/42"), StartupPhase.Restoring)
            entries.dispatch(ActivityEntryIntent.Receive(link, navigation.startupLocation))
            val send = StartupAction.Send("room", "送信")
            val inputs = StartupInputStore(backgroundScope, account, cachedInput, StartupInputs(pending = listOf(send)))
            val shown = entries.state.value
            val action = StartupInputIntent.Action(home, choice)
            entries.dispatchFromCache(shown, inputs, navigation, action)
            assertEquals(link, entries.state.value.request)
            inputs.dispatch(StartupInputIntent.Display(home))
            entries.dispatchFromCache(shown, inputs, navigation, action)
            assertEquals(listOf(send, StartupAction.Screen(home.revision, choice)), assertNotNull(inputs.forAccount(account)).pending)
            assertNull(entries.takeContentLink(server), choice.toString())
            val next = LaunchRequest(view("$server/home/posts/44"), StartupPhase.Restoring)
            entries.receive(next, navigation.startupLocation, inputs)
            entries.dispatchFromCache(shown, inputs, navigation, action)
            assertEquals(listOf<StartupAction>(send), assertNotNull(inputs.forAccount(account)).pending)
            assertEquals(next, entries.state.value.request)
            inputs.close()
            entries.close()
        }
    }

    @Test fun rejectedNotificationKeepsThePostOrComposerChosenOnSavedHome() = runTest {
        val account = ShareAccount(server, "me")
        val navigation = NavigationHistory("/home")
        val home = StartupInputTarget(navigation.visitId, navigation.revision, TopPage.Home, null, null)
        val push = Intent(pushOpenAction).putExtra("binding", "obsolete")
            .putExtra("path", "/channels/11111111-1111-4111-8111-111111111111?message=22222222-2222-4222-8222-222222222222")
        val local = Intent("zoo.notification.OPEN").putExtra("session", "obsolete")
        for ((intent, choice) in listOf(push to AndroidUiAction.OpenPost("43"), local to AndroidUiAction.ComposePost)) {
            val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
            val inputs = StartupInputStore(backgroundScope, account, cachedInput, StartupInputs(target = home))
            inputs.dispatch(StartupInputIntent.Action(home, choice))
            val request = LaunchRequest(intent, StartupPhase.Restoring)
            entries.receive(request, null, inputs)
            inputs.dispatch(StartupInputIntent.Action(home, AndroidUiAction.OpenPost("44")))
            // 通知先の照合に失敗したときは、履歴を進めずに起動要求だけ解決する。
            entries.dispatch(ActivityEntryIntent.Resolve(request))
            assertEquals(listOf<StartupAction>(StartupAction.Screen(home.revision, choice)),
                assertNotNull(inputs.forAccount(account)).pending, intent.action)
            inputs.close()
            entries.close()
        }
    }

    @Test fun browserLinksKeepTheSavedHomeSelectionButInAppLinksReplaceIt() = runTest {
        val restoring = restoringWithCache()
        val account = assertNotNull(restoring.cache).account
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val selected = StartupAction.Screen(0, AndroidUiAction.ComposePost)
        val inputs = StartupInputStore(backgroundScope, account, cachedInput, StartupInputs(pending = listOf(selected)))
        for (path in listOf("/home/posts/43", "/channels/room")) {
            val url = "https://other.example$path"
            entries.receive(LaunchRequest(view(url), restoring), null, inputs)
            assertEquals(ContentAppLink.Browser(url), entries.takeContentLink(server))
            assertEquals(selected, assertNotNull(inputs.forAccount(account)).pending.singleOrNull())
        }
        entries.receive(LaunchRequest(view("$server/home/posts/44"), restoring), null, inputs)
        assertTrue(assertNotNull(inputs.forAccount(account)).pending.isEmpty())
        assertEquals(ContentAppLink.Post("44", "$server/home/posts/44"), entries.takeContentLink(server))
        inputs.close()
        entries.close()
    }

    @Test fun systemBackFromAnInlineThreadKeepsTheParentConversationAtReconnect() = runTest {
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val navigation = NavigationHistory("/channels/room")
        navigation.thread = "reply"
        val request = LaunchRequest(view("$server/home/posts/42"), StartupPhase.Restoring)
        entries.dispatch(ActivityEntryIntent.Receive(request))
        entries.dispatch(ActivityEntryIntent.ShowingCache(request, navigation))
        val parent = navigation.current.id
        navigation.backFromStartup()
        assertEquals(parent, navigation.current.id)
        assertNull(navigation.thread)
        entries.dispatch(ActivityEntryIntent.ShowingCache(request, navigation))
        assertNull(entries.takeContentLink(server))
        entries.close()
    }

    @Test fun tabTapBeforeTheNextDisplayCannotDiscardANewOfflineLink() = runTest {
        val navigation = NavigationHistory("/home")
        val home = StartupInputTarget(navigation.visitId, navigation.revision, TopPage.Home, null, null)
        val actions = object : StartupInputActions by cachedInput {
            override fun current(target: StartupInputTarget) = navigation.visitId == target.visit
            override fun navigate(action: AndroidUiAction) {
                navigation.navigate((action as AndroidUiAction.Navigate).page.path())
            }
        }
        val inputs = StartupInputStore(backgroundScope, ShareAccount(server, "me"), actions)
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val link = LaunchRequest(view("$server/home/posts/42"), StartupPhase.Waiting)
        val tap = StartupInputIntent.Action(home, AndroidUiAction.Navigate(TopPage.Search))
        inputs.dispatch(StartupInputIntent.Display(home))
        entries.receive(link, navigation.startupLocation, inputs)
        entries.dispatchFromCache(entries.state.value, inputs, navigation, tap)
        entries.dispatch(ActivityEntryIntent.ShowingCache(link, navigation))
        assertEquals(link, entries.state.value.request)
        assertEquals("/home", navigation.current.path)

        inputs.dispatch(StartupInputIntent.Display(home))
        entries.dispatchFromCache(entries.state.value, inputs, navigation, tap)
        entries.dispatch(ActivityEntryIntent.ShowingCache(link, navigation))
        assertEquals(TopPage.Search, topPage(navigation.current.path))
        assertNull(entries.takeContentLink(server))
        val search = StartupInputTarget(navigation.visitId, navigation.revision, TopPage.Search, null, null)
        entries.receive(link, navigation.startupLocation, inputs)
        inputs.dispatch(StartupInputIntent.Display(search))
        entries.dispatchFromCache(entries.state.value, inputs, navigation, StartupInputIntent.Action(search, tap.action))
        assertNull(entries.takeContentLink(server))
        inputs.close()
        entries.close()
    }

    @Test fun selectingDraftTextKeepsTheLinkUntilTheUserEditsTheConversation() = runTest {
        val navigation = NavigationHistory("/channels/room")
        val target = StartupInputTarget(navigation.visitId, navigation.revision, TopPage.Channels, "room", null)
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val link = LaunchRequest(view("$server/home/posts/42"), StartupPhase.Restoring)
        entries.dispatch(ActivityEntryIntent.Receive(link, navigation.startupLocation))
        val inputs = StartupInputStore(backgroundScope, ShareAccount(server, "me"), cachedInput,
            StartupInputs(target = target, saved = SavedStartupDraft("下書き", null)))
        val shown = entries.state.value
        fun act(action: AndroidUiAction) =
            entries.dispatchFromCache(shown, inputs, navigation, StartupInputIntent.Action(target, action))
        act(AndroidUiAction.SelectInput(TextRange(0, 2)))
        assertEquals(TextRange(0, 2), inputs.state.value.draft("room").selection)
        assertEquals(link, entries.state.value.request)
        act(AndroidUiAction.TextChanged("下書きの"))
        assertNull(entries.takeContentLink(server))
        act(AndroidUiAction.TextChanged("下書きの続き"))
        assertEquals("下書きの続き", inputs.state.value.draft("room").text)
        inputs.close()
        entries.close()
    }

    @Test
    fun aLinkAndAnInboxNoticeCanFocusAParentThatOnlyExistsInNormalHistory() = runBlocking {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount("https://ordinary-link.test", "me")
        val store = DisplayCache(context, account)
        val config = zoo.Config(account.server, "/api/shapes", account.userId, false)
        val id = "22222222-2222-4222-8222-222222222222"
        store.write(shapeCacheKey(config, "channels"), """[
            {"id":"room","channel_name":"Room","is_dm":false,"encrypted":false},
            {"id":"other","channel_name":"Other","is_dm":false,"encrypted":false}
        ]""")
        store.write(shapeCacheKey(config, "channel_users"), """[{"user_id":"me","channel_id":"room"}]""")
        store.write(shapeCacheKey(config, "notifications"), """[
            {"id":"a","notification_type":"mention","channel_id":"room","message_id":"$id","is_read":false},
            {"id":"b","notification_type":"mention","channel_id":"other","message_id":"$id","is_read":false}
        ]""")
        val messages = shapeCacheKey(config, "messages", mapOf("channel_id" to "room"), onDemand = true)
        assertTrue(store.write(messages, """{"rows":[
            {"id":"newer","channel_id":"room","created_at":"02","content":"新着"},
            {"id":"$id","channel_id":"room","created_at":"01","content":"案内"}
        ]}"""))
        val saved = assertNotNull(store.readConversation("room", ConversationSlot.Main))
        val position = zoo.ConversationViewport("newer", 7, false)
        assertTrue(store.writeConversation("room", ConversationSlot.Main, saved.generation, saved.raw, position))
        val startup = StartupChannels(context, account) { _, _, _, messages ->
            assertTrue(messages.isEmpty())
            emptyMap()
        }
        val reader = StartupCacheReader(startup, "ja") { name, _ -> name }
        val target = StartupDestination("link", zoo.android.ui.TopPage.Channels, "room", null, id, null, null)
        val screen = assertIs<AndroidScreen.Conversation>(reader.conversation(target, this))
        assertEquals(listOf("案内", "新着"), screen.entries.map { it.body })
        assertEquals(id, screen.focusMessage)
        assertNull(screen.initialViewport)
        assertNull(reader.conversation(target.copy(focus = "missing"), this))
        assertNull(reader.conversation(target.copy(channel = "other"), this))
        assertEquals(position, store.readConversation("room", ConversationSlot.Main)?.viewport)
        val inbox = reader.inbox().notifications
        assertEquals(listOf("/channels/room?message=$id"), inbox.items.mapNotNull { it.target })
        assertEquals(2, inbox.unreadCount)
        val snapshot = StartupSnapshot(RestoreProgress(PushIdentity(account.server, account.userId, null)), startup, null)
        val path = inbox.items.mapNotNull { it.target }.single()
        val notice = LaunchRequest(account, path, StartupPhase.Waiting)
        fun link(path: String) = LaunchRequest(android.content.Intent(android.content.Intent.ACTION_VIEW,
            android.net.Uri.parse(account.server + path)), StartupPhase.Restoring)
        val page = zoo.android.ui.TopPage.Notifications
        for (request in listOf(link(path), notice)) {
            val route = assertNotNull(request.cacheTarget(snapshot, "link", page))
            assertEquals(target, route)
            assertEquals(id, route.channelLink(screen)?.messageId)
        }
        val thread = assertNotNull(link("/channels/room?thread=$id").cacheTarget(snapshot, "link", page))
        assertNull(thread.channelLink(screen))
        val savedThread = assertIs<AndroidScreen.Thread>(reader.conversation(thread, this))
        assertEquals("案内", savedThread.root.body)
        assertTrue(savedThread.replies.isEmpty())
        assertEquals(id, thread.channelLink(savedThread)?.threadId)
        assertNull(thread.copy(thread = "other").channelLink(savedThread))
        assertEquals(position, store.readConversation("room", ConversationSlot.Main)?.viewport)
        val missing = path.replace(id, "33333333-3333-4333-8333-333333333333")
        for (request in listOf(link(missing), LaunchRequest(account, missing, StartupPhase.Waiting))) {
            val route = assertNotNull(request.cacheTarget(snapshot, "link", page))
            assertNull(route.channelLink(reader.conversation(route, this)))
            assertNull(route.channelLink(screen))
        }
        assertNull(LaunchRequest(account.copy(userId = "other"), path, StartupPhase.Waiting).cacheTarget(snapshot, "link", page))
        assertNull(ActivityEntryState(request = notice).contentLink(account.copy(userId = "other")) {})
        store.revoke(setOf("room"))
        assertNull(target.channelLink(reader.conversation(target, this)))
    }
}
