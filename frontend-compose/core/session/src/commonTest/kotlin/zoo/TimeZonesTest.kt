@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package zoo

import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.*
import kotlinx.datetime.TimeZone
import kotlinx.serialization.json.*

private operator fun JsonObject.plus(other: JsonObject) = JsonObject(this as Map<String, JsonElement> + other)

/** タイムゾーンの自動設定と現地時刻（docs/user-status.md の段階 4）。通信と端末の値は外部境界として差し替える。 */
class TimeZonesTest {
    private val minute = 60_000L

    /** アカウントの設定を持つサーバー。保存の規則は #1299 の API と同じ（検出は自動のときだけ反映）。 */
    private class Account(name: String? = null, automatic: Boolean = true) {
        val zone = MutableStateFlow<OwnZone?>(OwnZone(name, automatic))
        val sent = mutableListOf<Pair<String, Boolean?>>()
        var fail: Exception? = null
        var gate: CompletableDeferred<Unit>? = null

        suspend fun save(name: String, automatic: Boolean?): OwnZone? {
            sent += name to automatic
            gate?.await()
            fail?.let { throw it }
            val current = zone.value!!
            zone.value = when {
                automatic != null -> OwnZone(name, automatic)
                current.automatic -> current.copy(name = name)
                else -> current
            }
            return zone.value
        }
    }

    private class Store : DetectedZoneStore {
        var value: String? = null
        override fun read() = value
        override fun write(zone: String) { value = zone }
    }

    private fun TestScope.sync(
        account: Account, store: Store, device: () -> String?, foreground: () -> Boolean = { true },
        first: MutableList<String> = mutableListOf(), online: () -> Boolean = { true },
    ) = DeviceZoneSync(account.zone, account::save, device, store, backgroundScope, foreground, online, first::add)

    @Test
    fun theActionSendsOnlyWhenTheDeviceChangedOrTheAccountHasNone() {
        val auto = OwnZone("Asia/Tokyo", true)
        assertEquals(ZoneAction.Skip, zoneAction("Asia/Tokyo", "Asia/Tokyo", auto))
        // 同じ値は送らずに、この端末の検出として覚える。
        assertEquals(ZoneAction.Keep, zoneAction("Asia/Tokyo", null, auto))
        // 端末の値が前回から変わった。
        assertEquals(ZoneAction.Send, zoneAction("Europe/Paris", "Asia/Tokyo", auto))
        assertEquals(ZoneAction.Send, zoneAction("Europe/Paris", null, auto))
        // 動いていない端末は、別の端末が後から設定した値を取り戻さない。
        assertEquals(ZoneAction.Skip, zoneAction("Europe/Paris", "Europe/Paris", auto))
        // アカウントに値がなくても、前回の検出（400 で残した値）と同じなら送らない。初めての端末は送る。
        assertEquals(ZoneAction.Skip, zoneAction("Asia/Tokyo", "Asia/Tokyo", OwnZone(null, true)))
        assertEquals(ZoneAction.Send, zoneAction("Asia/Tokyo", null, OwnZone(null, true)))
        // 手動のあいだは何もしない。
        assertEquals(ZoneAction.Skip, zoneAction("Europe/Paris", "Asia/Tokyo", OwnZone("Asia/Tokyo", false)))
    }

    @Test
    fun theFirstDetectionIsSentOnceAndSaysItIsPublic() = runTest {
        val account = Account()
        val store = Store()
        val first = mutableListOf<String>()
        val sync = sync(account, store, { "Asia/Tokyo" }, first = first)
        sync.start()
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Asia/Tokyo" to null), account.sent)
        assertEquals("Asia/Tokyo", store.value)
        assertEquals(listOf("Asia/Tokyo"), first)
        // 起動・復帰で同じ値を読んでも送らない。
        sync.check()
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
        assertEquals(1, first.size)
    }

