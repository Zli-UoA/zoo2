package zoo

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.datetime.TimeZone
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.*

@OptIn(ExperimentalCoroutinesApi::class)
class UserStatusTest {
    // 2026-12-27T03:00:00Z
    private val base = 1_798_340_400_000L

    private fun user(id: String, emoji: String, text: String, expires: String?) =
        obj("id" to id, "status_emoji" to emoji, "status_text" to text, "status_expires_at" to expires)

    @Test
    fun shapeRowsAreEmptyFromTheirExpiryEvenBeforeServerCleanup() {
        val rows = listOf(
            user("a", "🍱", "昼休み", "2026-12-27 03:15:00+00"),
            user("b", ":lunch:", "", "2026-12-27T04:00:00Z"),
            user("c", "", "外出中\n戻ります", null),
            user("d", "", "", null),
        )
        val before = liveUserStatuses(rows, base)
        assertEquals(UserStatus("🍱", "昼休み", base + 15 * 60_000), before["a"])
        assertEquals(":lunch:", before["b"]?.emoji)
        assertEquals("外出中 戻ります", before["c"]?.text)
        assertNull(before["d"])
        assertEquals(base + 15 * 60_000, before.nextExpiry)

        val atExpiry = liveUserStatuses(rows, base + 15 * 60_000)
        assertNull(atExpiry["a"])
        assertEquals(base + 60 * 60_000, atExpiry.nextExpiry)
    }

