@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package zoo

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*

/** 在席の送信・照会の規則（docs/user-status.md の段階 2）。通信は外部境界として差し替える。 */
class PresenceHubTest {
    private class Call(val at: Long, val path: String, val method: String, val body: JsonObject?)

    private class Server(private val scope: TestScope) {
        val calls = mutableListOf<Call>()
        var override = "auto"
        var dndUntil: String? = null
        var failQueries = false
        var failProfile = false
        /** 照会の応答を止める（遅い応答）。 */
        var queryGate: CompletableDeferred<Unit>? = null
        val active = mutableSetOf<String>()

        fun profile() = obj("presence" to if (override == "away") "away" else "active",
            "presence_override" to override, "dnd_until" to dndUntil)

        suspend fun handle(path: String, method: String, body: JsonElement?): JsonElement {
            calls += Call(scope.testScheduler.currentTime, path, method, body as? JsonObject)
            return when (path) {
                "/api/presence/heartbeat" -> obj("presence" to if (override == "away") "away" else "active")
                "/api/users/me/profile" -> {
                    if (failProfile) error("offline")
                    if (method == "PATCH") (body as JsonObject).let { patch ->
                        patch["presence"]?.jsonPrimitive?.contentOrNull?.let { override = it }
                        if ("dnd_until" in patch) dndUntil = patch["dnd_until"]?.jsonPrimitive?.contentOrNull
                    }
                    profile()
                }
                "/api/presence/query" -> {
                    queryGate?.await()
                    if (failQueries) error("unavailable")
                    val users = (body as JsonObject)["users"]!!.jsonArray.map { it.jsonObject.text("user_id") }
                    obj("users" to JsonArray(users.map { obj("user_id" to it, "presence" to if (it in active) "active" else "away") }))
                }
                else -> error("unexpected $path")
            }
        }

        fun beats() = calls.filter { it.path == "/api/presence/heartbeat" }
        fun queries() = calls.filter { it.path == "/api/presence/query" }
    }

