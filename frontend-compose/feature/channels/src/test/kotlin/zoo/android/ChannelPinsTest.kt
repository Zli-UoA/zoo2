package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import zoo.ChannelPinState
import zoo.PendingPin
import zoo.channelPinState
import zoo.decodeChannelPinCache
import zoo.encodeChannelPinCache
import zoo.pinsWithPending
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
    fun pendingOperationsAreAppliedInOrderBeforeTheServerAnswers() {
        val confirmed = listOf("c1", "c2")
        // ピン留めは末尾に足し、解除はすぐ外す。ピン済みへのピン留めは位置を保つ。
        assertEquals(
            listOf("c1", "c3"),
            pinsWithPending(confirmed, listOf(PendingPin(1, "c3", true), PendingPin(2, "c2", false), PendingPin(3, "c1", true))),
        )
        // 解除してからピン留めし直すと、サーバーと同じく末尾に移る。
        assertEquals(listOf("c2", "c1"), pinsWithPending(confirmed, listOf(PendingPin(1, "c1", false), PendingPin(2, "c1", true))))
    }
}
