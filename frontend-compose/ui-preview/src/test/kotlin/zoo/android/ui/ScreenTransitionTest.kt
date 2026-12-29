package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.unit.Density
import androidx.compose.ui.test.*
import zoo.GlobalSearchType
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.util.concurrent.CopyOnWriteArraySet
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ScreenTransitionTest {
    private var durationScale by mutableFloatStateOf(1f)
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>(
        effectContext = object : MotionDurationScale {
            override val scaleFactor get() = durationScale
        },
    )

    @Test
    fun tabsShowNewContentImmediatelyAndKeepNavigationStationaryDuringMotion() = checkTabMotion(reduced = false)

    @Test
    fun tabsChangeImmediatelyAtZeroMotionScale() = checkTabMotion(reduced = true)

    private fun checkTabMotion(reduced: Boolean) {
        durationScale = if (reduced) 0f else 1f
        val channels = AndroidScreen.Channels(emptyList())
        val home = AndroidScreen.Home(listOf(TimelineItem("post", "Alice", "Hello", "12:00")), timeline = "home")
        var screen by mutableStateOf<AndroidScreen>(channels)
        ui.setContent {
            AndroidScreens(screen, false, true, { action ->
                if (action is AndroidUiAction.Navigate) {
                    androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                        screen = if (action.page == TopPage.Home) home else channels
                    }
                }
            },
                interaction = AndroidInteractionSettings(reducedMotion = windowReducedMotion())) { _, _ -> }
        }
        ui.onNodeWithTag("channel-unread-only").performClick()
        ui.waitForIdle()
        val view = ui.activity.findViewById<View>(android.R.id.content)
        fun snapshot() = ui.runOnIdle {
            Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).also { view.draw(Canvas(it)) }
        }
        ui.mainClock.autoAdvance = false
        try {
            val tab = ui.onNode(hasContentDescription("ホーム") and isSelectable())
            val navPosition = tab.getUnclippedBoundsInRoot()
            for ((target, visible) in listOf(home to hasText("Hello"), channels to hasTestTag("channel-unread-only"))) {
                val label = if (target == home) "ホーム" else "チャンネル"
                ui.onNode(hasContentDescription(label) and isSelectable()).performClick()
                ui.runOnIdle { assertEquals(target, screen) }
                ui.mainClock.advanceTimeBy(64)
                ui.onNode(visible).assertExists()
                if (target == home) ui.onNodeWithTag("channel-unread-only").assertDoesNotExist()
                else ui.onNodeWithText("Hello").assertDoesNotExist()
                assertEquals(navPosition, tab.getUnclippedBoundsInRoot())
                val first = snapshot()
                ui.mainClock.advanceTimeBy(300)
                ui.onNode(visible).assertIsDisplayed()
                val settled = snapshot()
                try {
                    assertEquals("タブ切替と端末の倍率: ${target::class.simpleName}", reduced, first.sameAs(settled))
                } finally {
                    first.recycle()
                    settled.recycle()
                }
            }
            ui.onNodeWithTag("channel-unread-only").assertIsSelected()
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test fun bottomTabsKeepTopActionsReachable() = checkHeaders()

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun railKeepsTopActionsReachable() = checkHeaders()

    private fun checkHeaders() {
        val channels = AndroidScreen.Channels(emptyList())
        var zapCount = 0
        val home = AndroidScreen.Home(emptyList(), openZap = { zapCount++ })
        val actions = mutableListOf<AndroidUiAction>()
        val pages = listOf(
            AndroidScreen.Notifications(emptyList()) to "通知",
            AndroidScreen.Bubble(emptyList(), InputState(), listOf("Alice")) to "Bubble",
        )
        var screen by mutableStateOf<AndroidScreen>(home)
        var large by mutableStateOf(false)
        ui.setContent {
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(density.density, if (large) 2f else 1f)) {
                AndroidScreens(screen, dark = large, foreground = true, dispatch = { actions += it }, sidebar = channels) { _, _ -> }
            }
        }
        for (expanded in listOf(false, true)) {
            ui.runOnIdle { large = expanded }
            val headers = pages.map { (page, title) ->
                ui.runOnIdle { screen = page }
                val bar = ui.onNodeWithTag("top-page-header").fetchSemanticsNode().boundsInRoot
                val text = ui.onNode(hasText(title) and hasAnyAncestor(hasTestTag("top-page-header")),
                    useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
                if (page is AndroidScreen.Bubble) {
                    val button = ui.onNodeWithContentDescription("参加者").fetchSemanticsNode().boundsInRoot
                    assertEquals(bar.center.y, button.center.y, 0.5f)
                    assertEquals(4f * ui.density.density, bar.right - button.right, 0.5f)
                }
                Triple(bar.top, bar.height, text.left to text.center.y)
            }
            assertEquals(headers.toString(), 1, headers.distinct().size)
            ui.runOnIdle { screen = AndroidScreen.Search(SearchScreenState("", "", GlobalSearchType.All)) }
            ui.onNodeWithTag("top-page-header").assertDoesNotExist()
            ui.onNodeWithTag("global-search-field").assertIsDisplayed()
            ui.runOnIdle { screen = channels }
            ui.onNodeWithTag("top-page-header").assertDoesNotExist()
            for ((label, expected) in listOf("チャンネルを探す" to AndroidUiAction.Browse,
                "チャンネルを作成" to AndroidUiAction.CreateChannel)) {
                topAction(label).performClick()
                ui.runOnIdle { assertEquals(expected, actions.last()) }
            }
            for (timeline in listOf(null, "home")) {
                ui.runOnIdle { screen = home.copy(timeline = timeline) }
                ui.onNodeWithTag("top-page-header").assertDoesNotExist()
                val search = topAction("ユーザーを検索")
                if (timeline != null) {
                    val last = ui.onNode(hasText("ソーシャル") and isSelectable())
                    assertTrue(last.getUnclippedBoundsInRoot().right <= search.getUnclippedBoundsInRoot().left)
                    last.performClick()
                    ui.runOnIdle { assertEquals(AndroidUiAction.SelectTimeline("social"), actions.last()) }
                }
                search.performClick()
                ui.runOnIdle { assertEquals(AndroidUiAction.OpenSetting("people"), actions.last()) }
                val previous = zapCount
                topAction("ZAP").performClick()
                ui.runOnIdle { assertEquals(previous + 1, zapCount) }
            }
        }
    }

    private fun topAction(label: String) = ui.onNodeWithContentDescription(label).assertIsDisplayed()
        .assertTouchWidthIsEqualTo(48.dp).assertTouchHeightIsEqualTo(48.dp)

    @Test
    fun settingsTitleCollapsesAndExpandsWhileBottomTabsStayInPlace() {
        val settings = AndroidScreen.Settings(listOf(SettingsGroup("項目", (1..20).map {
            SettingsEntry.Destination("item-$it", "項目 $it")
        })))
        ui.setContent { AndroidScreens(settings, false, true, {}) { _, _ -> } }
        val title = ui.onNode(hasText("設定") and SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading))
        val tab = ui.onNode(hasContentDescription("設定") and isSelectable())
        val expanded = title.getUnclippedBoundsInRoot().top
        val bottom = tab.getUnclippedBoundsInRoot()

        ui.onRoot().performTouchInput { swipeUp(startY = height * 0.75f, endY = height * 0.4f) }
        assertTrue(title.getUnclippedBoundsInRoot().top < expanded)
        assertEquals(bottom, tab.getUnclippedBoundsInRoot())

        ui.onRoot().performTouchInput { swipeDown(startY = height * 0.35f, endY = height * 0.82f) }
        assertEquals(expanded, title.getUnclippedBoundsInRoot().top)
        assertEquals(bottom, tab.getUnclippedBoundsInRoot())
    }

    @Test
    fun chatSlidesOverAStationaryParentEvenWhenMessagesArrive() {
        val channels = AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(ChannelItem("team", "一覧の行")))))
        val message = TimelineItem("root", "Alice", "Hello", "12:00")
        val conversation = AndroidScreen.Conversation("team", "Team", "", listOf(message), InputState())
        val thread = AndroidScreen.Thread("Team", message, emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(channels)
        ui.setContent { AndroidScreens(screen, false, true, {}) { _, _ -> } }
        fun left(text: String) = ui.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().positionInRoot.x
        fun change(target: AndroidScreen) {
            ui.runOnIdle { androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = target } }
            ui.mainClock.advanceTimeBy(64)
        }
        val listLeft = left("一覧の行")
        ui.mainClock.autoAdvance = false
        try {
            change(conversation.copy(entries = emptyList(), historyReady = false))
            val early = left("Team")
            val unread = conversation.copy(focusMessage = message.id, historicalWindow = true, hideComposer = true)
            change(unread)
            ui.onAllNodesWithText("Team", useUnmergedTree = true).assertCountEquals(1)
            val middle = left("Team")
            assertEquals(listLeft, left("一覧の行"))
            ui.mainClock.advanceTimeBy(400)
            val resting = left("Team")
            assertTrue("$early → $middle → $resting", early > middle && middle > resting)
            change(thread)
            assertEquals(resting, left("Team"))
            val entering = left("# Team")
            ui.mainClock.advanceTimeBy(400)
            val threadLeft = left("# Team")
            assertTrue(entering > threadLeft)
            change(conversation)
            assertEquals(resting, left("Team"))
            val exiting = left("# Team")
            assertTrue(exiting > threadLeft)
            change(unread.copy(entries = listOf(message, TimelineItem("unread", "Alice", "Delayed message", "12:01"))))
            ui.onAllNodesWithText("Team", useUnmergedTree = true).assertCountEquals(1)
            assertTrue(left("# Team") > exiting)
            ui.mainClock.advanceTimeBy(400)
            ui.onNodeWithText("Delayed message").assertIsDisplayed()
            change(channels)
            assertEquals(listLeft, left("一覧の行"))
            assertTrue(left("Team") > resting)
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    fun startupConversationRestoresTheSavedLinkCard() {
        val url = "https://example.org/saved"
        val cached = androidx.compose.runtime.mutableStateMapOf<String, zoo.PreviewData?>()
        val conversation = AndroidScreen.Conversation("team", "Team", "", listOf(
            TimelineItem("cached", "Alice", "Saved message", "12:00", link = url),
        ), InputState())
        ui.setContent {
            StartupNavigation(page = null, dark = false, language = "en", onSelect = {}, label = { key, _ -> key },
                cachedLinkPreviews = cached,
                restoreLinkPreview = { requested ->
                    if (requested == url) cached[url] = zoo.PreviewData("Saved card", "", "", "", "Example")
                }) { colors ->
                ConversationPage(conversation, colors, {}, back = {})
            }
        }
        ui.onNodeWithText("Saved message").assertIsDisplayed()
        ui.onNodeWithText("Saved card").assertIsDisplayed()
    }

    @Test
    fun conversationLoadsOnlyVisibleLinkPreviewsAndCancelsWhenCovered() {
        val visibleUrl = "https://example.org/current"
        val olderUrl = "https://example.org/older"
        val entries = (1..35).map { index ->
            val link = when (index) {
                20 -> olderUrl
                34 -> visibleUrl
                else -> null
            }
            TimelineItem("message-$index", "Alice", "Message $index", "12:00", link = link)
        }
        val conversation = AndroidScreen.Conversation(
            "team", "Team", "", entries, InputState(),
            initialViewport = zoo.ConversationViewport(null, 0, true),
        )
        val thread = AndroidScreen.Thread("Team", entries.last().copy(link = null), emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(
            conversation.copy(unreadPositionPending = true, showPendingHistory = true),
        )
        val loading = CopyOnWriteArraySet<String>()
        val seen = CopyOnWriteArraySet<String>()
        val load: suspend (String) -> Unit = { url ->
            seen += url
            loading += url
            try {
                kotlinx.coroutines.awaitCancellation()
            } finally {
                loading -= url
            }
        }
        val previews = androidx.compose.runtime.mutableStateMapOf<String, zoo.PreviewData?>()
        ui.setContent {
            CompositionLocalProvider(
                LocalSavedLinkPreviews provides previews,
                LocalLinkPreviewRequest provides LinkPreviewRequest { url, _ -> load(url) },
            ) {
                AndroidScreens(screen, false, true, {}) { _, _ -> }
            }
        }
        ui.waitUntil(5_000) { visibleUrl in loading }
        fun top(message: String) = ui.onNodeWithText(message).assertIsDisplayed().fetchSemanticsNode().positionInRoot.y
        val latest = top("Message 35")
        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle {
                androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                    previews[visibleUrl] = zoo.PreviewData("Saved card", "Description", "", "", "Example")
                }
            }
            ui.mainClock.advanceTimeByFrame()
            ui.onNodeWithText("Saved card").assertIsDisplayed()
            assertEquals(latest, top("Message 35"))
            ui.runOnIdle {
                androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                    screen = conversation
                    previews[visibleUrl] = zoo.PreviewData("Updated card", "", "", "", "Example")
                }
            }
            ui.mainClock.advanceTimeByFrame()
            ui.onNodeWithText("Updated card").assertIsDisplayed()
            assertEquals(latest, top("Message 35"))
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.runOnIdle {
            assertEquals(setOf(visibleUrl), seen)
            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = thread }
        }
        ui.onNodeWithText("# Team").assertIsDisplayed()
        ui.waitUntil(5_000) { loading.isEmpty() }
        ui.runOnIdle {
            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = conversation }
        }
        ui.onNodeWithTag("conversation-timeline").performScrollToNode(hasText("Message 20"))
        ui.waitUntil(5_000) { olderUrl in loading }
        val reading = top("Message 20")
        ui.runOnIdle { previews[olderUrl] = zoo.PreviewData("Older card", "", "", "", "Example") }
        assertEquals(reading, top("Message 20"))
    }

    @Test
    fun ordinaryChatNavigationExpandsFromTheRowAndRestoresTheParent() {
        val rooms = List(24) { index -> ChannelItem("c$index", if (index == 14) "一覧の行" else "room $index") }
        val channels = AndroidScreen.Channels(listOf(ChannelSection("参加中", rooms)))
        val updated = channels.copy(sections = listOf(ChannelSection("参加中", rooms.map {
            if (it.id == "c14") it.copy(title = "改名した行") else it
        })))
        val listScroll = androidx.compose.foundation.lazy.LazyListState(12, 16)
        val entries = (1..42).map { TimelineItem("m$it", "Alice", "message $it", "12:00", replyCount = 1) }
        val root = entries[26]
        val conversation = AndroidScreen.Conversation("c14", "Team", "", entries, InputState("親の下書き"), focusMessage = root.id)
        val thread = AndroidScreen.Thread("Team", root, emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(channels)
        ui.setContent {
            AndroidScreens(screen, false, true, { action ->
                androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                    screen = when (action) {
                        is AndroidUiAction.OpenChannel -> conversation
                        is AndroidUiAction.OpenThread -> thread
                        AndroidUiAction.Back -> if (screen is AndroidScreen.Thread) conversation else updated
                        else -> screen
                    }
                }
            }, channelListState = listScroll) { _, _ -> }
        }
        fun pageText(text: String) = hasText(text) and !hasAnyAncestor(hasTestTag("channel-filter-JoinedThreads"))
        fun position(text: String) = ui.onNode(pageText(text), useUnmergedTree = true).fetchSemanticsNode().positionInRoot
        val view = ui.activity.findViewById<View>(android.R.id.content)
        val listPosition = position("一覧の行")
        val captures = System.getenv("ZOO_NAV_CAPTURE_DIR")?.let { java.io.File(it) }
        fun frames(name: String, action: () -> Unit): Int {
            ui.mainClock.autoAdvance = false
            try {
                action()
                val intervals = listOf(24L, 48L, 64L, 80L, 240L)
                val samples = IntArray(intervals.size)
                intervals.forEachIndexed { index, millis ->
                    ui.mainClock.advanceTimeBy(millis)
                    ui.runOnIdle {
                        val bitmap = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
                        try {
                            view.draw(Canvas(bitmap))
                            val pixels = IntArray(bitmap.width * bitmap.height)
                            bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
                            samples[index] = pixels.contentHashCode()
                            if (captures != null) {
                                captures.mkdirs()
                                captures.resolve("%s-%02d.png".format(name, index)).outputStream().use {
                                    bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
                                }
                            }
                        } finally { bitmap.recycle() }
                    }
                }
                return samples.toSet().size
            } finally { ui.mainClock.autoAdvance = true }
        }
        assertTrue(frames("open-channel") { ui.onNodeWithText("一覧の行").performClick() } >= 3)
        ui.onNodeWithText("一覧の行").assertDoesNotExist()
        val row = position(root.body)
        ui.onNodeWithText(root.body).performTouchInput { click() }
        ui.onNodeWithTag("channel-filter-JoinedThreads").assertDoesNotExist()
        ui.onNodeWithText("一覧の行", useUnmergedTree = true).assertIsNotDisplayed()
        assertTrue(frames("close-thread") { ui.onNodeWithContentDescription("戻る").performClick() } >= 3)
        assertEquals(row, position(root.body))
        ui.onNodeWithText("親の下書き").assertIsDisplayed()
        assertTrue(frames("close-channel") { ui.onNodeWithContentDescription("戻る").performClick() } >= 3)
        ui.onNodeWithText("一覧の行").assertDoesNotExist()
        assertEquals(listPosition, position("改名した行"))
    }

    @Test
    fun followingALinkToAnEarlierPostCreatesAForwardVisit() {
        val a = TimelineItem("a", "Alice", "First visit to A", "12:00",
            postLinks = listOf("https://example.test/post/b" to "b"))
        val b = TimelineItem("b", "Bob", "Post B", "12:01",
            postLinks = listOf("https://example.test/post/a" to "a"))
        val posts = listOf(a, b, a.copy(body = "Second visit to A"))
        var depth by mutableStateOf(0)
        val previews = object : PostPreviewSource {
            override fun watch(id: String) = Unit
            override fun release(id: String) = Unit
            override fun retry(id: String) = Unit
            override fun read(id: String) = PostPreview.Loaded(
                if (id == "a") "Alice" else "Bob", "Open post $id", null, emptyList(),
            )
        }
        ui.setContent {
            CompositionLocalProvider(LocalPostPreviews provides previews) {
                AndroidScreens(AndroidScreen.Post(posts[depth], emptyList(), InputState()), false, true, { action ->
                    if (action is AndroidUiAction.OpenPost || action == AndroidUiAction.Back) {
                        androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                            depth += if (action == AndroidUiAction.Back) -1 else 1
                        }
                    }
                }, feedDepth = depth, feedVisitId = depth + 10L) { _, _ -> }
            }
        }
        ui.mainClock.autoAdvance = false
        try {
            ui.onNodeWithText("Open post b").performTouchInput { click() }
            ui.mainClock.advanceTimeBy(112)
            ui.onNodeWithText("Post B").assertExists()
            ui.onNodeWithText("Open post a").performTouchInput { click() }
            ui.mainClock.advanceTimeBy(96)
            ui.onNodeWithText("Second visit to A").assertExists()
            ui.onNodeWithText("Post B", useUnmergedTree = true).assertExists()
            ui.mainClock.advanceTimeBy(400)
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithText("Second visit to A").assertIsDisplayed()
        ui.onNodeWithContentDescription("戻る").performClick()
        ui.onNodeWithText("Post B").assertIsDisplayed()
        ui.onNodeWithContentDescription("戻る").performClick()
        ui.onNodeWithText("First visit to A").assertIsDisplayed()
    }

    @Test
    fun authorOpensOverThePostAndLeavesTheSamePostInPlace() {
        val post = AndroidScreen.Post(TimelineItem("1", "Writer", "Original post", "12:00"), emptyList(), InputState())
        val profile = AndroidScreen.Profile("Author", "", emptyList(), id = "writer")
        var screen by mutableStateOf<AndroidScreen>(post)
        ui.setContent {
            AndroidScreens(screen, false, true, {}, feedDepth = if (screen == post) 1 else 2) { _, _ -> }
        }
        fun x(text: String) = ui.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().positionInRoot.x
        fun change(page: AndroidScreen) {
            ui.runOnIdle { androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = page } }
            ui.mainClock.advanceTimeBy(96)
        }
        val parent = x("Original post")
        ui.mainClock.autoAdvance = false
        try {
            change(profile.copy(postsPending = true))
            val entering = x("Author")
            assertEquals(parent, x("Original post"))
            change(profile)
            val updated = x("Author")
            ui.mainClock.advanceTimeBy(300)
            val resting = x("Author")
            assertTrue("本文の到着後も同じ向きに移動する", entering > updated && updated > resting)
            change(post)
            assertEquals(parent, x("Original post"))
            assertTrue("作者だけが手前から退出する", x("Author") > resting)
            ui.mainClock.advanceTimeBy(300)
            ui.onNodeWithText("Author", useUnmergedTree = true).assertDoesNotExist()
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    fun conversationReturnsToTheSameSearchResult() {
        val search = AndroidScreen.Search(SearchScreenState("report", "report", GlobalSearchType.All,
            results = (1..24).map { SearchResultItem("m$it", "Alice", "report $it", "12:00", "Team") }, loaded = true))
        val conversation = AndroidScreen.Conversation("team", "Development conversation", "", emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(search)
        ui.setContent {
            AndroidScreens(screen, false, true, { action ->
                androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                    screen = if (action == AndroidUiAction.Back) search else conversation
                }
            }) { _, _ -> }
        }
        ui.onNodeWithTag("global-search-results").performScrollToNode(hasText("report 18"))
        fun resultTop() = ui.onNodeWithText("report 18", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.y
        val top = resultTop()
        ui.mainClock.autoAdvance = false
        try {
            ui.onNodeWithText("report 18", useUnmergedTree = true).performTouchInput { click() }
            ui.mainClock.advanceTimeBy(96)
            assertEquals(top, resultTop())
            ui.mainClock.advanceTimeBy(400)
            ui.onNodeWithText("Development conversation").assertIsDisplayed()
            ui.onNodeWithContentDescription("戻る").performClick()
            ui.mainClock.advanceTimeBy(96)
            assertEquals(top, resultTop())
            ui.mainClock.advanceTimeBy(400)
            ui.onNodeWithText("Development conversation").assertDoesNotExist()
            assertEquals(top, resultTop())
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    fun secondBackDoesNotBringTheExitingThreadBackOnScreen() {
        val root = TimelineItem("root", "Alice", "Hello", "12:00")
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Thread("Team", root, emptyList(), InputState()))
        ui.setContent { AndroidScreens(screen, false, true, {}) { _, _ -> } }
        ui.waitForIdle()
        val view = ui.activity.findViewById<View>(android.R.id.content)
        // 退出中の画面は操作対象から外れるので、実際に描かれたタイトル行を比較する。
        val header = Bitmap.createBitmap(view.width, (56 * ui.density.density).toInt(), Bitmap.Config.ARGB_8888)
        fun drawHeader() = ui.runOnIdle {
            header.eraseColor(Color.TRANSPARENT)
            view.draw(Canvas(header))
        }
        drawHeader()
        val original = header.copy(Bitmap.Config.ARGB_8888, false)
        fun backTo(target: AndroidScreen) = ui.runOnIdle {
            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = target }
        }
        ui.mainClock.autoAdvance = false
        try {
            backTo(AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState()))
            ui.mainClock.advanceTimeBy(64)
            drawHeader()
            assertFalse(header.sameAs(original))
            backTo(AndroidScreen.Channels(emptyList()))
            repeat(16) { index ->
                ui.mainClock.advanceTimeByFrame()
                drawHeader()
                assertFalse("2回目の戻る操作の後にスレッドが再表示されたフレーム: $index", header.sameAs(original))
            }
            ui.mainClock.advanceTimeBy(400)
            ui.onNodeWithTag("channel-unread-only").assertIsDisplayed()
        } finally {
            ui.mainClock.autoAdvance = true
            header.recycle()
            original.recycle()
        }
    }

    @Test
    fun openingThreadBeforeConversationSettlesKeepsTheConversationMoving() {
        val channels = AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(ChannelItem("team", "一覧の行")))))
        val root = TimelineItem("root", "Alice", "Parent message", "12:00")
        val conversation = AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState("Draft"))
        val thread = AndroidScreen.Thread("Team", root, emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(channels)
        ui.setContent {
            AndroidScreens(screen, false, true, {}) { _, _ -> }
        }
        fun open(target: AndroidScreen) = ui.runOnIdle {
            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = target }
        }
        fun titleX() = ui.onNodeWithText("Team", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.x
        ui.mainClock.autoAdvance = false
        try {
            open(conversation)
            ui.mainClock.advanceTimeBy(96)
            val before = titleX()
            open(thread)
            val positions = listOf(before) + List(8) {
                ui.mainClock.advanceTimeByFrame()
                titleX()
            }
            assertTrue("会話が途中で着地した: $positions",
                positions.zipWithNext().all { (a, b) -> a - b < before / 3 })
            ui.mainClock.advanceTimeBy(400)
            ui.onNodeWithText("# Team").assertIsDisplayed()
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    fun threadFromChannelListKeepsSlidingWhenItsParentArrives() {
        val channels = AndroidScreen.Channels(emptyList())
        val opening = AndroidScreen.OpeningConversation("thread:root", "スレッド", online = true, threadChannelName = "Team")
        val root = TimelineItem("root", "Alice", "Parent message", "12:00")
        val thread = AndroidScreen.Thread("Team", root, emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(channels)
        ui.setContent {
            AndroidScreens(screen, false, true, {}, interaction = AndroidInteractionSettings(reducedMotion = windowReducedMotion())) { _, _ -> }
        }
        fun change(target: AndroidScreen) = ui.runOnIdle {
            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = target }
        }
        val threadTab = hasTestTag("channel-filter-JoinedThreads")
        val title = ui.onNode(hasText("スレッド") and !threadTab and !hasAnyAncestor(threadTab), useUnmergedTree = true)
        fun titleX() = title.fetchSemanticsNode().positionInRoot.x
        ui.mainClock.autoAdvance = false
        try {
            change(opening)
            ui.mainClock.advanceTimeBy(64)
            val beforeLoad = titleX()
            val titleSize = title.fetchSemanticsNode().size
            val channel = ui.onNodeWithText("# Team", useUnmergedTree = true)
            val channelTop = channel.fetchSemanticsNode().positionInRoot.y
            ui.onNodeWithText(root.body).assertDoesNotExist()
            change(thread)
            ui.mainClock.advanceTimeBy(64)
            val afterLoad = titleX()
            assertEquals(titleSize, title.fetchSemanticsNode().size)
            assertEquals(channelTop, channel.fetchSemanticsNode().positionInRoot.y, 1f)
            ui.mainClock.advanceTimeBy(400)
            assertTrue("読み込み前: $beforeLoad, 読み込み後: $afterLoad, 停止位置: ${titleX()}",
                beforeLoad > afterLoad && afterLoad > titleX())
            ui.onNodeWithText(root.body).assertIsDisplayed()
            ui.runOnIdle {
                androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                    durationScale = 0f
                    screen = channels
                }
            }
            ui.mainClock.advanceTimeBy(32)
            title.assertDoesNotExist()
            ui.onNodeWithTag("channel-unread-only").assertIsDisplayed()
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun wideChatMovesOnlyTheDetailPane() = checkFixedNavigation(split = true)

    @Test
    @Config(qualifiers = "ja-rJP-w720dp-h768dp-xhdpi")
    fun mediumChatKeepsOneStationaryRail() = checkFixedNavigation(split = false)

    private fun checkFixedNavigation(split: Boolean) {
        val channels = AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(ChannelItem("team", "一覧の行")))))
        val root = TimelineItem("root", "Alice", "Hello", "12:00")
        val conversation = AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState())
        val thread = AndroidScreen.Thread("Team", root, emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(channels)
        ui.setContent { AndroidScreens(screen, false, true, {}, sidebar = channels.takeIf { split }) { _, _ -> } }
        fun bounds(tag: String) = ui.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        val rail = bounds("navigation-rail")
        val list = if (split) bounds("channel-list-pane") else rail
        ui.mainClock.autoAdvance = false
        try {
            for (target in listOf(conversation, thread, conversation, channels)) {
                val movingTitle = if (target == channels || screen == channels) "Team" else "# Team"
                fun titleLeft() = ui.onNodeWithText(movingTitle, useUnmergedTree = true).fetchSemanticsNode().positionInRoot.x
                val exitingFrom = if (target == channels || screen == thread) titleLeft() else null
                ui.runOnIdle { androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = target } }
                ui.mainClock.advanceTimeBy(96)
                assertEquals(rail, bounds("navigation-rail"))
                if (split) assertEquals(list, bounds("channel-list-pane"))
                val movingLeft = titleLeft()
                ui.mainClock.advanceTimeBy(400)
                val restingLeft = exitingFrom ?: titleLeft()
                assertTrue("右ペインの移動中: $movingLeft、静止時: $restingLeft", movingLeft > restingLeft)
            }
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun channelSettingsSlideOverTheWideConversation() {
        val conversation = AndroidScreen.Conversation("team", "Team", "", emptyList(), InputState())
        val sidebar = AndroidScreen.Channels(emptyList())
        var screen by mutableStateOf<AndroidScreen>(conversation)
        ui.setContent {
            AndroidScreens(screen, false, true, {}, sidebar = sidebar.takeIf { screen == conversation }) { _, _ -> }
        }
        ui.waitForIdle()
        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle {
                androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                    screen = AndroidScreen.ChannelSettings("チャンネル設定", emptyList())
                }
            }
            ui.mainClock.advanceTimeBy(64)
            val title = ui.onNodeWithText("チャンネル設定")
            val entering = title.fetchSemanticsNode().boundsInRoot.left
            ui.onNodeWithTag("channel-list-pane", useUnmergedTree = true).assertExists()
            ui.mainClock.advanceTimeBy(300)
            assertTrue(entering > title.fetchSemanticsNode().boundsInRoot.left)
            ui.onNodeWithTag("channel-list-pane", useUnmergedTree = true).assertDoesNotExist()
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun switchingTabsFromTheRailShowsOnlyTheDestinationInTheFirstFrame() {
        val conversation = AndroidScreen.Conversation("team", "Team", "", emptyList(), InputState())
        val home = AndroidScreen.Home(listOf(TimelineItem("post", "Alice", "Home post", "12:00")), timeline = "home")
        var screen by mutableStateOf<AndroidScreen>(conversation)
        ui.setContent {
            AndroidScreens(screen, false, true, { action ->
                if (action == AndroidUiAction.Navigate(TopPage.Home)) {
                    androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = home }
                }
            }) { _, _ -> }
        }
        ui.mainClock.autoAdvance = false
        try {
            ui.onNode(hasText("ホーム") and hasAnyAncestor(hasTestTag("navigation-rail"))).performClick()
            ui.mainClock.advanceTimeByFrame()
            ui.onNodeWithText("Team", useUnmergedTree = true).assertDoesNotExist()
            ui.onNodeWithText("Home post").assertIsDisplayed()
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w720dp-h768dp-xhdpi")
    fun railSwitchesPreserveScrollAndTheChannelFilter() {
        val channels = AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(
            ChannelItem("team", "未読の会話", unread = true),
            ChannelItem("read", "既読の会話"),
        ))))
        val notices = AndroidScreen.Notifications((1..50).map {
            InboxItem("n$it", listOf(InboxActor("alice", "Alice")), "通知 $it", null, "12:00", false, target = "/channels/team")
        })
        val conversation = AndroidScreen.Conversation("team", "Team", "", (1..80).map {
            TimelineItem("m$it", "Alice", "message $it", "12:00")
        }, InputState())
        var screen by mutableStateOf<AndroidScreen>(notices)
        ui.setContent {
            AndroidScreens(screen, false, true, { action ->
                when (action) {
                    is AndroidUiAction.OpenNotification, is AndroidUiAction.OpenChannel -> screen = conversation
                    AndroidUiAction.Navigate(TopPage.Notifications) -> screen = notices
                    AndroidUiAction.Navigate(TopPage.Channels) -> screen = channels
                    else -> Unit
                }
            }) { _, _ -> }
        }
        fun selectRailTab(label: String) =
            ui.onNode(hasContentDescription(label) and hasAnyAncestor(hasTestTag("navigation-rail"))).performClick()
        fun position(text: String) = ui.onNodeWithText(text).assertIsDisplayed().fetchSemanticsNode().positionInRoot
        ui.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("通知 32"))
        val noticePosition = position("通知 32")
        ui.onNodeWithText("通知 32").performClick()
        ui.onNodeWithTag("conversation-timeline").performScrollToNode(hasText("message 42"))
        val messagePosition = position("message 42")
        selectRailTab("通知")
        assertEquals(noticePosition, position("通知 32"))
        ui.onNodeWithText("通知 32").performClick()
        assertEquals(messagePosition, position("message 42"))

        selectRailTab("チャンネル")
        ui.onNodeWithTag("channel-unread-only").performClick()
        ui.onNodeWithText("未読の会話").performClick()
        assertEquals(messagePosition, position("message 42"))
        selectRailTab("チャンネル")
        ui.onNodeWithTag("channel-unread-only").assertIsSelected()
        ui.onNodeWithText("既読の会話").assertDoesNotExist()
    }

    @Test
    fun backToChannelsRestoresFolderFilterAndScrollPosition() {
        val folder = ThemeTopic("設計-", "設計室")
        val channels = listOf(ChannelItem("read", "設計-資料"), ChannelItem("unread", "設計-議事録", unread = true)) +
            (1..40).map { ChannelItem("row-$it", "会話 $it", unread = it % 2 == 0) }
        val list = AndroidScreen.Channels(listOf(ChannelSection("参加中", channels)), themeTopics = listOf(folder))
        val conversation = AndroidScreen.Conversation("row-30", "会話 30", "", emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(list)
        ui.setContent {
            AndroidScreens(screen, false, true, { action ->
                when (action) {
                    AndroidUiAction.OpenChannel("row-30") -> screen = conversation
                    AndroidUiAction.Back -> screen = list
                    else -> Unit
                }
            }, language = "ja") { _, _ -> }
        }

        val folderRow = ui.onNodeWithText("設計室")
        folderRow.performClick().assert(SemanticsMatcher.keyIsDefined(androidx.compose.ui.semantics.SemanticsActions.Expand))
        ui.onNodeWithTag("channel-unread-only").performClick().assertIsSelected()
        val listNode = ui.onNodeWithTag("channel-list")
        listNode.performScrollToNode(hasText("会話 30"))
        val row = ui.onNodeWithText("会話 30")
        val position = row.assertIsDisplayed().fetchSemanticsNode().positionInRoot
        row.performClick()
        ui.onNodeWithContentDescription("戻る").assertIsDisplayed().performClick()
        assertEquals(position, row.assertIsDisplayed().fetchSemanticsNode().positionInRoot)
        ui.onNodeWithTag("channel-unread-only").assertIsSelected()

        listNode.performScrollToIndex(0)
        ui.onNodeWithTag("channel-filter-All").performClick()
        folderRow.assert(SemanticsMatcher.keyIsDefined(androidx.compose.ui.semantics.SemanticsActions.Expand))
        ui.onNodeWithText("設計-議事録").assertIsDisplayed()
        ui.onNodeWithText("設計-資料").assertDoesNotExist()
    }

    @Test
    fun channelListAndTabsAcceptInputWhileTheConversationCloses() {
        val channels = AndroidScreen.Channels(listOf(ChannelSection("参加中", listOf(ChannelItem("team", "一覧の行")))))
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Conversation("team", "Team", "", emptyList(), InputState()))
        val actions = mutableListOf<AndroidUiAction>()
        ui.setContent {
            AndroidScreens(screen, false, true, { action ->
                actions += action
                if (action == AndroidUiAction.Back) {
                    androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = channels }
                }
            }) { _, _ -> }
        }
        ui.mainClock.autoAdvance = false
        try {
            ui.onNodeWithContentDescription("戻る").performClick()
            ui.mainClock.advanceTimeBy(112)
            ui.onNodeWithText("Team", useUnmergedTree = true).assertExists()
            ui.onNodeWithText("一覧の行").performTouchInput {
                click(androidx.compose.ui.geometry.Offset(12f, centerY))
            }
            ui.onNodeWithContentDescription("ホーム").performClick()
            assertEquals(listOf(AndroidUiAction.Back, AndroidUiAction.OpenChannel("team"), AndroidUiAction.Navigate(TopPage.Home)), actions)
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun threadRestoresStatusBarTintAfterHidingConversationHeader() {
        val messages = (1..60).map { TimelineItem("m$it", "Alice", "message $it", "12:00") }
        val conversation = AndroidScreen.Conversation("team", "Team", "", messages, InputState(), focusMessage = "m10")
        var screen by mutableStateOf<AndroidScreen>(conversation)
        ui.setContent { AndroidScreens(screen, false, true, {}, sidebar = AndroidScreen.Channels(emptyList())) { _, _ -> } }
        val view = ui.activity.findViewById<View>(android.R.id.content)
        ui.runOnIdle {
            view.dispatchApplyWindowInsets(android.view.WindowInsets.Builder()
                .setInsets(android.view.WindowInsets.Type.statusBars(), android.graphics.Insets.of(0, 48, 0, 0)).build())
        }
        fun statusColor() = ui.runOnIdle {
            val strip = Bitmap.createBitmap(view.width, 1, Bitmap.Config.ARGB_8888)
            try {
                view.draw(Canvas(strip))
                strip.getPixel(view.width / 2, 0)
            } finally {
                strip.recycle()
            }
        }
        val tint = statusColor()
        ui.onNodeWithTag("conversation-timeline").performTouchInput { swipeUp() }
        ui.onNodeWithText("Team").assertDoesNotExist()
        val hiddenTint = statusColor()
        assertTrue(hiddenTint != tint)
        ui.runOnIdle { screen = AndroidScreen.Thread("Team", messages[9], emptyList(), InputState()) }
        assertEquals(tint, statusColor())
        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle { androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = conversation } }
            ui.mainClock.advanceTimeBy(64)
            ui.onNodeWithText("# Team", useUnmergedTree = true).assertExists()
            assertEquals(hiddenTint, statusColor())
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun resizingAcrossRailThresholdKeepsTheConversationPosition() {
        val messages = (1..80).map { TimelineItem("m$it", "Alice", "message $it", "12:00") }
        val conversation = AndroidScreen.Conversation("team", "Team", "", messages, InputState(text = "保存済みの下書き"))
        var width by mutableStateOf(560.dp)
        ui.setContent {
            Box(Modifier.width(width)) {
                AndroidScreens(conversation, false, true, {},
                    sidebar = AndroidScreen.Channels(emptyList()).takeIf { width >= 840.dp }) { _, _ -> }
            }
        }
        ui.onNodeWithTag("conversation-timeline").performScrollToNode(hasText("message 30"))
        fun top() = ui.onNodeWithText("message 30").fetchSemanticsNode().boundsInRoot.top
        val before = top()
        for (size in listOf(599.dp, 600.dp, 839.dp, 840.dp, 1024.dp, 560.dp)) {
            ui.runOnIdle { width = size }
            if (size >= 600.dp) ui.onNodeWithTag("navigation-rail").assertExists()
            else ui.onNodeWithTag("navigation-rail").assertDoesNotExist()
            if (size >= 840.dp) ui.onNodeWithTag("channel-list-pane").assertExists()
            else ui.onNodeWithTag("channel-list-pane").assertDoesNotExist()
            ui.onNodeWithText("保存済みの下書き").assertIsDisplayed()
            assertEquals(before, top())
        }
    }

    @Test
    @Config(qualifiers = "en-w840dp-h760dp-xhdpi")
    fun returningToATabUsesTheCurrentRailWidthOnTheFirstFrame() {
        val home = AndroidScreen.Home(listOf(TimelineItem("post", "Alice", "Saved home post", "")))
        val settings = AndroidScreen.Settings(emptyList())
        var screen by mutableStateOf<AndroidScreen>(home)
        ui.setContent { AndroidScreens(screen, false, true, {}) { _, _ -> } }
        val rail = ui.onNodeWithTag("navigation-rail")
        fun width() = rail.getUnclippedBoundsInRoot().let { it.right - it.left }
        val expanded = width()
        ui.runOnIdle { screen = settings }
        ui.onNodeWithTag("navigation-rail-toggle").performClick()
        val collapsed = width()
        assertTrue(collapsed < expanded)

        ui.mainClock.autoAdvance = false
        try {
            ui.runOnIdle { screen = home }
            repeat(12) {
                ui.mainClock.advanceTimeByFrame()
                if (ui.onAllNodesWithText("Saved home post").fetchSemanticsNodes().isNotEmpty()) {
                    assertEquals("home frame $it", collapsed, width())
                }
            }
            ui.onNodeWithText("Saved home post").assertIsDisplayed()
            ui.mainClock.advanceTimeBy(500)
            assertEquals(collapsed, width())
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test
    @Config(qualifiers = "en-w840dp-h760dp-xhdpi")
    fun railMeasuresTranslatedLabelsAndChangesThePaneOncePerToggle() {
        var longLabel by mutableStateOf(false)
        var largeText by mutableStateOf(false)
        var retainedLists = 0
        val retainList = {
            retainedLists++
            val release: () -> Unit = { retainedLists-- }
            release
        }
        val title = "Notifications and announcements for this workspace"
        ui.setContent {
            val density = LocalDensity.current
            CompositionLocalProvider(
                LocalAndroidTranslation provides { key, _ ->
                    when {
                        key == "notifications.title" -> if (longLabel) title else "Notifications"
                        key == "home.title" -> "Home"
                        else -> key
                    }
                },
                LocalDensity provides if (largeText) Density(density.density, 2f) else density,
            ) {
                AndroidScreens(
                    AndroidScreen.Conversation("team", "Team", "", emptyList(), InputState(text = "My draft")),
                    false, true, {}, language = "en",
                    sidebar = AndroidScreen.Channels(emptyList()),
                    retainChannelList = retainList,
                ) { _, _ -> }
            }
        }
        val rail = ui.onNodeWithTag("navigation-rail")
        val list = ui.onNodeWithTag("channel-list-pane")
        val toggle = ui.onNodeWithTag("navigation-rail-toggle")
        val railTag = hasAnyAncestor(hasTestTag("navigation-rail"))
        fun railWidth() = rail.getUnclippedBoundsInRoot().let { it.right - it.left }
        val narrow = railWidth()
        val home = ui.onNode(railTag and hasText("Home"), useUnmergedTree = true)
        val notifications = ui.onNode(railTag and hasText("Notifications"), useUnmergedTree = true)
        assertEquals(home.getUnclippedBoundsInRoot().left, notifications.getUnclippedBoundsInRoot().left)
        list.assertIsDisplayed()
        ui.runOnIdle { assertEquals(1, retainedLists) }
        ui.runOnIdle { longLabel = true }
        ui.onNode(railTag and hasText(title), useUnmergedTree = true).assertIsDisplayed()
        val expanded = railWidth()
        assertTrue("翻訳に合わせて広がる", expanded > narrow)
        list.assertDoesNotExist()
        ui.runOnIdle { assertEquals(0, retainedLists) }
        ui.runOnIdle { largeText = true }
        assertTrue("メイン領域を確保する", railWidth() < 400.dp)
        ui.runOnIdle { largeText = false }

        val dispatch = SemanticsActions.OnClick
        ui.mainClock.autoAdvance = false
        try {
            val (collapsedWidth, expandedWidth) = listOf(true, false).map { visible ->
                toggle.performSemanticsAction(dispatch)
                val frames = (1..30).map {
                    ui.mainClock.advanceTimeByFrame()
                    ui.onAllNodesWithTag("channel-list-pane").fetchSemanticsNodes().isNotEmpty()
                }
                assertEquals(visible, frames.last())
                ui.runOnIdle { assertEquals(if (visible) 1 else 0, retainedLists) }
                assertTrue("一覧の表示がアニメーション中に繰り返し変わらない: $frames",
                    frames.zipWithNext().count { (a, b) -> a != b } <= 1)
                ui.mainClock.advanceTimeBy(500)
                railWidth()
            }
            assertTrue("折りたたみ幅は展開幅より小さい", collapsedWidth < expandedWidth)
            ui.runOnIdle { durationScale = 0f }
            toggle.performSemanticsAction(dispatch)
            // フレームごとにセマンティクスを読み、標準レールの再レイアウトを反映する。
            val widths = List(6) {
                ui.mainClock.advanceTimeByFrame()
                railWidth()
            }
            assertEquals("動きを無効にすると折りたたみ幅になる: $widths", collapsedWidth, widths.last())
            ui.mainClock.advanceTimeBy(500)
            assertEquals("静止後も折りたたみ幅を保つ", collapsedWidth, railWidth())
            list.assertIsDisplayed()
        } finally {
            ui.mainClock.autoAdvance = true
        }
        ui.onNodeWithText("My draft").assertIsDisplayed()
        ui.onNodeWithText("Team").assertIsDisplayed()
    }

    @Test
    fun tabsAndDetailsCoverTheWindowThroughoutTheTransition() {
        val settings = AndroidScreen.Settings(emptyList())
        var screen by mutableStateOf<AndroidScreen>(AndroidScreen.Channels(emptyList()))
        ui.setContent { AndroidScreens(screen, dark = true, foreground = true, dispatch = {}) { _, _ -> } }
        ui.waitForIdle()
        ui.mainClock.autoAdvance = false
        val view = ui.activity.findViewById<View>(android.R.id.content)
        val frame = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
        val pixels = IntArray(frame.width)
        fun transitionTo(destination: AndroidScreen, frames: Int = 16) {
            ui.runOnIdle { screen = destination }
            repeat(frames) { index ->
                ui.mainClock.advanceTimeByFrame()
                ui.runOnIdle {
                    // 端末がライト、アプリがダークのときのウィンドウに描く。
                    frame.eraseColor(Color.WHITE)
                    view.draw(Canvas(frame))
                    frame.getPixels(pixels, 0, frame.width, 0, frame.height / 2, frame.width, 1)
                    assertEquals("${destination::class.simpleName} frame $index に背景が透けた位置",
                        -1, pixels.indexOfFirst { it != Color.BLACK })
                }
            }
        }
        try {
            val detail = AndroidScreen.SettingsDetail("詳細", emptyList())
            transitionTo(settings)
            transitionTo(detail)
            transitionTo(settings)
            // 背景が同色でも、開きかけの画面が前面に残っていれば設定画面と一致しない。
            val original = frame.copy(frame.config!!, false)
            try {
                for (target in listOf(detail, AndroidScreen.Channels(emptyList()))) {
                    transitionTo(target, frames = 5)
                    assertFalse("切り替え先がまだ見えていない: $target", frame.sameAs(original))
                    transitionTo(settings, frames = 12)
                    assertTrue("戻った後も手前に残っている画面: $target", frame.sameAs(original))
                    ui.mainClock.advanceTimeBy(300)
                }
            } finally {
                original.recycle()
            }
        } finally {
            frame.recycle()
            ui.mainClock.autoAdvance = true
        }
    }
}
