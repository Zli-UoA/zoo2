package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.serialization.json.Json
import zoo.obj

class RestoredSendsTest {
    @Test
    fun statusesAreReadFromTheDataEnvelope() {
        val response = Json.parseToJsonElement(
            """{"data":{"items":{"a":{"status":"ok","attachments":[]},"b":{"status":"deleted"},"c":{"status":"unavailable"}}}}""")
        assertEquals(mapOf("a" to "ok", "b" to "deleted", "c" to "unavailable"), resolvedSendStatuses(response))
    }

    @Test
    fun aResponseWithoutTheEnvelopeIsNotTreatedAsAnswered() {
        assertNull(resolvedSendStatuses(Json.parseToJsonElement("""{"items":{"a":{"status":"ok"}}}""")))
    }

    @Test
    fun unavailableMeansUndeliveredOnlyWhileAMember() {
        assertEquals(RestoredSendOutcome.Delivered, restoredSendOutcome("ok", member = false))
        assertEquals(RestoredSendOutcome.Delivered, restoredSendOutcome("deleted", member = true))
        assertEquals(RestoredSendOutcome.NotDelivered, restoredSendOutcome("unavailable", member = true))
        assertEquals(RestoredSendOutcome.Undetermined, restoredSendOutcome("unavailable", member = false))
        assertEquals(RestoredSendOutcome.Undetermined, restoredSendOutcome(null, member = true))
    }

    @Test
    fun aSlashCommandIsNeverJudgedUndeliveredByItsMessageId() {
        assertEquals(RestoredSendOutcome.Delivered, restoredSendOutcome("ok", member = true, command = true))
        assertEquals(RestoredSendOutcome.Unconfirmable, restoredSendOutcome("unavailable", member = true, command = true))
        assertEquals(RestoredSendOutcome.Unconfirmable, restoredSendOutcome("unavailable", member = false, command = true))
        assertEquals(RestoredSendOutcome.Unconfirmable, restoredSendOutcome(null, member = true, command = true))
    }

    @Test
    fun membershipIsUnknownUntilTheCurrentConnectionHasSynced() {
        assertNull(syncedJoinedChannels(null, "me"))
        val rows = listOf(
            obj("user_id" to "me", "channel_id" to "joined"),
            obj("user_id" to "other", "channel_id" to "elsewhere"),
        )
        assertEquals(setOf("joined"), syncedJoinedChannels(rows, "me"))
        assertEquals(emptySet(), syncedJoinedChannels(emptyList(), "me"))
    }
}
