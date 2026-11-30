package zoo.android.phone

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.Test
import zoo.obj

class NativePhoneMediaTest {
    @Test fun convertsStunAndAuthenticatedTurnFromTheSignalingApi() {
        val servers = phoneIceServers(Json.parseToJsonElement(
            """
            [
              {"urls":"stun:example.org"},
              {"urls":["turn:example.org?transport=udp","turns:example.org"],"username":"user","credential":"pass"}
            ]
            """.trimIndent(),
        ).jsonArray)

        assertEquals(listOf("stun:example.org"), servers[0].urls)
        assertEquals(listOf("turn:example.org?transport=udp", "turns:example.org"), servers[1].urls)
        assertEquals("user", servers[1].username)
        assertEquals("pass", servers[1].password)
    }

    @Test fun acceptsCandidatesAddressedByMidOrIndexAndSkipsEndOfCandidates() {
        val mid = phoneIceCandidate(obj("candidate" to "candidate:1", "sdpMid" to "audio"))
        assertEquals("audio", mid?.sdpMid)
        assertEquals("candidate:1", mid?.sdp)

        val index = phoneIceCandidate(obj("candidate" to "candidate:2", "sdpMLineIndex" to 0))
        assertEquals(0, index?.sdpMLineIndex)
        assertNull(phoneIceCandidate(obj("candidate" to "", "sdpMLineIndex" to 0)))
        assertNull(phoneIceCandidate(obj("candidate" to "candidate:3")))
    }

    @Test fun enablesDtxOnTheOpusPayloadWithoutChangingLineEndings() {
        val sdp = "a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10\r\na=fmtp:126 0-16\r\n"
        val expected = sdp.replace("minptime=10", "minptime=10;usedtx=1")
        assertEquals(expected, withOpusDtx(sdp))
        assertEquals(expected, withOpusDtx(expected))
    }
}