    @Test
    fun oneClockClearsAtTheNearestExpiry() = runTest {
        val rows = MutableStateFlow(listOf(user("a", "🍱", "昼休み", "2026-12-27 03:10:00+00")))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, now = { base + testScheduler.currentTime })
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        assertEquals("昼休み", clock.statuses.value["a"]?.text)
        advanceTimeBy(10 * 60_000 + 1)
        assertNull(clock.statuses.value["a"])
    }

    /** `profile_rev` を返さない旧サーバーの応答。 */
    private fun legacy(status: UserStatus) = OwnUserStatus(status, null)

    private fun userAt(rev: Long, text: String) =
        obj("id" to "me", "status_emoji" to "", "status_text" to text, "status_expires_at" to null, "profile_rev" to rev.toString())

    @Test
    fun theEditorStartsFromTheNewestOfTheRosterTheProfileReadAndTheSaves() = runTest {
        val rows = MutableStateFlow(listOf(userAt(5, "名簿")))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, synced = rows, now = { 0L })
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        // 本人のプロフィールの読み込み（版 6）が名簿（版 5）より新しい。
        clock.read(OwnUserStatus(UserStatus("", "読み込み"), 6))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "読み込み"), 6), clock.own.value.current)
        // 同じ版なら名簿を使う。
        rows.value = listOf(userAt(6, "名簿6"))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "名簿6"), 6), clock.own.value.current)
        // 保存の応答（版 8）が最も新しい。
        clock.saved(OwnUserStatus(UserStatus("", "保存"), 8), UserStatus("", "名簿6"))
        clock.read(OwnUserStatus(UserStatus("", "読み込み7"), 7))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "保存"), 8), clock.own.value.current)
        // 版のない読み込みは使わない。古い版の読み込みも使わない。
        clock.read(OwnUserStatus(UserStatus("", "版なし"), null))
        clock.read(OwnUserStatus(UserStatus("", "古い"), 3))
        rows.value = listOf(userAt(8, "保存"))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "保存"), 8), clock.own.value.current)
    }

    @Test
    fun aReadWithTheSameRevisionAsTheCachedRowOpensTheEditorBeforeTheRosterSyncs() = runTest {
        // 端末のキャッシュの行（版 5）だけがあり、今の接続の名簿はまだ届いていない。
        val cached = MutableStateFlow(listOf(userAt(5, "キャッシュ")))
        val synced = MutableStateFlow<List<Row>?>(null)
        val clock = UserStatusClock(cached, "me", MutableStateFlow(0), backgroundScope, synced = synced, now = { 0L })
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        assertFalse(clock.own.value.synced)
        // 本人のプロフィールの読み込みで同じ版を確かめたら、その値から編集を開ける。
        clock.read(OwnUserStatus(UserStatus("", "読み込み"), 5))
        runCurrent()
        assertEquals(OwnUserStatusState(OwnUserStatus(UserStatus("", "読み込み"), 5), false, synced = true), clock.own.value)
        // 今の接続で同じ版の名簿が届いたら、名簿を使う。
        synced.value = listOf(userAt(5, "名簿"))
        runCurrent()
        assertEquals(OwnUserStatusState(OwnUserStatus(UserStatus("", "名簿"), 5), false, synced = true), clock.own.value)
    }

    @Test
    fun aSharedReadAfterAFailedFetchClearsTheFailure() = runTest {
        // 名簿に本人がいない（所属 0 件など）。自分の GET は失敗した。
        val rows = MutableStateFlow(emptyList<Row>())
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, synced = rows, now = { 0L }) {
            error("offline")
        }
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        assertTrue(clock.own.value.loadFailed)
        // アカウントの画面を開いて、在席の処理の読み込み（同じ API）が成功した。失敗を示し続けず、その値から編集を開ける。
        clock.read(OwnUserStatus(UserStatus("", "読み込み"), 5))
        runCurrent()
        assertFalse(clock.own.value.loadFailed)
        assertEquals(OwnUserStatus(UserStatus("", "読み込み"), 5), clock.own.value.current)
        assertTrue(clock.own.value.editable)
    }

    @Test
    fun anOlderReadDoesNotReplaceTheNewestRowAfterTheOwnRowLeavesTheRoster() = runTest {
        // 名簿に本人がいない間に読んだ版 5 の後、名簿で版 7 を受け取った。
        val rows = MutableStateFlow(emptyList<Row>())
        val synced = MutableStateFlow<List<Row>?>(emptyList())
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, synced = synced, now = { 0L })
        backgroundScope.launch { clock.statuses.collect {} }
        clock.read(OwnUserStatus(UserStatus("", "読み込み"), 5))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "読み込み"), 5), clock.own.value.current)
        rows.value = listOf(userAt(7, "名簿"))
        synced.value = rows.value
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "名簿"), 7), clock.own.value.current)
        // 本人の行が名簿から消え、再接続した（読み直しはまだ）。前に読んだ版 5 に戻さず、そこから編集を開かない。
        rows.value = emptyList()
        synced.value = emptyList()
        runCurrent()
        assertNotEquals(5L, clock.own.value.current?.rev)
        assertFalse(clock.own.value.editable)
        synced.value = null
        runCurrent()
        assertNotEquals(5L, clock.own.value.current?.rev)
        assertFalse(clock.own.value.editable)
        // その後に読んだ新しい版は使う。
        clock.read(OwnUserStatus(UserStatus("", "新しい読み込み"), 8))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "新しい読み込み"), 8), clock.own.value.current)
    }

    @Test
    fun aRowThatWentBackToAnOldValueDoesNotSettleALaterSave() = runTest {
        // 名簿は A（版 1）のまま、B（版 2）を保存してすぐ A（版 3）に戻す。
        val rows = MutableStateFlow(listOf(userAt(1, "A")))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, now = { 0L })
        backgroundScope.launch { clock.statuses.collect {} }
        clock.saved(OwnUserStatus(UserStatus("", "B"), 2), UserStatus("", "A"))
        clock.saved(OwnUserStatus(UserStatus("", "A"), 3), UserStatus("", "A"))
        runCurrent()
        // 版 1 の A は、最後の保存（版 3 の A）の反映ではない。
        rows.value = listOf(userAt(1, "A"))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "A"), 3), clock.own.value.current)
        // 先の保存（版 2 の B）が届いても、後の保存（版 3）を本人の値にし続ける。
        rows.value = listOf(userAt(2, "B"))
        runCurrent()
        assertEquals("A", clock.statuses.value["me"]?.text)
        assertEquals(3, clock.own.value.current?.rev)
        // 版 3 の行が届いたら名簿に戻し、以後は別の端末の変更（版 4）を反映する。
        rows.value = listOf(userAt(3, "A"))
        runCurrent()
        rows.value = listOf(userAt(4, "D"))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "D"), 4), clock.own.value.current)
        // 最後に分かった版より古い行（遅れて届いた行）は無視する。
        rows.value = listOf(userAt(2, "B"))
        runCurrent()
        assertEquals("D", clock.statuses.value["me"]?.text)
        assertEquals(4, clock.own.value.current?.rev)
    }

    @Test
    fun aSavedResponseIsKeptWhileTheOwnRowIsMissingAndAnOlderReadArrivesLate() = runTest {
        // 名簿に本人の行（版 1）があるときに B（版 2）を保存した。その後、最後のチャンネルを抜けて名簿から本人の行が消えた。
        val rows = MutableStateFlow(listOf(userAt(1, "A")))
        val synced = MutableStateFlow<List<Row>?>(listOf(userAt(1, "A")))
        val answers = kotlinx.coroutines.channels.Channel<OwnUserStatus>()
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, synced, now = { 0L }) { answers.receive() }
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        clock.saved(OwnUserStatus(UserStatus("", "B"), 2), UserStatus("", "A"))
        runCurrent()
        rows.value = emptyList()
        synced.value = emptyList()
        runCurrent()
        // 本人の行がない間（GET の応答待ち）も、版付きの保存の応答を捨てない。
        assertEquals(OwnUserStatus(UserStatus("", "B"), 2), clock.own.value.current)
        // 保存より前に読み始めた GET の古い値（版 1）が遅れて届いても、保存の応答で上書きしない。
        answers.send(OwnUserStatus(UserStatus("", "A"), 1))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "B"), 2), clock.own.value.current)
        assertTrue(clock.own.value.editable)
    }

    @Test
    fun aLateSaveResponseOlderThanTheNewestRowIsNotShownWhileTheOwnRowIsMissing() = runTest {
        // 本人の行は版 7 まで届いた後、名簿から消えた（GET の応答待ち）。
        val rows = MutableStateFlow(listOf(userAt(7, "最新")))
        val synced = MutableStateFlow<List<Row>?>(listOf(userAt(7, "最新")))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, synced, now = { 0L }) { kotlinx.coroutines.awaitCancellation() }
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        rows.value = emptyList()
        synced.value = emptyList()
        runCurrent()
        // 版 5 の保存の応答が遅れて届いても、すでに知っている版 7 より古いので本人の値にしない。
        clock.saved(OwnUserStatus(UserStatus("", "古い保存"), 5), UserStatus("", "最新"))
        runCurrent()
        assertNotEquals(UserStatus("", "古い保存"), clock.own.value.current?.status)
        // 版 7 より新しい保存の応答は、本人の行がなくても使い、保存の応答どうしでは新しい方を残す。
        clock.saved(OwnUserStatus(UserStatus("", "新しい保存"), 8), UserStatus("", "最新"))
        clock.saved(OwnUserStatus(UserStatus("", "古い保存"), 6), UserStatus("", "最新"))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("", "新しい保存"), 8), clock.own.value.current)
    }

    @Test
    fun theNewestKnownValueCountsTheRowAndPendingSaves() = runTest {
        val rows = MutableStateFlow(listOf(userAt(5, "行")))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, now = { 0L })
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        val late = OwnUserStatus(UserStatus("", "遅れた応答"), 4)
        val row = OwnUserStatus(UserStatus("", "行"), 5)
        // 渡した本人の行が、遅れて届いた応答より新しい。
        assertEquals(row, clock.newestKnown(late, row))
        // 本人の行を渡さなくても、すでに受け取った行の版を使う。
        assertEquals(row, clock.newestKnown(late, null))
        // まだ名簿に届いていない、より新しい保存の応答も数える。
        clock.saved(OwnUserStatus(UserStatus("", "保存"), 6), UserStatus("", "行"))
        assertEquals(OwnUserStatus(UserStatus("", "保存"), 6), clock.newestKnown(late, row))
        // 応答の方が新しければ、応答を使う。
        val newest = OwnUserStatus(UserStatus("", "最新"), 7)
        assertEquals(newest, clock.newestKnown(newest, row))
        // 同じ版なら、保存の応答や受け取った値より、今の本人の行を使う。
        val sameRev = OwnUserStatus(UserStatus("", "行（版 6）"), 6)
        assertEquals(sameRev, clock.newestKnown(OwnUserStatus(UserStatus("", "応答（版 6）"), 6), sameRev))
        // 版のない（移行前のキャッシュの）行は、版の分かった値を上書きしない。
        assertEquals(OwnUserStatus(UserStatus("", "保存"), 6), clock.newestKnown(late, legacy(UserStatus("", "キャッシュ"))))
    }

    @Test
    fun theNewestKnownValueCountsTheProfileReadByThePresenceHub() = runTest {
        val rows = MutableStateFlow(listOf(userAt(5, "行")))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, now = { 0L })
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        val late = OwnUserStatus(UserStatus("", "遅れた応答"), 4)
        val row = OwnUserStatus(UserStatus("", "行"), 5)
        // 在席の処理の読み込み（前面への復帰など）が、名簿より新しい版を先に受け取った。遅れて届いた 409 の値より使う。
        val read = OwnUserStatus(UserStatus("", "読み込み"), 7)
        clock.read(read)
        assertEquals(read, clock.newestKnown(late, row))
        // 同じ版なら、今の本人の行を使う。
        val sameRev = OwnUserStatus(UserStatus("", "行（版 7）"), 7)
        assertEquals(sameRev, clock.newestKnown(late, sameRev))
    }

    @Test
    fun withoutRevisionsTheNewestKnownValueIsTheAnswerItself() = runTest {
        // profile_rev を返さない旧サーバーでは比べられないので、受け取った応答をそのまま使う。
        val rows = MutableStateFlow(listOf(user("me", "", "行", null)))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, now = { 0L })
        backgroundScope.launch { clock.statuses.collect {} }
        runCurrent()
        val answer = legacy(UserStatus("", "応答"))
        assertEquals(answer, clock.newestKnown(answer, legacy(UserStatus("", "行"))))
    }

    @Test
    fun aSpecificDateAndTimeIsSavedOnlyOnceChosenAndInTheFuture() {
        val zone = TimeZone.of("Asia/Tokyo")
        val current = UserStatus("", "会議中")
        val draft = StatusDraft("", "会議中", StatusExpiry.Custom)
        // 日時をまだ選んでいなければ、期限なしとして保存しない。
        assertFalse(draft.canSave(base, current, zone))
        assertFalse(draft.copy(customAt = base - 1).canSave(base, current, zone))
        assertFalse(draft.copy(customAt = base).canSave(base, current, zone))
        val chosen = draft.copy(customAt = base + 25 * 3_600_000L)
        assertTrue(chosen.canSave(base, current, zone))
        assertEquals(base + 25 * 3_600_000L, chosen.status(base, current, zone).expiresAt)
        // 解除（空の値）は日時に関わらず保存できる。
        assertTrue(StatusDraft("", "", StatusExpiry.Custom).canSave(base, current, zone))
    }

    @Test
    fun aRowWithALaterRevSettlesEveryEarlierSave() {
        val b = OwnUserStatus(UserStatus("", "B"), 2)
        val c = OwnUserStatus(UserStatus("", "C"), 3)
        val pending = PendingStatuses(UserStatus("", "A"), listOf(b, c))
        assertSame(pending, pending.settle(OwnUserStatus(UserStatus("", "C"), 1)))
        assertEquals(listOf(c), pending.settle(OwnUserStatus(UserStatus("", "X"), 2))?.saved)
        // 別の端末の変更（版 5）は、値が違っても両方の保存より新しいので、すべてを反映済みとする。
        assertNull(pending.settle(OwnUserStatus(UserStatus("", "X"), 5)))
        // 先の応答より古い版の値（409 の現在値が遅れた場合など）は足さない。
        assertSame(pending, pending.appending(OwnUserStatus(UserStatus("", "Y"), 3)))
    }

    @Test
    fun theEditorStartsFromTheValueActiveWhenItOpens() {
        val expired = OwnUserStatus(UserStatus("🍱", "昼休み", base), 3)
        // サーバーの清掃前に期限を過ぎた行は、版を保ったまま未設定として編集を始める。
        assertEquals(OwnUserStatus(UserStatus.Empty, 3), expired.activeAt(base))
        assertEquals(expired, expired.activeAt(base - 1))
    }

    @Test
    fun theEditorStateWaitsForTheOwnRowAndForSaves() = runTest {
        val rows = MutableStateFlow(listOf(user("a", "🍱", "昼休み", null)))
        val synced = MutableStateFlow<List<Row>?>(null)
        val answers = kotlinx.coroutines.channels.Channel<Result<OwnUserStatus>>()
        var fetches = 0
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), backgroundScope, synced, now = { 0L }) {
            fetches++
            answers.receive().getOrThrow()
        }
        runCurrent()
        // 端末のキャッシュにも、今の接続で受け取った行にも本人がいない間は開かない。
        assertEquals(OwnUserStatusState(null, false), clock.own.value)
        // 版のない（移行前の）キャッシュの行は表示にだけ使い、そこから編集を開かない。base_rev なしの保存で上書きしない。
        rows.value = listOf(user("me", "🍱", "昼休み", null))
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus("🍱", "昼休み"), null), clock.own.value.current)
        assertFalse(clock.own.value.editable)
        // 版付きのキャッシュの行でも、今の接続の同期か本人の GET で確かめるまでは古いかもしれないので開かない。
        rows.value = listOf(userAt(6, "古い値"))
        runCurrent()
        assertEquals(6L, clock.own.value.current?.rev)
        assertFalse(clock.own.value.editable)
        // 受け取った行が先に届いた場合も、そこから本人の値と編集の可否を一緒に決める（表示用の行を待たない）。
        synced.value = listOf(userAt(7, "会議中"))
        runCurrent()
        assertEquals(OwnUserStatusState(OwnUserStatus(UserStatus("", "会議中"), 7), false, synced = true), clock.own.value)
        assertEquals(0, fetches)
        // 受け取った名簿に本人がいなければ（所属 0 件など）、版のない未設定では開かず、GET で版付きの値を読む。
        synced.value = emptyList()
        runCurrent()
        assertEquals(OwnUserStatus(UserStatus.Empty, null), clock.own.value.current)
        assertFalse(clock.own.value.editable)
        assertEquals(1, fetches)
        // 名簿の別の変更では読み直さない。
        synced.value = listOf(user("a", "🍱", "昼休み", null))
        runCurrent()
        assertEquals(1, fetches)
        // 失敗したら示し、読み直すまで開かない。
        answers.send(Result.failure(IllegalStateException("offline")))
        runCurrent()
        assertTrue(clock.own.value.loadFailed)
        assertFalse(clock.own.value.editable)
        clock.retry()
        runCurrent()
        assertEquals(2, fetches)
        assertFalse(clock.own.value.loadFailed)
        // HTTP 200 でも版がない（または数値として読めない）応答は、失敗として示して読み直せるようにする。版なしでは開かない。
        answers.send(Result.success(OwnUserStatus(UserStatus("", "在宅勤務"), null)))
        runCurrent()
        assertTrue(clock.own.value.loadFailed)
        assertFalse(clock.own.value.editable)
        clock.retry()
        runCurrent()
        assertEquals(3, fetches)
        assertFalse(clock.own.value.loadFailed)
        answers.send(Result.success(OwnUserStatus(UserStatus("", "在宅勤務"), 9)))
        runCurrent()
        assertEquals(OwnUserStatusState(OwnUserStatus(UserStatus("", "在宅勤務"), 9), false, synced = true), clock.own.value)
        assertTrue(clock.own.value.editable)

        // 保存の応答を待つ間は開かず、応答の値で開く。
        val response = kotlinx.coroutines.CompletableDeferred<OwnUserStatus>()
        backgroundScope.launch { clock.saving { response.await().also { clock.saved(it, null) } } }
        runCurrent()
        assertFalse(clock.own.value.editable)
        response.complete(OwnUserStatus(UserStatus("", "在宅"), 10))
        runCurrent()
        assertEquals(OwnUserStatusState(OwnUserStatus(UserStatus("", "在宅"), 10), false, synced = true), clock.own.value)
    }

    private class SavedStatus(scope: kotlinx.coroutines.CoroutineScope, before: Row) {
        val rows = MutableStateFlow(listOf(before))
        val clock = UserStatusClock(rows, "me", MutableStateFlow(0), scope, now = { 0L })
        val own get() = clock.statuses.value["me"]
    }

    @Test
    fun savedValueShowsUntilTheShapeDeliversIt() = runTest {
        val state = SavedStatus(backgroundScope, user("me", "", "会議中", null))
        backgroundScope.launch { state.clock.statuses.collect {} }
        state.clock.saved(legacy(UserStatus("🏠", "在宅")), UserStatus("", "会議中"))
        runCurrent()
        assertEquals("在宅", state.own?.text)
        state.rows.value = listOf(user("me", "🏠", "在宅", null))
        runCurrent()
        // 名簿が追いついたあとは、別の端末での変更を名簿から反映する。
        state.rows.value = listOf(user("me", "", "外出中", null))
        runCurrent()
        assertEquals("外出中", state.own?.text)
    }

    @Test
    fun anotherDeviceChangingTheValueFirstWinsOverTheSavedResponse() = runTest {
        val state = SavedStatus(backgroundScope, user("me", "", "会議中", null))
        backgroundScope.launch { state.clock.statuses.collect {} }
        state.clock.saved(legacy(UserStatus("🏠", "在宅")), UserStatus("", "会議中"))
        runCurrent()
        // 保存した値が届く前に、名簿が保存前の値から別の値（別の端末・清掃）に変わった。
        state.rows.value = listOf(user("me", "🚃", "移動中", null))
        runCurrent()
        assertEquals("移動中", state.own?.text)
        state.rows.value = listOf(user("me", "", "", null))
        runCurrent()
        assertNull(state.own)
    }

    @Test
    fun consecutiveSavesKeepTheLaterOneWhenAnEarlierOneArrives() = runTest {
        val state = SavedStatus(backgroundScope, user("me", "", "A", null))
        backgroundScope.launch { state.clock.statuses.collect {} }
        // A のまま B、C と続けて保存する（2 回目の保存前の名簿もまだ A）。
        state.clock.saved(legacy(UserStatus("", "B")), UserStatus("", "A"))
        state.clock.saved(legacy(UserStatus("", "C")), UserStatus("", "A"))
        runCurrent()
        assertEquals("C", state.own?.text)
        // 先の保存（B）が届いても、後の保存（C）を表示し続ける。
        state.rows.value = listOf(user("me", "", "B", null))
        runCurrent()
        assertEquals("C", state.own?.text)
        state.rows.value = listOf(user("me", "", "C", null))
        runCurrent()
        assertEquals("C", state.own?.text)
        // 最後の保存が届いた後は、別の端末での変更を名簿から反映する。
        state.rows.value = listOf(user("me", "", "D", null))
        runCurrent()
        assertEquals("D", state.own?.text)
    }

    @Test
    fun pendingStatusesFollowTheWebRule() {
        val (a, b, c, d) = listOf("A", "B", "C", "D").map { UserStatus("", it) }
        val pending = PendingStatuses(a, listOf(legacy(b), legacy(c)))
        assertSame(pending, pending.settle(legacy(a)))
        val afterB = assertNotNull(pending.settle(legacy(b)))
        assertEquals(listOf(legacy(c)), afterB.saved)
        assertSame(afterB, afterB.settle(legacy(b)))
        assertNull(afterB.settle(legacy(c)))
        // 保存前の値ともどの応答とも違う値（別の端末・清掃）は、残りをすべて捨てる。
        assertNull(pending.settle(legacy(d)))
        assertNull(afterB.settle(legacy(a)))
        assertNull(PendingStatuses(null, listOf(legacy(b))).settle(legacy(UserStatus.Empty)))
    }

    @Test
    fun clearingAndResavingTheSameValueFollowTheShape() = runTest {
        val state = SavedStatus(backgroundScope, user("me", "🍱", "昼休み", null))
        backgroundScope.launch { state.clock.statuses.collect {} }
        // 解除は名簿に届くまで空として出す。
        state.clock.saved(legacy(UserStatus.Empty), UserStatus("🍱", "昼休み"))
        runCurrent()
        assertNull(state.own)
        state.rows.value = listOf(user("me", "", "", null))
        runCurrent()
        assertNull(state.own)

        // 保存前と同じ値を保存した場合は、すぐ名簿に戻す（以後の別端末の変更を隠さない）。
        state.clock.saved(legacy(UserStatus.Empty), UserStatus.Empty)
        runCurrent()
        state.rows.value = listOf(user("me", "", "外出中", null))
        runCurrent()
        assertEquals("外出中", state.own?.text)
    }

    @Test
    fun draftLimitsScalarsAndSendsAllThreeFields() {
        val zone = TimeZone.of("Asia/Tokyo")
        assertFalse(StatusDraft("", "😀".repeat(100), StatusExpiry.Never).tooLong)
        assertTrue(StatusDraft("", "a".repeat(101), StatusExpiry.Never).tooLong)

        // 東京の 12:00 に「今日の終わり」を選ぶと、東京の翌 0 時（15:00Z）まで。
        val today = StatusDraft("🍱", " 昼休み ", StatusExpiry.Today).status(base, UserStatus.Empty, zone)
        assertEquals(UserStatus("🍱", "昼休み", base + 12 * 3_600_000), today)
        assertEquals(JsonPrimitive("2026-12-27T15:00:00Z"), today.payload()["status_expires_at"])

        val cleared = StatusDraft("", " ", StatusExpiry.Hour).status(base, UserStatus.Empty, zone).payload()
        assertEquals<Map<String, kotlinx.serialization.json.JsonElement>>(mapOf("status_text" to JsonPrimitive(""), "status_emoji" to JsonPrimitive(""), "status_expires_at" to JsonNull), cleared)

        val current = UserStatus("🍱", "昼休み", base - 1)
        assertEquals(StatusExpiry.entries - StatusExpiry.Keep, StatusExpiry.options(UserStatus("", "x"), base))
        // 維持する期限が過ぎたら「現在の期限を維持」は消え、選んでいた場合は30分後として保存する。
        assertEquals(StatusExpiry.entries - StatusExpiry.Keep, StatusExpiry.options(current, base))
        val keep = StatusDraft.from(current)
        assertEquals(StatusExpiry.Keep, keep.expiry)
        assertEquals(StatusExpiry.HalfHour, keep.effectiveExpiry(base, current))
        assertTrue(keep.canSave(base, current, zone))
        assertEquals(base + 30 * 60_000, keep.status(base, current, zone).expiresAt)
        val later = UserStatus("🍱", "昼休み", base + 1)
        assertEquals(StatusExpiry.entries, StatusExpiry.options(later, base))
        assertEquals(base + 1, StatusDraft.from(later).status(base, later, zone).expiresAt)
    }
}
