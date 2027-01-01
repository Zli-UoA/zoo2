package zoo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.datetime.LocalDate

class OmikujiTest {
    @Test fun matchesTheSharedVectors() {
        assertEquals(4117432265u, Omikuji.hash("00000000-0000-0000-0000-000000000001:2027"))
        assertEquals(
            OmikujiRank.Kichi,
            Omikuji.rank("00000000-0000-0000-0000-000000000001", 2027),
        )
        assertEquals(OmikujiRank.Daikichi, Omikuji.rank("alice", 2027))
        assertEquals(OmikujiRank.Daikyo, Omikuji.rank("bob", 2027))
        assertEquals(OmikujiRank.Suekichi, Omikuji.rank("bob", 2026))
    }

    @Test fun isOnlyAvailableOnNewYearsDay() {
        assertNull(Omikuji.newYear(LocalDate(2026, 12, 31)))
        assertEquals(2027, Omikuji.newYear(LocalDate(2027, 1, 1)))
        assertNull(Omikuji.newYear(LocalDate(2027, 1, 2)))
    }

    @Test fun opensAutomaticallyOnlyOncePerYear() {
        assertTrue(Omikuji.shouldAutoOpen(2027, null))
        assertTrue(Omikuji.shouldAutoOpen(2027, "2026"))
        assertFalse(Omikuji.shouldAutoOpen(2027, "2027"))
        assertFalse(Omikuji.shouldAutoOpen(null, null))
    }
}
