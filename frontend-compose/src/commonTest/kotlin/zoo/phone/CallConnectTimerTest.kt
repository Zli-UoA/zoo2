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
    @Test fun skipsAloneSfuAndLeavingBeforeRoomState() {
        timer.start(); assertNull(timer.abandon())
        timer.start(); timer.roomState(0, "mesh"); assertNull(timer.connected())
        timer.start(); timer.roomState(3, "sfu"); assertNull(timer.connected())
        // 開始前は何もしない
        assertNull(CallConnectTimer { 0 }.also { it.roomState(1, "mesh") }.failed())
    }
    @Test fun abandonBeforeRoomStateEndsWithoutSending() {
        timer.start()
        assertNull(timer.abandon())
        // 抜けた後に届いた room_state や接続では何もしない
        timer.roomState(1, "mesh")
        assertNull(timer.connected()); assertNull(timer.failed()); assertNull(timer.abandon())
    }
    @Test fun cancelEndsWithoutSending() {
        timer.start(); timer.roomState(1, "mesh")
        timer.cancel()
        assertNull(timer.connected()); assertNull(timer.failed()); assertNull(timer.abandon())
        // 次の入室は測れる
        timer.start(); timer.roomState(1, "mesh")
        assertEquals("connected", timer.connected()?.outcome)
    }
    @Test fun startDiscardsThePreviousJoin() {
        timer.start(); now = 100; timer.roomState(1, "mesh"); timer.media()
        now = 1_000; timer.start()
        now = 1_200; timer.roomState(1, "mesh")
        val report = assertNotNull(timer.failed())
        assertEquals(200, report.roomStateMs); assertNull(report.mediaMs)
    }
    @Test fun bodyOmitsMissingValues() {
        assertEquals("""{"events":[{"kind":"call_connect","platform":"android","mode":"mesh","outcome":"abandoned","room_state_ms":10,"peers":1}]}""",
            CallConnectReport("mesh", "abandoned", roomStateMs = 10, peers = 1).toTelemetryBody().toString())
        assertEquals("relay", callCandidateType("relay"))
        assertEquals("unknown", callCandidateType(null))
        assertEquals("unknown", callCandidateType("mdns"))
    }
}
