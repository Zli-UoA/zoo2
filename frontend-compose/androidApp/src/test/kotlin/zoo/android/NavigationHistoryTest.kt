package zoo.android

import androidx.compose.runtime.saveable.SaverScope
import kotlin.test.*
import zoo.android.ui.NavigationTabs
import zoo.android.ui.TopPage
import zoo.obj
import zoo.text

class NavigationHistoryTest {
    @Test
    fun denialRemovesAllVisitsAndBackSkipsTheRevokedConversation() {
        val history = NavigationHistory()
        history.navigate("/channels/one")
        history.thread = "revoked-thread"
        history.openHashtag("two", null)
        history.navigate("/channels/one?message=m")
        history.removeDeniedChannels(setOf("one")) { fail("main window must stay open") }
        assertEquals("two", history.channelId)
        assertEquals("1", history.current.state.text("__TSR_index"))
        assertEquals("/home", history.back()?.path)
        assertNull(history.thread)
        assertFalse(history.canGoBack)
    }

    @Test
    fun cachedThreadBackRestoresItsParentForBothInlineAndLinkedReplies() {
        val history = NavigationHistory("/")
        val channel = history.navigate("/channels/one")
        history.thread = "inline"
        history.backFromStartup()
        assertNull(history.thread)
        assertEquals(channel.id, history.current.id)
        history.openChannelThread("one", "link")
        assertEquals("link", history.thread)
        history.backFromStartup()
        assertNull(history.thread)
        assertEquals(channel.id, history.current.id)
        history.backFromStartup()
        assertEquals("/", history.current.path)
    }

    @Test
    fun denialClosesOnlyTheBubbleForThatChannel() {
        val history = NavigationHistory("/channels/one", conversation = "one")
        var closed = false
        history.removeDeniedChannels(setOf("two")) { closed = true }
        assertFalse(closed)
        history.removeDeniedChannels(setOf("one")) { closed = true }
        assertTrue(closed)
    }

    @Test
    fun hashtagBackRestoresTheThreadAndPostOverTheSearchResults() {
        val history = NavigationHistory("/search?q=dev")
        history.openHashtag("one", "post")
        assertEquals("one", history.channelId)
        history.thread = "root"
        history.openHashtag("two", null)
        assertEquals("two", history.channelId)
        assertNull(history.thread)
        history.back()
        assertEquals("one", history.channelId)
        assertEquals("root", history.thread)
        history.thread = null
        var overlay: String? = null
        assertEquals("/search?q=dev", history.back { overlay = it.overlay }?.path)
        assertEquals("post", overlay)
        assertFalse(history.canGoBack)
    }

    @Test
    fun returningFromSettingsKeepsTheLatestRequestOnlyForTheOriginalHistoryEntry() {
        val path = "/channels/team?message=old&open=1"
        val history = NavigationHistory("/")
        val visit = history.navigate(path).unreadVisit()
        val linkedMessage = focusMessageId(path)
        assertEquals("old" to "message=old&open=1", visit.liveFocus(path, linkedMessage))
        visit.id = "jump"
        visit.returnToLatest()
        val (message, request) = visit.liveFocus(path, linkedMessage)
        assertNull(message)
        assertNotNull(request)
        assertEquals(visit.latestRequest, request)

        history.navigate("/settings")
        val restored = assertNotNull(history.back())
        assertEquals(null to request, restored.unreadVisit().liveFocus(restored.path, linkedMessage))

        history.navigate("/settings")
        val reopened = history.navigate(path)
        assertEquals("old" to "message=old&open=1", reopened.unreadVisit().liveFocus(reopened.path, linkedMessage))
    }

    @Test
    fun entriesKeepTheirIdentityOnBackButRepeatedLinksStartANewVisit() {
        val path = "/channels/team?message=reply&thread=root&open=1"
        val history = NavigationHistory("/")
        val first = history.navigate(path)
        val opening = history.visitId
        history.openHashtag("other", null)
        assertEquals(first.id, history.back()?.id)
        assertNotEquals(opening, history.visitId)
        assertEquals("root", history.thread)

        history.navigate("/channels/another?open=2")
        assertEquals(first.id, history.back()?.id)
        assertNotEquals(first.id, history.navigate(path).id)
    }

    @Test
    fun returningToLiveAfterSendingKeepsTheThreadEntryButInvalidatesTheOldRoute() {
        val history = NavigationHistory("/")
        val path = "/channels/team?message=reply&thread=root&open=1"
        val link = history.navigate(path)
        val revision = history.revision
        val live = history.replace("/channels/team")
        assertEquals(link.id, live.id)
        assertEquals("root", history.thread)
        assertNotEquals(revision, history.revision)
        assertEquals("/", history.previous?.path)
        assertNotEquals(live.id, history.navigate(path).id)
    }

    @Test
    fun restoringTheTaskKeepsLinkedEntriesAndLatestOnlyForTheSavedAccount() {
        val account = ShareAccount("https://zoo.example", "user")
        val path = "/channels/team?message=reply&thread=root&open=1"
        val history = NavigationHistory("/").apply { bindAccount(account) }
        val first = history.navigate(path)
        first.unreadVisit().returnToLatest()
        history.navigate("/settings")

        val saver = NavigationHistory.Saver
        val saved = with(saver) { SaverScope { true }.save(history) }!!
        val sameAccount = saver.restore(saved)!!
        sameAccount.bindAccount(account)
        assertEquals("/settings", sameAccount.current.path)
        assertEquals(first.id, sameAccount.back()?.id)
        assertEquals(path, sameAccount.current.path)
        assertEquals(null to first.unreadVisit().latestRequest, sameAccount.current.unreadVisit().liveFocus(path, "reply"))

        val differentAccount = saver.restore(saved)!!
        differentAccount.bindAccount(account.copy(userId = "other"))
        assertEquals("/settings", differentAccount.current.path)
        assertFalse(differentAccount.canGoBack)
    }

