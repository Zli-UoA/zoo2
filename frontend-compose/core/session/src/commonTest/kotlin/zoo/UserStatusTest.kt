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
    fun oneClockClearsAtTheNearestExpiry() = runTest {
        val rows = MutableStateFlow(listOf(user("a", "🍱", "昼休み", "2026-12-27 03:10:00+00")))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, now = { base + testScheduler.currentTime })
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        assertEquals("昼休み", clock.statuses.value["a"]?.text)
        advanceTimeBy(10 * 60_000 + 1)
        assertNull(clock.statuses.value["a"])
    }

    private class SavedStatus(scope: kotlinx.coroutines.CoroutineScope, before: Row) {
        val rows = MutableStateFlow(listOf(before))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), scope, now = { 0L })
        val own get() = clock.statuses.value["me"]
    }

    @Test
    fun savedValueShowsUntilTheShapeDeliversIt() = runTest {
        val state = SavedStatus(backgroundScope, user("me", "", "会議中", null))
        backgroundScope.launch { state.clock.statuses.collect {} }
        state.clock.saved(UserStatus("🏠", "在宅"), UserStatus("", "会議中"))
        runCurrent()
        assertEquals("在宅", state.own?.text)
        state.rows.value = listOf(user("me", "🏠", "在宅", null))
        runCurrent()
        // 名簿が追いついたあとは、別の端末での変更を名簿から反映する。
        state.rows.value = listOf(user("me", "", "外出中", null))
        runCurrent()
        assertEquals("外出中", state.own?.text)
    }

    @Test
    fun anotherDeviceChangingTheValueFirstWinsOverTheSavedResponse() = runTest {
        val state = SavedStatus(backgroundScope, user("me", "", "会議中", null))
        backgroundScope.launch { state.clock.statuses.collect {} }
        state.clock.saved(UserStatus("🏠", "在宅"), UserStatus("", "会議中"))
        runCurrent()
        // 保存した値が届く前に、名簿が保存前の値から別の値（別の端末・清掃）に変わった。
        state.rows.value = listOf(user("me", "🚃", "移動中", null))
        runCurrent()
        assertEquals("移動中", state.own?.text)
        state.rows.value = listOf(user("me", "", "", null))
        runCurrent()
        assertNull(state.own)
    }

    @Test
    fun consecutiveSavesKeepTheLaterOneWhenAnEarlierOneArrives() = runTest {
        val state = SavedStatus(backgroundScope, user("me", "", "A", null))
        backgroundScope.launch { state.clock.statuses.collect {} }
        // A のまま B、C と続けて保存する（2 回目の保存前の名簿もまだ A）。
        state.clock.saved(UserStatus("", "B"), UserStatus("", "A"))
        state.clock.saved(UserStatus("", "C"), UserStatus("", "A"))
        runCurrent()
        assertEquals("C", state.own?.text)
        // 先の保存（B）が届いても、後の保存（C）を表示し続ける。
        state.rows.value = listOf(user("me", "", "B", null))
        runCurrent()
        assertEquals("C", state.own?.text)
        state.rows.value = listOf(user("me", "", "C", null))
        runCurrent()
        assertEquals("C", state.own?.text)
        // 最後の保存が届いた後は、別の端末での変更を名簿から反映する。
        state.rows.value = listOf(user("me", "", "D", null))
        runCurrent()
        assertEquals("D", state.own?.text)
    }

    @Test
    fun pendingStatusesFollowTheWebRule() {
        val (a, b, c, d) = listOf("A", "B", "C", "D").map { UserStatus("", it) }
        val pending = PendingStatuses(a, listOf(b, c))
        assertSame(pending, pending.settle(a))
        val afterB = assertNotNull(pending.settle(b))
        assertEquals(listOf(c), afterB.saved)
        assertSame(afterB, afterB.settle(b))
        assertNull(afterB.settle(c))
        // 保存前の値ともどの応答とも違う値（別の端末・清掃）は、残りをすべて捨てる。
        assertNull(pending.settle(d))
        assertNull(afterB.settle(a))
        assertNull(PendingStatuses(null, listOf(b)).settle(UserStatus.Empty))
    }

    @Test
    fun clearingAndResavingTheSameValueFollowTheShape() = runTest {
        val state = SavedStatus(backgroundScope, user("me", "🍱", "昼休み", null))
        backgroundScope.launch { state.clock.statuses.collect {} }
        // 解除は名簿に届くまで空として出す。
        state.clock.saved(UserStatus.Empty, UserStatus("🍱", "昼休み"))
        runCurrent()
        assertNull(state.own)
        state.rows.value = listOf(user("me", "", "", null))
        runCurrent()
        assertNull(state.own)

        // 保存前と同じ値を保存した場合は、すぐ名簿に戻す（以後の別端末の変更を隠さない）。
        state.clock.saved(UserStatus.Empty, UserStatus.Empty)
        runCurrent()
        state.rows.value = listOf(user("me", "", "外出中", null))
        runCurrent()
        assertEquals("外出中", state.own?.text)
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
