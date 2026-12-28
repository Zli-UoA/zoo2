package zoo.android

import android.content.Intent
import android.net.Uri
import androidx.compose.ui.text.TextRange
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.TopPage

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
        assertFalse(assertNotNull(entries.state.value.opening(restoring)).canShowSaved)
        entries.dispatch(ActivityEntryIntent.CacheMiss(request))
        val opening = assertNotNull(entries.state.value.opening(restoring))
        assertEquals(OpeningPage.Post, opening.page)
        assertTrue(opening.canShowSaved)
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
        assertTrue(assertNotNull(entries.state.value.opening(restoringWithCache())).canShowSaved)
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
        assertEquals(OpeningPage.Post, entries.state.value.opening(restoring.copy(phase = StartupPhase.Connected))?.page)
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

    @Test fun launcherKeepsTheSavedPostVisibleUnlessANewerChannelLinkArrives() = runTest {
        val entries = ActivityEntryStore(backgroundScope, ViewIntentHistory())
        val restoring = restoringWithCache()
        val connected = restoring.copy(phase = StartupPhase.Connected)
        val launcher = LaunchRequest(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), restoring.phase)
        entries.dispatch(ActivityEntryIntent.Receive(launcher))
        entries.dispatch(ActivityEntryIntent.Post(launcher, ShareAccount(server, "me"), "43"))
        assertEquals(launcher, entries.state.value.request)
        assertNull(entries.state.value.opening(restoring))
        assertEquals(OpeningPage.Post, entries.state.value.opening(connected)?.page)

        val channel = LaunchRequest(view("$server/channels/general"), restoring.phase)
        entries.dispatch(ActivityEntryIntent.Receive(channel))
        assertEquals(OpeningPage.Conversation, entries.state.value.opening(connected)?.page)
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
        inputs.dispatch(tap)
        entries.dispatch(ActivityEntryIntent.ShowingCache(link, navigation))
        assertEquals(link, entries.state.value.request)
        assertEquals("/home", navigation.current.path)

        inputs.dispatch(StartupInputIntent.Display(home))
        inputs.dispatch(tap)
        entries.dispatch(ActivityEntryIntent.ShowingCache(link, navigation))
        assertEquals(TopPage.Search, topPage(navigation.current.path))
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
}
