@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
package zoo

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*

class TypingPresenceTest {
    private class Server(var typing: List<Row> = emptyList()) {
        val writes = mutableListOf<Boolean>()
        var reads = 0
        val paths = mutableListOf<String>()
        suspend fun request(path: String, method: String, body: JsonElement?): JsonElement {
            paths += "$method $path"
            if (method == "POST") {
                writes += body!!.jsonObject["active"]!!.jsonPrimitive.boolean
                return buildJsonObject { put("ok", true) }
            }
            reads++
            return JsonArray(typing)
        }
    }

    @Test fun typingSendsAtMostEveryTwoSecondsAndStopsAfterThreeQuietSeconds() = runTest {
        val server = Server()
        val presence = TypingPresence(server::request, "session", testTimeSource)
        val typed = MutableSharedFlow<Boolean>()
        val job = backgroundScope.launch { presence.run("channel", null, typed) }
        runCurrent()
        typed.emit(true); runCurrent()
        assertEquals(listOf(true), server.writes)
        advanceTimeBy(1_000); typed.emit(true); runCurrent()
        assertEquals(listOf(true), server.writes, "a second keystroke within 2s does not resend")
        advanceTimeBy(1_500); typed.emit(true); runCurrent()
        assertEquals(listOf(true, true), server.writes)
        advanceTimeBy(3_100); runCurrent()
        assertEquals(listOf(true, true, false), server.writes, "3s without input stops")
        job.cancelAndJoin()
        assertEquals(listOf(true, true, false), server.writes, "nothing more to stop")
    }

    @Test fun slowResponsesDoNotQueueStartsOrBreakTheInterval() = runTest {
        // 最初の POST だけ 4.5 秒遅らせ、後続は即時に返す。待っていた開始の通知を、
        // 間隔を確かめずにまとめて送る実装なら、4.5 秒の時点に複数の送信が並ぶ。
        val starts = mutableListOf<Long>()
        var posts = 0
        var inFlight = 0
        var maxInFlight = 0
        val presence = TypingPresence({ _, method, body ->
            if (method == "POST") {
                inFlight++
                maxInFlight = maxOf(maxInFlight, inFlight)
                if (body!!.jsonObject["active"]!!.jsonPrimitive.boolean) starts += currentTime
                if (posts++ == 0) delay(4_500)
                inFlight--
                buildJsonObject { put("ok", true) }
            } else JsonArray(emptyList())
        }, "session", testTimeSource)
        val typed = MutableSharedFlow<Boolean>()
        backgroundScope.launch { presence.run("channel", null, typed) }
        runCurrent()
        val start = currentTime
        for (at in listOf(0L, 2_000L, 3_000L, 4_000L, 6_000L)) {
            advanceTimeBy(start + at - currentTime); typed.emit(true); runCurrent()
        }
        advanceTimeBy(10_000); runCurrent()
        val relative = starts.map { it - start }
        assertTrue(relative.zipWithNext().all { (a, b) -> b - a >= TypingPresence.SEND_INTERVAL_MS }, "starts: $relative")
        assertEquals(listOf(0L, 4_500L), relative, "the starts waiting behind the slow write become one")
        assertEquals(1, maxInFlight, "only one write runs at a time")
    }

    @Test fun clearingTheDraftStopsAtOnce() = runTest {
        val server = Server()
        val presence = TypingPresence(server::request, "session", testTimeSource)
        val typed = MutableSharedFlow<Boolean>()
        backgroundScope.launch { presence.run("channel", "thread", typed) }
        runCurrent()
        typed.emit(true); runCurrent()
        typed.emit(false); runCurrent()
        assertEquals(listOf(true, false), server.writes)
        assertTrue(server.paths.all { it.endsWith("/api/channels/channel/typing") || it.endsWith("?parent_id=thread") })
    }

    @Test fun leavingWhileTypingSendsTheStop() = runTest {
        val server = Server()
        val presence = TypingPresence(server::request, "session", testTimeSource)
        val typed = MutableSharedFlow<Boolean>()
        val job = launch { presence.run("channel", null, typed) }
        runCurrent()
        typed.emit(true); runCurrent()
        job.cancelAndJoin()
        assertEquals(listOf(true, false), server.writes)
        assertEquals(emptyList(), presence.users.value)
    }

    @Test fun pollingShowsOthersAndBacksOffWhenNobodyTypes() = runTest {
        val server = Server(listOf(buildJsonObject { put("id", "u2"); put("display_name", "Hanako") }))
        val presence = TypingPresence(server::request, "session", testTimeSource)
        backgroundScope.launch { presence.run("channel", null, emptyFlow()) }
        runCurrent()
        assertEquals(listOf("Hanako"), TypingPresence.names(presence.users.value) { it })
        advanceTimeBy(1_500); runCurrent()
        assertEquals(2, server.reads, "someone typing keeps the 1.5s interval")
        server.typing = emptyList()
        advanceTimeBy(1_500); runCurrent()
        assertEquals(3, server.reads)
        assertEquals(emptyList(), presence.users.value)
        advanceTimeBy(2_999); runCurrent()
        assertEquals(3, server.reads, "nobody typing doubles the interval")
        advanceTimeBy(1); runCurrent()
        assertEquals(4, server.reads)
        // 以降は 5 秒ごとにちょうど 1 回（間隔は 5 秒で頭打ちになり、それより短くも長くもならない）。
        repeat(4) { step ->
            advanceTimeBy(4_999); runCurrent()
            assertEquals(4 + step, server.reads, "no read before the 5s boundary")
            advanceTimeBy(1); runCurrent()
            assertEquals(5 + step, server.reads, "one read at each 5s boundary")
        }
        assertEquals(8, server.reads)
    }

    @Test fun startingToTypeWakesTheIdlePoll() = runTest {
        val server = Server()
        val presence = TypingPresence(server::request, "session", testTimeSource)
        val typed = MutableSharedFlow<Boolean>()
        backgroundScope.launch { presence.run("channel", null, typed) }
        runCurrent()
        advanceTimeBy(20_000); runCurrent()
        val before = server.reads
        typed.emit(true); runCurrent()
        assertEquals(before + 1, server.reads)
    }

    @Test fun namesFallBackToTheUserList() {
        val rows = listOf(buildJsonObject { put("id", "u1"); put("display_name", "") })
        assertEquals(listOf("Taro"), TypingPresence.names(rows) { if (it == "u1") "Taro" else it })
    }
}
