package zoo.android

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
    fun reopeningAfterActivityRecreationDoesNotReuseThePreviousUnreadVisit() {
        val first = NavigationHistory("/").apply { navigate("/channels/team") }
        val restored = NavigationHistory.Saver.restore(listOf("/"))!!
        restored.navigate("/channels/team")
        assertNotEquals(first.visitId, restored.visitId)
    }

    @Test
    fun notificationOpensAHiddenTabOverTheCustomRoot() {
        val tabs = NavigationTabs(start = TopPage.Bubble).toggle(TopPage.Channels, true)
        val history = NavigationHistory(tabs.initial(true).path())
        assertFalse(history.canGoBack)
        history.openNotification("/channels/other?message=m")
        assertEquals("/channels/other?message=m", history.current.path)
        assertEquals("/bubble", history.back()?.path)
        assertFalse(history.canGoBack)
    }

    @Test
    fun hidingTheFallbackWhileHomeIsDisabledKeepsHomeAsTheStartupTab() {
        val tabs = NavigationTabs().toggle(TopPage.Channels, homeVisible = false)
        assertEquals(TopPage.Search, tabs.initial(false))
        assertEquals(TopPage.Home, tabs.initial(true))
    }

    @Test
    fun disablingHomeUsesTheFirstVisiblePageAndSettingsCannotBeHidden() {
        val tabs = NavigationTabs.restore("Search,Home,Settings,Search", setOf("Settings"), "Home")
        assertEquals(TopPage.Search, tabs.initial(false))
        val onlySettings = tabs.order.fold(tabs) { value, page -> value.toggle(page, true) }
            .toggle(TopPage.Settings, true)
        assertEquals(listOf(TopPage.Settings), onlySettings.visible(true))
        assertEquals(TopPage.Settings, onlySettings.initial(true))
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
    fun hidingHomeReplacesItInTheHistoryWithoutRepeatingTheChannelList() {
        val history = NavigationHistory()
        assertFalse(NavigationHistory("/").withoutHome())
        history.navigate("/")
        history.navigate("/home")
        history.navigate("/settings", obj("source" to "settings"))
        assertTrue(history.withoutHome())
        assertEquals("/settings", history.current.path)
        assertEquals("settings", history.current.state.text("source"))
        assertEquals("1", history.current.state.text("__TSR_index"))
        // 戻る操作で、隠したホームではなくチャンネル一覧に戻る（同じ一覧を 2 回たどらない）。
        assertEquals("/", history.back()!!.path)
        assertNull(history.back())
    }

    @Test
    fun restoringWithHomeHiddenStartsFromTheChannelList() {
        val restored = NavigationHistory.saver(homeVisible = false).restore(listOf("/home", "/settings"))!!
        assertEquals("/settings", restored.current.path)
        assertEquals("/", restored.back()!!.path)
        assertNull(restored.back())
        assertEquals("/home", NavigationHistory.Saver.restore(listOf("/home"))!!.current.path)
    }
}
