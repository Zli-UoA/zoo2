package zoo.android

import android.app.Activity
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import java.time.LocalDate
import java.time.ZoneId
import kotlin.test.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.ui.*
import zoo.domain.ChannelPolicy
import zoo.domain.ConversationTarget

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PrepareConversationTest {
    @Test fun archivedThreadKeepsItsRepliesAndOnlyItsOwnPendingSendUntilAccessEnds() {
        val root = TimelineItem("parent", "me", "親", "")
        val reply = TimelineItem("reply", "me", "返信", "")
        val pending = TimelineItem("pending", "me", "送信待ち", "")
        val saved = AndroidScreen.Thread("チャンネル", root, listOf(reply), InputState())
        val target = ConversationTarget("visit", "room", root.id)
        val archived = ChannelPolicy(deleted = false, archived = true, encrypted = false,
            managersOnly = false, manager = false)
        val outbox = mapOf("room" to listOf(root), "room:parent" to listOf(pending))
        fun restore(policy: ChannelPolicy?, member: Boolean = true) =
            saved.restoreConversation(target, member, policy, resolvingReply = false,
                input = { InputState(canSend = policy?.canPost(member) == true) },
                outgoingFor = { outbox[it].orEmpty() })
        val screen = assertIs<AndroidScreen.Thread>(restore(archived))
        assertEquals(listOf(reply, pending), screen.replies)
        assertFalse((screen.input as InputState).canSend)
        assertNull(restore(archived, member = false))
        assertNull(restore(archived.copy(deleted = true)))
        assertNull(restore(null))
    }

    private val first = item("first", 1)
    private val second = item("second", 2)
    private val reply = item("reply", 3, "second")

    private fun item(id: String, minute: Int, parent: String? = null) = obj(
        "id" to id, "channel_id" to "room", "user_id" to "peer", "content" to "message $id",
        "created_at" to "2026-12-01T00:0${minute}:00Z", "parent_id" to parent,
    )

    private val appearance = ConversationAppearance(
        "https://zoo.test", "me", "ja", ZoneId.of("UTC") to LocalDate.of(2026, 12, 1), { it },
        ConversationRowMapper(emptyMap(), true, "unknown") { parse ->
            TimelineEntryMapper("https://zoo.test", "me",
                androidTimestampFormatter("HH:mm", "ja", parse, ZoneId.of("UTC")), { it }, mediaName = { "file" })
        }, false, true, emptySet(), null,
    )

    private fun TestScope.batch(vararg rows: Row): MessageBatch {
        val config = zoo.Config("https://zoo.test", "/api/shapes", "me", false)
        val http = HttpClient(MockEngine { error("表示の準備からは通信しない") })
        val platform = testAndroidPlatform(Robolectric.buildActivity(Activity::class.java).setup().get(), http, config)
        val table = ElectricTable("messages", config, platform, http, backgroundScope, synchronize = false,
            onDemand = true, initialRows = rows.toList(), initialCachedPage = PageState(loaded = true))
        return try { table.messageBatch.value } finally { table.close(); http.close() }
    }

    private fun prepare(batch: MessageBatch, thread: String? = null, saved: ConversationRestore? = null,
        pending: List<TimelineItem> = emptyList(), headings: DisplaySources<ConversationHeading>? = null,
    ): PrepareConversation {
        val window = ConversationWindow(thread, saved ?: ConversationRestore(null), null, null, null, unreadOpen = false, savedBase = saved != null,
            fromDisk = false, focus = null, online = true, liveFocusCovered = false, cachedFocusCovered = false,
            viewport = saved?.saved?.viewport)
        val read = ChannelReadPosition(checkNotNull(timestampMillis(first.text("created_at"))), true)
        return PrepareConversation(batch, window, appearance, read, pending, null, true, false, false, headings)
    }

    @Test fun theTitleAndBodyChangeTogetherInEitherOrderIncludingAConfirmedEmptyPage() = runTest {
        val old = ConversationHeading("以前", "旧説明", "", "3")
        val new = ConversationHeading("現在", "新説明", "", "2")
        val saved = DisplaySources(saved = old)
        val checked = DisplaySources(saved = old, current = new)
        val prior = batch(first)
        val previous = prepare(prior, headings = saved).prepare(null)
        for (rows in listOf(listOf(second), emptyList())) {
            val snapshot = MessageBatch(1, 7, rows, rows, mapOf(PageScope.Main to PageState(loaded = true)), null, emptyMap())
            for (firstHeader in listOf(true, false)) {
                val partial = if (firstHeader) prepare(prior, headings = checked) else prepare(snapshot, headings = saved)
                val waiting = partial.prepare(previous)
                assertEquals("以前", waiting.heading?.title)
                assertEquals(listOf("first"), waiting.entries.map { it.id })
                val done = prepare(snapshot, headings = checked).prepare(waiting)
                assertEquals("現在", done.heading?.title)
                assertEquals(rows.map { it.text("id") }, done.entries.map { it.id })
                val retry = prepare(MessageBatch(2, 8, emptyList(), emptyList(), emptyMap(), null, emptyMap(), false),
                    headings = DisplaySources(saved = new)).prepare(done)
                assertSame(done, retry)
            }
        }
    }

    @Test fun aLateRestoreCanPairWithThePreviousHeaderButNeverUndoesADeletion() = runTest {
        val old = ConversationHeading("以前", "", "", null)
        val new = ConversationHeading("現在", "", "", null)
        val restored = ConversationRestore(SavedConversation("", null, ConversationSlot.Main, 1), listOf(first))
        val window = ConversationWindow(null, restored, null, null, null, unreadOpen = false, savedBase = false,
            fromDisk = false, focus = null, online = true, liveFocusCovered = false, cachedFocusCovered = false, viewport = null)
        fun input(rows: List<Row>, current: Boolean): PrepareConversation {
            val batch = MessageBatch(1, 2, rows, rows, mapOf(PageScope.Main to PageState(loaded = true)), null, emptyMap())
            val headings = DisplaySources(saved = old, current = new.takeIf { current })
            return PrepareConversation(batch, window, appearance, null, emptyList(), null, false, false, false, headings)
        }
        val saved = input(listOf(second), false).prepare(null)
        assertEquals("以前", saved.heading?.title)
        assertEquals(listOf("first"), saved.entries.map { it.id })
        val fresh = input(listOf(second), true).prepare(saved)
        assertEquals(listOf("second"), fresh.entries.map { it.id })
        val tombstone = JsonObject(first + obj("deleted_at" to "2026-12-01T01:00:00Z"))
        val removed = input(listOf(tombstone), false).prepare(saved)
        assertNull(removed.item("first"))
        val later = input(emptyList(), true).prepare(removed)
        assertEquals("現在", later.heading?.title)
        assertTrue(later.isEmpty)
    }

    @Test fun theRestoredAnchorStaysWithItsBodyAndLaterUpdatesReuseTheOtherRow() = runTest {
        val position = ConversationViewport("first", 17, false)
        val initial = appearance.plain.prepare(listOf(first, second))
        val saved = ConversationRestore(SavedConversation("", position, ConversationSlot.Main, 1),
            listOf(first, second), prepared = initial)
        val pending = TimelineItem("pending", "me", "sending", "", delivery = EntryDelivery.Sending)
        val restored = prepare(batch(second, reply, first), saved = saved, pending = listOf(pending)).prepare(null)
        assertEquals(position, restored.window.viewport)
        assertSame(initial.find(appearance.plain, first), restored.prepared.find(appearance.plain, first))
        assertEquals(listOf("first", "second", "pending"), restored.entries.map { it.id })
        assertEquals("messages.new", restored.item("second")?.unreadDivider)
        assertNull(restored.confirmedTime("pending"))
        assertNull(restored.confirmedTime("reply"))

        val changed = JsonObject(second + obj("content" to "updated"))
        val updated = prepare(batch(changed, first, reply), pending = listOf(pending)).prepare(restored)
        assertSame(restored.indexById, updated.indexById)
        assertSame(restored.item("first"), updated.item("first"))
        assertEquals("updated", updated.item("second")?.body)
        assertEquals("00:02", updated.item("second")?.time)
        assertEquals("second", updated.changed.single().preview?.key?.second)
    }

    @Test fun leavingTheSavedRangeUsesTheLatestReceivedRowsWithoutWaitingForAnotherSync() = runTest {
        val saved = ConversationRestore(SavedConversation("", ConversationViewport("first", 17, false),
            ConversationSlot.Main, 1), listOf(first))
        val useSaved = MutableStateFlow(true)
        val seen = mutableListOf<List<String>>()
        baseConversationWindows(MutableStateFlow(batch(second, reply)), MutableStateFlow(saved), useSaved,
            thread = null, parent = null, online = true).take(2).collect { (latest, window) ->
            val body = PrepareConversation(latest, window, appearance, null, emptyList(), null,
                writable = true, knownRoot = false, failed = false).prepare(null)
            seen += body.entries.map { it.id }
            useSaved.value = false
        }
        assertEquals(listOf(listOf("first"), listOf("second")), seen)
    }

    @Test fun deletingAParentKeepsOnlyItsOwnRepliesAndMakesThemReadOnly() = runTest {
        val unrelated = item("other-reply", 4, "first")
        val thread = prepare(batch(first, second, unrelated, reply), "second").prepare(null)
        assertTrue(thread.hasThreadRoot)
        assertEquals("second", thread.threadRoot?.id)
        assertTrue(thread.entries.single().canReact)

        val removed = JsonObject(second + obj("deleted_at" to "2026-12-15T00:00:00Z"))
        val after = prepare(batch(first, removed, unrelated, reply), "second").prepare(thread)
        assertTrue(after.deletedRoot)
        assertFalse(after.hasThreadRoot)
        assertNull(after.item("second"))
        assertNull(after.confirmedTime("second"))
        val only = after.entries.single()
        assertEquals("reply", only.id)
        assertFalse(only.editable || only.canReact || only.canRepost)
    }
}
