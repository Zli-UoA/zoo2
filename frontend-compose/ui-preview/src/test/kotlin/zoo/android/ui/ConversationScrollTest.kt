package zoo.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.unit.dp
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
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
class ConversationScrollTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val entries = (1..40).map { TimelineItem("e$it", "はる", "メッセージ $it", "12:00") }
    private val channel = AndroidScreen.Conversation("dev", "開発", "", entries, InputState())

    @Test
    fun savedViewportWinsOnFirstLayoutAndStaysWhenCachedRowsAreReplaced() {
        var screen by mutableStateOf(channel.copy(
            entries = entries.subList(7, 30), initialViewport = zoo.ConversationViewport("e15", 0, false),
            historyReady = false, unreadPositionPending = true, showPendingHistory = true,
        ))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        val anchor = ui.onNodeWithTag("timeline-entry-e15")
        fun top() = anchor.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        val first = top()
        ui.runOnIdle {
            val current = entries.map { if (it.id == "e15") it.copy(body = "Updated 15") else it }
            screen = screen.copy(entries = current, historyReady = true, unreadPositionPending = false,
                onUnreadPositioned = {})
        }
        assertEquals(first, top(), 1f)
        ui.onNodeWithText("Updated 15").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e40").assertDoesNotExist()
    }

    @Test
    fun reopeningUnreadHistoryUsesItsOwnViewportInsteadOfJumpingToTheBoundary() {
        var screen by mutableStateOf(channel)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        ui.runOnIdle {
            screen = channel.copy(entries = entries.take(30), historicalWindow = true,
                focusMessage = "e1", focusRequest = "unread:restored", initialViewport = zoo.ConversationViewport("e18", 0, false))
        }
        ui.onNodeWithTag("timeline-entry-e18").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e1").assertDoesNotExist()
    }

    @Test
    fun savedTailDoesNotSkipTheUnreadDivider() {
        val unread = entries[10].copy(unreadDivider = "未読")
        val screen = channel.copy(entries = entries.map { if (it.id == unread.id) unread else it },
            initialViewport = zoo.ConversationViewport(null, 0, true), onUnreadPositioned = {})
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e11").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e40").assertDoesNotExist()
    }

    @Test
    fun newLinkToSavedHistoryOpensTheRequestedPost() {
        var screen by mutableStateOf(channel.copy(historicalWindow = true, focusMessage = "e18", focusRequest = "link:first"))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e18").assertIsDisplayed()
        ui.runOnIdle {
            screen = screen.copy(focusMessage = "e2", focusRequest = "link:second",
                initialViewport = zoo.ConversationViewport("e18", 0, false))
        }
        ui.onNodeWithTag("timeline-entry-e2").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e18").assertDoesNotExist()
    }

    @Test
    fun openingTheThreadAtItsParentUsesTheExplicitTargetOnFirstLayout() {
        val screen = AndroidScreen.Thread("開発", entries.first(), entries.drop(1), InputState(),
            focusMessage = "e1", focusRequest = "message=e1&thread=e1&open=1",
            initialViewport = zoo.ConversationViewport("e31", 0, false))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e31").assertDoesNotExist()
    }

    @Test
    fun reopeningAReplyLinkRestoresItsSavedParentPositionThroughLiveHandoff() {
        val positions = mutableListOf<zoo.ConversationViewport>()
        var screen by mutableStateOf(AndroidScreen.Thread("開発", entries.first(), entries.drop(1), InputState(),
            focusMessage = "e31", focusRequest = "link:saved", historicalWindow = true,
            initialViewport = zoo.ConversationViewport("e1", 13, false), onViewport = { positions.add(it) }))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e31").assertDoesNotExist()
        ui.runOnIdle {
            screen = screen.copy(historicalWindow = false, initialViewport = null, focusMessage = null, focusRequest = null)
        }
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        ui.runOnIdle { screen = screen.copy(focusMessage = "e31", focusRequest = "link:saved") }
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e31").assertDoesNotExist()
        ui.runOnIdle { screen = screen.copy(focusMessage = "e31", focusRequest = "notification:new") }
        ui.onNodeWithTag("timeline-entry-e31").assertIsDisplayed()
        ui.runOnIdle { assertTrue(positions.isEmpty()) }
        ui.onNodeWithTag("conversation-timeline").performTouchInput { swipeDown() }
        ui.runOnIdle { assertTrue(positions.isNotEmpty()) }
    }

    @Test
    fun leavingAReplyLinkStartsFreshAfterAnOrdinaryThreadVisit() {
        val positions = mutableListOf<zoo.ConversationViewport>()
        val ordinary = AndroidScreen.Thread("開発", entries.first(), entries.drop(1), InputState(),
            onViewport = { positions.add(it) }, visitId = "ordinary")
        val link = ordinary.copy(focusMessage = "e31", focusRequest = "link:same", visitId = "first-link")
        var screen: AndroidScreen by mutableStateOf(link)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e31").assertIsDisplayed()
        ui.runOnIdle { screen = channel }
        ui.waitForIdle()
        ui.runOnIdle { screen = ordinary }
        ui.runOnIdle { assertTrue(positions.isNotEmpty()) }
        ui.onNodeWithTag("conversation-timeline").performScrollToIndex(0)
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        ui.runOnIdle { screen = channel }
        ui.waitForIdle()
        ui.runOnIdle { screen = link.copy(visitId = "second-link") }
        ui.onNodeWithTag("timeline-entry-e31").assertIsDisplayed()
    }

    @Test
    fun returningFromSettingsKeepsTheReplyLinkPositionAfterStateRestoration() {
        val link = AndroidScreen.Thread("開発", entries.first(), entries.drop(1), InputState(),
            focusMessage = "e31", focusRequest = "link:same", visitId = "original-link", historicalWindow = true)
        val restoration = StateRestorationTester(ui)
        var screen: AndroidScreen by mutableStateOf(link)
        restoration.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e31").assertIsDisplayed()
        ui.onNodeWithTag("conversation-timeline").performScrollToIndex(0)
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        val parent = ui.onNodeWithTag("timeline-entry-e1")
        val savedTop = parent.fetchSemanticsNode().boundsInRoot.top
        ui.runOnIdle { screen = AndroidScreen.Settings(emptyList()) }
        ui.waitForIdle()
        restoration.emulateSavedInstanceStateRestore()
        ui.runOnIdle { screen = link }
        parent.assertIsDisplayed()
        assertEquals(savedTop, parent.fetchSemanticsNode().boundsInRoot.top, 1f)
        ui.runOnIdle { screen = link.copy(historicalWindow = false, focusMessage = null, focusRequest = null) }
        ui.waitForIdle()
        ui.runOnIdle { screen = link.copy(historicalWindow = false) }
        parent.assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e31").assertDoesNotExist()
    }

    @Test
    fun returningToAnEarlierReplyLinkKeepsItsPositionAfterAnotherVisitToTheSameThread() {
        val link = AndroidScreen.Thread("開発", entries.first(), entries.drop(1), InputState(),
            focusMessage = "e31", focusRequest = "link:same", visitId = "first-link")
        var screen: AndroidScreen by mutableStateOf(link)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e31").assertIsDisplayed()
        ui.onNodeWithTag("conversation-timeline").performScrollToIndex(0)
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        ui.runOnIdle { screen = channel }
        ui.waitForIdle()
        ui.runOnIdle { screen = link.copy(visitId = "second-link") }
        ui.onNodeWithTag("timeline-entry-e31").assertIsDisplayed()
        ui.runOnIdle { screen = channel }
        ui.waitForIdle()
        ui.runOnIdle { screen = link }
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e31").assertDoesNotExist()
    }

    @Test
    fun explicitMovementAfterAReplyLinkSavesTheTailWithoutDragging() {
        val positions = mutableListOf<zoo.ConversationViewport>()
        val replies = (2..160).map { TimelineItem("e$it", "はる", "メッセージ $it", "12:00") }
        var screen by mutableStateOf(AndroidScreen.Thread("開発", entries.first(), replies, InputState(),
            focusMessage = "e8", focusRequest = "link:same", onViewport = { positions.add(it) }))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e8").assertIsDisplayed()
        ui.runOnIdle { assertTrue(positions.isEmpty()) }
        ui.onNodeWithText("最新のメッセージへ").performClick()
        ui.onNodeWithTag("timeline-entry-e160").assertIsDisplayed()
        ui.runOnIdle { assertTrue(positions.lastOrNull()?.followTail == true) }
        ui.runOnIdle {
            positions.clear()
            screen = screen.copy(focusMessage = "e8", focusRequest = "link:new")
        }
        ui.onNodeWithTag("timeline-entry-e8").assertIsDisplayed()
        ui.runOnIdle { screen = screen.copy(input = InputState(lastSend = "sent")) }
        ui.onNodeWithTag("timeline-entry-e160").assertIsDisplayed()
        ui.runOnIdle { assertTrue(positions.lastOrNull()?.followTail == true) }
    }

    @Test
    fun shortReplyLinkDoesNotSaveTheAutomaticParentPosition() {
        val positions = mutableListOf<zoo.ConversationViewport>()
        val screen = AndroidScreen.Thread("開発", entries.first(), entries.subList(1, 2), InputState(),
            focusMessage = "e2", focusRequest = "search:first", onViewport = { positions.add(it) })
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e1").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e2").assertIsDisplayed()
        ui.runOnIdle { assertTrue(positions.isEmpty()) }
    }

    @Test
    fun lateThreadTargetBeatsTheSavedReplyWhenBothRowsArrive() {
        var screen by mutableStateOf(AndroidScreen.Thread("開発", entries.first(), emptyList(), InputState(),
            initialViewport = zoo.ConversationViewport("e15", 0, false), historyReady = false))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e15").assertDoesNotExist()
        ui.runOnIdle {
            screen = screen.copy(focusMessage = "e31", focusRequest = "link:reply")
        }
        ui.onNodeWithTag("timeline-entry-e31").assertDoesNotExist()
        ui.runOnIdle {
            screen = screen.copy(replies = entries.drop(1), historyReady = true)
        }
        ui.onNodeWithTag("timeline-entry-e31").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e15").assertDoesNotExist()
    }

    @Test
    fun revisitingAnAlreadyDetectedMessageKeepsTheActionWithoutFetchingTheTranslation() {
        var decisions = 0
        var translations = 0
        val last = entries.last().copy(translation = MessageTranslation("v1", "en",
            suggest = { decisions++; false }, load = { translations++; "Message 40" }, cachedSuggestion = { true }))
        val screen = channel.copy(entries = entries.dropLast(1) + last)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        val list = ui.onNodeWithTag("conversation-timeline")
        ui.onNodeWithText("翻訳する").assertIsDisplayed()
        list.performScrollToIndex(0)
        ui.onNodeWithTag("timeline-entry-e40").assertDoesNotExist()
        list.performScrollToIndex(entries.lastIndex)
        ui.onNodeWithText("翻訳する").assertIsDisplayed()
        ui.runOnIdle {
            assertEquals(0, decisions)
            assertEquals(0, translations)
        }
    }

    @Test
    fun translatingFromAnOpenSheetSurvivesDisposalOfTheSelectedRow() {
        var loads = 0
        val last = entries.last().copy(translation = MessageTranslation("v1", "en", { false }, { loads++; "Message 40" }))
        val screen = channel.copy(entries = entries.dropLast(1) + last)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        val list = ui.onNodeWithTag("conversation-timeline")
        val row = ui.onNodeWithTag("timeline-entry-e40")
        row.performTouchInput { longClick() }
        ui.onNodeWithText("翻訳").assertIsDisplayed()
        list.performScrollToIndex(0)
        row.assertDoesNotExist()
        ui.onNodeWithText("翻訳").performClick()
        list.performScrollToIndex(entries.lastIndex)
        ui.onNodeWithText("Message 40").assertIsDisplayed()
        ui.onNodeWithText("原文を表示").performClick()
        list.performScrollToIndex(0)
        row.assertDoesNotExist()
        list.performScrollToIndex(entries.lastIndex)
        ui.onNodeWithText("翻訳を表示").performClick()
        ui.onNodeWithText("Message 40").assertIsDisplayed()
        ui.runOnIdle { assertEquals(1, loads) }
    }

    @Test
    fun typingWhileSearchingKeepsMatchingMentionsSelectableUntilTheRangeEnds() {
        val resume = CountDownLatch(1)
        val members = object : Set<String> by setOf("1", "2") {
            @Volatile var paused = false
            override fun contains(element: String): Boolean {
                if (paused) check(resume.await(10, TimeUnit.SECONDS))
                return true
            }
        }
        val candidates = MentionCandidates(listOf(
            zoo.obj("id" to "1", "user_name" to "alice"),
            zoo.obj("id" to "2", "user_name" to "alex"),
        ), members)
        var draft by mutableStateOf(InputState(mentionCandidates = candidates))
        ui.setContent {
            ConversationInput(draft, AndroidColors(false), textChanged = { draft = draft.copy(text = it) },
                onSelection = { draft = draft.copy(selection = it) }, onTool = {})
        }
        val field = ui.onNode(hasSetTextAction())
        field.performTextInput("@al")
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@alex").fetchSemanticsNodes().isNotEmpty() }
        try {
            members.paused = true
            field.performTextInput("i")
            ui.onNodeWithText("@alice").assertIsDisplayed()
            ui.onNodeWithText("@alex").assertDoesNotExist()
            field.performKeyInput { pressKey(Key.Tab) }
            ui.runOnIdle { assertEquals("@alice ", draft.text) }
            ui.onNodeWithText("@alice").assertDoesNotExist()
        } finally {
            resume.countDown()
        }
    }

    @Test
    fun firstArrowSelectsTheFirstOrLastMentionFromTwoMatches() {
        val names = setOf("alice", "alicia")
        val people = MentionCandidates(names.map { zoo.obj("id" to it, "user_name" to it) }, names)
        var draft by mutableStateOf(InputState(mentionCandidates = people))
        ui.setContent {
            ConversationInput(draft, AndroidColors(false), textChanged = { draft = draft.copy(text = it) },
                onSelection = { draft = draft.copy(selection = it) }, onTool = {})
        }
        val field = ui.onNode(hasSetTextAction())
        field.performTextInput("@al")
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@alicia").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithText("@alice").assertIsNotSelected()
        field.performKeyInput { pressKey(Key.DirectionDown) }
        ui.onNodeWithText("@alice").assertIsSelected()

        field.performTextInput("i")
        ui.onNodeWithText("@alice").assertIsNotSelected()
        ui.onNodeWithText("@alicia").assertIsNotSelected()
        field.performKeyInput { pressKey(Key.DirectionUp) }
        ui.onNodeWithText("@alicia").assertIsSelected()
        field.performKeyInput { pressKey(Key.Enter) }
        ui.runOnIdle { assertEquals("@alicia ", draft.text) }
    }

    @Test
    fun replacingAMentionDropsOldSuggestionsAndOffersOnlyCurrentMembers() {
        val candidates = MentionCandidates(listOf(
            zoo.obj("id" to "1", "user_name" to "alice"),
            zoo.obj("id" to "2", "user_name" to "bob"),
            zoo.obj("id" to "3", "user_name" to "bobby"),
        ), setOf("1", "2"))
        var draft by mutableStateOf(InputState(mentionCandidates = candidates))
        ui.setContent {
            ConversationInput(draft, AndroidColors(false), textChanged = { draft = draft.copy(text = it) },
                onSelection = { draft = draft.copy(selection = it) }, onTool = {})
        }
        val field = ui.onNode(hasSetTextAction())
        field.performTextInput("@ali")
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@alice").fetchSemanticsNodes().isNotEmpty() }
        field.performTextInputSelection(androidx.compose.ui.text.TextRange.Zero)
        ui.onNodeWithText("@alice").assertDoesNotExist()
        field.performTextInputSelection(androidx.compose.ui.text.TextRange(4))
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@alice").fetchSemanticsNodes().isNotEmpty() }
        field.performKeyInput { pressKey(Key.Escape) }
        ui.onNodeWithText("@alice").assertDoesNotExist()
        field.performTextReplacement("@bo")
        ui.onNodeWithText("@alice").assertDoesNotExist()
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@bob").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithText("@bobby").assertDoesNotExist()
        ui.onNodeWithText("@bob").assertIsNotSelected().performClick()
        ui.runOnIdle { assertEquals("@bob ", draft.text) }
    }

    @Test
    @OptIn(androidx.compose.ui.ExperimentalComposeUiApi::class)
    fun japaneseCompositionShowsMatchesAndATapCommitsTheSuggestion() {
        val people = MentionCandidates(listOf(
            zoo.obj("id" to "1", "user_name" to "aya", "display_name" to "あや"),
        ), setOf("1"))
        var draft by mutableStateOf(InputState(mentionCandidates = people))
        lateinit var connection: android.view.inputmethod.InputConnection
        ui.setContent {
            androidx.compose.ui.platform.InterceptPlatformTextInput({ request, _ ->
                connection = request.createInputConnection(android.view.inputmethod.EditorInfo())
                kotlinx.coroutines.awaitCancellation()
            }) {
                androidx.compose.runtime.CompositionLocalProvider(
                    LocalDensity provides androidx.compose.ui.unit.Density(LocalDensity.current.density, 1.8f),
                ) {
                    ConversationInput(draft, AndroidColors(false), textChanged = { draft = draft.copy(text = it) },
                        onSelection = { draft = draft.copy(selection = it) }, onTool = {},
                        modifier = Modifier.size(280.dp, 220.dp))
                }
            }
        }
        ui.onNode(hasSetTextAction()).performClick()
        ui.runOnIdle {
            connection.commitText("@", 1)
            connection.setComposingText("あ", 1)
        }
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@aya").fetchSemanticsNodes().isNotEmpty() }
        val tray = ui.onNodeWithTag("completion-tray").assertWidthIsEqualTo(280.dp).fetchSemanticsNode().boundsInRoot
        val surface = ui.onNodeWithTag("composer-surface").fetchSemanticsNode().boundsInRoot
        assertEquals(tray.bottom, surface.top)
        val candidate = ui.onNodeWithText("@aya").fetchSemanticsNode().boundsInRoot
        assertEquals(candidate.left - tray.left, tray.right - candidate.right)
        ui.runOnIdle { assertEquals("@あ", draft.text) }
        ui.onNodeWithText("@aya").performClick()
        ui.runOnIdle { assertEquals("@aya ", draft.text) }
    }

    @Test
    fun shortPostWindowReservesTheEditorAndActionsBeforeSuggestions() {
        val names = setOf("alice", "alex", "aya", "aki", "anna")
        val people = MentionCandidates(names.map { zoo.obj("id" to it, "user_name" to it) }, names)
        var input by mutableStateOf(InputState(mentionCandidates = people))
        ui.setContent {
            // ヘッダーと連携先を除くと、IME の上に約 240dp が残る。
            Box(Modifier.height(344.dp)) {
                AndroidScreens(AndroidScreen.NewPost(input, emptyList(), false, "public"), false, true,
                    dispatch = { action ->
                        when (action) {
                            is AndroidUiAction.TextChanged -> input = input.copy(text = action.text)
                            is AndroidUiAction.SelectInput -> input = input.copy(selection = action.range)
                            else -> Unit
                        }
                    }, photo = { _, _ -> })
            }
        }
        val field = ui.onNode(hasSetTextAction())
        field.performTextInput("@a")
        ui.waitUntil(5_000) { ui.onAllNodesWithText("@alice").fetchSemanticsNodes().isNotEmpty() }
        val editor = ui.onNodeWithTag("post-body-surface").getUnclippedBoundsInRoot()
        ui.onNodeWithTag("completion-tray").assertWidthIsEqualTo(editor.right - editor.left)
        ui.onNodeWithTag("post-actions").assertIsDisplayed().assertHeightIsAtLeast(48.dp)
        field.assertIsDisplayed().assertHeightIsAtLeast(25.dp)
        ui.onNodeWithText("@anna").performScrollTo().performClick()
        ui.runOnIdle { assertEquals("@anna ", input.text) }
    }

    @Test
    fun firstPlacementReservesTheMeasuredHeaderHeight() {
        val positions = mutableListOf<Float>()
        ui.setContent {
            CollapsingHeader(header = { Box(Modifier.fillMaxWidth().height(72.dp)) }) { height, _ ->
                Box(Modifier.padding(top = height).onPlaced { positions += it.positionInRoot().y }.height(24.dp))
            }
        }
        ui.waitForIdle()
        assertEquals(with(ui.density) { 72.dp.toPx() }, positions.first())
    }

    @Test
    fun firstHistoryPageWaitsForTheUnreadPositionBeforeShowingMessages() {
        val reported = mutableListOf<String>()
        var screen by mutableStateOf(channel.copy(
            entries = emptyList(),
            unreadPositionPending = true,
            onUnreadPositioned = {},
            onReadThrough = { id -> if (id != null) reported.add(id) },
        ))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("conversation-timeline").assertDoesNotExist()

        ui.runOnIdle { screen = screen.copy(entries = entries) }
        ui.onNodeWithTag("conversation-timeline").assertDoesNotExist()
        ui.runOnIdle {
            assertTrue(reported.isEmpty())
            screen = screen.copy(unreadPositionPending = false, onUnreadPositioned = null)
        }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e1").assertDoesNotExist()
    }

    @Test
    fun savedTailFollowsGrowingRowsWhileWaitingForTheLivePage() {
        var screen by mutableStateOf(channel.copy(
            initialViewport = zoo.ConversationViewport(null, 0, true),
            historyReady = false, unreadPositionPending = true, showPendingHistory = true,
        ))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        val last = ui.onNodeWithTag("timeline-entry-e40")
        fun bottom() = last.assertIsDisplayed().fetchSemanticsNode().boundsInRoot.bottom
        val before = bottom()
        ui.runOnIdle {
            screen = screen.copy(entries = entries.map {
                if (it.id == "e39") it.copy(body = "地図のプレビュー\n".repeat(8)) else it
            })
        }
        assertEquals(before, bottom(), 1f)
        ui.runOnIdle {
            screen = screen.copy(entries = entries.map { if (it.id == "e12") it.copy(unreadDivider = "新着") else it },
                historyReady = true, unreadPositionPending = false, onUnreadPositioned = {})
        }
        ui.onNodeWithTag("timeline-entry-e12").assertIsDisplayed()
    }

    @Test
    fun cachedHistoryIsVisibleWhileTheUnreadPositionIsStillPending() {
        var positioned = false
        val reported = mutableListOf<String>()
        var screen by mutableStateOf(channel.copy(
            entries = entries.take(20),
            unreadPositionPending = unreadPositionPending(true, positioned, latestPageReady = false, awaitingReadPosition = true),
            showPendingHistory = true,
            onReadThrough = { id -> if (id != null) reported.add(id) },
        ))
        screen = screen.copy(onUnreadPositioned = {
            positioned = true
            screen = screen.copy(onUnreadPositioned = null)
        })
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e20").assertIsDisplayed()
        ui.runOnIdle {
            assertTrue(!positioned && reported.isEmpty())
            // The latest page arrives while the read-state request is still waiting.
            screen = screen.copy(entries = entries,
                unreadPositionPending = unreadPositionPending(true, positioned, latestPageReady = true, awaitingReadPosition = true))
        }
        ui.runOnIdle {
            assertTrue(!positioned && reported.isEmpty())
            screen = screen.copy(
                entries = entries.map { if (it.id == "e21") it.copy(unreadDivider = "新着") else it },
                unreadPositionPending = unreadPositionPending(true, positioned, latestPageReady = true, awaitingReadPosition = false),
            )
        }
        ui.onNodeWithTag("timeline-entry-e21").assertIsDisplayed()
        ui.runOnIdle { assertTrue(positioned && reported.isEmpty()) }
        ui.onNodeWithTag("conversation-timeline").performScrollToIndex(entries.lastIndex)
        ui.runOnIdle { assertEquals(listOf("e40"), reported.distinct()) }
    }

    @Test
    fun readingCachedHistoryKeepsTheScrollPositionAfterInitialSync() {
        var screen by mutableStateOf(channel.copy(
            unreadPositionPending = true,
            showPendingHistory = true,
            onUnreadPositioned = {},
        ))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        val list = ui.onNodeWithTag("conversation-timeline")
        repeat(2) { list.performTouchInput { swipeDown(startY = height * .25f) } }
        ui.onNodeWithTag("timeline-entry-e40").assertIsNotDisplayed()
        ui.runOnIdle {
            screen = screen.copy(
                entries = entries.map { if (it.id == "e39") it.copy(unreadDivider = "新着") else it },
                unreadPositionPending = false,
            )
        }
        ui.onNodeWithTag("timeline-entry-e40").assertIsNotDisplayed()
    }

    @Test
    fun reconnectDoesNotMoveAnUntouchedOfflineUnreadPosition() {
        val cached = entries.map { if (it.id == "e12") it.copy(unreadDivider = "新着") else it }
        var screen by mutableStateOf(channel.copy(entries = cached, allowUnreadReposition = false))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        val reading = ui.onNodeWithTag("timeline-entry-e12")
        reading.assertIsDisplayed()

        ui.runOnIdle {
            screen = screen.copy(
                entries = entries.map { if (it.id == "e35") it.copy(unreadDivider = "新着") else it },
                allowUnreadReposition = true,
                onUnreadPositioned = { screen = screen.copy(onUnreadPositioned = null) },
            )
        }
        reading.assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e35").assertIsNotDisplayed()
    }

    @Test
    fun anOfflineConversationOpenedAtTheLiveEndFollowsNewMessagesAfterReconnect() {
        var screen by mutableStateOf(channel.copy(allowUnreadReposition = false))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()

        ui.runOnIdle { screen = screen.copy(allowUnreadReposition = true) }
        ui.runOnIdle {
            screen = screen.copy(entries = entries + TimelineItem("e41", "はる", "再接続後の投稿", "12:01"))
        }
        ui.onNodeWithTag("timeline-entry-e41").assertIsDisplayed()
    }

    @Test
    fun theLiveEndFollowsNewMessagesDuringAndAfterReadPositionRefresh() {
        var screen by mutableStateOf(channel)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()

        ui.runOnIdle { screen = screen.copy(allowUnreadReposition = false) }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        ui.runOnIdle {
            screen = screen.copy(entries = entries + TimelineItem("e41", "はる", "再接続中の投稿", "12:01"))
        }
        ui.onNodeWithTag("timeline-entry-e41").assertIsDisplayed()

        ui.runOnIdle { screen = screen.copy(allowUnreadReposition = true) }
        ui.runOnIdle {
            screen = screen.copy(entries = screen.entries + TimelineItem("e42", "はる", "再接続後の投稿", "12:02"))
        }
        ui.onNodeWithTag("timeline-entry-e42").assertIsDisplayed()
    }

    @Test
    fun sendingFromCachedHistoryFollowsTheLiveEndBeforeReadPositionIsVerified() {
        val reports = mutableListOf<String>()
        var screen by mutableStateOf(channel.copy(
            entries = entries.take(20),
            unreadPositionPending = true,
            showPendingHistory = true,
            allowUnreadReposition = false,
            onReadThrough = { id -> if (id != null) reports.add(id) },
        ))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e20").assertIsDisplayed()
        ui.runOnIdle { screen = screen.copy(entries = entries) }
        ui.onNodeWithTag("timeline-entry-e40").assertIsNotDisplayed()

        ui.runOnIdle { screen = screen.copy(input = InputState(lastSend = "send-1")) }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        ui.runOnIdle {
            // The send signal can arrive before the new entry is projected.
            screen = screen.copy(entries = entries + TimelineItem("e41", "はる", "送った投稿", "12:01"))
        }
        ui.onNodeWithTag("timeline-entry-e41").assertIsDisplayed()
        ui.runOnIdle {
            assertTrue(reports.isEmpty())
            screen = screen.copy(
                entries = screen.entries.map { if (it.id == "e12") it.copy(unreadDivider = "新着") else it },
                unreadPositionPending = false,
                allowUnreadReposition = true,
                onUnreadPositioned = { screen = screen.copy(onUnreadPositioned = null) },
            )
        }
        ui.onNodeWithTag("timeline-entry-e41").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e12").assertIsNotDisplayed()
        ui.runOnIdle { assertTrue(reports.isEmpty()) }
    }

    @Test
    fun syncingReadPositionDoesNotRepeatTheCachedUnreadJump() {
        val cached = entries.map { if (it.id == "e30") it.copy(unreadDivider = "新着") else it }
        var screen by mutableStateOf(channel.copy(entries = cached))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithText("新着").assertIsDisplayed()
        val list = ui.onNodeWithTag("conversation-timeline")
        list.performTouchInput { swipeDown() }
        list.performScrollToIndex(3)
        val reading = ui.onNodeWithTag("timeline-entry-e6")
        reading.assertIsDisplayed()
        ui.runOnIdle {
            screen = screen.copy(
                entries = listOf(TimelineItem("older", "はる", "以前の投稿", "11:59")) + cached,
                onUnreadPositioned = { screen = screen.copy(onUnreadPositioned = null) },
            )
        }
        reading.assertIsDisplayed()
        ui.onNodeWithText("未読へ移動").performClick()
        ui.onNodeWithText("新着").assertIsDisplayed()
    }

    @Test
    fun scrollingWhileFetchingOlderUnreadLeavesTheJumpAvailableForRetry() {
        var waiting by mutableStateOf(false)
        ui.setContent {
            val screen = channel.copy(
                jumpToUnread = { waiting = true },
                cancelUnreadJump = if (waiting) ({ waiting = false }) else null,
            )
            AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> }
        }
        ui.onNodeWithText("未読へ移動").performClick()
        ui.onNodeWithText("読み込み中").assertIsDisplayed()
        ui.onNodeWithTag("conversation-timeline").performTouchInput { swipeDown(startY = height * .25f) }
        ui.onNodeWithText("未読へ移動").assertIsEnabled()
    }

    @Test
    fun aCachedNotificationTargetWaitsForTheHeaderMeasurement() {
        var headerMeasured by mutableStateOf(false)
        ui.setContent {
            val headerHeight = if (headerMeasured) 72.dp else 0.dp
            Column(Modifier.fillMaxSize()) {
                TimelineWithInput(entries, InputState(), AndroidColors(false), dispatch = {},
                    allowThreads = true, focusMessage = "e18", headerMeasured = headerMeasured,
                    topContentPadding = headerHeight, headerOverlayHeight = headerHeight)
            }
        }

        ui.onNodeWithTag("conversation-timeline").assertDoesNotExist()
        ui.runOnIdle { headerMeasured = true }
        ui.onNodeWithTag("timeline-entry-e18").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e1").assertDoesNotExist()
        ui.onNodeWithTag("timeline-entry-e40").assertDoesNotExist()
    }

    @Test
    fun aCachedNotificationTargetStaysVisibleWhileReadStateIsPending() {
        val reported = mutableListOf<String>()
        var positioned = false
        ui.setContent {
            AndroidScreens(channel.copy(focusMessage = "e18", focusRequest = "open-e18", unreadPositionPending = true,
                onUnreadPositioned = { positioned = true },
                onReadThrough = { id -> if (id != null) reported.add(id) }),
                false, true, dispatch = {}) { _, _ -> }
        }

        ui.onNodeWithTag("timeline-entry-e18").assertIsDisplayed()
        ui.runOnIdle {
            assertTrue(positioned)
            assertTrue(reported.isEmpty())
        }
    }

    @Test
    fun recoveredReadStatePositionsTheUnreadDividerBeforeReportingRead() {
        val reported = mutableListOf<String>()
        val report: (String?) -> Unit = { id -> if (id != null) reported.add(id) }
        var screen by mutableStateOf(channel)
        val unreadEntry = entries[10].copy(unreadDivider = "新着メッセージ")
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()

        ui.runOnIdle {
            screen = screen.copy(unreadPositionPending = true, onReadThrough = report,
                onUnreadPositioned = { screen = screen.copy(onUnreadPositioned = null) })
        }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        ui.runOnIdle {
            assertTrue(reported.isEmpty())
            screen = screen.copy(
                entries = entries.toMutableList().apply { set(10, unreadEntry) },
                unreadPositionPending = false,
            )
        }

        ui.onNodeWithText("新着メッセージ").assertIsDisplayed()
        ui.runOnIdle { assertTrue(reported.isEmpty()) }
        ui.onNodeWithTag("conversation-timeline").performScrollToIndex(entries.lastIndex)
        ui.runOnIdle { assertEquals(listOf("e40"), reported.distinct()) }
    }

    @Test
    fun openingAChannelMarksUnreadWhenTheWholeUnreadRangeFits() {
        val reported = mutableListOf<String>()
        var screen by mutableStateOf(channel.copy(
            entries = entries.map { if (it.id == "e38") it.copy(unreadDivider = "新着") else it },
            unreadPositionPending = true,
            onReadThrough = { id -> if (id != null) reported.add(id) },
        ))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }

        ui.runOnIdle {
            assertTrue(reported.isEmpty())
            screen = screen.copy(unreadPositionPending = false, onUnreadPositioned = {
                screen = screen.copy(onUnreadPositioned = null)
            })
        }

        ui.onNodeWithText("新着").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        ui.runOnIdle { assertEquals(listOf("e40"), reported) }
    }

    @Test
    fun aRestoredConversationReportsNewMessagesAtTheEndAfterSync() {
        val reported = mutableListOf<String>()
        var screen by mutableStateOf<AndroidScreen>(channel)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        ui.runOnIdle { screen = AndroidScreen.Channels(emptyList()) }
        ui.waitForIdle()

        ui.runOnIdle {
            screen = channel.copy(
                historyReady = false,
                unreadPositionPending = true,
                onUnreadPositioned = {
                    screen = (screen as AndroidScreen.Conversation).copy(onUnreadPositioned = null)
                },
                onReadThrough = { id -> if (id != null) reported.add(id) },
            )
        }
        ui.onNodeWithTag("conversation-timeline").assertDoesNotExist()
        ui.runOnIdle {
            assertTrue(reported.isEmpty())
            screen = (screen as AndroidScreen.Conversation).copy(
                entries = entries + TimelineItem("e41", "はる", "同期した投稿", "12:01"),
                historyReady = true,
                unreadPositionPending = false,
            )
        }
        ui.onNodeWithTag("timeline-entry-e41").assertIsDisplayed()
        ui.runOnIdle { assertEquals("e41", reported.last()) }
    }

    @Test
    fun farFromLatestOffersAShortcutBackToTheEnd() {
        val many = (1..300).map { TimelineItem("e$it", "はる", "メッセージ $it", "12:00") }
        ui.setContent { AndroidScreens(channel.copy(entries = many), false, true, dispatch = {}) { _, _ -> } }
        val timeline = ui.onNodeWithTag("conversation-timeline")
        ui.onNodeWithTag("timeline-entry-e300").assertIsDisplayed()
        ui.onNodeWithText("最新のメッセージへ").assertDoesNotExist()

        // 下に 100 件未満しか隠れていなければ出さない。
        timeline.performScrollToIndex(250)
        ui.onNodeWithText("最新のメッセージへ").assertDoesNotExist()

        timeline.performScrollToIndex(150)
        ui.onNodeWithText("最新のメッセージへ").assertIsDisplayed().performClick()
        ui.onNodeWithTag("timeline-entry-e300").assertIsDisplayed()
        ui.onNodeWithText("最新のメッセージへ").assertDoesNotExist()
    }

    @Test
    fun openingTheImeMovesVisibleHistoryWithoutJumpingToTheEnd() {
        var imeHeight by mutableStateOf(0.dp)
        ui.setContent {
            val imePixels = with(LocalDensity.current) { imeHeight.roundToPx() }
            Column(Modifier.height(700.dp - imeHeight)) {
                TimelineWithInput(entries, InputState(), AndroidColors(false), dispatch = {},
                    allowThreads = true, imeInsets = WindowInsets(bottom = imePixels))
            }
        }

        val list = ui.onNodeWithTag("conversation-timeline")
        list.performTouchInput { swipeDown() }
        list.performScrollToIndex(12)
        val history = ui.onNodeWithTag("timeline-entry-e17")
        val originalTop = history.fetchSemanticsNode().positionInRoot.y
        val opening = 120.dp
        val openingPixels = with(ui.density) { opening.toPx() }
        ui.runOnIdle { imeHeight = opening }
        assertEquals(originalTop - openingPixels, history.fetchSemanticsNode().positionInRoot.y, 1f)
        ui.onNodeWithTag("timeline-entry-e40").assertIsNotDisplayed()
        ui.runOnIdle { imeHeight = 0.dp }
        assertEquals(originalTop, history.fetchSemanticsNode().positionInRoot.y, 1f)

        ui.runOnIdle { imeHeight = opening }
        list.performTouchInput { swipeDown(startY = height * .25f) }
        list.performScrollToIndex(8)
        val older = ui.onNodeWithTag("timeline-entry-e9")
        val afterScroll = older.fetchSemanticsNode().positionInRoot.y
        ui.runOnIdle { imeHeight = 0.dp }
        assertEquals(afterScroll, older.fetchSemanticsNode().positionInRoot.y, 1f)
    }

    @Test
    fun unreadHistoryOffersTheLiveComposerEvenAtTheEndOfAShortWindow() {
        var screen by mutableStateOf(channel)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("conversation-timeline").performScrollToIndex(0)
        ui.runOnIdle {
            screen = channel.copy(
                entries = entries.take(3), historicalWindow = true, hideComposer = true, focusMessage = "e2", focusRequest = "unread:1",
                returnToLatest = { screen = channel.copy(focusRequest = "latest:1") },
            )
        }
        ui.onNodeWithTag("timeline-entry-e2").assertIsDisplayed()
        ui.onNodeWithText("最新のメッセージへ").performClick()
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
        ui.onNode(hasSetTextAction()).performTextInput("返信")
    }

    @Test
    fun lastUnreadMessageFitsAboveTheReturnToLatestButton() {
        val screen = channel.copy(
            historicalWindow = true, hideComposer = true, focusMessage = "e2", focusRequest = "unread:1",
            returnToLatest = {},
        )
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("conversation-timeline").performScrollToIndex(entries.size)
        val last = ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed().fetchSemanticsNode()
        val button = ui.onNodeWithText("最新のメッセージへ").assertIsDisplayed().fetchSemanticsNode()
        assertTrue(last.boundsInRoot.bottom <= button.boundsInRoot.top)
    }

    @Test
    fun deletedUnreadTargetDoesNotBlockPagingOrRefocusWhenAnotherPageArrives() {
        var loads = 0
        var screen by mutableStateOf(channel.copy(
            historicalWindow = true, hideComposer = true, focusRequest = "unread:1", loadEarlierHistory = { loads++ },
        ))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        val list = ui.onNodeWithTag("conversation-timeline")
        list.performScrollToIndex(0)
        val reading = ui.onNodeWithTag("timeline-entry-e4")
        reading.assertIsDisplayed()
        ui.runOnIdle {
            assertTrue(loads > 0)
            screen = screen.copy(focusMessage = "e35", loadEarlierHistory = null)
        }
        reading.assertIsDisplayed()
    }

    @Test
    fun anEmptyUnreadWindowLoadsTheAdjacentPage() {
        var screen by mutableStateOf(channel)
        screen = channel.copy(
            entries = emptyList(), historicalWindow = true, hideComposer = true, focusRequest = "unread:empty",
            loadLaterHistory = { screen = screen.copy(entries = entries.take(3), loadLaterHistory = null) },
        )
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        ui.onNodeWithTag("timeline-entry-e2").assertIsDisplayed()
    }

    @Test
    fun focusedHistoryRequestsPagesAtBothEdges() {
        var older = 0
        var newer = 0
        var screen by mutableStateOf(channel.copy(
            entries = entries.subList(10, 30), focusMessage = "e20", focusRequest = "open-e20", historicalWindow = true,
            loadEarlierHistory = { older++ }, loadLaterHistory = { newer++ },
        ))
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }

        val list = ui.onNodeWithTag("conversation-timeline")
        ui.onNodeWithTag("timeline-entry-e20").assertIsDisplayed()
        ui.runOnIdle { assertEquals(0 to 0, older to newer) }
        list.performScrollToIndex(0)
        ui.runOnIdle {
            assertEquals(1 to 0, older to newer)
            screen = screen.copy(entries = entries.take(30), loadEarlierHistory = null)
        }
        list.performScrollToIndex(screen.entries.size)
        ui.onNodeWithTag("timeline-entry-e30").assertIsDisplayed()
        ui.runOnIdle {
            assertEquals(1 to 1, older to newer)
            screen = screen.copy(entries = entries, loadLaterHistory = null)
        }
        ui.onNodeWithTag("timeline-entry-e30").assertIsDisplayed()
        ui.onNodeWithTag("timeline-entry-e40").assertIsNotDisplayed()
    }

    @Test
    fun missingSavedMessageReturnsToTheEndAfterHistoryLoads() {
        var screen by mutableStateOf<AndroidScreen>(channel)
        ui.setContent { AndroidScreens(screen, false, true, dispatch = {}) { _, _ -> } }
        val list = ui.onNodeWithTag("conversation-timeline")
        list.performTouchInput { swipeDown() }
        list.performScrollToIndex(12)
        ui.onNodeWithTag("timeline-entry-e13").assertIsDisplayed()

        ui.runOnIdle { screen = AndroidScreen.Channels(emptyList()) }
        list.assertDoesNotExist()
        ui.runOnIdle { screen = channel.copy(entries = entries.drop(18), historyReady = false) }
        list.assertDoesNotExist()
        ui.runOnIdle { screen = channel.copy(entries = entries.drop(18), historyReady = true) }
        ui.onNodeWithTag("timeline-entry-e40").assertIsDisplayed()
    }
}
