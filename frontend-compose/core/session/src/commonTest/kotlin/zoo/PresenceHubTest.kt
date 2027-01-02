@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package zoo

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.test.*
import kotlinx.serialization.json.*

/** 在席の送信・照会の規則（docs/user-status.md の段階 2）。通信は外部境界として差し替える。 */
class PresenceHubTest {
    private class Call(val at: Long, val path: String, val method: String, val body: JsonObject?)

    private class Server(private val scope: TestScope) {
        val calls = mutableListOf<Call>()
        var override = "auto"
        var dndUntil: String? = null
        /** 最新の停止を期限の前に PATCH で終えたサーバーの時刻（#1295 の `dnd_resumed_at`）。 */
        var dndResumedAt: String? = null
        var failQueries = false
        var failBeats = false
        var failProfile = false
        /** 照会の応答を止める（遅い応答）。 */
        var queryGate: CompletableDeferred<Unit>? = null
        /** heartbeat・本人のプロフィールの読み込みの応答を止める。プロフィールは要求を受けた時点の値を返す。 */
        var beatGate: CompletableDeferred<Unit>? = null
        var profileGate: CompletableDeferred<Unit>? = null
        var patchGate: CompletableDeferred<Unit>? = null
        /** PATCH を、[patchGate] を待った後（書き込む前）に失敗させる。 */
        var failPatch = false
        /** 保存を書き込んだ後、応答を返す前に止める（書き込んだ時点の値を返す）。 */
        var patchAnswerGate: CompletableDeferred<Unit>? = null
        /** 本人のプロフィールの版（`profile_rev`）。null は版を返さない旧サーバー。 */
        var rev: Long? = null
        /** heartbeat の応答の `effective_presence`（書き込んだ時点の実効値）。null なら返さない旧サーバー。 */
        var effective: String? = null
        val active = mutableSetOf<String>()
        /** 照会に添えられても、相手を答えから外すチャンネル（サーバーでは共有していない）。 */
        val omitVia = mutableSetOf<String>()

        fun profile() = obj("presence" to (effective ?: if (override == "away") "away" else "active"),
            "presence_override" to override, "dnd_until" to dndUntil,
            "dnd_resumed_at" to dndResumedAt, "profile_rev" to rev)

        suspend fun handle(path: String, method: String, body: JsonElement?): JsonElement {
            calls += Call(scope.testScheduler.currentTime, path, method, body as? JsonObject)
            return when (path) {
                "/api/presence/heartbeat" -> {
                    beatGate?.await()
                    if (failBeats) error("offline")
                    obj("presence" to if (override == "away") "away" else "active", "effective_presence" to effective)
                }
                "/api/users/me/profile" -> {
                    if (failProfile) error("offline")
                    if (method == "GET") {
                        val read = profile()
                        profileGate?.await()
                        return read
                    }
                    patchGate?.await()
                    if (failPatch) error("offline")
                    (body as JsonObject).let { patch ->
                        val base = patch["base_rev"]?.jsonPrimitive?.longOrNull
                        val current = rev
                        if (current != null && base != null && base != current) {
                            throw ApiException(409, obj("error" to "profile_conflict", "profile" to profile()))
                        }
                        patch["presence"]?.jsonPrimitive?.contentOrNull?.let { override = it }
                        if ("dnd_until" in patch) {
                            val nowAt = kotlinx.datetime.Instant.fromEpochMilliseconds(scope.testScheduler.currentTime)
                            val next = patch["dnd_until"]?.jsonPrimitive?.contentOrNull?.let(kotlinx.datetime.Instant::parse)
                            val running = dndUntil?.let(kotlinx.datetime.Instant::parse)?.let { it > nowAt } == true
                            dndResumedAt = when {
                                next != null && next > nowAt -> null
                                running -> nowAt.toString()
                                else -> dndResumedAt
                            }
                            dndUntil = next?.toString()
                        }
                        if (current != null) rev = current + 1
                    }
                    val written = profile()
                    patchAnswerGate?.await()
                    written
                }
                "/api/presence/query" -> {
                    queryGate?.await()
                    if (failQueries) error("unavailable")
                    val users = (body as JsonObject)["users"]!!.jsonArray.map { it.jsonObject }
                        .filterNot { it["channel_id"]?.jsonPrimitive?.contentOrNull in omitVia }.map { it.text("user_id") }
                    obj("users" to JsonArray(users.map { obj("user_id" to it, "presence" to if (it in active) "active" else "away") }))
                }
                else -> error("unexpected $path")
            }
        }

        fun beats() = calls.filter { it.path == "/api/presence/heartbeat" }
        fun queries() = calls.filter { it.path == "/api/presence/query" }
        fun reads() = calls.filter { it.path == "/api/users/me/profile" && it.method == "GET" }
        fun queried(index: Int) = queries()[index].body!!["users"]!!.jsonArray.associate {
            it.jsonObject.text("user_id") to it.jsonObject["channel_id"]?.jsonPrimitive?.contentOrNull
        }
    }

