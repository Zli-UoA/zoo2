package zoo.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.view.View
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.test.*
import zoo.GlobalSearchType
import androidx.compose.ui.test.junit4.createAndroidComposeRule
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
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun tabsShowTheFinalFrameImmediatelyAndRetainTheFilter() {
        val channels = AndroidScreen.Channels(emptyList())
        val home = AndroidScreen.Home(listOf(TimelineItem("post", "Alice", "Hello", "12:00")), timeline = "home")
        var screen by mutableStateOf<AndroidScreen>(channels)
        ui.setContent { AndroidScreens(screen, false, true, {}) { _, _ -> } }
        ui.onNodeWithTag("channel-unread-only").performClick()
        ui.waitForIdle()
        val view = ui.activity.findViewById<View>(android.R.id.content)
        fun snapshot() = ui.runOnIdle {
            Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).also { view.draw(Canvas(it)) }
        }
        ui.mainClock.autoAdvance = false
        try {
            for (target in listOf(home, channels)) {
                ui.runOnIdle { androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = target } }
                ui.mainClock.advanceTimeByFrame()
                val first = snapshot()
                ui.mainClock.advanceTimeBy(300)
                val settled = snapshot()
                try {
                    assertTrue("タブ切替の最初のフレーム: ${target::class.simpleName}", first.sameAs(settled))
                } finally {
                    first.recycle()
                    settled.recycle()
                }
            }
            ui.onNodeWithTag("channel-unread-only").assertIsOn()
        } finally {
            ui.mainClock.autoAdvance = true
        }
    }

    @Test fun bottomTabsKeepHeaderPositions() = checkHeaders()

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun railKeepsHeaderPositions() = checkHeaders()

    private fun checkHeaders() {
        val channels = AndroidScreen.Channels(emptyList())
        val home = AndroidScreen.Home(emptyList(), openZap = {})
        val pages = listOf(
            home to "ホーム", channels to "チャンネル",
            AndroidScreen.Search(SearchScreenState("", "", GlobalSearchType.All)) to "検索",
            AndroidScreen.Notifications(emptyList()) to "通知",
            AndroidScreen.Bubble(emptyList(), InputState(), listOf("Alice")) to "Bubble",
            AndroidScreen.Settings(emptyList()) to "設定",
        )
        var screen by mutableStateOf<AndroidScreen>(home)
        var large by mutableStateOf(false)
        ui.setContent {
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(density.density, if (large) 2f else 1f)) {
                AndroidScreens(screen, dark = large, foreground = true, dispatch = {}, sidebar = channels) { _, _ -> }
            }
        }
        for (expanded in listOf(false, true)) {
            ui.runOnIdle { large = expanded }
            val headers = pages.map { (page, title) ->
                ui.runOnIdle { screen = page }
                val bar = ui.onNodeWithTag("top-page-header").fetchSemanticsNode().boundsInRoot
                val text = ui.onNode(hasText(title) and hasAnyAncestor(hasTestTag("top-page-header")),
                    useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
                val action = when (page) {
                    home -> "ユーザーを検索"
                    channels -> "チャンネルを作成"
                    is AndroidScreen.Bubble -> "参加者"
                    else -> null
                }
                if (action != null) {
                    val button = ui.onNodeWithContentDescription(action).fetchSemanticsNode().boundsInRoot
                    assertEquals(bar.center.y, button.center.y, 0.5f)
                    assertEquals(4f * ui.density.density, bar.right - button.right, 0.5f)
                }
                Triple(bar.top, bar.height, text.left to text.center.y)
            }
            assertEquals(headers.toString(), 1, headers.distinct().size)
        }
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
            change(conversation.copy(entries = emptyList()))
            val early = left("Team")
            change(conversation.copy(focusMessage = message.id, historicalWindow = true))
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
            assertTrue(left("# Team") > threadLeft)
            ui.mainClock.advanceTimeBy(400)
            change(channels)
            assertEquals(listLeft, left("一覧の行"))
            assertTrue(left("Team") > resting)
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
        val opening = AndroidScreen.OpeningConversation("thread:root", "スレッド", online = true)
        val root = TimelineItem("root", "Alice", "Parent message", "12:00")
        val thread = AndroidScreen.Thread("Team", root, emptyList(), InputState())
        var screen by mutableStateOf<AndroidScreen>(channels)
        var reducedMotion by mutableStateOf(false)
        ui.setContent {
            AndroidScreens(screen, false, true, {}, interaction = AndroidInteractionSettings(reducedMotion = reducedMotion)) { _, _ -> }
        }
        fun change(target: AndroidScreen) = ui.runOnIdle {
            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = target }
        }
        fun titleX() = ui.onNodeWithText("スレッド", useUnmergedTree = true).fetchSemanticsNode().positionInRoot.x
        ui.mainClock.autoAdvance = false
        try {
            change(opening)
            ui.mainClock.advanceTimeBy(64)
            val beforeLoad = titleX()
            ui.onNodeWithText(root.body).assertDoesNotExist()
            change(thread)
            ui.mainClock.advanceTimeBy(64)
            val afterLoad = titleX()
            ui.mainClock.advanceTimeBy(400)
            assertTrue("読み込み前: $beforeLoad, 読み込み後: $afterLoad, 停止位置: ${titleX()}",
                beforeLoad > afterLoad && afterLoad > titleX())
            ui.onNodeWithText(root.body).assertIsDisplayed()
            ui.runOnIdle {
                androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                    reducedMotion = true
                    screen = channels
                }
            }
            ui.mainClock.advanceTimeBy(32)
            ui.onNodeWithText("スレッド").assertDoesNotExist()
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
                ui.runOnIdle { androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot { screen = target } }
                ui.mainClock.advanceTimeBy(96)
                assertEquals(rail, bounds("navigation-rail"))
                if (split) assertEquals(list, bounds("channel-list-pane"))
                val left = ui.onNodeWithText(movingTitle, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.left
                assertTrue(left > list.right + 100 * ui.density.density)
                ui.mainClock.advanceTimeBy(400)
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
    fun threadRestoresStatusBarTintAfterHidingConversationHeader() {
        val messages = (1..60).map { TimelineItem("m$it", "Alice", "message $it", "12:00") }
        var screen by mutableStateOf<AndroidScreen>(
            AndroidScreen.Conversation("team", "Team", "", messages, InputState(), focusMessage = "m10"))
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
        assertTrue(statusColor() != tint)
        ui.runOnIdle { screen = AndroidScreen.Thread("Team", messages[9], emptyList(), InputState()) }
        assertEquals(tint, statusColor())
    }

    @Test
    @Config(qualifiers = "ja-rJP-w1024dp-h768dp-xhdpi")
    fun resizingAcrossRailThresholdKeepsTheConversationPosition() {
        val messages = (1..80).map { TimelineItem("m$it", "Alice", "message $it", "12:00") }
        val conversation = AndroidScreen.Conversation("team", "Team", "", messages, InputState())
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
        for (size in listOf(600.dp, 1024.dp, 560.dp)) {
            ui.runOnIdle { width = size }
            if (size >= 600.dp) ui.onNodeWithTag("navigation-rail").assertExists()
            else ui.onNodeWithTag("navigation-rail").assertDoesNotExist()
            assertEquals(before, top())
        }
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
