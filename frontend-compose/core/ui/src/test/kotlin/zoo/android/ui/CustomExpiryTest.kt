package zoo.android.ui

import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import org.junit.Test
import org.junit.Assert.assertEquals

/** ステータスの「日時を指定」で選んだ現地日時の時刻（docs/user-status.md）。 */
class CustomExpiryTest {
    private val newYork = ZoneId.of("America/New_York")

    @Test
    fun aRepeatedLocalTimeAtTheEndOfDaylightSavingUsesTheOneStillAhead() {
        // 2026/11/1 2:00（夏時間）に 1:00（標準時）へ戻る。標準時の 1:10 に、当日の 1:30 を選ぶ。
        val now = Instant.parse("2026-11-01T06:10:00Z").toEpochMilli()
        val chosen = customExpiryAt(LocalDateTime.of(2026, 11, 1, 1, 30), newYork, now)
        assertEquals(Instant.parse("2026-11-01T06:30:00Z").toEpochMilli(), chosen)
    }

    @Test
    fun beforeTheRepeatTheEarlierOccurrenceIsUsed() {
        // 夏時間の 0:50 なら、先に来る夏時間の 1:30 を使う。
        val now = Instant.parse("2026-11-01T04:50:00Z").toEpochMilli()
        val chosen = customExpiryAt(LocalDateTime.of(2026, 11, 1, 1, 30), newYork, now)
        assertEquals(Instant.parse("2026-11-01T05:30:00Z").toEpochMilli(), chosen)
    }

    @Test
    fun aMissingLocalTimeAtTheStartOfDaylightSavingMovesLater() {
        // 2026/3/8 2:00 は存在しない（3:00 になる）。2:30 は夏時間の 3:30 にする。
        val now = Instant.parse("2026-03-08T05:00:00Z").toEpochMilli()
        val chosen = customExpiryAt(LocalDateTime.of(2026, 3, 8, 2, 30), newYork, now)
        assertEquals(Instant.parse("2026-03-08T07:30:00Z").toEpochMilli(), chosen)
    }
}
