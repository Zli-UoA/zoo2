package zoo.android

import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import zoo.android.ui.EntryDelivery
import zoo.android.ui.TimelineItem
import zoo.android.ui.unreadPositionPending
import zoo.ChannelReadPosition
import zoo.PageState
import zoo.timestampMillis

class ConversationDividersTest {
    @Test
    fun readStateArrivingBeforeTheLatestPageDoesNotSettleTheVisit() {
        assertTrue(unreadPositionPending(online = true, positioned = false,
            latestPageReady = false, awaitingReadPosition = false))
        assertFalse(unreadPositionPending(online = false, positioned = false,
            latestPageReady = false, awaitingReadPosition = false))
    }

    @Test
    fun theNewReadBoundaryFindsTheFirstUnreadRowEvenWhenTheSavedTimestampWasCorrected() {
        val readTime = "2026-11-01T23:59:00+09:00"
        val position = ChannelReadPosition(checkNotNull(timestampMillis(readTime)), true)
        fun row(id: String, time: String) = zoo.obj("id" to id, "user_id" to "peer", "created_at" to time)
        val read = row("read", readTime)
        val old = row("unread", readTime)
        val source = ConversationRowMapper(emptyMap(), true, "不明") { parse ->
            TimelineEntryMapper("https://zoo.example", "me", androidTimestampFormatter("HH:mm", "ja", parse),
                { "" }, mediaName = { "画像" })
        }
        val saved = source.prepare(listOf(read, old))
        val corrected = "2026-11-02T00:00:00+09:00"
        val unread = firstUnreadRow(sequenceOf(read, row("unread", corrected)), position, "me", saved.timestamps)
        assertEquals("unread", unread)

        val cache = ConversationDividers(ZoneId.of("Asia/Tokyo"), { it.take(10) }, "新着")
        val entries = listOf(read, old).map { checkNotNull(saved.find(source, it)) }
        cache.applyTo(entries, null, saved.timestamps)
        val updated = cache.applyTo(listOf(entries.first(), entries.last().copy(createdAt = corrected)),
            unread, saved.timestamps)
        assertEquals("2026-11-02", updated.last().dateDivider)
        assertEquals("新着", updated.last().unreadDivider)
    }

    @Test
    fun unreadStartRequiresCoverageOfTheReadBoundaryOrTheBeginningOfHistory() {
        val timestamp = "2026-11-01T15:00:00Z"
        val page = PageState(loaded = true, hasOlder = true, oldest = timestamp to "oldest")
        val covered = ChannelReadPosition(checkNotNull(timestampMillis(timestamp)), true)
        val older = covered.copy(timestamp = covered.timestamp - 1)
        assertTrue(unreadHistoryOutsideWindow(null, covered))
        assertTrue(unreadHistoryOutsideWindow(PageState(), covered))
        assertFalse(unreadHistoryOutsideWindow(null, covered.copy(hasUnread = false)))
        assertFalse(unreadHistoryOutsideWindow(page, covered))
        assertTrue(unreadHistoryOutsideWindow(page, older))
        assertTrue(unreadHistoryOutsideWindow(page, older.copy(timestamp = Long.MIN_VALUE)))
        assertFalse(unreadHistoryOutsideWindow(page.copy(hasOlder = false), older))
    }

    @Test
    fun groupsMessagesByLocalDateAndKeepsTheUnreadMessageKey() {
        val entries = listOf("one" to "14:59:00", "two" to "15:00:00", "three" to "20:00:00").map { (id, time) ->
            TimelineItem(id, "Author", "Body", "", createdAt = "2026-11-01T${time}Z")
        }
        fun localDay(timestamp: String) =
            Instant.parse(timestamp).atZone(ZoneId.of("Asia/Tokyo")).toLocalDate().toString()

        val decorated = withConversationDividers(entries, "two", ZoneId.of("Asia/Tokyo"), ::localDay, "New messages")

        assertEquals(entries.map { it.entryKey }, decorated.map { it.entryKey })
        assertEquals(listOf("2026-11-01", "2026-11-02", null), decorated.map { it.dateDivider })
        assertEquals(listOf(null, "New messages", null), decorated.map { it.unreadDivider })

        // 同じ行でも時間帯・日付・言語が変われば、前の「今日」や未読ラベルを使わない。
        val utc = ConversationDividers(ZoneId.of("UTC"), { "昨日" }, "新着")
            .applyTo(decorated, "two")
        assertEquals(listOf("昨日", null, null), utc.map { it.dateDivider })
        assertEquals(listOf(null, "新着", null), utc.map { it.unreadDivider })
    }

