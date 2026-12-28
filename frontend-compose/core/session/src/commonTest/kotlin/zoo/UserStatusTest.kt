package zoo

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.datetime.TimeZone
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class UserStatusTest {
    // 2026-12-27T03:00:00Z
    private val base = 1_798_340_400_000L

    private fun user(id: String, emoji: String, text: String, expires: String?) =
        obj("id" to id, "status_emoji" to emoji, "status_text" to text, "status_expires_at" to expires)

    @Test
    fun shapeRowsAreEmptyFromTheirExpiryEvenBeforeServerCleanup() {
        val rows = listOf(
            user("a", "🍱", "昼休み", "2026-12-27 03:15:00+00"),
            user("b", ":lunch:", "", "2026-12-27T04:00:00Z"),
            user("c", "", "外出中\n戻ります", null),
            user("d", "", "", null),
        )
        val before = liveUserStatuses(rows, base)
        assertEquals(UserStatus("🍱", "昼休み", base + 15 * 60_000), before["a"])
        assertEquals(":lunch:", before["b"]?.emoji)
        assertEquals("外出中 戻ります", before["c"]?.text)
        assertNull(before["d"])
        assertEquals(base + 15 * 60_000, before.nextExpiry)

        val atExpiry = liveUserStatuses(rows, base + 15 * 60_000)
        assertNull(atExpiry["a"])
        assertEquals(base + 60 * 60_000, atExpiry.nextExpiry)
    }

    @Test
    fun oneClockClearsAtTheNearestExpiryAndKeepsTheSavedValueUntilTheShapeMatches() = runTest {
        val rows = MutableStateFlow(listOf(user("a", "🍱", "昼休み", "2026-12-27 03:10:00+00"), user("me", "", "", null)))
        val resumes = MutableStateFlow(0)
        val clock = UserStatusClock(rows, "me", resumes, backgroundScope, now = { base + testScheduler.currentTime })
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        assertEquals("昼休み", clock.statuses.value["a"]?.text)

        advanceTimeBy(10 * 60_000 + 1)
        assertNull(clock.statuses.value["a"])

        val saved = UserStatus("🏠", "在宅", null)
        clock.saved(saved)
        runCurrent()
        assertEquals(saved, clock.statuses.value["me"])
        rows.value = listOf(user("me", "🏠", "在宅", null))
        runCurrent()
        // 名簿が追いついたあとは、別の端末での変更を名簿から反映する。
        rows.value = listOf(user("me", "", "会議中", null))
        runCurrent()
        assertEquals("会議中", clock.statuses.value["me"]?.text)
    }

    @Test
    fun draftLimitsScalarsAndSendsAllThreeFields() {
        val zone = TimeZone.of("Asia/Tokyo")
        assertFalse(StatusDraft("", "😀".repeat(100), StatusExpiry.Never).tooLong)
        assertTrue(StatusDraft("", "a".repeat(101), StatusExpiry.Never).tooLong)

        // 東京の 12:00 に「今日の終わり」を選ぶと、東京の翌 0 時（15:00Z）まで。
        val today = StatusDraft("🍱", " 昼休み ", StatusExpiry.Today).status(base, UserStatus.Empty, zone)
        assertEquals(UserStatus("🍱", "昼休み", base + 12 * 3_600_000), today)
        assertEquals(JsonPrimitive("2026-12-27T15:00:00Z"), today.payload()["status_expires_at"])

        val cleared = StatusDraft("", " ", StatusExpiry.Hour).status(base, UserStatus.Empty, zone).payload()
        assertEquals<Map<String, kotlinx.serialization.json.JsonElement>>(mapOf("status_text" to JsonPrimitive(""), "status_emoji" to JsonPrimitive(""), "status_expires_at" to JsonNull), cleared)

        val current = UserStatus("🍱", "昼休み", base - 1)
        assertFalse(StatusDraft.from(current).canSave(base, current, zone))
        assertEquals(StatusExpiry.entries - StatusExpiry.Keep, StatusExpiry.options(UserStatus("", "x")))
    }
}
