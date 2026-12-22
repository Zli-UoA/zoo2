package zoo.phone

import kotlin.test.*

class CallConnectTimerTest {
    private var now = 0L
    private val timer = CallConnectTimer { now }

    @Test fun connectedMeasuresFromJoinAndRoomState() {
        now = 1_000; timer.start()
        now = 1_120; timer.media()
        now = 1_340; timer.roomState(2, "mesh")
        now = 3_160
        assertEquals(CallConnectReport("mesh", "connected", mediaMs = 120, roomStateMs = 340, connectedMs = 1_820, peers = 2), timer.connected())
        // 1 入室で 1 回だけ
        assertNull(timer.connected()); assertNull(timer.failed()); assertNull(timer.abandon())
    }
    @Test fun failedAndAbandonedBeforeConnecting() {
        timer.start(); now = 50; timer.roomState(1, "mesh")
        assertEquals(CallConnectReport("mesh", "failed", roomStateMs = 50, peers = 1), timer.failed())
        timer.start(); now = 80; timer.roomState(1, "mesh"); timer.media()
        assertEquals("abandoned", timer.abandon()?.outcome)
    }
}