    @Test
    fun revisitingAfterAnUpdateKeepsTheNewBodyAndRecomputesOnlyAffectedBoundaries() {
        val zone = ZoneId.of("UTC")
        val labels = mutableListOf<String>()
        val cache = ConversationDividers(zone, { labels.add(it); it.take(10) }, "New")
        fun row(id: String, day: Int, minute: Int) = TimelineItem(
            id, "Author", "Body", "", authorId = "u", createdAt = "2026-11-0${day}T12:0${minute}:00Z",
        )
        val a = row("a", 1, 1)
        val b = row("b", 1, 2)
        val c = row("c", 2, 0)
        val d = row("d", 2, 1)
        val original = listOf(a, b, c, d)
        cache.applyTo(original, "b")
        labels.clear()
        val changed = cache.applyTo(listOf(a, b.copy(body = "Edited", reactionCount = 1), c, d), "b")
        assertEquals("Edited", changed[1].body)
        assertEquals(1L, changed[1].reactionCount)
        assertTrue(labels.isEmpty())

        val earlier = row("older", 1, 0)
        val prepended = cache.applyTo(listOf(earlier) + original, "d")
        assertEquals(listOf(earlier.createdAt), labels)
        assertEquals(listOf("a", "b"), prepended.filter { it.continuesGroup }.map { it.id })
        assertEquals("New", prepended.last().unreadDivider)
        labels.clear()
        val reordered = cache.applyTo(listOf(c, d, a, b), null)
        assertEquals(listOf("2026-11-02", null, "2026-11-01", null), reordered.map { it.dateDivider })
        assertEquals(listOf("d", "b"), reordered.filter { it.continuesGroup }.map { it.id })
        val shortened = cache.applyTo(listOf(d, a, b.copy(divider = "Encryption")), null)
        assertEquals(listOf("2026-11-02", "2026-11-01", null), shortened.map { it.dateDivider })
        assertFalse(shortened.last().continuesGroup)
        val changedTime = cache.applyTo(listOf(d, row("a", 2, 2), b), null)
        assertEquals(listOf("2026-11-02", null, "2026-11-01"), changedTime.map { it.dateDivider })
        assertTrue(changedTime[1].continuesGroup)
    }

    @Test
    fun onlyAdjacentPostsByTheSameAuthorContinueAcrossAnInclusiveFiveMinuteGap() {
        val times = listOf(
            "14:48:00", "14:53:00", "14:58:01", "14:59:00", "15:00:00",
            "15:01:00", "15:02:00", "15:03:00", "15:04:00", "15:03:59",
        )
        val entries = times.mapIndexed { index, time ->
            TimelineItem(
                index.toString(), "Same display name", "Body", "",
                createdAt = "2026-11-01T${time}Z",
                authorId = if (index in 3..4) "different-author-with-same-display-name" else "author",
                divider = "Encryption".takeIf { index == 7 },
                delivery = EntryDelivery.Sending.takeIf { index == 8 },
            )
        }
        fun localDay(timestamp: String) =
            Instant.parse(timestamp).atZone(ZoneId.of("Asia/Tokyo")).toLocalDate().toString()

        val decorated = withConversationDividers(entries, "6", ZoneId.of("Asia/Tokyo"), ::localDay, "New messages")

        assertEquals(listOf("1", "8"), decorated.filter { it.continuesGroup }.map { it.id })
    }
}