    private fun TestScope.hub(server: Server, sharedChannel: (String) -> String? = { null }) =
        PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime }, sharedChannel = sharedChannel)

    private val second = 1_000L
    private val minute = 60 * second

    @Test
    fun sendsOnOpenThenEveryThirtySecondsWithTheTimeLeftAndStopsAfterAnHourWithoutOperations() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(listOf(0L), server.beats().map { it.at })
        assertEquals(3600, server.beats()[0].body!!.text("remaining_seconds").toInt())
        assertEquals(Presence.Active, hub.own.value.presence)

        // 背面でも、画面がオンで Session が動いている間は送る。
        hub.update(online = true, visible = false, interactive = true)
        advanceTimeBy(59 * minute + 45 * second)
        runCurrent()
        val beats = server.beats()
        assertEquals(30 * second, beats[1].at - beats[0].at)
        // 59分30秒の送信は残り30秒だけを申告する。
        val last = beats.last()
        assertEquals(59 * minute + 30 * second, last.at)
        assertEquals(30, last.body!!.text("remaining_seconds").toInt())

        advanceTimeBy(10 * minute)
        runCurrent()
        assertEquals(last.at, server.beats().last().at, "60分を過ぎたら送らない")
        assertNull(hub.own.value.presence, "この端末が送らなくなったら、自分の在席は不明にする")
    }

    @Test
    fun afterTheLeaseLapsesOnlyANewOperationResumesSending() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 操作の直後に画面を消す。90秒を過ぎてから画面をつけても、それだけでは送らない。
        hub.update(online = true, visible = false, interactive = false)
        advanceTimeBy(5 * minute)
        hub.update(online = true, visible = false, interactive = true)
        advanceTimeBy(2 * minute)
        runCurrent()
        assertEquals(listOf(0L), server.beats().map { it.at })
        assertNull(hub.own.value.presence)

        hub.recordActivity()
        runCurrent()
        assertEquals(7 * minute, server.beats().last().at, "失効後の最初の操作で直ちに送る")
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun turningTheScreenBackOnWithinTheLeaseSendsWithoutWaitingForTheNextTick() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 送信から10秒後に画面を消し、70秒後（リースの残り10秒）に点ける。次の30秒を待つとリースが切れる。
        advanceTimeBy(10 * second)
        hub.update(online = true, visible = false, interactive = false)
        advanceTimeBy(70 * second)
        hub.update(online = true, visible = false, interactive = true)
        runCurrent()
        assertEquals(listOf(0L, 80 * second), server.beats().map { it.at })
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(110 * second, server.beats().last().at, "その後も30秒ごとに送り続ける")
    }

    @Test
    fun ownSettingsThatFailedToLoadAreReadAgainWhenBackOnline() = runTest {
        val server = Server(this)
        server.dndUntil = "1970-01-01T01:00:00Z"
        server.failProfile = true
        val hub = hub(server)
        hub.start(online = true, visible = false, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.loaded)

        server.failProfile = false
        hub.update(online = false, visible = false, interactive = true)
        hub.update(online = true, visible = false, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.loaded)
        assertTrue(hub.own.value.notificationsPaused(testScheduler.currentTime), "別の端末の一時停止に追従する")
    }

    @Test
    fun guestsNameASharedChannelThatIsNotDeleted() {
        val members = listOf(
            obj("channel_id" to "old", "user_id" to "me"), obj("channel_id" to "old", "user_id" to "a"),
            obj("channel_id" to "team", "user_id" to "me"), obj("channel_id" to "team", "user_id" to "a"),
            obj("channel_id" to "hidden", "user_id" to "me"), obj("channel_id" to "hidden", "user_id" to "b"),
        )
        val channels = listOf(obj("id" to "old", "deleted_at" to "2026-12-01"), obj("id" to "team"), obj("id" to "hidden"))
        assertEquals("team", sharedChannel("a", "me", members, channels, emptySet()))
        assertNull(sharedChannel("b", "me", members, channels, setOf("hidden")))
    }

    @Test
    fun manualAwayLastsUntilTheUserSetsActiveWhichSendsAtOnce() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()

        assertTrue(hub.setManualAway(true))
        assertTrue(hub.own.value.manualAway)
        assertEquals(Presence.Away, hub.own.value.presence)
        // 操作と heartbeat では解除しない（別の端末で離席にしたときも、heartbeat の応答で追従する）。
        advanceTimeBy(2 * minute)
        hub.recordActivity()
        runCurrent()
        assertTrue(hub.own.value.manualAway)
        assertEquals(Presence.Away, hub.own.value.presence)

        val before = server.beats().size
        assertTrue(hub.setManualAway(false))
        assertEquals(listOf("away", "auto"), server.calls.filter { it.method == "PATCH" }.map { it.body!!.text("presence") })
        assertEquals(before + 1, server.beats().size, "アクティブに変更したら、この端末から直ちに送る")
        assertEquals(3600, server.beats().last().body!!.text("remaining_seconds").toInt())
        assertFalse(hub.own.value.manualAway)
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun pausingNotificationsSendsTheDeadlineAndTurnsBackOnWhenItPasses() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        hub.pauseNotifications(30 * minute)
        assertEquals("1970-01-01T00:30:00Z", server.dndUntil)
        assertTrue(hub.own.value.notificationsPaused(testScheduler.currentTime))
        assertEquals(Presence.Active, hub.own.value.presence, "通知の一時停止は在席を変えない")

        advanceTimeBy(30 * minute + 1)
        assertNull(hub.own.value.dndUntil)

        hub.pauseNotifications(2 * 60 * minute)
        hub.pauseNotifications(null)
        assertNull(server.dndUntil)
        assertNull(hub.own.value.dndUntil)
    }

    @Test
    fun shownUsersAreReadTogetherEveryThirtySecondsOnlyWhileTheAppIsInFront() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server) { if (it == "b") "shared" else null }
        hub.start(online = true, visible = true, interactive = true)
        val releaseA = hub.retain("a")
        hub.retain("b")
        hub.retain("me")
        runCurrent()
        advanceTimeBy(300)
        runCurrent()
        assertEquals(1, server.queries().size, "表示した相手はまとめて 1 回で読む")
        assertEquals(
            listOf(obj("user_id" to "b", "channel_id" to "shared"), obj("user_id" to "a")).toSet(),
            server.queries()[0].body!!["users"]!!.jsonArray.toSet(),
        )
        assertEquals(mapOf("a" to Presence.Active, "b" to Presence.Away), hub.others.value)

        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(2, server.queries().size)

        // 新しい相手の追加の照会は、前回から5秒あける。
        advanceTimeBy(1 * second)
        hub.retain("c")
        advanceTimeBy(3 * second)
        runCurrent()
        assertEquals(2, server.queries().size)
        advanceTimeBy(1 * second)
        runCurrent()
        assertEquals(3, server.queries().size)

        releaseA()
        assertFalse("a" in hub.others.value, "表示をやめた相手は不明にする")

        // 背面では照会しない。前面に戻したら直ちに読む。
        hub.update(online = true, visible = false, interactive = true)
        val hidden = server.queries().size
        advanceTimeBy(5 * minute)
        runCurrent()
        assertEquals(hidden, server.queries().size)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(hidden + 1, server.queries().size)
    }

    @Test
    fun onlyTheHundredMostRecentlyShownUsersAreRead() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        repeat(101) {
            hub.retain("u$it")
            advanceTimeBy(1)
        }
        advanceTimeBy(300)
        runCurrent()
        val users = server.queries().single().body!!["users"]!!.jsonArray.map { it.jsonObject.text("user_id") }
        assertEquals(100, users.size)
        assertFalse("u0" in users, "最も前に表示した相手を外す")
        assertNull(hub.others.value["u0"])
    }

    @Test
    fun failedQueriesShowUnknownAndBackOffUpToFiveMinutes() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(Presence.Active, hub.others.value["a"])

        server.failQueries = true
        advanceTimeBy(30 * second)
        runCurrent()
        assertNull(hub.others.value["a"], "失敗したら古い値ではなく不明にする")
        val start = server.queries().last().at
        advanceTimeBy(20 * minute)
        runCurrent()
        val gaps = server.queries().map { it.at }.filter { it >= start }.zipWithNext { a, b -> b - a }
        assertEquals(listOf(30, 60, 120, 240, 300, 300).map { it * second }, gaps.take(6))
    }

    @Test
    fun changesDuringASlowQueryAreReadOnceAfterIt() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        val gate = CompletableDeferred<Unit>()
        server.queryGate = gate
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        hub.retain("b")
        hub.retain("c")
        advanceTimeBy(20 * second)
        runCurrent()
        assertEquals(1, server.queries().size, "応答を待つ間は次の要求を送らない")
        server.queryGate = null
        gate.complete(Unit)
        runCurrent()
        assertEquals(2, server.queries().size)
        assertEquals(setOf("a", "b", "c"), server.queries()[1].body!!["users"]!!.jsonArray.map { it.jsonObject.text("user_id") }.toSet())
    }

    @Test
    fun stoppingTheSessionStopsSendingAndReading() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        val count = server.calls.size
        hub.stop()
        hub.recordActivity()
        advanceTimeBy(10 * minute)
        runCurrent()
        assertEquals(count, server.calls.size)
        assertTrue(hub.others.value.isEmpty())
    }
}
