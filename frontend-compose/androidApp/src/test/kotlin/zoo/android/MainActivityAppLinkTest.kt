package zoo.android

import android.content.ComponentName
import android.content.IntentFilter
import android.content.Intent
import android.net.Uri
import androidx.compose.ui.text.TextRange
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import zoo.Repository
import zoo.Session
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.AndroidScreen
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.NavigationTabs
import zoo.android.ui.TimelineItem
import zoo.android.ui.TopPage

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class MainActivityAppLinkTest {
    private val server = "https://zoo.example"
    private fun view(url: String) = Intent(Intent.ACTION_VIEW, Uri.parse(url))

    @Test fun migratingDisabledHomeKeepsTheTabOrderAndAllowsShowingHomeAgain() {
        val controller = Robolectric.buildActivity(android.app.Activity::class.java).setup()
        val activity = controller.get()
        val prefs = activity.getSharedPreferences("preferences", 0)
        val http = HttpClient(MockEngine { awaitCancellation() })
        try {
            prefs.edit()
                .putBoolean("zoo.home.visible", false)
                .putString("navigation-order", "Search,Home,Channels")
                .putStringSet("navigation-hidden", setOf("Search"))
                .putString("navigation-start", "Home")
                .commit()
            val platform = testAndroidPlatform(activity, http, zoo.Config(server, "/api/shapes", "me", false))
            val migrated = prefs.navigationTabs()
            assertEquals(listOf(TopPage.Search, TopPage.Home, TopPage.Channels), migrated.order.take(3))
            assertEquals(setOf(TopPage.Search, TopPage.Home), migrated.hidden)
            assertEquals(TopPage.Channels, migrated.start)
            assertEquals(TopPage.Home, migrated.shortcut("open-tab:Home"))
            assertTrue(platform.env.homeVisible)
            assertFalse(prefs.contains("zoo.home.visible"))

            platform.saveTabs(migrated.toggle(TopPage.Home))
            val restored = prefs.navigationTabs()
            assertEquals(migrated.order, restored.order)
            assertEquals(setOf(TopPage.Search), restored.hidden)
            assertEquals(TopPage.Channels, restored.initial())
        } finally {
            http.close()
            controller.pause().stop().destroy()
        }
    }

    @Test fun invalidPreferenceTypesDoNotDiscardValidTabOrder() {
        val prefs = org.robolectric.RuntimeEnvironment.getApplication().getSharedPreferences("preferences", 0)
        prefs.edit().putString("navigation-order", "Search,Channels,Home")
            .putString("navigation-hidden", "Bubble").putString("navigation-start", "Removed").commit()
        assertEquals(TopPage.Search, prefs.navigationTabs().initial())
        prefs.edit().remove("navigation-start").commit()
        assertEquals(TopPage.Home, prefs.navigationTabs().initial())
        prefs.edit().putInt("navigation-order", 1).putBoolean("navigation-start", true)
            .putStringSet("navigation-hidden", setOf("Home")).commit()
        assertEquals(TopPage.Channels, prefs.navigationTabs().initial())
    }

    @Test fun newerNavigationCancelsTheWaitingDirectShare() = runTest {
        val controller = Robolectric.buildActivity(MainActivity::class.java).create()
        val activity = controller.get()
        val store = PushBinding(activity)
        val binding = store.bind(server, "me")
        val target = ConversationTarget(binding, java.util.UUID.randomUUID().toString())
        store.syncConversations(binding, mapOf(target.channel to ConversationKind.Channel))
        for (next in listOf(view("$server/home/posts/42"), Intent("zoo.notification.OPEN"), Intent(AndroidPushRegistration.OPEN_ACTION))) {
            controller.newIntent(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "共有")
                .putExtra(Intent.EXTRA_SHORTCUT_ID, target.id))
            val share = assertNotNull(activity.shared)
            val waiting = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                share.openDirect { awaitCancellation() }
            }
            controller.newIntent(next)
            assertNull(activity.shared)
            kotlin.test.assertTrue(waiting.isCancelled)

            controller.newIntent(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "選び直す")
                .putExtra(Intent.EXTRA_SHORTCUT_ID, target.id))
            val retry = assertNotNull(activity.shared)
            retry.openDirect { /* Verification ended without consuming the share. */ }
            controller.newIntent(next)
            assertEquals(retry, activity.shared)
        }
        controller.destroy()
    }

    @Test fun restorationSkipsConsumedSharesButAcceptsANewShareWithTheSameText() {
        val send = Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "共有")
        val first = Robolectric.buildActivity(MainActivity::class.java, Intent(send)).create()
        assertNotNull(first.get().shared)
        first.get().finishShare()
        val saved = android.os.Bundle()
        first.saveInstanceState(saved).destroy()
        val restored = Robolectric.buildActivity(MainActivity::class.java, Intent(send)).create(saved)
        assertNull(restored.get().shared)
        restored.newIntent(Intent(send))
        assertEquals("共有", restored.get().shared?.text)
        restored.destroy()
    }

    @Test fun newShareReplacesThePendingStartupLink() {
        for (url in listOf("$server/home/posts/42", "$server/channels/general?notes=active")) {
            val controller = Robolectric.buildActivity(MainActivity::class.java, view(url)).create()
            try {
                controller.newIntent(Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_TEXT, "共有"))
                assertEquals("共有", controller.get().shared?.text)
                assertNull(controller.get().takeContentLink(server), url)
            } finally {
                controller.destroy()
            }
        }
    }

    private fun restoringWithCache() = WindowSession(visible = true, cache = StartupSnapshot(
        RestoreProgress(PushBinding.Identity(server, "me", null)),
        StartupChannels(RuntimeEnvironment.getApplication(), ShareAccount(server, "me")), images = null))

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

    @Test fun onlyTheCurrentAccountsPostOrBoundPushCanReadAStartupBody() {
        val context = RuntimeEnvironment.getApplication()
        val account = ShareAccount(server, "me")
        val channel = "11111111-1111-4111-8111-111111111111"
        val message = "22222222-2222-4222-8222-222222222222"
        val config = zoo.Config(server, "/api/shapes", account.userId, false)
        val cache = DisplayCache(context, account)
        cache.write(zoo.shapeCacheKey(config, "channels"), """[{"id":"$channel","channel_name":"部屋","is_dm":false,"encrypted":false}]""")
        cache.write(zoo.shapeCacheKey(config, "channel_users"), """[{"channel_id":"$channel","user_id":"me"}]""")
        val attempt = RestoreProgress(PushBinding.Identity(server, account.userId, "current"))
        val snapshot = StartupSnapshot(attempt, StartupChannels(context, account), null)
        fun target(intent: Intent) = LaunchRequest(intent, StartupPhase.Restoring).cacheTarget(snapshot, "visit", TopPage.Settings)
        val post = assertNotNull(target(view("$server/home/posts/42")))
        assertEquals("42", post.post)
        assertEquals(TopPage.Settings, post.page)
        assertNull(target(view("https://other.example/home/posts/42")))
        val push = Intent(AndroidPushRegistration.OPEN_ACTION).putExtra("path", "/channels/$channel?message=$message")
        assertNull(target(push))
        assertNull(target(Intent(push).putExtra("binding", "previous")))
        push.putExtra("binding", "current")
        val destination = assertNotNull(target(push))
        assertEquals(channel, destination.channel)
        assertEquals(message, destination.focus)
        attempt.identity = PushBinding.Identity(server, "other", "current")
        assertNull(target(push))
        attempt.identity = PushBinding.Identity(server, account.userId, "current")
        assertNull(target(Intent(push).putExtra("path", "/channels/$message?message=$message")))
        assertNull(target(Intent("zoo.notification.OPEN").putExtra("path", push.getStringExtra("path"))))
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
        val push = Intent(AndroidPushRegistration.OPEN_ACTION).putExtra("path",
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
        val push = Intent(AndroidPushRegistration.OPEN_ACTION).putExtra("binding", "obsolete")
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

    @Test fun authenticationCallbacksNeverReplaceAnUnconsumedContentLink() {
        val controller = Robolectric.buildActivity(MainActivity::class.java, view("$server/home/posts/42")).create()
        try {
            controller.newIntent(Intent(ReauthCallbackActivity.ACTION_REAUTH_CALLBACK, Uri.parse("$server/android/reauth-callback")))
            assertEquals(ContentAppLink.Post("42", "$server/home/posts/42"), controller.get().takeContentLink(server))
            assertNull(controller.get().takeContentLink(server))
        } finally {
            controller.destroy()
        }
    }

    @Test fun launcherRestoresSavedPostAndExplicitLinkTakesPriority() {
        val saved = ContentAppLink.Post("42", "$server/home/posts/42")
        val controller = Robolectric.buildActivity(MainActivity::class.java, Intent(Intent.ACTION_MAIN)).create()
        try {
            assertEquals(saved, controller.get().takeContentLink(server, saved))
            controller.newIntent(view("$server/home/posts/43"))
            assertEquals(ContentAppLink.Post("43", "$server/home/posts/43"), controller.get().takeContentLink(server, saved))
        } finally {
            controller.destroy()
        }
    }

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
        platform.saveTabs(NavigationTabs(start = TopPage.Bubble, hidden = setOf(TopPage.Home, TopPage.Channels)))
        val saved = activity.getSharedPreferences("preferences", 0).navigationTabs()
        assertEquals(platform.tabs, saved)
        val navigation = NavigationHistory(saved.initial().path())
        val state = ConnectedScreenState(session, platform, phone.controller, navigation = navigation)
        try {
            val zap = ZapPresentation()
            zap.open()
            state.openContentLink(assertNotNull(activity.takeContentLink(server)), zap)
            assertFalse(zap.visible)
            assertEquals("post", state.overlay)
            assertEquals("42", state.openedPostId)
            val parent = "019503a2-2290-701b-bf20-1a3338885566"
            val reply = "019503a2-2290-701b-bf20-1a3338885577"
            controller.newIntent(view("$server/channels/general?thread=$parent&message=%7B$reply%7D"))
            zap.open(ZapLaunchLink("019503a2-2290-701b-bf20-1a3338885511", null))
            state.openContentLink(assertNotNull(activity.takeContentLink(server)), zap)
            assertFalse(zap.visible)
            assertNull(zap.launch)
            assertNull(state.overlay)
            assertEquals("general", state.navigation.channelId)
            assertEquals(parent, state.navigation.thread)
            assertEquals("{$reply}", focusMessageId(state.navigation.current.path))
            assertNull(activity.takeContentLink(server))
        } finally {
            state.close()
            phone.close()
            http.close()
            controller.destroy()
        }
    }

    @Test
    fun browserFallbackPreservesTheUrlWithoutChangingWorkspaceOrReplaying() = runTest {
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
            val session = Session(Repository(config, platform, http, backgroundScope, synchronize = false), backgroundScope, platform.env)
            val phone = AndroidPhoneHost(activity, session, http) {}
            val state = ConnectedScreenState(session, platform, phone.controller)
            try {
                fun assertBrowser(url: String) {
                    controller.newIntent(view(url))
                    state.openContentLink(assertNotNull(activity.takeContentLink(config.apiBaseUrl)), ZapPresentation())
                    val external = assertNotNull(shadowOf(activity).nextStartedActivity)
                    assertEquals(browser.packageName, external.`package`)
                    assertEquals(url, external.dataString)
                    assertNull(activity.takeContentLink(server))
                    assertNull(state.overlay)
                    assertNull(state.navigation.channelId)
                }
                assertBrowser(note)
                assertBrowser("$server/channels/general?utm_source=x")
                assertBrowser("https://$host:8443/home/posts/42")
            } finally {
                state.close()
                phone.close()
            }
        } finally {
            http.close()
            controller.destroy()
        }
    }
}
