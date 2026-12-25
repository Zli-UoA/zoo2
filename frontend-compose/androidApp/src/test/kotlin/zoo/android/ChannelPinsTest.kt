package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import zoo.json

class ChannelPinsTest {
    @Test
    fun writeResponseIsReadInPositionOrderWithoutArchivedPinsAndSurvivesTheCache() {
        val response = json.parseToJsonElement(
            """{"data":{"version":7,"pin":{},"pins":[
              {"channel_id":"c2","position":1,"archived":false},
              {"channel_id":"c3","position":2,"archived":true},
              {"channel_id":"c1","position":0}
            ]}}""",
        )
        val state = channelPinState(response)
        assertEquals(ChannelPinState(listOf("c1", "c2"), 7), state)
        assertEquals(state, decodeChannelPinCache(encodeChannelPinCache(state!!)))
        assertNull(decodeChannelPinCache("""{"pins":["c1"]}"""))
    }

    @Test
    fun pendingPinIsAppendedAndPendingUnpinIsHiddenBeforeTheServerAnswers() {
        val shown = pinsWithPending(
            listOf("c1", "c2"),
            listOf(PendingPin("c3", true), PendingPin("c1", false), PendingPin("c3", false), PendingPin("c3", true)),
        )
        assertEquals(listOf("c2", "c3"), shown)
    }
}