    @Test
    fun restoringKeepsTheBubbleStartWithoutSavingUnfocusedChannelVisits() {
        val account = ShareAccount("https://zoo.example", "user")
        val tabs = NavigationTabs(start = TopPage.Bubble).toggle(TopPage.Home)
        val history = NavigationHistory(tabs.initial().path()).apply { bindAccount(account) }
        repeat(35) { history.navigate("/channels/team-$it") }
        val saver = NavigationHistory.Saver
        val saved = with(saver) { SaverScope { true }.save(history) }!!
        val restored = saver.restore(saved)!!
        assertEquals("/bubble", restored.current.path)
        assertFalse(restored.canGoBack)

        history.navigate("/channels/team?message=reply")
        val savedLinks = with(saver) { SaverScope { true }.save(history) }!!
        val linked = saver.restore(savedLinks)!!
        assertEquals("/channels/team?message=reply", linked.current.path)
        var count = 1
        while (linked.back() != null) count++
        assertEquals(32, count)
        assertEquals("/bubble", linked.current.path)

        val otherAccount = saver.restore(savedLinks)!!
        otherAccount.bindAccount(account.copy(userId = "other"))
        assertEquals("/bubble", otherAccount.current.path)
        assertFalse(otherAccount.canGoBack)
    }

    @Test
    fun reopeningAfterActivityRecreationDoesNotReuseThePreviousUnreadVisit() {
        val first = NavigationHistory("/").apply { navigate("/channels/team") }
        val restored = NavigationHistory.Saver.restore(listOf("/"))!!
        restored.navigate("/channels/team")
        assertNotEquals(first.visitId, restored.visitId)
    }

    @Test
    fun notificationOpensAHiddenTabOverTheCustomRoot() {
        val tabs = NavigationTabs(start = TopPage.Bubble).toggle(TopPage.Channels)
        val history = NavigationHistory(tabs.initial().path())
        assertFalse(history.canGoBack)
        history.openNotification("/channels/other?message=m")
        assertEquals("/channels/other?message=m", history.current.path)
        assertEquals("/bubble", history.back()?.path)
        assertFalse(history.canGoBack)
    }

    @Test
    fun hidingHomeUsesTheFirstVisiblePageAndSettingsCannotBeHidden() {
        val tabs = NavigationTabs.restore("Search,Home,Settings,Search", setOf("Settings", "Home"), "Home")
        assertEquals(TopPage.Search, tabs.initial())
        val onlySettings = tabs.order.filterNot { it in tabs.hidden }.fold(tabs) { value, page -> value.toggle(page) }
            .toggle(TopPage.Settings)
        assertEquals(listOf(TopPage.Settings), onlySettings.visible())
        assertEquals(TopPage.Settings, onlySettings.initial())
    }

    @Test
    fun conversationWindowKeepsItsRootWhenFollowingLinks() {
        val history = NavigationHistory("/channels/one", conversation = "one")
        history.navigate("/channels/one?message=first")
        history.navigate("/channels/two")
        history.replace("/settings")
        history.reset()
        assertEquals("/channels/one?message=first", history.current.path)
        assertEquals("/channels/one", history.back()?.path)
        assertFalse(history.canGoBack)
    }

    @Test
    fun backRestoresThePreviousEntryState() {
        val history = NavigationHistory()
        history.navigate("/channels/one", obj("source" to "channel"))
        history.navigate("/channels/one?members=true", obj("zooMembersParent" to "one"))
        assertEquals("one", history.current.state.text("zooMembersParent"))
        assertEquals("2", history.current.state.text("__TSR_index"))
        val channel = history.back()!!
        assertEquals("/channels/one", channel.path)
        assertEquals("channel", channel.state.text("source"))
        assertEquals("", channel.state.text("zooMembersParent"))
        assertEquals("1", channel.state.text("__TSR_index"))
        assertEquals("0", history.back()!!.state.text("__TSR_index"))
        assertNull(history.back())
    }

    @Test
    fun replaceAndRepeatedNavigationDoNotAddBackSteps() {
        val history = NavigationHistory()
        history.navigate("/channels/one")
        history.navigate("/channels/one")
        history.replace("/channels/two")
        assertEquals("1", history.current.state.text("__TSR_index"))
        assertEquals("/home", history.back()!!.path)
        assertNull(history.back())
    }

    @Test
    fun returningToTheSameSearchHasADifferentNavigationRevision() {
        val history = NavigationHistory("/search?q=photo")
        val requestRevision = history.revision
        history.navigate("/channels/one")
        history.back()
        assertEquals("/search?q=photo", history.current.path)
        assertNotEquals(requestRevision, history.revision)
    }

    @Test
    fun newEntryCannotSupplyItsOwnHistoryIndex() {
        val history = NavigationHistory()
        history.navigate("/channels/one", obj("__TSR_index" to 100))
        assertEquals("1", history.current.state.text("__TSR_index"))
    }

    @Test
    fun restoringHistoryKeepsAManuallyOpenedHome() {
        val restored = NavigationHistory.Saver.restore(listOf("/home", "/settings"))!!
        assertEquals("/settings", restored.current.path)
        assertEquals("/home", restored.back()!!.path)
        assertNull(restored.back())
    }
}