    private fun TestScope.hub(
        server: Server,
        channelFor: (String, List<String>) -> String? = { _, candidates -> candidates.firstOrNull() },
    ) = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime }, channelLookup = { channelFor })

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
        assertTrue(server.calls.filter { it.method == "PATCH" }.none { "base_rev" in it.body!! }, "版を返さないサーバーには base_rev を送らない")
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
        assertTrue(server.calls.filter { it.method == "PATCH" }.none { "base_rev" in it.body!! }, "版を返さないサーバーには base_rev を送らない")
        assertNull(hub.own.value.dndUntil)
    }

    @Test
    fun theServerTimeOfAnEarlyResumeIsKeptUntilTheNextPauseStarts() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        hub.pauseNotifications(30 * minute)
        assertNull(hub.own.value.dndResumedAt)
        advanceTimeBy(1 * minute)
        // 再開の時刻は端末の時計ではなく、保存の応答が返すサーバーの時刻を使う。
        hub.pauseNotifications(null)
        assertEquals(server.dndResumedAt?.let(::statusInstantMillis), hub.own.value.dndResumedAt)
        assertNotNull(hub.own.value.dndResumedAt)
        // 新しい停止を始めると、サーバーが消した値を受け取る。
        hub.pauseNotifications(60 * minute)
        assertNull(hub.own.value.dndResumedAt)
    }

    @Test
    fun theOwnProfileForOtherPartsUsesTheSameSingleRead() = runTest {
        val server = Server(this)
        server.rev = 9
        server.profileGate = CompletableDeferred()
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 起動時の読み込みの途中で求められたら、同じ読み込みを待つ。
        val waiting = async { hub.ownProfile() }
        runCurrent()
        server.profileGate!!.complete(Unit)
        assertEquals(9L, waiting.await().profileRev())
        // 読めた後は、その値（と保存の応答）を返し、読み直さない。
        hub.setManualAway(true)
        assertEquals(10L, hub.ownProfile().profileRev())
        assertEquals(1, server.reads().size)
    }

    @Test
    fun shownUsersAreReadTogetherEveryThirtySecondsOnlyWhileTheAppIsInFront() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server) { id, candidates -> candidates.firstOrNull() ?: if (id == "b") "shared" else null }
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
    fun overTheLimitOnScreenUsersComeFirstAndOneScrollingIntoViewIsReadAgain() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        repeat(150) {
            hub.retain("u$it")
            advanceTimeBy(1)
        }
        // 先に表示した u0〜u4 は画面に見えている（新しく表示した 100 人には入らない）。
        repeat(5) { hub.shown("u$it", "lamp", true) }
        advanceTimeBy(300)
        runCurrent()
        fun users(index: Int) = server.queries()[index].body!!["users"]!!.jsonArray.map { it.jsonObject.text("user_id") }
        assertEquals(1, server.queries().size)
        val first = users(0)
        assertEquals(100, first.size)
        assertEquals((0..4).map { "u$it" }.toSet(), first.take(5).toSet(), "見えている相手を先に照会する")
        assertTrue("u149" in first, "残りは新しく表示した順で埋める")
        assertFalse("u10" in first)
        // 直前の照会に入っていなかった u10 がスクロールで見えてきた。5 秒の間隔をあけて読む。
        hub.shown("u10", "lamp", true)
        advanceTimeBy(300)
        runCurrent()
        assertEquals(1, server.queries().size)
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(2, server.queries().size)
        assertTrue("u10" in users(1))
        // 直前の照会に入っている相手が見えても、追加では読まない。
        hub.shown("u149", "lamp", true)
        advanceTimeBy(10 * second)
        runCurrent()
        assertEquals(2, server.queries().size)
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
        advanceTimeBy(10 * second)
        runCurrent()
        assertEquals(1, server.queries().size, "応答を待つ間（15秒まで）は次の要求を送らない")
        server.queryGate = null
        gate.complete(Unit)
        runCurrent()
        assertEquals(2, server.queries().size)
        assertEquals(setOf("a", "b", "c"), server.queries()[1].body!!["users"]!!.jsonArray.map { it.jsonObject.text("user_id") }.toSet())
    }

    @Test
    fun aQueryWithoutAnAnswerForFifteenSecondsFailsAndBacksOff() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(Presence.Active, hub.others.value["a"])
        server.queryGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        val sent = server.queries().last().at
        advanceTimeBy(sent + 15 * second - 1 - testScheduler.currentTime)
        runCurrent()
        assertEquals(Presence.Active, hub.others.value["a"], "15秒までは応答を待つ")
        advanceTimeBy(1)
        runCurrent()
        assertNull(hub.others.value["a"], "15秒で失敗として不明にする")
        server.queryGate = null
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(sent + 15 * second + 30 * second, server.queries().last().at, "失敗の後は30秒待って読み直す")
        assertEquals(Presence.Active, hub.others.value["a"])
    }

    @Test
    fun hidingTheAppOrGoingOfflineCancelsTheQueryAndDropsItsAnswer() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        server.queryGate = CompletableDeferred()
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(1, server.queries().size)

        // 照会中に隠すと取り消す。前面に戻したら、古い要求を待たずに読み直す。
        hub.update(online = true, visible = false, interactive = true)
        runCurrent()
        server.queryGate!!.complete(Unit)
        runCurrent()
        assertNull(hub.others.value["a"], "隠している間に届くはずだった答えは使わない")
        server.queryGate = CompletableDeferred()
        advanceTimeBy(5 * second)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(2, server.queries().size)

        // 切断でも取り消し、オンラインに戻ったら読み直す。
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        server.queryGate!!.complete(Unit)
        server.queryGate = null
        runCurrent()
        assertNull(hub.others.value["a"])
        advanceTimeBy(5 * second)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(3, server.queries().size)
        assertEquals(Presence.Active, hub.others.value["a"])
    }

    @Test
    fun whileHeartbeatsFailNoQueryIsSentAndTheFirstAcceptedOneQueriesAtOnce() = runTest {
        val server = Server(this)
        server.active += setOf("a", "b")
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(1, server.queries().size)
        assertEquals(Presence.Active, hub.others.value["a"])
        // heartbeat が失敗した（接続が切れた）。相手のランプを消す。
        server.failBeats = true
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(emptyMap(), hub.others.value)
        // 照会の期限が来ても、新しい相手が画面に出ても照会しない（同じ時刻に失敗より先に始まった照会は除く）。
        val queried = server.queries().size
        hub.retain("b")
        advanceTimeBy(2 * minute)
        runCurrent()
        assertEquals(queried, server.queries().size, "接続が切れている間は照会しない")
        // 次の heartbeat（リースの失効後なので、次の操作で送る）が届いたら、待たずに照会し直す。
        server.failBeats = false
        val beats = server.beats().size
        hub.recordActivity()
        runCurrent()
        assertEquals(beats + 1, server.beats().size)
        assertEquals(queried + 1, server.queries().size)
        assertEquals(server.beats().last().at, server.queries().last().at)
        assertEquals(mapOf("a" to Presence.Active, "b" to Presence.Active), hub.others.value)
    }

    @Test
    fun comingBackOnlineQueriesEvenBeforeAHeartbeatIsAccepted() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        server.failBeats = true
        advanceTimeBy(30 * second)
        runCurrent()
        val queried = server.queries().size
        // 切断を知らされ、その後オンラインに戻った。heartbeat を待たずに照会し直す。
        hub.update(online = false, visible = true, interactive = true)
        advanceTimeBy(2 * minute)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(queried + 1, server.queries().size)
        assertEquals(Presence.Active, hub.others.value["a"])
    }

    @Test
    fun theLampFollowsTheEffectivePresenceAndOnlyAManualAwayOffersActive() = runTest {
        val server = Server(this)
        // ロック待ちの間に活動期限が切れた（自動の離席）。手動の離席ではない。
        server.effective = "away"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(Presence.Away, hub.own.value.presence)
        assertFalse(hub.own.value.manualAway, "自動の離席では「アクティブに変更」を出さない")
        // 手動の離席は presence で分かる。
        server.override = "away"
        server.effective = "away"
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(Presence.Away, hub.own.value.presence)
        assertTrue(hub.own.value.manualAway)
        // effective_presence を返さない旧サーバーでは presence を使う。
        server.override = "auto"
        server.effective = null
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        assertFalse(hub.own.value.manualAway)
    }

    @Test
    fun anOwnProfileReadWithoutAnAnswerGivesUpAfterFifteenSecondsAndMovesToTheWaitingReread() = runTest {
        val server = Server(this)
        server.profileGate = CompletableDeferred()
        val hub = hub(server)
        hub.start(online = true, visible = false, interactive = true)
        runCurrent()
        assertEquals(1, server.reads().size)
        // 応答を待つ間に読み直しの要求が来た。
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, server.reads().size)
        server.profileGate = null
        advanceTimeBy(PRESENCE_PROFILE_READ_TIMEOUT_MS + 1)
        runCurrent()
        assertEquals(2, server.reads().size, "期限を過ぎたら待っている読み直しへ進む")
        assertTrue(hub.own.value.loaded)
    }

    @Test
    fun goingOfflineClearsOthersLampsAndReconnectingQueriesThemAgain() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(Presence.Active, hub.others.value["a"])
        // 切断中は確かめられないので、相手のランプを残さない。
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        assertEquals(emptyMap(), hub.others.value)
        advanceTimeBy(2 * minute)
        assertEquals(1, server.queries().size, "切断中は照会しない")
        // オンラインに戻ったら、30秒を待たずに照会し直す。
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(2, server.queries().size)
        assertEquals(Presence.Active, hub.others.value["a"])
    }

    @Test
    fun aPauseSaveKeepsTheSettingUnsettledUntilItsAnswerOrALaterRead() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.pauseUnsettled)
        // 保存の応答を待つ間は、サーバーではもう停止しているかもしれない。
        server.patchGate = CompletableDeferred()
        val saved = async { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }
        runCurrent()
        assertTrue(hub.own.value.pauseUnsettled)
        server.patchGate!!.complete(Unit)
        server.patchGate = null
        runCurrent()
        saved.await()
        assertFalse(hub.own.value.pauseUnsettled)
        assertNotNull(hub.own.value.dndUntil)

        // 応答がなく結果が分からない保存は、その後に始めた読み込みで確かめるまで保留する。
        server.patchGate = CompletableDeferred()
        server.profileGate = CompletableDeferred()
        val resumed = async { runCatching { hub.pauseNotifications(null) } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(resumed.await().isFailure)
        assertTrue(hub.own.value.pauseUnsettled)
        val reads = server.reads().size
        assertTrue(reads >= 2, "結果が分からなければ本人の設定を読み直す")
        // 読み直しは停止中の設定を返したが、保存の要求はまだ動いている（後から届くかもしれない）ので保留を続ける。
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        assertTrue(hub.own.value.pauseUnsettled)
        // 要求が失敗した（HTTP の上限など）。その後に始めた読み込みでサーバーの設定（再開は届かず、停止中のまま）を
        // 確かめてから保留を解く。
        server.failPatch = true
        server.patchGate!!.complete(Unit)
        server.patchGate = null
        runCurrent()
        assertEquals(reads + 1, server.reads().size)
        assertFalse(hub.own.value.pauseUnsettled)
        assertNotNull(hub.own.value.dndUntil)
    }

    @Test
    fun aGuestQueryBuildsTheSharedChannelsOnceForTheQueryAndOnceForTheAnswer() = runTest {
        val server = Server(this)
        val users = (0 until PRESENCE_MAX_TARGETS).map { "u$it" }
        server.active += users
        // 相手ごとに所属を走査し直さない。照会を組み立てるときと答えを反映するときに 1 回ずつ、今の所属から作る。
        var builds = 0
        var shared = setOf("team")
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime }, channelLookup = {
            builds++
            val now = shared
            ({ _, candidates -> candidates.firstOrNull { it in now } })
        })
        hub.start(online = true, visible = true, interactive = true)
        for (id in users) hub.retain(id, "team")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(users.associateWith { "team" }, server.queried(0))
        assertEquals(2, builds, "照会で 1 回、答えの反映で 1 回")
        assertEquals(Presence.Active, hub.others.value["u0"])
        // 反映の前の確かめは、そのときの所属で作り直す。照会の後に共有しなくなったチャンネルの答えは使わず、今の所属で
        // 読み直す（読み直しも、照会と反映で 1 回ずつ）。
        builds = 0
        server.queryGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(1, builds)
        shared = emptySet()
        server.queryGate!!.complete(Unit)
        server.queryGate = null
        runCurrent()
        assertNull(hub.others.value["u0"])
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(3, server.queries().size, "共有しなくなった相手は、今の所属で（5秒あけて）読み直す")
        assertEquals(users.associateWith { null }, server.queried(2))
        assertEquals(4, builds)
    }

    @Test
    fun sharedChannelsScanTheMembersOnceForAllUsers() {
        var scans = 0
        val rows = (0 until 100).flatMap { listOf(obj("channel_id" to "c$it", "user_id" to "me"), obj("channel_id" to "c$it", "user_id" to "u$it")) }
        val members = object : AbstractList<Row>() {
            override val size get() = rows.size
            override fun get(index: Int) = rows[index]
            override fun iterator(): Iterator<Row> { scans++; return rows.iterator() }
        }
        val channels = (0 until 100).map { obj("id" to "c$it") }
        val pick = sharedChannels("me", members, channels, emptySet())
        for (i in 0 until 100) assertEquals("c$i", pick("u$i", emptyList()))
        assertEquals(1, scans, "所属の一覧は相手の数によらず 1 回だけ走査する")
        assertEquals("c3", pick("u3", listOf("c9", "c3")))
        assertNull(pick("nobody", emptyList()))
    }

    @Test
    fun guestsKeepTheChannelOfEachShownPlaceAndChooseAgainWhenItGoesAway() = runTest {
        val server = Server(this)
        server.active += "a"
        // ゲストとして、相手と今も共有しているチャンネルだけを選ぶ。
        val shared = mutableSetOf("list", "detail")
        val hub = hub(server) { _, candidates -> candidates.firstOrNull { it in shared } }
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a", "list")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(mapOf("a" to "list"), server.queried(0))

        // 後から開いた詳細のチャンネルで、一覧の登録を上書きしない。
        val closeDetail = hub.retain("a", "detail")
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(mapOf("a" to "list"), server.queried(1))

        // 相手が一覧のチャンネルから外れたら、残りの登録から選び直す。
        shared -= "list"
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(mapOf("a" to "detail"), server.queried(2))
        assertEquals(Presence.Active, hub.others.value["a"])

        // 選んでいた詳細を閉じたら、残った一覧の登録で直ちに（5秒あけて）読み直す。
        shared += "list"
        closeDetail()
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(mapOf("a" to "list"), server.queried(3))
    }

    @Test
    fun aGuestLeftOutThroughOneChannelIsAskedThroughAnotherShownChannelSoon() = runTest {
        val server = Server(this)
        server.active += "a"
        // 端末の同期では古い発言のチャンネルもまだ共有しているが、サーバーでは相手が退出していて答えから外れる。
        server.omitVia += "old"
        val hub = hub(server) { _, candidates -> candidates.firstOrNull() }
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a", "dm")
        hub.retain("a", "old")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(mapOf("a" to "old"), server.queried(0))
        assertNull(hub.others.value["a"])
        // 30秒を待たず（照会の間隔の5秒をあけて）、表示している DM で読み直す。
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(mapOf("a" to "dm"), server.queried(1))
        assertEquals(Presence.Active, hub.others.value["a"])
        // 以後も DM で読む。
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(mapOf("a" to "dm"), server.queried(2))
        assertEquals(3, server.queries().size)
    }

    @Test
    fun theOwnListingFollowsTheRosterRowsAfterTheFirstSync() = runTest {
        val hub = hub(Server(this))
        val rows = kotlinx.coroutines.flow.MutableStateFlow<List<Row>?>(null)
        hub.followOwnListing(backgroundScope, rows)
        runCurrent()
        assertFalse(hub.ownUnlisted, "同期前は本人の行がないとみなさない")
        // 最初の同期に本人の行がない（参加チャンネルがない）。
        rows.value = listOf(obj("id" to "other"))
        runCurrent()
        assertTrue(hub.ownUnlisted)
        // 本人の行が届いた。
        rows.value = listOf(obj("id" to "other"), obj("id" to "me"))
        runCurrent()
        assertFalse(hub.ownUnlisted)
        // 本人の行が再びなくなった。
        rows.value = listOf(obj("id" to "other"))
        runCurrent()
        assertTrue(hub.ownUnlisted)
    }

    @Test
    fun aPauseSaveStillRunningAfterFifteenSecondsKeepsTheHoldUntilItsAnswerOrALaterRead() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.pauseUnsettled)
        // 保存の要求が遅い（サーバーはまだ書き込んでいない）。15秒で待つのをやめても、要求は続く。
        server.patchGate = CompletableDeferred()
        val until = testScheduler.currentTime + 30 * minute
        val save = async { runCatching { hub.pauseNotifications(until) } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(save.await().isFailure, "画面の待機は15秒で終える")
        // 待つのをやめた後の読み込みは、保存の前の設定（停止なし）を返した。保存が届く前なので、保留を解かない。
        assertTrue(server.reads().size >= 2)
        assertNull(hub.own.value.dndUntil)
        assertTrue(hub.own.value.pauseUnsettled, "まだ動いている保存の前に読んだ設定で、保留を解かない")
        // 保存が届いた。その応答を採用し、保留を解く。
        server.patchGate!!.complete(Unit)
        server.patchGate = null
        runCurrent()
        assertEquals(until, hub.own.value.dndUntil)
        assertEquals(6L, hub.settingsRev)
        assertFalse(hub.own.value.pauseUnsettled)

        // 遅れた保存が失敗したら、その後に始めた読み込みで確かめるまで保留する。
        server.patchGate = CompletableDeferred()
        val resume = async { runCatching { hub.pauseNotifications(null) } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(resume.await().isFailure)
        assertTrue(hub.own.value.pauseUnsettled)
        val reads = server.reads().size
        server.failPatch = true
        server.profileGate = CompletableDeferred()
        server.patchGate!!.complete(Unit)
        server.patchGate = null
        runCurrent()
        assertEquals(reads + 1, server.reads().size, "失敗の後に読み直す")
        assertTrue(hub.own.value.pauseUnsettled, "その読み込みが答えるまで保留する")
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        assertFalse(hub.own.value.pauseUnsettled)
        assertEquals(until, hub.own.value.dndUntil, "再開は届いていない")
    }

    @Test
    fun aGuestLeftOutEverywhereIsAskedRegularlyThroughTheChannelLeftOutLongestAgo() = runTest {
        val server = Server(this)
        server.active += "a"
        server.omitVia += listOf("c1", "c2", "c3")
        val hub = hub(server) { _, candidates -> candidates.firstOrNull() }
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a", "c1")
        hub.retain("a", "c2")
        hub.retain("a", "c3")
        advanceTimeBy(300)
        runCurrent()
        // 新しい表示箇所から順に、5秒あけて読み直す。
        advanceTimeBy(5 * second)
        runCurrent()
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(listOf("c3", "c2", "c1"), (0..2).map { server.queried(it)["a"] })
        // すべてで外れた。追加の要求はせず、次の定期の照会を待つ。相手は c1 に再び参加した。
        server.omitVia -= "c1"
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(3, server.queries().size, "すべてで外れたら追加の要求はしない")
        // 定期の照会は、外れたのが最も前のチャンネルから順に読む。
        advanceTimeBy(25 * second)
        runCurrent()
        assertEquals(4, server.queries().size)
        assertEquals("c3", server.queried(3)["a"])
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals("c2", server.queried(4)["a"])
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals("c1", server.queried(5)["a"])
        assertEquals(Presence.Active, hub.others.value["a"])
        // 答えたチャンネルは外れた一覧から消え、以後はそれで読む。
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals("c1", server.queried(6)["a"])
        assertEquals(7, server.queries().size)
    }

    @Test
    fun anAnswerFromAQueryStartedBeforeTheTargetWasReopenedIsNotUsed() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        var close = hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(Presence.Active, hub.others.value["a"])
        // 30 秒の照会の応答が遅い。その間に表示をすべて閉じ、同じ相手を開き直した。
        server.queryGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(2, server.queries().size)
        close()
        close = hub.retain("a")
        server.queryGate!!.complete(Unit)
        server.queryGate = null
        runCurrent()
        assertNull(hub.others.value["a"], "閉じる前に始めた照会の答えを、開き直した登録に使わない")
        // 次の照会（5秒あけて）で読む。
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(3, server.queries().size)
        assertEquals(Presence.Active, hub.others.value["a"])
        close()
    }

    @Test
    fun aClosedPlaceWhoseChannelWasInUseIsReplacedAndTheAnswerForItIsDropped() = runTest {
        val server = Server(this)
        server.active += "a"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        val closeList = hub.retain("a", "list")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(mapOf("a" to "list"), server.queried(0))
        hub.retain("a", "detail")

        server.queryGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(mapOf("a" to "list"), server.queried(1))
        server.active -= "a"
        closeList()
        server.queryGate!!.complete(Unit)
        server.queryGate = null
        runCurrent()
        assertEquals(Presence.Active, hub.others.value["a"], "閉じた表示箇所のチャンネルで読んだ答えは使わない")
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(mapOf("a" to "detail"), server.queried(2), "残った登録のチャンネルで読み直す")
        assertEquals(Presence.Away, hub.others.value["a"])
    }

    @Test
    fun aHeartbeatAnswerThatCrossesScreenOffOrTheLeaseDoesNotRestoreTheLamp() = runTest {
        val server = Server(this)
        val hub = hub(server)
        server.beatGate = CompletableDeferred()
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 送信中に画面を消すと、後から届いた成功の応答でアクティブに戻さない。
        hub.update(online = true, visible = false, interactive = false)
        server.beatGate!!.complete(Unit)
        runCurrent()
        assertNull(hub.own.value.presence)

        // 送信から90秒を過ぎて届いた応答でも戻さない。
        hub.update(online = true, visible = true, interactive = true)
        server.beatGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(30 * second, server.beats().last().at)
        advanceTimeBy(91 * second)
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        assertNull(hub.own.value.presence)
    }

    @Test
    fun theHeartbeatAfterSettingActiveLightsTheLampOverTheSaveAnswer() = runTest {
        val server = Server(this)
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                beforeSend()
                // サーバーは保存の時点では在席の延長が切れていて離席と答えたが、この heartbeat で延長されてアクティブになる。
                server.effective = null
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.setManualAway(true))
        assertEquals(Presence.Away, hub.own.value.presence)
        server.effective = "away"
        assertTrue(hub.setManualAway(false))
        assertFalse(hub.own.value.manualAway)
        assertEquals(Presence.Active, hub.own.value.presence, "保存の応答の離席のままにせず、その後の heartbeat の応答を示す")
    }

    /** heartbeat には在席（延長された）と答え、保存と読み込みには [Server.effective] を答えるサーバーの hub。 */
    private fun TestScope.hubAnsweringBeatsActive(server: Server, profileWrite: Mutex = Mutex()) =
        PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime }, profileWrite,
            heartbeatSend = { body, beforeSend ->
                beforeSend()
                val saved = server.effective
                server.effective = null
                try {
                    server.handle("/api/presence/heartbeat", "POST", body)
                } finally {
                    server.effective = saved
                }
            })

    @Test
    fun aHeartbeatAcceptedDuringAPauseSaveKeepsTheLampOverTheSaveAnswer() = runTest {
        val server = Server(this)
        val hub = hubAnsweringBeatsActive(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 保存を処理した時点では、サーバーは在席の延長が切れていて離席と答える。保存の応答を待つ間に heartbeat が受理された。
        server.effective = "away"
        server.patchGate = CompletableDeferred()
        // 20 秒に保存を始め、その応答を待つ間（15秒の期限の前）に 30 秒の heartbeat が受理された。
        advanceTimeBy(20 * second)
        runCurrent()
        val beats = server.beats().size
        val save = async { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }
        advanceTimeBy(11 * second)
        runCurrent()
        assertEquals(beats + 1, server.beats().size)
        assertEquals(Presence.Active, hub.own.value.presence)
        server.patchGate!!.complete(Unit)
        server.patchGate = null
        save.await()
        assertNotNull(hub.own.value.dndUntil)
        assertEquals(Presence.Active, hub.own.value.presence, "保存の間に受理した heartbeat の在席を、保存の応答の離席で戻さない")
    }

    @Test
    fun aHeartbeatAcceptedWhileThePauseSaveWaitsForAnEarlierSaveDoesNotOverrideItsAnswer() = runTest {
        val server = Server(this)
        // 先の保存（ステータスなど）が本人のプロフィールの保存の順番を持っている。
        val writes = Mutex()
        val hub = hubAnsweringBeatsActive(server, writes)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        writes.lock()
        advanceTimeBy(20 * second)
        val save = async { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }
        // 順番を待つ間（要求を送る前）に heartbeat が受理された。その後に送った保存の応答のほうが新しい。
        advanceTimeBy(11 * second)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        server.effective = "away"
        writes.unlock()
        save.await()
        assertEquals(Presence.Away, hub.own.value.presence, "送る前に受理した heartbeat では、その後の保存の応答の在席を捨てない")
    }

    @Test
    fun aHeartbeatAcceptedBeforeALatePauseAnswerKeepsTheLamp() = runTest {
        val server = Server(this)
        val hub = hubAnsweringBeatsActive(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 保存の応答が15秒を過ぎて届く。その間（30 秒）に heartbeat が受理された。
        server.effective = "away"
        server.patchAnswerGate = CompletableDeferred()
        val save = async { runCatching { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) } }
        advanceTimeBy(31 * second)
        runCurrent()
        assertTrue(save.await().isFailure)
        assertEquals(Presence.Active, hub.own.value.presence)
        server.patchAnswerGate!!.complete(Unit)
        server.patchAnswerGate = null
        runCurrent()
        assertNotNull(hub.own.value.dndUntil)
        assertEquals(Presence.Active, hub.own.value.presence, "待つのをやめた後の応答でも、その間の heartbeat の在席を戻さない")
    }

    @Test
    fun aStatusSaveAnswerKeepsTheLampOfAHeartbeatAcceptedAfterItsMark() = runTest {
        val server = Server(this)
        val hub = hubAnsweringBeatsActive(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // ステータスの保存は Session が送る。送る前に印を取り、応答を印とともに渡す。
        val mark = hub.saveMark()
        advanceTimeBy(30 * second)
        runCurrent()
        val answer = obj("presence" to "away", "presence_override" to "auto")
        assertTrue(hub.adoptProfile(answer, mark))
        assertEquals(Presence.Active, hub.own.value.presence, "印の後に受理した heartbeat の在席を、保存の応答で戻さない")
        // 印の後に heartbeat がなければ、応答の在席を使う。
        assertTrue(hub.adoptProfile(answer, hub.saveMark()))
        assertEquals(Presence.Away, hub.own.value.presence)
    }

    @Test
    fun settingActiveDoesNotSendWhenTheScreenTurnsOffWhileWaiting() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.setManualAway(true))
        server.beatGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        val beats = server.beats().size
        val result = async { hub.setManualAway(false) }
        runCurrent()
        // 先の heartbeat を待つ間に画面が消えた。
        hub.update(online = true, visible = false, interactive = false)
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        assertFalse(result.await())
        assertEquals(beats, server.beats().size, "画面オフの端末からは送らない")
    }

    @Test
    fun ownProfileReadsAreSharedAndReturnsDuringOneAreReadOnceAfterIt() = runTest {
        val server = Server(this)
        server.profileGate = CompletableDeferred()
        val hub = hub(server)
        hub.start(online = true, visible = false, interactive = true)
        runCurrent()
        assertEquals(1, server.reads().size)
        // 設定を開いても、読み込み中なら同じ読み込みを待つ。
        val settings = async { hub.loadOwn() }
        runCurrent()
        assertEquals(1, server.reads().size)
        // 前面とオンラインへの復帰が重なっても、今の読み込みの後に 1 回だけ読む。
        hub.update(online = false, visible = false, interactive = true)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, server.reads().size)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        settings.await()
        assertEquals(2, server.reads().size)
        assertTrue(hub.own.value.loaded)
    }

    @Test
    fun anOlderReadDoesNotOverwriteANewerSaveButANewerRevisionIsAdopted() = runTest {
        val server = Server(this)
        server.rev = 1
        val hub = hub(server)
        hub.start(online = true, visible = false, interactive = true)
        runCurrent()
        // 読み込みの途中で通知を一時停止した。先に読んだ「オン」の応答（古い版）で戻さない。
        server.profileGate = CompletableDeferred()
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        hub.pauseNotifications(30 * minute)
        assertEquals(1L, server.calls.last { it.method == "PATCH" }.body!!["base_rev"]!!.jsonPrimitive.long)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        assertTrue(hub.own.value.notificationsPaused(testScheduler.currentTime))

        // 別の端末が再開した（版 3）。保存の後に始めた読み込みでも、新しい版なら受け取る。
        server.dndUntil = null
        server.rev = 3
        hub.update(online = true, visible = false, interactive = true)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertNull(hub.own.value.dndUntil)
    }

    @Test
    fun aSaveAfterAnotherChangeGetsTheCurrentValueAndAConflict() = runTest {
        val server = Server(this)
        server.rev = 4
        val adopted = mutableListOf<JsonObject>()
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime }, onProfile = { adopted += it })
        hub.start(online = true, visible = false, interactive = true)
        runCurrent()
        // 別の端末で通知を一時停止した（版 5）。この端末はまだ版 4 しか知らない。
        server.dndUntil = "1970-01-01T02:00:00Z"
        server.rev = 5
        assertFailsWith<OwnProfileConflict> { hub.setManualAway(true) }
        assertEquals(4L, server.calls.last { it.method == "PATCH" }.body!!["base_rev"]!!.jsonPrimitive.long)
        assertEquals("auto", server.override, "版が違えば書き込まない")
        assertFalse(hub.own.value.manualAway)
        assertTrue(hub.own.value.notificationsPaused(testScheduler.currentTime), "現在値を受け取る")
        assertEquals(listOf(5L), adopted.map { it.profileRev() })

        assertTrue(hub.setManualAway(true))
        assertEquals(5L, server.calls.last { it.method == "PATCH" }.body!!["base_rev"]!!.jsonPrimitive.long)
        assertEquals(6L, adopted.last().profileRev())
    }

    @Test
    fun aHeartbeatIsNotStartedWhenTheScreenTurnsOffWhileItsHeadersArePrepared() = runTest {
        val server = Server(this)
        // 認証ヘッダーの取得を待たせる。要求を始める直前に beforeSend を呼ぶ（RequestApi.request と同じ順）。
        var headers: CompletableDeferred<Unit>? = null
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                headers?.await()
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, server.beats().size)

        headers = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        hub.update(online = true, visible = false, interactive = false)
        headers.complete(Unit)
        runCurrent()
        assertEquals(1, server.beats().size, "画面オフの後は要求を始めない")
        assertNull(hub.own.value.presence)
    }

    @Test
    fun theTimeLeftIsCountedAgainRightBeforeSending() = runTest {
        val server = Server(this)
        var headers: CompletableDeferred<Unit>? = null
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                headers?.await()
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 30秒の送信で認証ヘッダーを10秒待った。待つ前の残り（3570秒）ではなく、送る直前の残りを送る。
        headers = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        advanceTimeBy(10 * second)
        headers.complete(Unit)
        headers = null
        runCurrent()
        assertEquals(listOf(3600, 3560), server.beats().map { it.body!!.text("remaining_seconds").toInt() })
    }

    @Test
    fun aHeartbeatWhoseIdleLimitPassesWhileWaitingForAuthIsNotSent() = runTest {
        val server = Server(this)
        var headers: CompletableDeferred<Unit>? = null
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                headers?.await()
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 最後の操作は5秒。無操作の期限（60分5秒）は、60分の定期の送信の5秒後。
        advanceTimeBy(5 * second)
        hub.recordActivity()
        advanceTimeBy(60 * minute - 5 * second - 1)
        headers = CompletableDeferred()
        advanceTimeBy(1)
        runCurrent()
        val beats = server.beats().size
        assertEquals(59 * minute + 30 * second, server.beats().last().at)
        // 認証を10秒（15秒の上限より短く）待つ間に期限を過ぎた。要求を始めない。
        advanceTimeBy(10 * second)
        headers.complete(Unit)
        runCurrent()
        assertEquals(beats, server.beats().size, "無操作の期限を過ぎた heartbeat は送らない")
    }

    @Test
    fun aHeartbeatWithoutAnAnswerForFifteenSecondsDoesNotBlockSettingActive() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.setManualAway(true))
        server.beatGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        val beats = server.beats().size
        val result = async { hub.setManualAway(false) }
        advanceTimeBy(15 * second - 1)
        runCurrent()
        assertFalse(result.isCompleted, "15秒までは先の送信の応答を待つ")
        server.beatGate = null
        advanceTimeBy(1)
        runCurrent()
        assertTrue(result.await())
        assertEquals(beats + 1, server.beats().size, "先の送信が15秒で失敗したら、直ちに送る")
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun aGuestAnswerThroughAChannelNoLongerSharedClearsTheLampAndReadsAgain() = runTest {
        val server = Server(this)
        server.active += "a"
        val shared = mutableSetOf("list", "detail")
        val hub = hub(server) { _, candidates -> candidates.firstOrNull { it in shared } }
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a", "list")
        advanceTimeBy(300)
        runCurrent()
        hub.retain("a", "detail")
        assertEquals(Presence.Active, hub.others.value["a"])

        server.queryGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(mapOf("a" to "list"), server.queried(1))
        // 照会中に、同期で相手が一覧のチャンネルから外れたと分かった。変更前の答えは使わない。
        shared -= "list"
        server.queryGate!!.complete(Unit)
        server.queryGate = null
        runCurrent()
        assertNull(hub.others.value["a"])
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(mapOf("a" to "detail"), server.queried(2), "今も共有しているチャンネルで読み直す")
        assertEquals(Presence.Active, hub.others.value["a"])
    }

    @Test
    fun aSaveSendsTheRevisionOfTheShownSettingsEvenWhenTheRosterIsAhead() = runTest {
        val server = Server(this)
        server.rev = 4
        var roster: Long? = null
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime }, knownRev = { roster })
        hub.start(online = true, visible = false, interactive = true)
        runCurrent()
        // 別の端末で通知を一時停止し（版 5）、名簿 Shape だけが先に届いた。表示している設定は版 4 のまま。
        server.dndUntil = "1970-01-01T02:00:00Z"
        server.rev = 5
        roster = 5
        assertFailsWith<OwnProfileConflict> { hub.setManualAway(true) }
        assertEquals(4L, server.calls.last { it.method == "PATCH" }.body!!["base_rev"]!!.jsonPrimitive.long)
        assertEquals("auto", server.override)
        assertTrue(hub.own.value.notificationsPaused(testScheduler.currentTime), "409 の現在値を表示する")
    }

    @Test
    fun aSlowSaveAnsweredAfterANewerConflictDoesNotRollTheSettingsBack() = runTest {
        val server = Server(this)
        server.rev = 4
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 停止の保存（版 5）の応答が遅れる間に、ステータスの保存の 409 で、ほかの端末が再開した版 6 を受け取った。
        server.patchGate = CompletableDeferred()
        val pause = async { hub.pauseNotifications(30 * minute) }
        runCurrent()
        hub.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 6, "dnd_resumed_at" to "1970-01-01T00:00:01Z"))
        server.patchGate!!.complete(Unit)
        pause.await()
        assertEquals(5L, server.rev)
        assertNull(hub.own.value.dndUntil, "遅れて届いた版 5 の応答で、版 6 の表示を戻さない")
        assertEquals(1_000L, hub.own.value.dndResumedAt)
    }

    @Test
    fun onlyAProfileWithoutTheDeadlineConfirmsTheEndOfAPause() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        hub.adoptProfile(obj("presence_override" to "auto", "dnd_until" to "1970-01-01T00:30:00Z"))
        advanceTimeBy(30 * minute + 1)
        assertEquals(30 * minute, hub.own.value.expiredUnconfirmed, "端末のタイマーで達した期限は確かめていない")
        // 期限より前に読んだ（dnd_until を含む）応答が遅れて届いても、確かめたことにしない。
        hub.adoptProfile(obj("presence_override" to "auto", "dnd_until" to "1970-01-01T00:30:00Z"))
        assertNull(hub.own.value.dndUntil)
        assertEquals(30 * minute, hub.own.value.expiredUnconfirmed)
        // dnd_until を含まない応答で確かめる。
        hub.adoptProfile(obj("presence_override" to "auto"))
        assertNull(hub.own.value.expiredUnconfirmed)
    }

    @Test
    fun aReadStartedBeforeAnAcceptedHeartbeatKeepsThePresenceAndManualSettingItLeft() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 読み込みの要求の後（応答の前）に、ほかの端末で手動の離席になり、heartbeat がそれを返した。
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        server.override = "away"
        advanceTimeBy(30 * second + 1)
        assertTrue(hub.own.value.manualAway)
        server.profileGate!!.complete(Unit)
        read.await()
        assertTrue(hub.own.value.manualAway, "読み込みの前の値（自動）で手動の離席を戻さない")
        assertEquals(Presence.Away, hub.own.value.presence)
    }

    @Test
    fun aNewerRosterRevisionReadsTheOwnProfileOnceAndFoldsRequestsDuringARead() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, server.reads().size)
        hub.noticeRev(5)
        runCurrent()
        assertEquals(1, server.reads().size, "同じ版では読まない")
        // ほかの端末で変わった（名簿には手動の離席と通知の一時停止がない）。
        server.rev = 6
        server.override = "away"
        server.profileGate = CompletableDeferred()
        hub.noticeRev(6)
        runCurrent()
        assertEquals(2, server.reads().size)
        // 読み込み中の版の進みは、その後の 1 回にまとめる。
        server.rev = 7
        hub.noticeRev(7)
        hub.noticeRev(7)
        runCurrent()
        assertEquals(2, server.reads().size)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        assertEquals(3, server.reads().size)
        assertEquals(7L, hub.settingsRev)
        assertTrue(hub.own.value.manualAway)
        hub.noticeRev(7)
        runCurrent()
        assertEquals(3, server.reads().size)
    }

    @Test
    fun aSaveAnsweredWithAnOlderRevisionThanOneAlreadyReadHasNoSideEffects() = runTest {
        val server = Server(this)
        server.rev = 4
        server.override = "away"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.manualAway)
        val beats = server.beats().size
        // 「アクティブに変更」（版 5）の応答が遅れる間に、ほかの端末がまた離席にした版 6 を受け取った。
        server.patchGate = CompletableDeferred()
        val save = async { hub.setManualAway(false) }
        runCurrent()
        hub.adoptProfile(obj("presence" to "away", "presence_override" to "away", "profile_rev" to 6))
        server.patchGate!!.complete(Unit)
        assertTrue(save.await())
        assertEquals(5L, server.rev)
        assertTrue(hub.own.value.manualAway, "古い版の応答で手動の離席を戻さない")
        runCurrent()
        assertEquals(beats, server.beats().size, "古い版の応答では、自動に戻した後の送信もしない")
    }

    @Test
    fun aNewerRosterRevisionDuringTheFirstReadIsReadAgainAfterIt() = runTest {
        val server = Server(this)
        server.rev = 5
        server.profileGate = CompletableDeferred()
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, server.reads().size)
        // 最初の読み込み（版 5 を返す）の最中に、名簿が版 6 を示した。
        hub.noticeRev(6)
        server.rev = 6
        server.override = "away"
        runCurrent()
        assertEquals(1, server.reads().size)
        // 版 5 の応答は名簿で見た版 6 より古いので採用せず、読み直しが終わるまで設定は分からないままにする。
        val first = server.profileGate!!
        server.profileGate = CompletableDeferred()
        first.complete(Unit)
        runCurrent()
        assertEquals(2, server.reads().size, "最初の応答の後にもう 1 回読む")
        assertFalse(hub.own.value.loaded, "古い版の応答では読み込み済みにしない（新着の判断を保留する）")
        assertTrue(hub.own.value.behindRoster)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        assertEquals(6L, hub.settingsRev)
        assertTrue(hub.own.value.loaded)
        assertFalse(hub.own.value.behindRoster)
        assertTrue(hub.own.value.manualAway)
    }

    @Test
    fun aStaleSaveAnswerKeepsTheSettingBehindTheRosterUntilTheSharedReadCatchesUp() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.loaded)
        assertFalse(hub.own.value.behindRoster)
        // 版 5 から停止を保存（版 6）する。その応答より先に、ほかの端末のステータスの変更（版 7）が名簿に届き、
        // 版 7 の読み込みは遅い。
        server.patchAnswerGate = CompletableDeferred()
        val saved = async { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }
        runCurrent()
        assertEquals(6L, server.rev)
        server.rev = 7
        server.profileGate = CompletableDeferred()
        hub.noticeRev(7)
        runCurrent()
        server.patchAnswerGate!!.complete(Unit)
        server.patchAnswerGate = null
        runCurrent()
        saved.await()
        // 版 6 の応答は捨てた。採用した設定（版 5）は名簿の版 7 に追いついていないので、保留を続ける。
        assertFalse(hub.own.value.pauseUnsettled)
        assertTrue(hub.own.value.behindRoster)
        assertEquals(5L, hub.settingsRev)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        assertEquals(7L, hub.settingsRev, "共有の読み込みの答え（サーバーの今の版）で判断し直す")
        assertFalse(hub.own.value.behindRoster)
        assertNotNull(hub.own.value.dndUntil)
    }

    @Test
    fun aHeartbeatAnswerPastTheSecondsItSentDoesNotOverrideALaterAutomaticAway() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 最後の操作は 5 秒。60分の5秒前（3600 秒）の送信は残り 5 秒を申告する。その応答は遅い。
        advanceTimeBy(5 * second)
        hub.recordActivity()
        advanceTimeBy(60 * minute - 5 * second - 1)
        server.beatGate = CompletableDeferred()
        runCurrent()
        advanceTimeBy(1)
        runCurrent()
        val sent = server.beats().last()
        assertEquals(60 * minute, sent.at)
        assertEquals(5, sent.body!!.text("remaining_seconds").toInt())
        // 直後に操作した（端末の無操作期限だけが延びる。送信中なので送らない）。
        advanceTimeBy(500)
        hub.recordActivity()
        // 5 秒の延長が切れた後の読み込みは、自動の離席を返す。
        advanceTimeBy(5_500)
        server.effective = "away"
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        read.await()
        assertEquals(Presence.Away, hub.own.value.presence)
        // 送信から 8 秒後に届いた先の heartbeat のアクティブの応答では、ランプを戻さない。
        server.effective = "active"
        advanceTimeBy(2_000)
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        assertEquals(Presence.Away, hub.own.value.presence)
        assertFalse(hub.own.value.manualAway)
    }

    @Test
    fun aRereadThatFailedBehindTheRosterIsRetriedWhenTheConnectionComesBack() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.loaded)
        // 名簿が版 6 に進んだが、切断で読み直しに失敗した。
        server.failProfile = true
        server.rev = 6
        hub.noticeRev(6)
        runCurrent()
        assertTrue(hub.own.value.behindRoster)
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        // 同じ名簿の版は再び知らされない。接続が戻ったら、読み込み済みでも読み直して保留を解く。
        server.failProfile = false
        val reads = server.reads().size
        hub.noticeRev(6)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(reads + 1, server.reads().size)
        assertEquals(6L, hub.settingsRev)
        assertFalse(hub.own.value.behindRoster)
    }

    @Test
    fun aPauseSaveAndItsRereadThatBothFailedAreCheckedWhenTheConnectionComesBack() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 切断で停止の保存がサーバーに届かず、直後の読み直しも失敗した。名簿の版は進まない。
        server.failProfile = true
        assertTrue(runCatching { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }.isFailure)
        runCurrent()
        assertTrue(hub.own.value.pauseUnsettled)
        assertTrue(hub.own.value.loaded)
        assertFalse(hub.own.value.behindRoster)
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        // 接続が戻ったら読み直し、保存されていない（通知はオン）と確かめて保留を解く。
        server.failProfile = false
        val reads = server.reads().size
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(reads + 1, server.reads().size)
        assertFalse(hub.own.value.pauseUnsettled)
        assertNull(hub.own.value.dndUntil)
    }

    @Test
    fun unlockingTheScreenWithZooInFrontIsNotAnOperationButSwitchingBackToZooIs() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // zoo を前面にしたまま画面を消し（画面オフの通知が先）、60分を過ぎてからロックを解除した。
        hub.update(online = true, visible = true, interactive = false)
        hub.update(online = true, visible = false, interactive = false)
        advanceTimeBy(61 * minute)
        runCurrent()
        val beats = server.beats().size
        hub.update(online = true, visible = false, interactive = true)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(beats, server.beats().size, "ロックの解除で前面に戻っただけでは送らない")
        assertNull(hub.own.value.presence)
        // 画面オフと背面が同時に届いた場合も同じ。
        hub.update(online = true, visible = false, interactive = false)
        advanceTimeBy(minute)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(beats, server.beats().size)
        assertNull(hub.own.value.presence)
        // ほかのアプリに切り替えてから zoo に戻したのは、zoo を開く操作。直ちに送る。
        hub.update(online = true, visible = false, interactive = true)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(beats + 1, server.beats().size)
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun aPauseSaveWithAnUnknownResultKeepsReadingAtAnIntervalUntilAReadSucceeds() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 停止の保存も、その後の読み直しも失敗した。オンラインのまま（オンラインの通知なしに接続が戻る）でも読み直す。
        server.failProfile = true
        assertTrue(runCatching { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }.isFailure)
        runCurrent()
        assertTrue(hub.own.value.pauseUnsettled)
        val reads = server.reads().size
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS - 1)
        runCurrent()
        assertEquals(reads, server.reads().size)
        advanceTimeBy(1)
        runCurrent()
        assertEquals(reads + 1, server.reads().size, "失敗したら間隔を置いて読み直す")
        assertTrue(hub.own.value.pauseUnsettled)
        // 読めたら保存されていない（通知はオン）と確かめて保留を解き、以後は読み直さない。
        server.failProfile = false
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS)
        runCurrent()
        assertEquals(reads + 2, server.reads().size)
        assertFalse(hub.own.value.pauseUnsettled)
        assertNull(hub.own.value.dndUntil)
        advanceTimeBy(5 * minute)
        runCurrent()
        assertEquals(reads + 2, server.reads().size, "読めたらやめる")
    }

    @Test
    fun afterAReconnectTheOwnSettingsStayUnconfirmedUntilTheRosterOrAReadOfThisConnection() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.reconnectUnconfirmed)
        // 切断した。戻った後の読み込みは遅い。名簿が今の接続で同じ版を示したら、読み込みを待たずに確かめ済みにする。
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.reconnectUnconfirmed)
        hub.rosterSynced(5)
        assertTrue(hub.own.value.reconnectUnconfirmed, "切断中の名簿では確かめない")
        server.profileGate = CompletableDeferred()
        val reads = server.reads().size
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(reads + 1, server.reads().size, "戻ったら本人の設定を読む")
        assertTrue(hub.own.value.reconnectUnconfirmed)
        hub.rosterSynced(5)
        assertFalse(hub.own.value.reconnectUnconfirmed)
        assertFalse(hub.own.value.behindRoster)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()

        // 名簿より先に、切断の後に始めた読み込みが答えたら確かめ済みにする。
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.reconnectUnconfirmed)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.reconnectUnconfirmed)

        // 名簿が新しい版を示したら、その版の設定を読むまで behindRoster で保留を続ける。
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        server.failProfile = true
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.reconnectUnconfirmed, "読み込みが失敗したら確かめていない")
        hub.rosterSynced(6)
        runCurrent()
        assertFalse(hub.own.value.reconnectUnconfirmed)
        assertTrue(hub.own.value.behindRoster)
    }

    @Test
    fun aFailedReadAfterAReconnectIsRetriedEveryThirtySecondsUntilOneAnswers() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        // 戻った後の読み込みが失敗した。停止の保存はしていない。名簿も確かめていない。
        server.failProfile = true
        val reads = server.reads().size
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(reads + 1, server.reads().size)
        assertTrue(hub.own.value.reconnectUnconfirmed)
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS - 1)
        runCurrent()
        assertEquals(reads + 1, server.reads().size)
        advanceTimeBy(1)
        runCurrent()
        assertEquals(reads + 2, server.reads().size, "確かめるまで30秒ごとに読み直す")
        // 読めたら確かめ済みにし、予約を取り消す。
        server.failProfile = false
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS)
        runCurrent()
        assertEquals(reads + 3, server.reads().size)
        assertFalse(hub.own.value.reconnectUnconfirmed)
        advanceTimeBy(5 * minute)
        runCurrent()
        assertEquals(reads + 3, server.reads().size, "答えたらやめる")
    }

    @Test
    fun theReconnectHoldAppliesBeforeTheFirstReadAndKeepsTheKnownPause() = runTest {
        val server = Server(this)
        server.rev = 5
        // 最初の読み込みが失敗した（設定を一度も読めていない）。
        server.failProfile = true
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.loaded)
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.reconnectUnconfirmed, "読めていなくても、切断したら保留する")
        // 知っている停止の値は、保留で書き換えない。
        val until = testScheduler.currentTime + 60 * minute
        hub.adoptProfile(obj("presence_override" to "auto", "profile_rev" to 5,
            "dnd_until" to kotlinx.datetime.Instant.fromEpochMilliseconds(until).toString()))
        hub.update(online = true, visible = true, interactive = true, resync = true)
        runCurrent()
        assertTrue(hub.own.value.reconnectUnconfirmed)
        assertEquals(until, hub.own.value.dndUntil)
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        assertEquals(until, hub.own.value.dndUntil)
    }

    @Test
    fun aResyncThatStaysOnlineHoldsUntilAReadOfThisConnectionOrTheRoster() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // オンラインのまま同期を張り直した（回線の切り替え）。読み込みが答えるまで保留する。
        server.profileGate = CompletableDeferred()
        val reads = server.reads().size
        hub.update(online = true, visible = true, interactive = true, resync = true)
        runCurrent()
        assertTrue(hub.own.value.reconnectUnconfirmed)
        assertEquals(reads + 1, server.reads().size, "張り直したら本人の設定を読む")
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        assertFalse(hub.own.value.reconnectUnconfirmed)
        // 前面への復帰で張り直したときも、読み込みは 1 回で確かめる。
        hub.update(online = true, visible = false, interactive = true)
        runCurrent()
        val before = server.reads().size
        server.profileGate = CompletableDeferred()
        hub.update(online = true, visible = true, interactive = true, resync = true)
        runCurrent()
        assertTrue(hub.own.value.reconnectUnconfirmed)
        // 名簿が今の接続で同じ版を示したら、読み込みを待たずに確かめ済みにする。
        hub.rosterSynced(5)
        assertFalse(hub.own.value.reconnectUnconfirmed)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        assertEquals(before + 1, server.reads().size)
    }

    @Test
    fun aRosterVersionAheadAfterAReconnectIsReadAgainEveryThirtySecondsUntilOneAnswers() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        // 戻った後の読み込みが失敗し、名簿が版 6 を示した。その版の読み込みも失敗した。
        server.failProfile = true
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        server.rev = 6
        hub.rosterSynced(6)
        runCurrent()
        assertFalse(hub.own.value.reconnectUnconfirmed)
        assertTrue(hub.own.value.behindRoster)
        val reads = server.reads().size
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS)
        runCurrent()
        assertEquals(reads + 1, server.reads().size, "名簿の版に追いつくまで30秒ごとに読み直す")
        server.failProfile = false
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS)
        runCurrent()
        assertFalse(hub.own.value.behindRoster)
        val done = server.reads().size
        advanceTimeBy(5 * minute)
        runCurrent()
        assertEquals(done, server.reads().size, "追いついたらやめる")
    }

    @Test
    fun aFailedFirstReadIsRetriedEveryThirtySecondsWhileOnline() = runTest {
        val server = Server(this)
        server.rev = 5
        server.failProfile = true
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.loaded)
        val reads = server.reads().size
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS)
        runCurrent()
        assertEquals(reads + 1, server.reads().size, "読めるまで30秒ごとに読み直す")
        server.failProfile = false
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS)
        runCurrent()
        assertTrue(hub.own.value.loaded)
        val done = server.reads().size
        advanceTimeBy(5 * minute)
        runCurrent()
        assertEquals(done, server.reads().size)
    }

    @Test
    fun anAnsweredReadThatCannotBeAdoptedKeepsRetryingTheUnknownPauseSave() = runTest {
        // 版を返さない旧サーバー。
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        server.failProfile = true
        assertTrue(runCatching { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }.isFailure)
        runCurrent()
        assertTrue(hub.own.value.pauseUnsettled)
        // 10秒後に読み直しが答えたが、読む間にほかの保存（ステータスなど）の応答を採用したので、この答えは使えない。
        advanceTimeBy(10 * second)
        server.failProfile = false
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        hub.adoptProfile(obj("presence_override" to "auto"))
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertTrue(hub.own.value.pauseUnsettled, "採用できない答えでは保留を解かない")
        val reads = server.reads().size
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS)
        runCurrent()
        assertEquals(reads + 1, server.reads().size, "まだ保留しているので、間隔を置いて読み直す")
        assertFalse(hub.own.value.pauseUnsettled)
    }

    @Test
    fun anAnsweredReadCancelsTheHeldReadRetrySoALaterHoldWaitsTheFullInterval() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 停止の保存も読み直しも失敗し、30秒後の読み直しを予約した。
        server.failProfile = true
        assertTrue(runCatching { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }.isFailure)
        runCurrent()
        assertTrue(hub.own.value.pauseUnsettled)
        // 10秒後、ほかの読み込み（前面への復帰など）が答えて保留が解けた。
        advanceTimeBy(10 * second)
        server.failProfile = false
        hub.loadOwn(fresh = true)
        runCurrent()
        assertFalse(hub.own.value.pauseUnsettled)
        // 20秒後、次の停止の保存と読み直しがまた失敗した。その読み直しは、この失敗から30秒後に行う（前の予約で早めない）。
        advanceTimeBy(10 * second)
        server.failProfile = true
        assertTrue(runCatching { hub.pauseNotifications(testScheduler.currentTime + 60 * minute) }.isFailure)
        runCurrent()
        val reads = server.reads().size
        advanceTimeBy(PRESENCE_HELD_READ_RETRY_MS - 1)
        runCurrent()
        assertEquals(reads, server.reads().size, "答えた読み込みで前の予約を取り消す")
        advanceTimeBy(1)
        runCurrent()
        assertEquals(reads + 1, server.reads().size)
    }

    @Test
    fun openingTheMenuDuringAReadReadsAgainAfterItOnlyWhileTheSettingsAreStillStale() = runTest {
        val server = Server(this)
        server.rev = 5
        // 最初の読み込みに応答がない（切断中に始めた読み込みなど）。
        server.profileGate = CompletableDeferred()
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, server.reads().size)
        // その間にメニューを開いた。並べて読まず、読み込みが終わった時点で判断する。
        hub.retryOwn()
        runCurrent()
        assertEquals(1, server.reads().size)
        server.profileGate = null
        advanceTimeBy(PRESENCE_PROFILE_READ_TIMEOUT_MS + 1)
        runCurrent()
        assertEquals(2, server.reads().size, "失敗してまだ読めていないので、もう 1 回読む")
        assertTrue(hub.own.value.loaded)
        assertEquals(5L, hub.settingsRev)
        // 読めて古くなければ、読み込み中に開いたメニューでは読み直さない。
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        assertEquals(3, server.reads().size)
        hub.retryOwn()
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertEquals(3, server.reads().size, "読めて古くなければ読み直さない")
    }

    @Test
    fun theAnswerDeadlineCountsFromWhenTheRequestWasCheckedNotFromBeforeTheAuthWait() = runTest {
        val server = Server(this)
        var authDelay = 0L
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                // 認証ヘッダーの取得（1回目だけ遅い）。
                val wait = authDelay
                authDelay = 0
                delay(wait)
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        advanceTimeBy(5 * second)
        hub.recordActivity()
        // 3590 秒に読んだ設定は自動の離席。
        advanceTimeBy(60 * minute - 15 * second)
        server.effective = "away"
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        read.await()
        assertEquals(Presence.Away, hub.own.value.presence)
        // 3600 秒（残り 5 秒）の送信は認証ヘッダーを 3 秒待ち、残り 2 秒で送る。応答はすぐ届く。
        server.effective = "active"
        authDelay = 3 * second
        advanceTimeBy(10 * second)
        runCurrent()
        advanceTimeBy(3 * second)
        runCurrent()
        assertEquals(60 * minute + 3 * second, server.beats().last().at)
        assertEquals(2, server.beats().last().body!!.text("remaining_seconds").toInt())
        assertEquals(Presence.Active, hub.own.value.presence, "送った時点から 2 秒以内の応答は有効")
    }

    @Test
    fun anExpiredAnswerDoesNotKeepThePresenceOfAReadStartedBeforeIt() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        advanceTimeBy(5 * second)
        hub.recordActivity()
        // 3600 秒（残り 5 秒）の送信の応答は遅い。
        advanceTimeBy(60 * minute - 5 * second - 1)
        server.beatGate = CompletableDeferred()
        runCurrent()
        advanceTimeBy(1)
        runCurrent()
        assertEquals(5, server.beats().last().body!!.text("remaining_seconds").toInt())
        advanceTimeBy(500)
        hub.recordActivity()
        // 延長が切れた後に読み込みを始める（応答は遅い。値は自動の離席）。
        advanceTimeBy(5_500)
        server.effective = "away"
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        // 期限を過ぎた heartbeat の応答が先に届く（捨てる）。
        server.effective = "active"
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        // その後に届いた読み込みの自動の離席を使う。
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertEquals(Presence.Away, hub.own.value.presence)
    }

    @Test
    fun aReadStartedBeforeTheLampWasClearedDoesNotBringBackItsActive() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        // 読み込みはアクティブを読んだが、応答を処理する前に端末が眠り、ランプを不明にした（眠っている間は読み込みの
        // 期限も進まないので、ここでは期限より短く進める）。
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        hub.update(online = true, visible = false, interactive = false)
        advanceTimeBy(5 * second)
        runCurrent()
        assertNull(hub.own.value.presence)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertTrue(hub.own.value.loaded)
        assertNull(hub.own.value.presence, "失効前に読んだアクティブで戻さない")
        // 失効の後に始めた読み込みは使う。
        server.override = "away"
        hub.loadOwn(fresh = true)
        assertEquals(Presence.Away, hub.own.value.presence)
        assertTrue(hub.own.value.manualAway)
    }

    @Test
    fun aReadEndingTheManualAwayAfterTheLampWasClearedLeavesTheLampUnknown() = runTest {
        val server = Server(this)
        server.override = "away"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.manualAway)
        // ほかの端末が手動の離席を解除し、読み込みはそれ（アクティブ）を読んだが、応答を処理する前に端末が眠った。
        server.override = "auto"
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        hub.update(online = true, visible = false, interactive = false)
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(Presence.Away, hub.own.value.presence, "手動の離席中は離席を示し続ける")
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertFalse(hub.own.value.manualAway, "読み込みの解除を示す")
        assertNull(hub.own.value.presence, "終わった手動の離席の離席も、不明にする前に読んだアクティブも示さない")
    }

    @Test
    fun aReadStartedBeforeFailedHeartbeatsLetTheLeaseLapseDoesNotBringBackItsActive() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        // 0 秒の送信の後、heartbeat が失敗し続ける（切断中も同じく、リースが切れたら不明にする）。
        server.failBeats = true
        advanceTimeBy(110 * second)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence, "リースの間はランプを残す")
        // 110 秒に始めた読み込みはアクティブを読んだが、応答の前の 120 秒にリースが切れたと分かった。
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        advanceTimeBy(10 * second)
        runCurrent()
        assertNull(hub.own.value.presence)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertTrue(hub.own.value.loaded)
        assertNull(hub.own.value.presence, "リースが切れる前に読んだアクティブで戻さない")
    }

    @Test
    fun aReadStartedBeforeTheIdleHourClearedTheLampKeepsItClearedButAppliesItsSettings() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        // 60分の5秒前に読み込みを始める（アクティブ・通知の一時停止中を読む。応答は遅い）。
        advanceTimeBy(60 * minute - 5 * second)
        runCurrent()
        server.dndUntil = kotlinx.datetime.Instant.fromEpochMilliseconds(testScheduler.currentTime + 60 * minute).toString()
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        // 無操作60分でランプを不明にした。
        advanceTimeBy(10 * second)
        runCurrent()
        assertNull(hub.own.value.presence)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertNull(hub.own.value.presence, "無操作で消した後に、その前に始めた読み込みのアクティブで戻さない")
        assertNotNull(hub.own.value.dndUntil, "通知の一時停止は読み込みのとおりに使う")
    }

    @Test
    fun aResumeChosenFromASheetOpenedBeforeAnotherDeviceChangedThePauseIsAConflict() = runTest {
        val server = Server(this)
        server.rev = 5
        server.dndUntil = kotlinx.datetime.Instant.fromEpochMilliseconds(30 * minute).toString()
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // シートを開いたときの版は 5。その後、ほかの端末が停止を 2 時間に変え（版 6）、この端末も読み直した。
        val opened = hub.settingsRev
        assertEquals(5L, opened)
        server.dndUntil = kotlinx.datetime.Instant.fromEpochMilliseconds(2 * 60 * minute).toString()
        server.rev = 6
        hub.loadOwn(fresh = true)
        assertEquals(6L, hub.settingsRev)
        // 開いたときの版で「通知を再開」を送る。新しい停止を取り消さず、409 で今の値を受け取る。
        assertFailsWith<OwnProfileConflict> { hub.pauseNotifications(null, baseRev = opened) }
        assertEquals(5L, server.calls.last { it.method == "PATCH" }.body!!["base_rev"]!!.jsonPrimitive.long)
        assertNotNull(server.dndUntil, "サーバーの停止はそのまま")
        assertEquals(2 * 60 * minute, hub.own.value.dndUntil)
    }

    @Test
    fun periodicHeartbeatsAreCountedFromTheSendAfterTheAuthWait() = runTest {
        val server = Server(this)
        // 起動時の認証の準備に10秒かかる。画面は点いたまま。
        var authWait = true
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                if (authWait) delay(10 * second)
                authWait = false
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        advanceTimeBy(75 * second)
        runCurrent()
        assertEquals(listOf(10 * second, 40 * second, 70 * second), server.beats().map { it.at },
            "実際の送信から30秒ごとに送る（認証を待つ前から数えて、30秒の送信を飛ばさない）")
    }

    @Test
    fun anImmediateSendRequestedDuringASendIsSentAfterItUnlessALaterSendReported() = runTest {
        val server = Server(this)
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 0 秒の送信の後、送信が失敗し続ける。90 秒の定期の送信は応答が遅い。
        server.failBeats = true
        advanceTimeBy(60 * second + 1)
        runCurrent()
        server.failBeats = false
        server.beatGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(4, server.beats().size)
        // その送信中に、リースを過ぎた後の操作があった（即時の送信が必要）。覚えておき、送信中の要求が終わってから送る。
        advanceTimeBy(1 * second)
        hub.recordActivity()
        runCurrent()
        assertEquals(4, server.beats().size, "送信中には重ねて送らない")
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        assertEquals(5, server.beats().size, "送信中の要求の後に 1 回送る")
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun anImmediateSendIsSkippedWhenASendStartedAfterTheRequestAlreadyReported() = runTest {
        val server = Server(this)
        // 認証の準備が長い間に即時の送信が求められ、その後に始まった（認証を待った後の）要求が報告した。
        var authWait = 0L
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                val wait = authWait
                authWait = 0
                delay(wait)
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        server.failBeats = true
        advanceTimeBy(60 * second + 1)
        runCurrent()
        server.failBeats = false
        authWait = 5 * second
        advanceTimeBy(30 * second)
        runCurrent()
        val beats = server.beats().size
        advanceTimeBy(1 * second)
        hub.recordActivity()
        advanceTimeBy(10 * second)
        runCurrent()
        assertEquals(beats + 1, server.beats().size, "求めた後に始めた送信が報告済みなら、重ねて送らない")
    }

    @Test
    fun aLeaseThatLapsesDuringTheAuthWaitStopsTheSendUntilAnOperation() = runTest {
        val server = Server(this)
        var authWait = 0L
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                val wait = authWait
                authWait = 0
                delay(wait)
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = false, interactive = true)
        hub.recordActivity()
        runCurrent()
        assertEquals(1, server.beats().size)
        // 画面を消し、85 秒で点けた（画面オンだけでは操作に数えない）。認証を10秒待つ間に、リース（90秒）が切れた。
        hub.update(online = true, visible = false, interactive = false)
        advanceTimeBy(85 * second)
        authWait = 10 * second
        hub.update(online = true, visible = false, interactive = true)
        advanceTimeBy(10 * second + 1)
        runCurrent()
        assertEquals(1, server.beats().size, "リースが切れた後は、本人の操作まで送らない")
        assertNull(hub.own.value.presence)
        // 操作したら送る。
        hub.recordActivity()
        runCurrent()
        assertEquals(2, server.beats().size)
    }

    @Test
    fun settingActiveSendsEvenWhenTheAuthWaitOfAnEarlierSendRunsPastTheLease() = runTest {
        val server = Server(this)
        var authWait = 0L
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                val wait = authWait
                authWait = 0
                delay(wait)
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        hub.recordActivity()
        runCurrent()
        assertEquals(1, server.beats().size)
        assertTrue(hub.setManualAway(true))
        assertTrue(hub.own.value.manualAway)
        // 画面を消し、80 秒で点けた。そのときの送信は認証を14秒待ち、その間にリース（90秒）が切れるので送らない。
        hub.update(online = true, visible = true, interactive = false)
        advanceTimeBy(80 * second)
        authWait = 14 * second
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        // その送信の待ち中に「アクティブに変更」を押した。先の送信が送らずに終わっても、この操作の送信は前の成功からの
        // 90秒で止めずに送り、その結果を返す。
        advanceTimeBy(5 * second)
        val result = async { hub.setManualAway(false) }
        advanceTimeBy(10 * second)
        runCurrent()
        assertTrue(result.await(), "先に待っていた送信を送らなくても、アクティブに変更の送信の結果を返す")
        assertEquals(2, server.beats().size)
        assertFalse(hub.own.value.manualAway)
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun anImmediateSendKeptDuringASendIsSentAfterItEvenPastTheLeaseOfThatSend() = runTest {
        val server = Server(this)
        // 端末の休止で、時計（壁時計）だけが進む。
        var skew = 0L
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime + skew },
            heartbeatSend = { body, beforeSend ->
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = false, interactive = true)
        hub.recordActivity()
        runCurrent()
        assertEquals(1, server.beats().size)
        // 30 秒の送信は要求を始めた（送った時刻は 30 秒）が、応答の前に端末が休止し、時計が 115 秒になった。
        server.beatGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(2, server.beats().size)
        skew = 85 * second
        // リースが切れた後の操作。送信中なので、即時の送信として覚える。
        hub.recordActivity()
        runCurrent()
        // 121 秒に先の送信が成功した。覚えた送信は、その送信（30 秒）からのリースを過ぎていても送る。
        skew += 6 * second
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        assertEquals(3, server.beats().size, "本人の操作から求めた送信は、先の送信からのリースで止めない")
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun anOperationAfterAnHourIdleSendsEvenWhenTheAuthWaitRunsPastTheLease() = runTest {
        val server = Server(this)
        var authWait = 0L
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                val wait = authWait
                authWait = 0
                delay(wait)
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = false, interactive = true)
        hub.recordActivity()
        runCurrent()
        // 操作から60分まで30秒ごとに送り（最後は 59 分 30 秒）、その後は送らない。
        advanceTimeBy(60 * 60 * second + 50 * second)
        runCurrent()
        val beats = server.beats().size
        assertNull(hub.own.value.presence)
        // 60 分 50 秒の操作で直ちに送る。認証を14秒待つ間に、最後の送信からのリース（90秒）が切れても送る。
        authWait = 14 * second
        hub.recordActivity()
        advanceTimeBy(14 * second + 1)
        runCurrent()
        assertEquals(beats + 1, server.beats().size, "本人の操作から始めた送信は、前の成功からのリースで止めない")
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun aFirstReadWithADifferentManualSettingDropsTheStartupHeartbeatAnswer() = runTest {
        val server = Server(this)
        server.rev = 5
        // 起動時の heartbeat はサーバーで自動の設定のまま処理されたが、応答が遅い。その間にほかの端末が手動の離席にし、
        // 最初の読み込みがそれを返した。
        server.override = "away"
        server.beatGate = CompletableDeferred()
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.loaded)
        assertTrue(hub.own.value.manualAway)
        server.override = "auto"
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        assertTrue(hub.own.value.manualAway, "読み込みの前に送った heartbeat の応答で、読み込んだ手動の離席を戻さない")
        assertEquals(Presence.Away, hub.own.value.presence)
    }

    @Test
    fun theLeaseIsCountedFromTheSendAfterTheAuthWait() = runTest {
        val server = Server(this)
        // 最初の認証の準備（トークンの更新）に10秒かかる。リースはサーバーが受け取った時刻（要求を始める直前）から数える。
        var authWait = true
        val hub = PresenceHub("me", backgroundScope, server::handle, { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                if (authWait) delay(10 * second)
                authWait = false
                beforeSend()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        advanceTimeBy(10 * second + 1)
        runCurrent()
        assertEquals(listOf(10 * second), server.beats().map { it.at })
        hub.update(online = true, visible = false, interactive = false)
        // 実際の送信から85秒（認証を待ち始めてから95秒）で画面を点けた。リースは残っているので、操作を待たずに送る。
        advanceTimeBy(85 * second - 1)
        hub.update(online = true, visible = false, interactive = true)
        runCurrent()
        assertEquals(2, server.beats().size, "認証を待った時間だけリースを早く切らさない")
    }

    @Test
    fun hidingGoingOfflineOrAFailedHeartbeatCancelsTheQueryRequestItself() = runTest {
        val server = Server(this)
        server.active += "a"
        var cancelled = 0
        val hub = PresenceHub("me", backgroundScope, { path, method, body ->
            try {
                server.handle(path, method, body)
            } catch (stop: CancellationException) {
                if (path == "/api/presence/query") cancelled++
                throw stop
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a")
        // 照会の応答が遅い間に、非表示・切断・heartbeat の失敗が起きたら、要求そのものを取り消す（応答を無視するだけでなく）。
        server.queryGate = CompletableDeferred()
        advanceTimeBy(300)
        runCurrent()
        hub.update(online = true, visible = false, interactive = true)
        runCurrent()
        assertEquals(1, cancelled, "非表示")
        hub.update(online = true, visible = true, interactive = true)
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(2, server.queries().size)
        hub.update(online = false, visible = true, interactive = true)
        runCurrent()
        assertEquals(2, cancelled, "切断")
        hub.update(online = true, visible = true, interactive = true)
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(3, server.queries().size)
        server.failBeats = true
        hub.recordActivity()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(3, cancelled, "heartbeat の失敗")
    }

    @Test
    fun aSlowTokenRefreshDoesNotKeepHeartbeatsQueriesOrReadsPastTheirDeadline() = runTest {
        val server = Server(this)
        server.active += "a"
        // 認証の準備（取り消せないトークンの更新）が 30 秒かかる。
        var slow = false
        suspend fun auth() { if (slow) withContext(NonCancellable) { delay(30 * second) } }
        val hub = PresenceHub("me", backgroundScope, { path, method, body -> auth(); currentCoroutineContext().ensureActive(); server.handle(path, method, body) },
            { testScheduler.currentTime },
            heartbeatSend = { body, beforeSend ->
                auth()
                beforeSend()
                currentCoroutineContext().ensureActive()
                server.handle("/api/presence/heartbeat", "POST", body)
            })
        hub.start(online = true, visible = true, interactive = true)
        hub.retain("a")
        advanceTimeBy(300)
        runCurrent()
        assertEquals(Presence.Active, hub.others.value["a"])
        slow = true
        // 本人の設定の読み込みは15秒で待つのをやめる（更新の終わりを待たない）。
        val read = async { hub.loadOwn(fresh = true) }
        advanceTimeBy(PRESENCE_PROFILE_READ_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(read.isCompleted)
        // 30 秒の heartbeat と照会も15秒で失敗とし、相手のランプを消す（照会の失敗）。
        advanceTimeBy(30 * second)
        runCurrent()
        assertNull(hub.others.value["a"])
        // 更新が終わった後、取り消した要求は送らない。
        val beats = server.beats().size
        advanceTimeBy(30 * second)
        runCurrent()
        slow = false
        assertEquals(beats, server.beats().size)
    }

    @Test
    fun aNewerReadWithADifferentManualSettingWinsOverAHeartbeatAnsweredDuringIt() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(5L, hub.settingsRev)
        assertFalse(hub.own.value.manualAway)
        advanceTimeBy(25 * second)
        // ほかの端末が手動の離席にした（版 6）。読み込みはそれを読むが、応答は遅い（読み込みの期限の内）。
        server.override = "away"
        server.rev = 6
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        // 読む間に、手動の離席の前に処理された heartbeat の応答（自動・アクティブ）が届いた。
        server.override = "auto"
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(2, server.beats().size)
        assertEquals(Presence.Active, hub.own.value.presence)
        server.override = "away"
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertEquals(6L, hub.settingsRev)
        assertTrue(hub.own.value.manualAway, "新しい版の手動の離席を示す")
        assertEquals(Presence.Away, hub.own.value.presence)
    }

    @Test
    fun aNewerReadEndingTheManualAwayShowsTheReadsPresenceOverAHeartbeatAnsweredDuringIt() = runTest {
        val server = Server(this)
        server.rev = 5
        server.override = "away"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.manualAway)
        assertEquals(Presence.Away, hub.own.value.presence)
        advanceTimeBy(25 * second)
        // ほかの端末が手動の離席を解除した（版 6）。読み込みはそれを読むが、応答は遅い（読み込みの期限の内）。
        server.override = "auto"
        server.rev = 6
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        // 読む間に、解除の前に処理された heartbeat の応答（手動の離席）が届いた。
        server.override = "away"
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(2, server.beats().size)
        assertTrue(hub.own.value.manualAway)
        server.override = "auto"
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertEquals(6L, hub.settingsRev)
        assertFalse(hub.own.value.manualAway, "新しい版の解除を示す")
        assertEquals(Presence.Active, hub.own.value.presence, "終わった手動の離席から来た離席のランプを残さない")
    }

    @Test
    fun aHeartbeatSentBeforeANewerReadChangedTheManualSettingIsNotApplied() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.manualAway)
        // 30 秒の heartbeat を送ったが、応答は遅い。その間にほかの端末が手動の離席にし（版 6）、それを読んだ。
        server.beatGate = CompletableDeferred()
        advanceTimeBy(30 * second)
        runCurrent()
        assertEquals(2, server.beats().size)
        server.override = "away"
        server.rev = 6
        hub.loadOwn(fresh = true)
        assertTrue(hub.own.value.manualAway)
        // heartbeat は離席の前の設定（自動・アクティブ）で答えた。新しい版の手動の離席を戻さない。
        server.override = "auto"
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        assertTrue(hub.own.value.manualAway, "読み込みの前に送った heartbeat の応答で手動の離席を戻さない")
        assertEquals(Presence.Away, hub.own.value.presence)
    }

    @Test
    fun aSameRevisionReadKeepsTheManualSettingOfAHeartbeatAcceptedDuringIt() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        advanceTimeBy(25 * second)
        // 読み込みは版 5（自動）を読んだ。応答の前に、heartbeat が手動の離席を返した（版の進んだ名簿はまだ届かない）。
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        server.override = "away"
        advanceTimeBy(5 * second)
        runCurrent()
        assertTrue(hub.own.value.manualAway)
        server.override = "auto"
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertEquals(5L, hub.settingsRev)
        assertTrue(hub.own.value.manualAway, "同じ版の読み込みで heartbeat の手動の離席を戻さない")
        assertEquals(Presence.Away, hub.own.value.presence)
    }

    @Test
    fun aStaleSameRevisionReadKeepsBothTheManualSettingAndTheLampOfAHeartbeatEndingManualAway() = runTest {
        // 版 5 と、版を返さない旧サーバーのどちらでも。
        for (startRev in listOf<Long?>(5, null)) {
            val server = Server(this)
            server.rev = startRev
            server.override = "away"
            val hub = hub(server)
            hub.start(online = true, visible = true, interactive = true)
            runCurrent()
            assertTrue(hub.own.value.manualAway)
            assertEquals(Presence.Away, hub.own.value.presence)
            advanceTimeBy(25 * second)
            // 読み込みは手動の離席（同じ版）を読んだ。応答の前に、ほかの端末が自動に戻し、heartbeat がアクティブを返した。
            server.profileGate = CompletableDeferred()
            val read = async { hub.loadOwn(fresh = true) }
            runCurrent()
            server.override = "auto"
            advanceTimeBy(5 * second)
            runCurrent()
            assertFalse(hub.own.value.manualAway)
            assertEquals(Presence.Active, hub.own.value.presence)
            server.override = "away"
            server.profileGate!!.complete(Unit)
            server.profileGate = null
            runCurrent()
            read.await()
            assertEquals(startRev, hub.settingsRev)
            assertFalse(hub.own.value.manualAway, "古い読み込みで手動の離席に戻さない（メニューは自動のまま）: rev=$startRev")
            assertEquals(Presence.Active, hub.own.value.presence, "点も heartbeat のまま: rev=$startRev")
            server.override = "auto"
            hub.stop()
        }
    }

    @Test
    fun aSaveOrConflictAnswerArrivingOfflineLeavesTheLampUnknownButAppliesTheSettings() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        // 通知の一時停止を保存したが、応答の前に切断した。応答（アクティブ）は切断の後に届いた。
        server.patchAnswerGate = CompletableDeferred()
        val until = testScheduler.currentTime + 30 * minute
        val save = async { hub.pauseNotifications(until) }
        runCurrent()
        hub.update(online = false, visible = true, interactive = true)
        server.patchAnswerGate!!.complete(Unit)
        server.patchAnswerGate = null
        save.await()
        assertNull(hub.own.value.presence, "オフラインの間は保存の応答の在席で点けない")
        assertEquals(until, hub.own.value.dndUntil, "通知の一時停止は反映する")
        assertEquals(6L, hub.settingsRev)
        // 409 の現在値（ほかの端末で手動の離席・版 8）も、手動の設定と版は反映し、自動のアクティブでは点けない。
        server.rev = 7
        assertFailsWith<OwnProfileConflict> { hub.setManualAway(true) }
        assertEquals(7L, hub.settingsRev)
        server.rev = 8
        server.override = "auto"
        assertFailsWith<OwnProfileConflict> { hub.setManualAway(true) }
        assertEquals(8L, hub.settingsRev)
        assertFalse(hub.own.value.manualAway)
        assertNull(hub.own.value.presence)
        // 手動の離席は、オフラインでも離席を示す。
        server.rev = 9
        server.override = "away"
        assertFailsWith<OwnProfileConflict> { hub.setManualAway(false) }
        assertTrue(hub.own.value.manualAway)
        assertEquals(Presence.Away, hub.own.value.presence)
    }

    @Test
    fun aReadWhileOnlyInTheBackgroundDoesNotLightTheOwnLampButShowsManualAway() = runTest {
        val server = Server(this)
        // 背面だけで始まり、まだ操作がない（この端末は在席を送らない）。サーバーはほかの端末のアクティブを返す。
        val hub = hub(server)
        hub.start(online = true, visible = false, interactive = true)
        runCurrent()
        assertEquals(0, server.beats().size)
        assertTrue(hub.own.value.loaded)
        assertNull(hub.own.value.presence, "読み込みの在席で本人のランプを点けない")
        server.override = "away"
        hub.loadOwn(fresh = true)
        assertTrue(hub.own.value.manualAway)
        assertEquals(Presence.Away, hub.own.value.presence, "手動の離席は示す")
        // 前面に戻したら（操作）、送った heartbeat と読み込みでランプを点ける。
        server.override = "auto"
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
    }

    @Test
    fun openingTheMenuReadsAgainAfterAFailedReadOfANewerRevisionOnly() = runTest {
        val server = Server(this)
        server.rev = 5
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, server.reads().size)
        hub.retryOwn()
        runCurrent()
        assertEquals(1, server.reads().size, "設定が分かっていて新しい版もなければ読まない")
        // 名簿が版 6 を示したが、その読み込みは失敗した。設定は分かっている（読み込み済み）が古い。
        server.failProfile = true
        hub.noticeRev(6)
        runCurrent()
        assertEquals(2, server.reads().size)
        assertTrue(hub.own.value.loaded)
        server.failProfile = false
        server.rev = 6
        hub.retryOwn()
        runCurrent()
        assertEquals(3, server.reads().size)
        assertEquals(6L, hub.settingsRev)
        hub.retryOwn()
        runCurrent()
        assertEquals(3, server.reads().size, "追いついたら読まない")
    }

    @Test
    fun aNewerReadWithTheSameManualSettingKeepsTheHeartbeatsAutomaticPresence() = runTest {
        val server = Server(this)
        server.rev = 5
        server.effective = "away"
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(Presence.Away, hub.own.value.presence)
        advanceTimeBy(25 * second)
        // ステータスだけの変更（版 6）を読む間に、heartbeat がアクティブを返した。手動の設定は同じ（自動）。
        server.rev = 6
        server.profileGate = CompletableDeferred()
        val read = async { hub.loadOwn(fresh = true) }
        runCurrent()
        server.effective = "active"
        advanceTimeBy(5 * second)
        runCurrent()
        assertEquals(2, server.beats().size)
        assertEquals(Presence.Active, hub.own.value.presence)
        server.profileGate!!.complete(Unit)
        server.profileGate = null
        runCurrent()
        read.await()
        assertEquals(6L, hub.settingsRev)
        assertEquals(Presence.Active, hub.own.value.presence, "読み込みの自動の離席で heartbeat のアクティブを戻さない")
        assertFalse(hub.own.value.manualAway)
    }

    @Test
    fun anAutomaticAwayReadBeforeTheHeartbeatAnswerLeavesTheLampActive() = runTest {
        val server = Server(this)
        // 自動の離席から始まる。GET は離席（自動）を返し、並行する heartbeat の応答は effective_presence でアクティブ。
        server.effective = "away"
        server.beatGate = CompletableDeferred()
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertTrue(hub.own.value.loaded)
        assertFalse(hub.own.value.manualAway)
        server.effective = "active"
        server.beatGate!!.complete(Unit)
        server.beatGate = null
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        assertFalse(hub.own.value.manualAway, "手動の設定は読み込みのとおり自動")
    }

    @Test
    fun theFirstSaveReadsTheOwnProfileFirstAndDoesNotSaveWithoutIt() = runTest {
        val server = Server(this)
        server.rev = 3
        server.failProfile = true
        val hub = hub(server)
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.loaded)
        // 読めないうちは、base_rev なしで保存しない。
        assertFailsWith<OwnProfileUnavailable> { hub.setManualAway(true) }
        assertTrue(server.calls.none { it.method == "PATCH" })
        // 読めたら、その版を base_rev に送る。
        server.failProfile = false
        hub.pauseNotifications(30 * minute)
        val patch = server.calls.single { it.method == "PATCH" }
        assertEquals(3, patch.body!!.text("base_rev").toInt())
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