    @Test
    fun onlyAChangeOnThisDeviceIsSentAndAnotherDevicesLaterZoneIsKept() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Asia/Tokyo"
        val first = mutableListOf<String>()
        val sync = sync(account, store, { device }, first = first)
        sync.start()
        runCurrent()
        assertTrue(account.sent.isEmpty())
        // 別の端末が後から Europe/Paris にした。この端末は動いていないので、戻さない。
        account.zone.value = OwnZone("Europe/Paris", true)
        sync.check()
        runCurrent()
        assertTrue(account.sent.isEmpty())
        // この端末の値が変わった（ACTION_TIMEZONE_CHANGED）。
        device = "America/New_York"
        sync.check()
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("America/New_York" to null), account.sent)
        assertEquals("America/New_York", store.value)
        // アカウントに値があったので、初回の案内は出さない。
        assertTrue(first.isEmpty())
    }

    @Test
    fun whileManualTheDeviceIsIgnored() = runTest {
        val account = Account("Asia/Tokyo", automatic = false)
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        sync.start()
        sync.check()
        device = "America/New_York"
        sync.check()
        runCurrent()
        assertTrue(account.sent.isEmpty())
        assertEquals("Asia/Tokyo", store.value)
    }

    @Test
    fun switchingBetweenManualAndAutomatic() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Asia/Tokyo"
        val sync = sync(account, store, { device })
        sync.start()
        runCurrent()
        // オフにすると、今の値を手動の値として名前と一緒に保存する。
        assertEquals(OwnZone("Asia/Kolkata", false), sync.choose("Asia/Kolkata"))
        // 手動のあいだに端末の値が変わっても送らない。
        device = "Europe/Paris"
        sync.check()
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Asia/Kolkata" to false), account.sent)
        // オンにすると、端末の今の値をすぐに送り、この端末の検出として覚える。
        assertEquals(OwnZone("Europe/Paris", true), sync.choose(null))
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Asia/Kolkata" to false, "Europe/Paris" to true), account.sent)
        assertEquals("Europe/Paris", store.value)
    }

    @Test
    fun aRejectedZoneIsNotSentAgainUntilTheDeviceChanges() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Mars/Olympus"
        val sync = sync(account, store, { device })
        account.fail = ApiException(400)
        sync.start()
        runCurrent()
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
        assertEquals("Mars/Olympus", store.value)
        account.fail = null
        device = "Europe/Paris"
        sync.check()
        runCurrent()
        assertEquals("Europe/Paris", account.sent.last().first)
    }

    @Test
    fun anAccountWithoutAZoneDoesNotResendARejectedValue() = runTest {
        val account = Account(null)
        val store = Store()
        val sync = sync(account, store, { "Mars/Olympus" })
        account.fail = ApiException(400)
        sync.start()
        runCurrent()
        assertEquals(1, account.sent.size)
        // 起動・前面への復帰で確かめても、端末の設定が変わるまでは送らない。
        account.fail = null
        sync.check()
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
    }

    @Test
    fun aFailureWhileTheAccountTurnsManualIsNotRetried() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val sync = sync(account, store, { "Europe/Paris" })
        account.gate = CompletableDeferred()
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        assertEquals(1, account.sent.size)
        // 送る間に、ほかの端末で手動にした値を読む。
        account.zone.value = OwnZone("Asia/Kolkata", false)
        runCurrent()
        account.gate!!.complete(Unit)
        runCurrent()
        account.gate = null
        account.fail = null
        // 送り直しの待ちを残さず、端末の今の値を前回の検出値として残す。自動に戻っても、端末の値が変わるまで送らない
        // （自動に戻した端末の値を上書きしない）。
        assertEquals("Europe/Paris", store.value)
        account.zone.value = OwnZone("Asia/Kolkata", true)
        runCurrent()
        advanceTimeBy(5 * minute)
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null), account.sent)
    }

    @Test
    fun aSaveWithoutAnAnswerSendsTheNextDetectionEvenIfTheDeviceWentBack() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        // 届いたかが分からない失敗（サーバーには Europe/Paris が入ったかもしれない）。
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        account.fail = null
        device = "Asia/Tokyo"
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        // 端末は前回の検出に戻ったが、サーバーの値が分からないので送る。
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null, "Asia/Tokyo" to null), account.sent)
        sync.check()
        runCurrent()
        assertEquals(2, account.sent.size)
    }

    @Test
    fun aChangeWhileSendingIsSentAfterTheSave() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        account.gate = CompletableDeferred()
        sync.start()
        runCurrent()
        // 送る間に ACTION_TIMEZONE_CHANGED が届く。
        device = "America/New_York"
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
        account.gate!!.complete(Unit)
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null, "America/New_York" to null), account.sent)
        assertEquals("America/New_York", store.value)
    }

    @Test
    fun aFailureIsRetriedOnceAfterAMinuteAndOnlyInTheForeground() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var foreground = true
        val sync = sync(account, store, { "Europe/Paris" }, { foreground })
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        assertEquals(1, account.sent.size)
        // 1 分たつまでは、復帰しても送らない。
        advanceTimeBy(30_000)
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
        advanceTimeBy(30_000)
        runCurrent()
        assertEquals(2, account.sent.size)
        // 背面にいる間の送り直しはしない。前面に戻ったときの確認で送る。
        foreground = false
        advanceTimeBy(10 * minute)
        runCurrent()
        assertEquals(2, account.sent.size)
        foreground = true
        account.fail = null
        sync.check()
        runCurrent()
        assertEquals(3, account.sent.size)
        assertEquals("Europe/Paris", store.value)
    }

    @Test
    fun aFailedRetryDoesNotScheduleAnother() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val sync = sync(account, store, { "Europe/Paris" })
        // 前面・オンラインのまま、送るたびに失敗する（429 など）。
        account.fail = ApiException(503)
        sync.start()
        runCurrent()
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(2, account.sent.size)
        // 送り直しは 1 回だけ。操作がなければ、それ以上は送らない。
        advanceTimeBy(10 * minute)
        runCurrent()
        assertEquals(2, account.sent.size)
        // 次の確認（前面への復帰など）で送る。
        account.fail = null
        sync.check()
        runCurrent()
        assertEquals(3, account.sent.size)
        assertEquals("Europe/Paris", store.value)
    }

    @Test
    fun aRetryThatWaitedForAReadStillCountsAsTheOneRetry() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val settling = MutableStateFlow(false)
        var reads = 0
        val sync = DeviceZoneSync(account.zone, account::save, { "Europe/Paris" }, store, backgroundScope, { true },
            settling = settling, readAgain = { reads++ })
        account.fail = ApiException(503)
        sync.start()
        runCurrent()
        assertEquals(1, account.sent.size)
        // 結果の分からない失敗の後の読み直しも失敗し、待ちが残った。
        settling.value = true
        runCurrent()
        // 60秒後の送り直しは、まず読み直しを頼む。
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(1, reads)
        assertEquals(1, account.sent.size)
        // 読み直しが遅れて答えた。その後の送信が 1 回の送り直しで、それも失敗したら次は予約しない。
        settling.value = false
        runCurrent()
        assertEquals(2, account.sent.size)
        advanceTimeBy(10 * minute)
        runCurrent()
        assertEquals(2, account.sent.size)
        // 次の確認では送る。
        account.fail = null
        sync.check()
        runCurrent()
        assertEquals(3, account.sent.size)
    }

    @Test
    fun aFailedDetectionIsNotResentInTheBackgroundAfterAReadEnds() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val settling = MutableStateFlow(false)
        var foreground = true
        val sync = DeviceZoneSync(account.zone, account::save, { "Europe/Paris" }, store, backgroundScope, { foreground },
            settling = settling)
        // 保存も、その後の読み直しも切断で失敗し、待ちが残った。アプリは背面に移った。
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        settling.value = true
        runCurrent()
        foreground = false
        account.fail = null
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        // 背面のままオンラインに戻り、読み直しが答えた。前面に戻るまで送り直さない。
        settling.value = false
        runCurrent()
        assertEquals(1, account.sent.size)
        foreground = true
        sync.check()
        runCurrent()
        assertEquals(2, account.sent.size)
        assertEquals("Europe/Paris", store.value)
    }

    @Test
    fun aLostDetectionShownByALaterReadIsKeptAndNotResent() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val sync = sync(account, store, { "Europe/Paris" })
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        assertEquals(1, account.sent.size)
        // 保存の後の読み直しが、自動で同じゾーンを示した。届いていたので、前回の検出値にして送り直さない。
        account.fail = null
        account.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        assertEquals("Europe/Paris", store.value)
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
    }

    @Test
    fun aZoneShownBeforeTheSaveDoesNotConfirmIt() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        // 端末が前回の値に戻った。結果の分からない保存の後なので送るが、その応答も失った。
        device = "Asia/Tokyo"
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(listOf("Europe/Paris", "Asia/Tokyo"), account.sent.map { it.first })
        // 示している Asia/Tokyo は保存の前から示していた値。反映を確かめたことにせず、次の確認で送る。
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        account.fail = null
        sync.check()
        runCurrent()
        assertEquals(3, account.sent.size)
        assertEquals("Asia/Tokyo", store.value)
    }

    @Test
    fun aReadShownDuringARetryWhoseAnswerIsAlsoLostCountsAsApplied() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val sync = sync(account, store, { "Europe/Paris" })
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        // 送り直しの応答を待つ間に、読み直しが自動で同じゾーンを示した。送り直しの応答も失った。
        account.gate = CompletableDeferred()
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(2, account.sent.size)
        account.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        account.gate!!.complete(Unit)
        runCurrent()
        // 反映済みとし、後の確認でも送らない。
        account.gate = null
        account.fail = null
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(2, account.sent.size)
        assertEquals("Europe/Paris", store.value)
    }

    @Test
    fun aFirstZoneShownDuringARetryWhoseAnswerIsAlsoLostCountsAsApplied() = runTest {
        val account = Account()
        val store = Store()
        val first = mutableListOf<String>()
        val sync = sync(account, store, { "Europe/Paris" }, first = first)
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        // アカウントに値がないまま最初の保存の応答を失った。送り直しの応答を待つ間に、読み直しが自動で同じゾーンを示し、
        // 送り直しの応答も失った。
        account.gate = CompletableDeferred()
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(2, account.sent.size)
        account.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        account.gate!!.complete(Unit)
        runCurrent()
        assertEquals(listOf("Europe/Paris"), first)
        // 反映済みとし、後で別の端末が選んだゾーンを、この端末の古い検出で上書きしない。
        account.gate = null
        account.fail = null
        account.zone.value = OwnZone("Asia/Tokyo", true)
        runCurrent()
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(2, account.sent.size)
        assertEquals("Europe/Paris", store.value)
    }

    @Test
    fun aReadShowingTheValueARetrySendsIsKeptEvenIfALaterReadShowsAnotherZone() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        // 送り直すまでに端末の値が変わった。送り直しは今の値（Europe/Berlin）を送る。
        device = "Europe/Berlin"
        account.gate = CompletableDeferred()
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(listOf("Europe/Paris", "Europe/Berlin"), account.sent.map { it.first })
        // 送っている値を読み直しが示し、その後の読み直しは別の端末のゾーンを示した。送り直しの応答も失った。
        account.zone.value = OwnZone("Europe/Berlin", true)
        runCurrent()
        account.zone.value = OwnZone("Asia/Kolkata", true)
        runCurrent()
        account.gate!!.complete(Unit)
        runCurrent()
        // 反映済みとし、別の端末のゾーンを上書きしない。
        account.gate = null
        account.fail = null
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(2, account.sent.size)
        assertEquals("Europe/Berlin", store.value)
        assertEquals(OwnZone("Asia/Kolkata", true), account.zone.value)
    }

    @Test
    fun aReadShowingAnotherZoneDuringARetryDoesNotConfirmIt() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val sync = sync(account, store, { "Europe/Paris" })
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        account.gate = CompletableDeferred()
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        // 送り直しの間の読み直しは、送っている値と違うゾーンを示した。確かめたことにせず、応答を失ったら送り直す。
        account.zone.value = OwnZone("Asia/Kolkata", true)
        runCurrent()
        account.gate!!.complete(Unit)
        runCurrent()
        account.gate = null
        account.fail = null
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        sync.check()
        runCurrent()
        assertEquals(3, account.sent.size)
        assertEquals("Europe/Paris", store.value)
    }

    @Test
    fun aFirstZoneResentAfterALostAnswerIsAnnouncedExactlyOnce() = runTest {
        val account = Account()
        val first = mutableListOf<String>()
        val sync = sync(account, Store(), { "Europe/Paris" }, first = first)
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        account.fail = null
        // 送り直しの応答を待つ間に、読み込みが反映を示した。案内は送り直しの応答で 1 回だけ示す。
        account.gate = CompletableDeferred()
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(2, account.sent.size)
        account.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        account.gate!!.complete(Unit)
        runCurrent()
        assertEquals(listOf("Europe/Paris"), first)
        // 送り直さずに読み込みが示した場合も、その後に何度確かめても 1 回だけ。
        advanceTimeBy(5 * minute)
        sync.check()
        account.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        assertEquals(listOf("Europe/Paris"), first)
        assertEquals(2, account.sent.size)
    }

    @Test
    fun offlineNothingIsSentAndTheReturnChecksAgain() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var online = false
        val sync = sync(account, store, { "Europe/Paris" }, online = { online })
        sync.start()
        sync.check()
        runCurrent()
        assertTrue(account.sent.isEmpty())
        // オンラインに戻ったときの確認で送る（失敗として 1 分待たせない）。
        online = true
        sync.check()
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null), account.sent)
    }

    @Test
    fun switchingToManualCancelsAPendingRetry() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        account.fail = null
        sync.choose("Asia/Tokyo")
        runCurrent()
        advanceTimeBy(5 * minute)
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null, "Asia/Tokyo" to false), account.sent)
        // 自動に戻すと、端末の値をすぐに送る（送り直しの待ちは残っていない）。
        device = "America/New_York"
        sync.choose(null)
        runCurrent()
        assertEquals("America/New_York" to true, account.sent.last())
    }

    @Test
    fun anUnsureDetectionIsDroppedWhenAnotherDeviceTurnsTheAccountManual() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        // 送った検出の結果が分からない（届いたかもしれない）。
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        account.fail = null
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null), account.sent)
        // 端末が前回の値に戻った。別の端末がアカウントを手動にし（この端末は読み込みで知る）、送り直しの待ちを捨てる。
        device = "Asia/Tokyo"
        account.zone.value = OwnZone("Asia/Kolkata", false)
        runCurrent()
        advanceTimeBy(5 * minute)
        runCurrent()
        assertEquals(1, account.sent.size)
        // 別の端末が自分の値で自動に戻した。動いていないこの端末の古い検出で、その値を上書きしない。
        account.zone.value = OwnZone("Europe/Berlin", true)
        runCurrent()
        assertEquals(1, account.sent.size)
        assertEquals(OwnZone("Europe/Berlin", true), account.zone.value)
    }

    @Test
    fun aSaveThatFailsAfterTheAccountTurnedManualMeanwhileSetsNoRetry() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        account.gate = CompletableDeferred()
        sync.start()
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null), account.sent)
        // 応答を待つ間に、別の端末がアカウントを手動にし、その後に自分の値で自動へ戻した。
        account.zone.value = OwnZone("Asia/Kolkata", false)
        runCurrent()
        account.zone.value = OwnZone("Europe/Berlin", true)
        runCurrent()
        // 待っていた保存が、結果の分からない失敗で終わった。端末は前回の値に戻っている。
        device = "Asia/Tokyo"
        account.fail = IllegalStateException("offline")
        account.gate!!.complete(Unit)
        runCurrent()
        account.fail = null
        account.gate = null
        // 送り直しも、結果の分からない検出も残さない（別の端末の値を古い検出で上書きしない）。
        advanceTimeBy(5 * minute)
        runCurrent()
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
        assertEquals(OwnZone("Europe/Berlin", true), account.zone.value)
    }

    @Test
    fun aDetectionDroppedForAManualTurnKeepsTheDeviceZoneAsTheLast() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        val sync = sync(account, store, { device })
        // 送った検出の結果が分からない。端末は Europe/Paris のまま、別の端末がアカウントを手動にした。
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        account.fail = null
        account.zone.value = OwnZone("Asia/Kolkata", false)
        runCurrent()
        // 待たなくなった検出の代わりに、端末の今の値を前回の検出値として残す。
        assertEquals("Europe/Paris", store.value)
        // 別の端末が自分の値で自動に戻しても、端末の値が変わるまで送らない。
        account.zone.value = OwnZone("Europe/Berlin", true)
        runCurrent()
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
        assertEquals(OwnZone("Europe/Berlin", true), account.zone.value)
        // 端末の値が変わったら送る。
        device = "America/New_York"
        sync.check()
        runCurrent()
        assertEquals("America/New_York" to null, account.sent.last())
    }

    @Test
    fun aSaveFailingAfterAManualTurnKeepsTheDeviceZoneAsTheLast() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val sync = sync(account, store, { "Europe/Paris" })
        account.gate = CompletableDeferred()
        sync.start()
        runCurrent()
        // 応答を待つ間に、別の端末がアカウントを手動にし、その後に自分の値で自動へ戻した。
        account.zone.value = OwnZone("Asia/Kolkata", false)
        runCurrent()
        account.zone.value = OwnZone("Europe/Berlin", true)
        runCurrent()
        account.fail = IllegalStateException("offline")
        account.gate!!.complete(Unit)
        runCurrent()
        account.fail = null
        account.gate = null
        // 送り直さず、端末の今の値を前回の検出値として残す（送り終えた後の確かめでも送らない）。
        assertEquals("Europe/Paris", store.value)
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
        assertEquals(OwnZone("Europe/Berlin", true), account.zone.value)
    }

    @Test
    fun aFirstZoneWhoseAnswerWasLostIsAnnouncedOnceAReadShowsIt() = runTest {
        val account = Account()
        val store = Store()
        val first = mutableListOf<String>()
        val sync = sync(account, store, { "Europe/Paris" }, first = first)
        // 最初の検出の保存は届いたが、応答を失った。
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        account.fail = null
        assertTrue(first.isEmpty())
        // 読み込みが反映を示した。案内を 1 回示し、送り直さない。
        account.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        assertEquals(listOf("Europe/Paris"), first)
        assertEquals("Europe/Paris", store.value)
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(1, account.sent.size)
        assertEquals(listOf("Europe/Paris"), first)
    }

    @Test
    fun aFirstZoneWhoseAnswerWasLostIsAnnouncedByTheRetryAnswer() = runTest {
        val account = Account()
        val store = Store()
        val first = mutableListOf<String>()
        val sync = sync(account, store, { "Europe/Paris" }, first = first)
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        account.fail = null
        // 送り直す前に、別の端末の値を読んだ（アカウントに値がある）。送り直しの応答がこの端末の値を示したら案内する。
        account.zone.value = OwnZone("Europe/Berlin", true)
        runCurrent()
        assertTrue(first.isEmpty())
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(2, account.sent.size)
        assertEquals(listOf("Europe/Paris"), first)
    }

    @Test
    fun aReadShowingTheFirstZoneBeforeItsAnswerAnnouncesItOnce() = runTest {
        val account = Account()
        val first = mutableListOf<String>()
        val sync = sync(account, Store(), { "Europe/Paris" }, first = first)
        account.gate = CompletableDeferred()
        sync.start()
        runCurrent()
        // 応答より先に、読み込みが反映を示した。先に示したほうが案内する。
        account.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        assertEquals(listOf("Europe/Paris"), first)
        // 応答は失われた。送り直しても、もう示さない。
        account.fail = IllegalStateException("timeout")
        account.gate!!.complete(Unit)
        runCurrent()
        account.fail = null
        account.gate = null
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        assertEquals(listOf("Europe/Paris"), first)
    }

    @Test
    fun aFirstSaveAnsweredWithAManualZoneIsNotAnnounced() = runTest {
        val zone = MutableStateFlow<OwnZone?>(OwnZone(null, true))
        val first = mutableListOf<String>()
        // 別の端末が先に同じ名前を手で選んでいた。応答は手動の値なので、公開した検出として案内しない。
        val sync = DeviceZoneSync(zone, { name, _ -> OwnZone(name, false).also { zone.value = it } }, { "Europe/Paris" },
            Store(), backgroundScope, { true }, onFirst = { first += it })
        sync.start()
        runCurrent()
        assertTrue(first.isEmpty())
    }

    @Test
    fun aLostFirstNoticeIsDroppedOnAManualTurnOrA400() = runTest {
        // 手動を経たら、後で自動の値として示しても案内しない。
        val account = Account()
        val first = mutableListOf<String>()
        val sync = sync(account, Store(), { "Europe/Paris" }, first = first)
        account.fail = IllegalStateException("timeout")
        sync.start()
        runCurrent()
        account.fail = null
        account.zone.value = OwnZone("Asia/Kolkata", false)
        runCurrent()
        account.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        assertTrue(first.isEmpty())
        sync.stop()
        // 送り直しが 400 だったら、後で読み込みがその値を示しても案内しない。
        val other = Account()
        val shown = mutableListOf<String>()
        val retried = sync(other, Store(), { "Europe/Paris" }, first = shown)
        other.fail = IllegalStateException("timeout")
        retried.start()
        runCurrent()
        other.fail = ApiException(400)
        advanceTimeBy(TIME_ZONE_RETRY_MS + 1)
        runCurrent()
        other.fail = null
        assertEquals(2, other.sent.size)
        other.zone.value = OwnZone("Europe/Paris", true)
        runCurrent()
        assertTrue(shown.isEmpty())
    }

    @Test
    fun aManualTurnBetweenTwoCollectedValuesStillDropsTheUnsureDetection() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        var device = "Europe/Paris"
        var turns = 0
        val sync = DeviceZoneSync(account.zone, account::save, { device }, store, backgroundScope, { true },
            manualTurns = { turns })
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        account.fail = null
        assertEquals(1, account.sent.size)
        // 別の端末が手動にし、すぐに自分の値で自動へ戻した。収集は手動の値を見ずにまとめるが、在席の処理が数えている。
        device = "Asia/Tokyo"
        account.zone.value = OwnZone("Asia/Kolkata", false)
        turns++
        account.zone.value = OwnZone("Europe/Berlin", true)
        runCurrent()
        advanceTimeBy(5 * minute)
        runCurrent()
        sync.check()
        runCurrent()
        // 結果の分からない古い検出で、別の端末の値を上書きしない。
        assertEquals(1, account.sent.size)
        assertEquals(OwnZone("Europe/Berlin", true), account.zone.value)
    }

    @Test
    fun aServerBackOnAnOlderVersionTurnsTheZoneUnsupported() = runTest {
        var zoneFields = true
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3) +
                    (if (zoneFields) obj("time_zone" to "Asia/Tokyo", "time_zone_automatic" to true) else obj())
                else -> obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 4)
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(OwnZone("Asia/Tokyo", true), hub.zone.value)
        // 同じセッションの間にサーバーが旧版に戻った。読み込みにも保存の応答にもタイムゾーンの設定がない。
        zoneFields = false
        hub.openOwnSettings()
        runCurrent()
        assertNull(hub.zone.value)
        // 端末の検出も送らない。
        val sent = mutableListOf<String>()
        val sync = DeviceZoneSync(hub.zone, { name, _ -> sent += name; null }, { "Europe/Paris" }, Store(),
            backgroundScope, { true })
        sync.start()
        sync.check()
        runCurrent()
        assertTrue(sent.isEmpty())
        sync.stop()
        // 保存の応答でも同じ（新しい版に戻ればまた読む）。
        zoneFields = true
        hub.openOwnSettings()
        runCurrent()
        assertEquals(OwnZone("Asia/Tokyo", true), hub.zone.value)
        zoneFields = false
        hub.setManualAway(true)
        runCurrent()
        assertNull(hub.zone.value)
        hub.stop()
    }

    @Test
    fun anotherSaveAnswerConfirmsALostZoneSave() = runTest {
        var zone = "Asia/Tokyo"
        var rev = 3
        var readsFail = false
        val zonePatches = mutableListOf<String>()
        fun profile() = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to rev,
            "time_zone" to zone, "time_zone_automatic" to true)
        val hub = PresenceHub("me", backgroundScope, { path, method, body ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> if (readsFail) throw ApiException(503) else profile()
                (body as? JsonObject)?.containsKey("time_zone") == true -> {
                    // 保存は届いたが、応答を失った。
                    zonePatches += (body as JsonObject)["time_zone"]!!.jsonPrimitive.content
                    zone = "Europe/Paris"
                    throw ApiException(503)
                }
                else -> { rev++; profile() }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        val store = Store().apply { value = "Asia/Tokyo" }
        val sync = DeviceZoneSync(hub.zone, hub::saveZone, { "Europe/Paris" }, store, backgroundScope, { true },
            manualTurns = { hub.manualZoneTurns }, settling = hub.zoneSettling, readAgain = hub::retryOwn,
            zoneTakes = { hub.zoneTakes })
        readsFail = true
        sync.start()
        runCurrent()
        assertEquals(1, zonePatches.size)
        // 読み直しも失敗した後、重ならなかった別の保存の応答が、自動の同じゾーンを示した。反映済みとする。
        hub.setManualAway(true)
        runCurrent()
        assertEquals(OwnZone("Europe/Paris", true), hub.zone.value)
        assertEquals("Europe/Paris", store.value)
        // 後で別の端末が選んだゾーンを、この端末の古い検出で上書きしない。
        zone = "Asia/Tokyo"
        readsFail = false
        hub.openOwnSettings()
        runCurrent()
        advanceTimeBy(5 * minute)
        sync.check()
        runCurrent()
        assertEquals(1, zonePatches.size)
        assertEquals(OwnZone("Asia/Tokyo", true), hub.zone.value)
        sync.stop()
        hub.stop()
    }

    @Test
    fun theHubCountsEachTakeOfTheSameZone() = runTest {
        val answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
            "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
        val hub = PresenceHub("me", backgroundScope, { path, _, _ ->
            if (path == "/api/presence/heartbeat") obj("presence" to "active") else answer
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        val before = hub.zoneTakes
        // 同じゾーンを採り直しても（値は変わらない）、保存の後に採ったことを数える。
        hub.saveZone("Asia/Tokyo")
        assertEquals(before + 1, hub.zoneTakes)
        hub.stop()
    }

    @Test
    fun theHubCountsEachTurnToManual() = runTest {
        var answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
            "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
        val hub = PresenceHub("me", backgroundScope, { path, _, _ ->
            if (path == "/api/presence/heartbeat") obj("presence" to "active") else answer
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(0, hub.manualZoneTurns)
        answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
            "time_zone" to "Asia/Kolkata", "time_zone_automatic" to false)
        hub.saveZone("Asia/Kolkata", automatic = false)
        assertEquals(1, hub.manualZoneTurns)
        // 手動のまま値を変えても数えない。自動に戻して再び手動にしたら数える。
        answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
            "time_zone" to "Europe/Paris", "time_zone_automatic" to false)
        hub.saveZone("Europe/Paris", automatic = false)
        assertEquals(1, hub.manualZoneTurns)
        answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
            "time_zone" to "Europe/Paris", "time_zone_automatic" to true)
        hub.saveZone("Europe/Paris", automatic = true)
        answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
            "time_zone" to "Europe/Paris", "time_zone_automatic" to false)
        hub.saveZone("Europe/Paris", automatic = false)
        assertEquals(2, hub.manualZoneTurns)
        hub.stop()
    }

    @Test
    fun whileTheZoneIsReadAgainTheDeviceIsNeitherComparedNorRecorded() = runTest {
        // 示しているのは採らなかった保存の前の値（Europe/Paris）かもしれない。端末は前回の Asia/Tokyo から Europe/Paris へ動いた。
        val account = Account("Europe/Paris")
        val store = Store().apply { value = "Asia/Tokyo" }
        val settling = MutableStateFlow(true)
        var reads = 0
        val sync = DeviceZoneSync(account.zone, account::save, { "Europe/Paris" }, store, backgroundScope, { true },
            settling = settling, readAgain = { reads++ })
        sync.start()
        runCurrent()
        // 比べず（同じ値として残さず）、送らず、読み直しを頼む。
        assertEquals("Asia/Tokyo", store.value)
        assertTrue(account.sent.isEmpty())
        assertEquals(1, reads)
        // 読み直しで、サーバーの値は別の端末の Asia/Kolkata だった。待ちが終わったら、動いたこの端末の値を送る。
        account.zone.value = OwnZone("Asia/Kolkata", true)
        runCurrent()
        assertTrue(account.sent.isEmpty())
        settling.value = false
        runCurrent()
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null), account.sent)
        assertEquals("Europe/Paris", store.value)
    }

    @Test
    fun theHubSettlesTheZoneOnlyWhenTheLastReadAnswersAndRetriesAFailedOne() = runTest {
        var reads = 0
        var failReads = false
        var readGate: CompletableDeferred<Unit>? = null
        val patchGate = CompletableDeferred<Unit>()
        var server = obj("time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    readGate?.await()
                    if (failReads) throw ApiException(503)
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3) + server
                }
                else -> {
                    val answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to "Europe/Paris", "time_zone_automatic" to true)
                    patchGate.await()
                    answer
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.zoneSettling.value)
        val save = async { hub.saveZone("Europe/Paris") }
        runCurrent()
        // 保存の応答を待つ間に、別の端末の値を読んだ。
        server = obj("time_zone" to "Asia/Kolkata", "time_zone_automatic" to false)
        hub.openOwnSettings()
        runCurrent()
        assertEquals(2, reads)
        // 重なった保存の応答のゾーンは採らず、読み直す。その読み直しが失敗したら、待ちを残す。
        failReads = true
        patchGate.complete(Unit)
        save.await()
        runCurrent()
        assertEquals(3, reads)
        assertTrue(hub.zoneSettling.value)
        assertEquals(OwnZone("Asia/Kolkata", false), hub.zone.value)
        // 端末の検出からの再試行で読み直す。応答したら待ちを終える。
        failReads = false
        readGate = CompletableDeferred()
        hub.retryOwn()
        runCurrent()
        assertEquals(4, reads)
        assertTrue(hub.zoneSettling.value, "読み直しの応答までは待つ")
        readGate!!.complete(Unit)
        runCurrent()
        assertFalse(hub.zoneSettling.value)
        // 落ち着いた後は、再試行で読まない。
        readGate = null
        hub.retryOwn()
        runCurrent()
        assertEquals(4, reads)
        hub.stop()
    }

    @Test
    fun aSaveAnswerTakenWhileAReadIsInFlightWaitsUntilTheReadsAnswer() = runTest {
        var reads = 0
        val readGates = ArrayDeque<CompletableDeferred<Unit>>()
        var zone = "Asia/Tokyo"
        val hub = PresenceHub("me", backgroundScope, { path, method, body ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    val answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to zone, "time_zone_automatic" to true)
                    readGates.removeFirstOrNull()?.await()
                    answer
                }
                else -> {
                    zone = (body as JsonObject)["time_zone"]!!.jsonPrimitive.content
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to zone, "time_zone_automatic" to true)
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.zoneSettling.value)
        // 読み込みの応答を待つ間に、重なりのない保存が応答した。そのゾーンは示すが、読み込みが答えるまで端末と比べない。
        val first = CompletableDeferred<Unit>()
        val second = CompletableDeferred<Unit>()
        readGates += first
        readGates += second
        hub.openOwnSettings()
        runCurrent()
        hub.saveZone("Europe/Paris")
        assertEquals("Europe/Paris", hub.zone.value?.name)
        assertTrue(hub.zoneSettling.value, "読み込みの応答を待っている")
        // 読み込みのゾーンは保存の前後どちらか分からないので採らず、もう 1 回読む。
        first.complete(Unit)
        runCurrent()
        assertTrue(hub.zoneSettling.value)
        assertEquals(3, reads)
        // 読み直しの応答を待つ間の保存の応答も、読み直しが答えるまで待つ。
        hub.saveZone("Asia/Kolkata")
        assertTrue(hub.zoneSettling.value)
        second.complete(Unit)
        runCurrent()
        assertEquals(4, reads)
        assertEquals("Asia/Kolkata", hub.zone.value?.name)
        assertFalse(hub.zoneSettling.value)
        // 読み込みの応答を待っていなければ、重なりのない保存の応答で終える。
        hub.saveZone("Europe/Paris")
        assertFalse(hub.zoneSettling.value)
        assertEquals(4, reads)
        hub.stop()
    }

    @Test
    fun aReadInFlightOlderThanASaveAnswerTakenMeanwhileIsReadOnceMore() = runTest {
        var reads = 0
        var rev = 3
        var readRev = 3
        val readGates = ArrayDeque<CompletableDeferred<Unit>>()
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    val answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to readRev,
                        "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                    readGates.removeFirstOrNull()?.await()
                    answer
                }
                else -> {
                    rev++
                    obj("presence" to "away", "presence_override" to "away", "profile_rev" to rev,
                        "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        val gate = CompletableDeferred<Unit>()
        readGates += gate
        hub.openOwnSettings()
        runCurrent()
        // 読み込み（版 3）の応答を待つ間に、手動の離席の保存が版 4 で応答した。
        hub.setManualAway(true)
        assertTrue(hub.zoneSettling.value)
        // 読み込みは版 3 の古い値を返した。待ちを終えず、もう 1 回読む。
        readRev = 4
        gate.complete(Unit)
        runCurrent()
        assertEquals(3, reads)
        assertFalse(hub.zoneSettling.value)
        hub.stop()
    }

    @Test
    fun aZoneSaveOverlappingALatePauseTakesNeitherZoneAndReadsAfterBoth() = runTest {
        var reads = 0
        var failReads = false
        var rev = 3
        var zone = "Asia/Tokyo"
        var automatic = true
        val pauseGate = CompletableDeferred<Unit>()
        val zoneGate = CompletableDeferred<Unit>()
        fun profile() = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to rev,
            "time_zone" to zone, "time_zone_automatic" to automatic)
        val hub = PresenceHub("me", backgroundScope, { path, method, body ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    if (failReads) throw ApiException(503)
                    profile()
                }
                (body as JsonObject).containsKey("time_zone") -> {
                    zone = body["time_zone"]!!.jsonPrimitive.content
                    val answer = profile()
                    zoneGate.await()
                    answer
                }
                else -> {
                    // 一時停止の保存は、送った時点の（別の端末が手動にした）タイムゾーンで答えるが、届くのは遅れる。
                    rev++
                    automatic = false
                    zone = "Asia/Kolkata"
                    val answer = profile()
                    automatic = true
                    zone = "Asia/Tokyo"
                    pauseGate.await()
                    answer
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 待つのをやめた一時停止の後の読み直しは失敗した（タイムゾーンは送った時点のまま）。
        failReads = true
        val pause = async { runCatching { hub.pauseNotifications(testScheduler.currentTime + 30 * 60_000L) } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(pause.await().isFailure)
        failReads = false
        // 一時停止の応答を待つ間に、タイムゾーンを保存した。
        val save = async { hub.saveZone("Europe/Paris") }
        runCurrent()
        val readsBefore = reads
        // 先に届いた一時停止の応答（重なった保存）のゾーンは採らず、待ちを始める。
        pauseGate.complete(Unit)
        runCurrent()
        assertEquals(OwnZone("Asia/Tokyo", true), hub.zone.value)
        assertTrue(hub.zoneSettling.value)
        assertEquals(readsBefore, reads, "全部の応答が届くまで読まない")
        // 端末の検出からの再試行でも、まだ読まない。
        hub.retryOwn()
        runCurrent()
        assertEquals(readsBefore, reads)
        // 設定を開いて読んだ値（タイムゾーンの保存の前かもしれない）でも、待ちを終えず、タイムゾーンも採らない。
        zone = "Asia/Tokyo"
        hub.openOwnSettings()
        runCurrent()
        assertEquals(readsBefore + 1, reads)
        assertTrue(hub.zoneSettling.value)
        assertEquals(OwnZone("Asia/Tokyo", true), hub.zone.value)
        zone = "Europe/Paris"
        // 重なったタイムゾーンの保存の応答も採らず、全部の応答の後に 1 回読む。
        zoneGate.complete(Unit)
        save.await()
        runCurrent()
        assertEquals(readsBefore + 2, reads)
        assertEquals(OwnZone("Europe/Paris", true), hub.zone.value)
        assertFalse(hub.zoneSettling.value)
        hub.stop()
    }

    @Test
    fun aSaveInFlightWhenAReadIsDiscardedDoesNotEndTheWait() = runTest {
        var failReads = false
        val readGate = CompletableDeferred<Unit>()
        var gateReads = true
        val saveGate = CompletableDeferred<Unit>()
        var gateSaves = false
        var zone = "Asia/Tokyo"
        val hub = PresenceHub("me", backgroundScope, { path, method, body ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    val answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to zone, "time_zone_automatic" to true)
                    if (gateReads) readGate.await()
                    // 最初の読み込みの後の読み直しは失敗する。
                    else if (failReads) throw ApiException(503)
                    answer
                }
                else -> {
                    zone = (body as JsonObject)["time_zone"]!!.jsonPrimitive.content
                    val answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to zone, "time_zone_automatic" to true)
                    if (gateSaves) saveGate.await()
                    answer
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 最初の読み込みの応答を待つ間に、保存が 1 件応答し、もう 1 件が応答を待っている。
        hub.saveZone("Europe/Paris")
        gateSaves = true
        val second = async { hub.saveZone("Asia/Kolkata") }
        runCurrent()
        // 読み込みが応答した（ゾーンは採らない）。その後の読み直しは失敗する。
        gateReads = false
        failReads = true
        readGate.complete(Unit)
        runCurrent()
        assertTrue(hub.zoneSettling.value)
        // 待っていた保存の応答は、読み込みと重なったので、待ちを終えない。
        saveGate.complete(Unit)
        second.await()
        runCurrent()
        assertTrue(hub.zoneSettling.value)
        hub.stop()
    }

    @Test
    fun aReadOlderThanTheKnownRevisionDoesNotEndTheWait() = runTest {
        var reads = 0
        var rev = 3
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to rev,
                        "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                }
                else -> awaitCancellation()
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 名簿が版 4 を示した（読み込みはまだ版 3 を返す）。
        hub.noticeRev(4)
        runCurrent()
        // 結果の分からないタイムゾーンの保存の後の読み直しも、版 3 の古い応答だった。待ちを終えない。
        val save = async { runCatching { hub.saveZone("Europe/Paris") } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(save.await().isFailure)
        assertTrue(hub.zoneSettling.value)
        // 版 4 を読めたら終える。
        rev = 4
        hub.retryOwn()
        runCurrent()
        assertFalse(hub.zoneSettling.value)
        hub.stop()
    }

    @Test
    fun comingBackOnlineReadsAZoneThatFailedToBeReadAgain() = runTest {
        var reads = 0
        var failReads = false
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    if (failReads) throw ApiException(503)
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to "Asia/Kolkata", "time_zone_automatic" to false)
                }
                else -> throw IllegalStateException("offline")
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        // 手動の選択の保存が切断で失敗し、その後の読み直しも失敗した。
        failReads = true
        assertTrue(runCatching { hub.saveZone("Europe/Paris", automatic = false) }.isFailure)
        runCurrent()
        assertTrue(hub.zoneSettling.value)
        hub.update(online = false, visible = true, interactive = true)
        val before = reads
        failReads = false
        // オンラインに戻ったら、端末の検出（手動なので確かめない）を待たずに読み直す。
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(before + 1, reads)
        assertFalse(hub.zoneSettling.value)
        hub.stop()
    }

    @Test
    fun whileCoolingAfterAFailureAWaitingZoneIsStillReadAgain() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val settling = MutableStateFlow(false)
        var reads = 0
        val sync = DeviceZoneSync(account.zone, account::save, { "Europe/Paris" }, store, backgroundScope, { true },
            settling = settling, readAgain = { reads++ })
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        account.fail = null
        // 送り直しを待つ間（60秒）に、読み直しが失敗して待ちが残った。確かめると、送らずに読み直しを頼む。
        settling.value = true
        sync.check()
        runCurrent()
        assertEquals(1, reads)
        assertEquals(1, account.sent.size)
    }

    @Test
    fun aWaitingZoneIsReadAgainEvenWhileTheShownZoneIsManual() = runTest {
        // 示しているのは手動の値だが、自動への切り替えの保存が結果の分からない失敗で、その後の読み直しも失敗した。
        val account = Account("Asia/Kolkata", automatic = false)
        val settling = MutableStateFlow(true)
        var reads = 0
        val sync = DeviceZoneSync(account.zone, account::save, { "Europe/Paris" }, Store(), backgroundScope, { true },
            settling = settling, readAgain = { reads++ })
        sync.start()
        runCurrent()
        sync.check()
        runCurrent()
        assertEquals(1, reads)
        assertTrue(account.sent.isEmpty())
    }

    @Test
    fun eachAccountKeepsItsOwnDetectionAndAStoppedAccountSendsNothing() = runTest {
        val first = Account("Asia/Tokyo")
        val second = Account("Asia/Tokyo")
        val firstStore = Store().apply { value = "Asia/Tokyo" }
        val secondStore = Store()
        var device = "Asia/Tokyo"
        val a = sync(first, firstStore, { device })
        a.start()
        runCurrent()
        // アカウントを切り替えたら、前のアカウントの確認を止める。
        a.stop()
        val b = sync(second, secondStore, { device })
        b.start()
        runCurrent()
        assertEquals("Asia/Tokyo", secondStore.value)
        device = "Europe/Paris"
        a.check()
        b.check()
        runCurrent()
        assertTrue(first.sent.isEmpty())
        assertEquals(listOf<Pair<String, Boolean?>>("Europe/Paris" to null), second.sent)
        assertEquals("Asia/Tokyo", firstStore.value)
        assertEquals("Europe/Paris", secondStore.value)
    }

    @Test
    fun aSaveThatFailsAfterSignOutIsNotRetried() = runTest {
        val account = Account("Asia/Tokyo")
        val store = Store().apply { value = "Asia/Tokyo" }
        val sync = sync(account, store, { "Europe/Paris" })
        account.gate = CompletableDeferred()
        account.fail = IllegalStateException("offline")
        sync.start()
        runCurrent()
        sync.stop()
        account.gate!!.complete(Unit)
        advanceTimeBy(10 * minute)
        runCurrent()
        assertEquals(1, account.sent.size)
        assertEquals("Asia/Tokyo", store.value)
    }

    @Test
    fun theLocalTimeFollowsDaylightSavingTheDateLineAndOddOffsets() {
        val tokyo = TimeZone.of("Asia/Tokyo")
        // 2026-01-15 12:00 UTC（東京 21:00）と 2026-07-15 12:00 UTC。
        val winter = 1_768_478_400_000L
        val summer = 1_784_116_800_000L
        assertEquals(ZoneClock("UTC-05:00", true), zoneClock(winter, "America/New_York", tokyo))
        assertEquals(ZoneClock("UTC-04:00", true), zoneClock(summer, "America/New_York", tokyo))
        assertEquals(ZoneClock("UTC+05:45", true), zoneClock(winter, "Asia/Kathmandu", tokyo))
        assertEquals(ZoneClock("UTC-03:30", true), zoneClock(winter, "America/St_Johns", tokyo))
        assertEquals(ZoneClock("UTC+00:00", true), zoneClock(winter, "UTC", tokyo))
        // 日付変更線の両側。東京の 1/15 21:00 はキリバス（+14）では 1/16 02:00、東京の 1/16 01:00 はパゴパゴ（-11）
        // では 1/15 05:00。日付を添える。
        assertEquals(ZoneClock("UTC+14:00", false), zoneClock(winter, "Pacific/Kiritimati", tokyo))
        assertEquals(ZoneClock("UTC-11:00", true), zoneClock(winter, "Pacific/Pago_Pago", tokyo))
        assertEquals(ZoneClock("UTC-11:00", false), zoneClock(winter + 4 * 60 * minute, "Pacific/Pago_Pago", tokyo))
        // 端末が知らない名前は識別子だけを示す。
        assertNull(zoneClock(winter, "Mars/Olympus", tokyo))
    }

    @Test
    fun theNextMinuteBoundary() {
        assertEquals(60_000L, untilNextMinute(1_768_478_400_000L))
        assertEquals(1L, untilNextMinute(1_768_478_459_999L))
    }

    @Test
    fun profilesCarryTheZone() {
        assertEquals(OwnZone("Asia/Tokyo", false), obj("time_zone" to "Asia/Tokyo", "time_zone_automatic" to false).ownZone())
        assertEquals(OwnZone(null, true), obj("time_zone" to null, "time_zone_automatic" to true).ownZone())
        // 旧サーバーは設定を返さない。
        assertNull(obj("status_text" to "").ownZone())
        assertEquals(MemberProfile(UserStatus("🍱", "昼休み"), "Asia/Kathmandu"),
            obj("status_emoji" to "🍱", "status_text" to "昼休み", "time_zone" to "Asia/Kathmandu").memberProfile())
        assertNull(obj("time_zone" to null).memberProfile().timeZone)
    }

    /** 在席の処理が持つ本人の設定と、タイムゾーンだけの保存。 */
    @Test
    fun theHubReadsTheZoneAndSavesItWithoutTheRevision() = runTest {
        val calls = mutableListOf<Pair<String, JsonObject?>>()
        var zone: JsonElement = JsonPrimitive("Asia/Tokyo")
        var automatic = true
        var readGate: CompletableDeferred<Unit>? = null
        val hub = PresenceHub("me", backgroundScope, { path, method, body ->
            calls += method to body as? JsonObject
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    val read = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to zone, "time_zone_automatic" to automatic)
                    readGate?.await()
                    read
                }
                else -> {
                    val patch = body as JsonObject
                    if (patch["time_zone_automatic"] != null) automatic = patch["time_zone_automatic"]!!.jsonPrimitive.boolean
                    zone = patch["time_zone"]!!
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to zone, "time_zone_automatic" to automatic)
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(OwnZone("Asia/Tokyo", true), hub.zone.value)
        // 読み込みの応答を待つ間に保存した値を、その前に読み始めた応答で戻さない。
        readGate = CompletableDeferred()
        hub.update(online = true, visible = false, interactive = true)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(OwnZone("Asia/Kolkata", false), hub.saveZone("Asia/Kolkata", automatic = false))
        val patch = calls.last { it.first == "PATCH" }.second!!
        assertEquals(setOf("time_zone", "time_zone_automatic"), patch.keys, "版の対象ではないので base_rev を送らない")
        val readsBefore = calls.count { it.first == "GET" }
        readGate!!.complete(Unit)
        runCurrent()
        assertEquals(OwnZone("Asia/Kolkata", false), hub.zone.value)
        // 保存の応答を反映する前に読み始めた応答は、保存の前後どちらの値かが分からないので、もう 1 回だけ読む。
        assertEquals(readsBefore + 1, calls.count { it.first == "GET" })
        hub.stop()
    }

    @Test
    fun aZoneSaveAnswerWithManualAwayBeforeTheFirstReadDropsTheHeartbeatAnswersInFlight() = runTest {
        val beat = CompletableDeferred<Unit>()
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> {
                    beat.await()
                    // 手動の離席を知らずに答える。
                    obj("presence" to "active", "effective_presence" to "active")
                }
                // 最初の読み込みはまだ答えない。
                method == "GET" -> awaitCancellation()
                else -> error("no saves")
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertFalse(hub.own.value.loaded)
        // タイムゾーンだけの保存の応答が、別の端末で手動の離席にした版を返した（設定を読む前）。
        assertTrue(hub.adoptProfile(obj("presence" to "away", "presence_override" to "away", "profile_rev" to 4,
            "time_zone" to "Europe/Paris", "time_zone_automatic" to true), zoneOnly = true, sentZone = hub.zoneMark()))
        assertEquals(true, hub.own.value.manualAway)
        beat.complete(Unit)
        runCurrent()
        assertEquals(true, hub.own.value.manualAway)
        assertEquals(Presence.Away, hub.own.value.presence)
        hub.stop()
    }

    @Test
    fun aZoneSaveAnswerWithANewerManualSettingDropsTheHeartbeatAnswersInFlight() = runTest {
        val beat = CompletableDeferred<Unit>()
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> {
                    beat.await()
                    // 手動の離席の前に送った heartbeat は、自動の在席（アクティブ）で答える。
                    obj("presence" to "active", "presence_override" to "auto", "effective_presence" to "active")
                }
                method == "GET" -> obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                    "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                // ほかの端末が手動の離席にした後（版 4）の、タイムゾーンだけの保存の応答。
                else -> obj("presence" to "away", "presence_override" to "away", "profile_rev" to 4,
                    "time_zone" to "Europe/Paris", "time_zone_automatic" to true)
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(false, hub.own.value.manualAway)
        hub.saveZone("Europe/Paris")
        assertEquals(true, hub.own.value.manualAway)
        // 保存の前に送った heartbeat の応答は古い手動の設定で答えるので、使わない。
        beat.complete(Unit)
        runCurrent()
        assertEquals(true, hub.own.value.manualAway)
        assertEquals(Presence.Away, hub.own.value.presence)
        hub.stop()
    }

    @Test
    fun aZoneSaveWithoutAnAnswerFailsAfterFifteenSecondsAndRereadsTheProfile() = runTest {
        var reads = 0
        var patches = 0
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                }
                else -> {
                    patches++
                    awaitCancellation()
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, reads)
        val save = async { runCatching { hub.saveZone("Europe/Paris") } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(save.await().isFailure)
        assertEquals(1, patches)
        // 届いたかが分からないので、本人の設定を読み直す（タイムゾーンの保存は版を進めず、名簿からは分からない）。
        assertEquals(2, reads)
        hub.stop()
    }

    @Test
    fun aZoneSaveTakesTheManualAwayOfANewerRevision() = runTest {
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                    "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                // ほかの端末が手動の離席にした後（版 4）の応答。名簿の行はまだ届いていない。
                else -> obj("presence" to "away", "presence_override" to "away", "profile_rev" to 4,
                    "time_zone" to "Europe/Paris", "time_zone_automatic" to true)
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(false, hub.own.value.manualAway)
        hub.saveZone("Europe/Paris")
        // 版 4 を受け取ったので、手動の離席も受け取る（古い値のまま版 4 で保存しない）。
        assertEquals(true, hub.own.value.manualAway)
        assertEquals(Presence.Away, hub.own.value.presence)
        hub.stop()
    }

    @Test
    fun aZoneSaveFailsAfterFifteenSecondsEvenDuringASlowTokenRefreshAndIsNotSentLater() = runTest {
        var patches = 0
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                    "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                else -> {
                    // 取り消せないトークンの更新が長くかかる。
                    withContext(NonCancellable) { delay(USER_STATUS_SAVE_TIMEOUT_MS * 2) }
                    currentCoroutineContext().ensureActive()
                    patches++
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to "Europe/Paris", "time_zone_automatic" to true)
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        val save = async { runCatching { hub.saveZone("Europe/Paris") } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(save.isCompleted)
        assertTrue(save.await().isFailure)
        // 更新が終わった後も、期限を過ぎた保存は送らない（後の手動の選択を上書きしない）。
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS * 2)
        runCurrent()
        assertEquals(0, patches)
        assertEquals(OwnZone("Asia/Tokyo", true), hub.zone.value)
        hub.stop()
    }

    @Test
    fun aSaveAnswerWhoseZoneWasReadMeanwhileIsNotUsedAndTheProfileIsReadAgain() = runTest {
        var reads = 0
        var server = obj("time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
        val patchGate = CompletableDeferred<Unit>()
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3) + server
                }
                else -> {
                    // 送った時点の値（Europe/Paris）で答えるが、届くのは別の端末の手動の選択を読んだ後。
                    val answer = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to "Europe/Paris", "time_zone_automatic" to true)
                    patchGate.await()
                    answer
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, reads)
        val save = async { hub.saveZone("Europe/Paris") }
        runCurrent()
        // 保存の応答を待つ間に、別の端末が手動で Asia/Kolkata にした値を読む。
        server = obj("time_zone" to "Asia/Kolkata", "time_zone_automatic" to false)
        hub.update(online = true, visible = false, interactive = true)
        hub.update(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(2, reads)
        assertEquals(OwnZone("Asia/Kolkata", false), hub.zone.value)
        patchGate.complete(Unit)
        save.await()
        runCurrent()
        // どちらが後に確定したかは応答の順では分からないので、応答のゾーンを採らずに読み直す。
        assertEquals(3, reads)
        assertEquals(OwnZone("Asia/Kolkata", false), hub.zone.value)
        hub.stop()
    }

    @Test
    fun aLatePauseAnswerDoesNotBringBackAZoneSavedWhileItWasRunning() = runTest {
        var rev = 3
        var zone = "Asia/Tokyo"
        var reads = 0
        val pauseGate = CompletableDeferred<Unit>()
        fun profile() = obj("presence" to "active", "presence_override" to "auto", "profile_rev" to rev,
            "time_zone" to zone, "time_zone_automatic" to true)
        val hub = PresenceHub("me", backgroundScope, { path, method, body ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    profile()
                }
                (body as JsonObject).containsKey("time_zone") -> {
                    zone = body["time_zone"]!!.jsonPrimitive.content
                    profile()
                }
                else -> {
                    // 通知の一時停止の保存は版を進め、その時点のタイムゾーンで答えるが、応答が届くのは遅れる。
                    rev++
                    val answer = profile()
                    pauseGate.await()
                    answer
                }
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        val pause = async { runCatching { hub.pauseNotifications(testScheduler.currentTime + 30 * 60_000L) } }
        advanceTimeBy(USER_STATUS_SAVE_TIMEOUT_MS + 1)
        runCurrent()
        assertTrue(pause.await().isFailure)
        // 待つのをやめた後に、タイムゾーンを保存した（版は進まない）。
        assertEquals(OwnZone("Europe/Paris", true), hub.saveZone("Europe/Paris"))
        val readsBefore = reads
        // 遅れて届いた一時停止の応答（同じ版で、送った時点の Asia/Tokyo）でタイムゾーンを戻さず、読み直す。
        pauseGate.complete(Unit)
        runCurrent()
        assertEquals(OwnZone("Europe/Paris", true), hub.zone.value)
        assertEquals(readsBefore + 1, reads)
        hub.stop()
    }

    @Test
    fun openingTheAccountSettingsSharesOneReadWithTheRetry() = runTest {
        var reads = 0
        var fail = true
        val gate = CompletableDeferred<Unit>()
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> {
                    reads++
                    if (fail) throw ApiException(503)
                    gate.await()
                    obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                }
                else -> error("no saves")
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, reads)
        assertFalse(hub.own.value.loaded)
        // 起動時に読めなかった。設定のアカウントを開くと、読み直し（retryOwn）とタイムゾーンの読み込みが同時に動く。
        fail = false
        hub.retryOwn()
        hub.openOwnSettings()
        runCurrent()
        assertEquals(2, reads)
        gate.complete(Unit)
        runCurrent()
        assertTrue(hub.own.value.loaded)
        assertEquals(2, reads)
        // 読めた後に開き直すと、タイムゾーンのためだけに 1 回読む（逆の順でも 1 回）。
        hub.openOwnSettings()
        hub.retryOwn()
        runCurrent()
        assertEquals(3, reads)
        // 名簿に本人がいない間は retryOwn も読み直すが、同時に開いても 1 回だけ読む（どちらの順でも）。
        hub.ownUnlisted = true
        hub.retryOwn()
        hub.openOwnSettings()
        runCurrent()
        assertEquals(4, reads)
        hub.openOwnSettings()
        hub.retryOwn()
        runCurrent()
        assertEquals(5, reads)
        hub.stop()
    }

    @Test
    fun aZoneSaveAnswerOlderThanTheKnownRevisionIsNotUsed() = runTest {
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                method == "GET" -> obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 5,
                    "time_zone" to "Asia/Kolkata", "time_zone_automatic" to false)
                else -> obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 4,
                    "time_zone" to "Europe/Paris", "time_zone_automatic" to true)
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(OwnZone("Asia/Kolkata", false), hub.zone.value)
        hub.saveZone("Europe/Paris")
        // 版 5 を読んだ後に届いた版 4 の応答で、タイムゾーンを戻さない。
        assertEquals(OwnZone("Asia/Kolkata", false), hub.zone.value)
        hub.stop()
    }

    @Test
    fun aZoneSaveDoesNotDropAHeartbeatAnswerInFlight() = runTest {
        val beat = CompletableDeferred<Unit>()
        var reads = 0
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> {
                    beat.await()
                    obj("presence" to "active", "effective_presence" to "active")
                }
                method == "GET" -> {
                    reads++
                    obj("presence" to "away", "presence_override" to "auto", "profile_rev" to 3,
                        "time_zone" to "Asia/Tokyo", "time_zone_automatic" to true)
                }
                else -> obj("presence" to "away", "presence_override" to "auto", "profile_rev" to 3,
                    "time_zone" to "Europe/Paris", "time_zone_automatic" to true)
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(1, reads)
        hub.saveZone("Europe/Paris")
        // 保存の前に送った heartbeat の応答（アクティブ）を、タイムゾーンの保存で捨てない。
        beat.complete(Unit)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        hub.stop()
    }

    @Test
    fun aZoneSaveDoesNotBringBackALampClearedWhileTheScreenWasOff() = runTest {
        val hub = PresenceHub("me", backgroundScope, { path, method, _ ->
            when {
                path == "/api/presence/heartbeat" -> obj("presence" to "active")
                else -> obj("presence" to "active", "presence_override" to "auto", "profile_rev" to 3,
                    "time_zone" to if (method == "GET") "Asia/Tokyo" else "Europe/Paris", "time_zone_automatic" to true)
            }
        }, { testScheduler.currentTime })
        hub.start(online = true, visible = true, interactive = true)
        runCurrent()
        assertEquals(Presence.Active, hub.own.value.presence)
        // 画面を消すと、この端末は送れないので自分のランプは不明にする。その間の ACTION_TIMEZONE_CHANGED の保存の
        // 応答（サーバーの実効値はアクティブ）で戻さない。
        hub.update(online = true, visible = false, interactive = false)
        assertNull(hub.own.value.presence)
        assertEquals(OwnZone("Europe/Paris", true), hub.saveZone("Europe/Paris"))
        assertNull(hub.own.value.presence)
        hub.stop()
    }
}
