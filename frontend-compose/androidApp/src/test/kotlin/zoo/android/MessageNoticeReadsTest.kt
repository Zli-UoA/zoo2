package zoo.android

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.assertIsDisplayed
import org.robolectric.Robolectric
import org.junit.After
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
class MessageNoticeReadsTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val controller by lazy { Robolectric.buildActivity(ComponentActivity::class.java).setup() }

    @After fun destroyActivity() {
        controller.pause().stop().destroy()
    }

    private fun advance(milliseconds: Long) {
        ui.mainClock.advanceTimeByFrame()
        ui.waitForIdle()
        ui.mainClock.advanceTimeBy(milliseconds)
        ui.waitForIdle()
    }

    @Test fun onlyTheForegroundPaneAcknowledgesEachNewEventAfterItsOwnDelay() {
        val root = TimelineItem("root", "Alice", "Hello", "12:00")
        val reply = TimelineItem("child", "Bob", "Hi", "12:01")
        val viewed = mutableListOf<String>()
        var foreground by mutableStateOf(false)
        var thread by mutableStateOf(false)
        var ids by mutableStateOf(mapOf("root" to setOf("mention"), "child" to setOf("reply")))
        val report: (Collection<String>) -> Unit = { viewed.addAll(it) }
        controller.get().setContent {
            val reads = MessageNoticeReads(ids, report)
            val screen = if (thread) AndroidScreen.Thread("Team", root, listOf(reply), InputState(), noticeReads = reads)
                else AndroidScreen.Conversation("team", "Team", "", listOf(root), InputState(), noticeReads = reads)
            AndroidScreens(screen, dark = true, foreground = foreground, dispatch = {}) { _, _ -> }
        }
        ui.onNodeWithTag("timeline-entry-root").assertIsDisplayed()
        ui.mainClock.autoAdvance = false
        advance(800)
        assertTrue(viewed.isEmpty())
        ui.runOnIdle { foreground = true }
        advance(100)
        // 会話に戻ってもメニューで隠れたままなら、通知の既読待ちを再開しない。
        ui.onNodeWithText("Team").performClick()
        advance(800)
        ui.onNodeWithTag("channel-quick-panel").assertIsDisplayed()
        assertTrue(viewed.isEmpty())
        ui.onNode(hasText("Team") and hasAnyAncestor(hasTestTag("channel-quick-panel"))).performClick()
        advance(800)
        assertEquals(listOf("mention"), viewed)
        ui.runOnIdle { ids = mapOf("root" to setOf("reaction"), "child" to setOf("reply")) }
        advance(250)
        ui.runOnIdle { foreground = false }
        advance(500)
        assertEquals(listOf("mention"), viewed)
        ui.runOnIdle { foreground = true }
        advance(800)
        assertEquals(listOf("mention", "reaction"), viewed)
        ui.runOnIdle { thread = true; ids = mapOf("child" to setOf("reply")) }
        advance(600)
        ui.onNodeWithTag("timeline-entry-child").assertIsDisplayed()
        advance(600)
        assertEquals(listOf("mention", "reaction", "reply"), viewed)
    }

    @Test fun aTallParentDoesNotAcknowledgeTheOffscreenReply() {
        val parent = TimelineItem("parent", "Alice", "Long post\n".repeat(60), "12:00")
        var reply by mutableStateOf(TimelineItem("reply", "Bob", "Hi", "12:01", replyTo = ReplyParent(parent)))
        val viewed = mutableListOf<String>()
        val reads = MessageNoticeReads(mapOf("parent" to setOf("like", "boost"), "reply" to setOf("mention")),
            { viewed.addAll(it) }, mapOf("like" to "like", "boost" to "repost"))
        controller.get().setContent {
            AndroidScreens(AndroidScreen.Home(listOf(reply), noticeReads = reads),
                dark = false, foreground = true, dispatch = {}) { _, _ -> }
        }
        ui.onNodeWithTag("timeline-entry-parent").assertIsDisplayed()
        ui.mainClock.autoAdvance = false
        advance(800)
        assertTrue(viewed.isEmpty())
        ui.runOnIdle { reply = reply.copy(replyTo = ReplyParent(parent.copy(reactionCount = 1))) }
        advance(800)
        assertEquals(listOf("like"), viewed)
        ui.runOnIdle { reply = reply.copy(replyTo = ReplyParent(parent.copy(reactionCount = 1, repostCount = 1))) }
        advance(800)
        assertEquals(listOf("like", "boost"), viewed)
        ui.mainClock.autoAdvance = true
        ui.onNodeWithTag("timeline-entry-reply").performScrollTo()
        ui.mainClock.autoAdvance = false
        advance(250)
        assertEquals(listOf("like", "boost"), viewed)
        advance(500)
        assertEquals(listOf("like", "boost", "mention"), viewed)
    }

    @Test fun postDetailReadsOnlyVisibleRowsAndWaitsForNewBoosts() {
        val root = TimelineItem("root", "Alice", "Hello", "12:00")
        val replies = (1..30).map { TimelineItem("child-$it", "Bob", "Reply $it", "12:01") }
        val viewed = mutableListOf<String>()
        val report: (Collection<String>) -> Unit = { viewed.addAll(it) }
        var ids by mutableStateOf(mapOf("root" to setOf("like"), "child-30" to setOf("reply")))
        var foreground by mutableStateOf(false)
        controller.get().setContent {
            val screen = AndroidScreen.Post(root, replies, InputState(), noticeReads = MessageNoticeReads(ids, report))
            AndroidScreens(screen, dark = true, foreground = foreground, dispatch = {}) { _, _ -> }
        }
        ui.onNodeWithTag("timeline-entry-root").assertIsDisplayed()
        ui.mainClock.autoAdvance = false
        advance(600)
        assertTrue(viewed.isEmpty())
        ui.runOnIdle { foreground = true }
        advance(250)
        ui.runOnIdle { ids = ids + ("root" to setOf("like", "boost")) }
        advance(220)
        assertEquals(listOf("like"), viewed)
        advance(300)
        assertEquals(listOf("like", "boost"), viewed)
    }

    @Test fun newPostButtonKeepsCoveringTheFirstRowAfterChangingFeeds() {
        val scroll = HomeScrollState()
        var feed by mutableStateOf("home")
        val viewed = mutableListOf<String>()
        controller.get().setContent {
            val posts = (1..12).map { TimelineItem("$feed-$it", "Alice", "Post $it", "12:00") }
            val reads = MessageNoticeReads(mapOf("$feed-1" to setOf("$feed-covered"), "$feed-3" to setOf("$feed-visible")),
                { viewed.addAll(it) })
            AndroidScreens(AndroidScreen.Home(posts, timeline = feed, newNoteCount = 1, noticeReads = reads),
                dark = true, foreground = true, language = "ja", homeScroll = feed to scroll.open("me", feed),
                homeHeader = scroll.header("me", feed), dispatch = {
                    if (it is AndroidUiAction.SelectTimeline) feed = it.id
                }) { _, _ -> }
        }
        ui.onNodeWithTag("timeline-entry-home-3").assertIsDisplayed()
        advance(600)
        assertEquals(listOf("home-visible"), viewed)
        ui.onNodeWithText("ローカル").performClick()
        ui.onNodeWithTag("timeline-entry-local-3").assertIsDisplayed()
        advance(600)
        assertEquals(listOf("home-visible", "local-visible"), viewed)
    }
}
