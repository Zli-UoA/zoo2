package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.datetime.TimeZone
import kotlinx.datetime.offsetAt
import kotlinx.datetime.toLocalDateTime
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlin.math.absoluteValue

/** 本人のタイムゾーンの設定（docs/user-status.md）。[name] は IANA 名で、null なら未設定。 */
data class OwnZone(val name: String?, val automatic: Boolean)

/** 本人のプロフィールの応答の設定。`time_zone_automatic` を返さない旧サーバーでは null（タイムゾーンを送らない）。 */
fun JsonObject.ownZone(): OwnZone? {
    val automatic = (get("time_zone_automatic") as? JsonPrimitive)?.booleanOrNull ?: return null
    return OwnZone(timeZone(), automatic)
}

/** プロフィールの応答の `time_zone`（相手の応答にも入る）。未設定・旧サーバーでは null。 */
fun JsonObject.timeZone(): String? {
    val value = get("time_zone")
    if (value == null || value is JsonNull) return null
    return (value as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
}

/** 名簿にない相手のプロフィール（`GET /api/users/{id}/profile`）のうち、メンバーの詳細に示す値。 */
data class MemberProfile(val status: UserStatus, val timeZone: String?)

fun JsonObject.memberProfile(): MemberProfile = MemberProfile(userStatus(), timeZone())

/** 端末が検出したタイムゾーンをどうするか（Web の `zoneAction`、TUI の `action` と同じ）。 */
enum class ZoneAction {
    Send,
    /** 送らずに、この端末の前回の検出値として覚える（アカウントの値と同じ）。 */
    Keep,
    Skip,
}

/**
 * 端末が送るのは、初めて検出したときと、この端末の値が前回の検出から変わったときだけ（アカウントに値がなくても、
 * 400 で残した値は送り直さない）。動いていない端末が、別の端末が後から設定した値を取り戻さないようにする。
 * 手動のあいだは何もしない。
 */
fun zoneAction(detected: String, last: String?, zone: OwnZone): ZoneAction = when {
    !zone.automatic -> ZoneAction.Skip
    detected == zone.name -> if (detected == last) ZoneAction.Skip else ZoneAction.Keep
    // 前回の検出と同じなら送らない。値のないアカウントでも、400 で残した値は端末の設定が変わるまで送らない。
    detected != last -> ZoneAction.Send
    else -> ZoneAction.Skip
}

/** 自動の検出を送れなかった（400 以外の失敗）ときに、次に送るまで待つ時間。 */
const val TIME_ZONE_RETRY_MS = 60_000L

/** この端末で前回検出し、サーバーと合わせた値。アカウントごとに端末に残す。 */
interface DetectedZoneStore {
    fun read(): String?
    fun write(zone: String)
}

/**
 * 自動のあいだ、端末のタイムゾーンをアカウントの設定に合わせる（docs/user-status.md）。
 *
 * - 端末の値は [check] のとき（起動・前面への復帰・オンラインへの復帰・ACTION_TIMEZONE_CHANGED）に読み直し、
 *   オンラインで [zoneAction] が Send のときだけ [save] で送る。位置情報や IP からは推測しない。
 * - 400（サーバーが知らない名前）は、端末の値が変わるまで送らない。ほかの失敗は [TIME_ZONE_RETRY_MS] 後に 1 回だけ
 *   送り直し、それまでは送らない。待つ時間は壁時計ではなく coroutine の待機で数える（タイムゾーンをまたぐと時計も
 *   合わせ直されるため）。送り直すときに背面かオフラインなら送らず、前面・オンラインに戻ったときの [check] に任せる。
 *   送り直しも失敗したら、次の送り直しは予約せず、[TIME_ZONE_RETRY_MS] 後の次の [check] で送る。
 * - 手動のあいだは送らない（送ってもサーバーは手動の値を変えない）。
 * - [stop]（ログアウト・アカウントの切り替え）の後は送らず、失敗も知らせない。
 *
 * Session の scope（Android では Main）の 1 本のスレッドから使う。
 */
class DeviceZoneSync(
    private val zone: StateFlow<OwnZone?>,
    /** 本人のタイムゾーンの保存。`automatic` が null なら端末の検出で、サーバーは自動のときだけ反映する。 */
    private val save: suspend (name: String, automatic: Boolean?) -> OwnZone?,
    private val device: () -> String?,
    private val store: DetectedZoneStore,
    private val scope: CoroutineScope,
    /** アプリが前面か。送り直しは前面のときだけにする。 */
    private val foreground: () -> Boolean,
    /** オンラインか。オフラインでは送らない（失敗として送り直しを待たせない）。 */
    private val online: () -> Boolean = { true },
    /** アカウントに値がなく、この端末の値を初めて自動で設定したとき（全員に公開されることを伝える）。 */
    private val onFirst: (zone: String) -> Unit = {},
    /**
     * アカウントが手動になった回数（[PresenceHub.manualZoneTurns]）。[zone] の収集が手動の値を飛ばしても、手動になった
     * ことを知る。null なら [zone] の収集で数える。
     */
    private val manualTurns: (() -> Int)? = null,
    /**
     * 本人のプロフィールを読み直していて、[zone] がサーバーより古いかもしれない間（[PresenceHub.zoneSettling]）。この間は
     * 端末の値と比べず、検出値として残さない（比べると、送っていない検出を確定済みとして残しうる）。終わったら確かめる。
     */
    private val settling: StateFlow<Boolean>? = null,
    /** 読み直しが失敗して待ちが残っているときに、もう一度読む（[PresenceHub.retryOwn]）。 */
    private val readAgain: () -> Unit = {},
    /**
     * 保存の応答・読み込みからタイムゾーンを採った回数（[PresenceHub.zoneTakes]）。同じ値を採り直しても進むので、保存の
     * 後に採った値かを知る。null なら [zone] の収集で数える。
     */
    private val zoneTakes: (() -> Int)? = null,
) {
    private var started = false
    private var stopped = false
    private var sending = false
    /** 送れなかった後、送り直すまでの間。 */
    private var cooling = false
    /** 失敗の後に待ってから送り直す確認の中（その送り直しも失敗したら、次の送り直しは予約しない）。 */
    private var retrying = false
    /** 待ってから送り直す確認が、本人のプロフィールの読み直しを待った。読み直しの後の確認を、その送り直しとして扱う。 */
    private var retryAfterRead = false
    /**
     * 結果の分からない失敗の後に、送った検出値。届いたかもしれないので、端末が前回の値に戻っても次の検出を送る
     * （Web・TUI と同じ）。
     */
    private var unsure: String? = null
    /**
     * アカウントに値がないときに送った最初の検出（送るたびに置く）。全員に公開される案内は、保存の応答か読み込みの
     * どちらか先に反映を示したほうが 1 回示して消す（応答を失っても、送り直しの応答か読み込みで示す）。手動になったら・
     * 400 なら捨てる。
     */
    private var pendingFirst: String? = null
    /** [unsure] を残したときの [takes]。これより後に採ったゾーンだけが、その検出の反映を確かめる。 */
    private var unsureMark = 0
    /** 送る間に、後の読み直しが [unsure] の反映を確かめた。その送り直しの応答も失ったら、反映済みとする。 */
    private var confirmedWhileSending: String? = null
    /** 送っている値と、送り始めたときの [takes]。 */
    private var inFlight: String? = null
    private var sendMark = 0
    /** [zoneTakes] がないときに [zone] の収集で数える、タイムゾーンを採った回数。 */
    private var seenTakes = 0
    private fun takes() = zoneTakes?.invoke() ?: seenTakes
    /** 送る間に確かめ直しを頼まれた。送り終えたら確かめる。 */
    private var recheck = false
    /** [manualTurns] がないときに [zone] の収集で数える、手動になった回数。 */
    private var seenManual = 0
    /** 最後に確かめた、手動になった回数。 */
    private var knownTurns = 0
    private fun turns() = manualTurns?.invoke() ?: seenManual

    /**
     * 前に確かめてから一度でも手動になっていれば、送り直しの待ちと、結果の分からない検出を捨てる（手動の間に別の端末が
     * 決めた値を、後で自動に戻ったときに古い検出で上書きしない）。
     */
    private fun forgetIfTurnedManual() {
        val now = turns()
        if (now == knownTurns) return
        knownTurns = now
        retry?.cancel()
        cooling = false
        retryAfterRead = false
        if (unsure != null) settleDetection()
        unsure = null
        pendingFirst = null
    }

    /**
     * 待たなくなった検出（手動になった）の代わりに、端末の今の値を前回の検出値として残す。端末の値が次に変わるまで
     * 送らず、別の端末が後で自動へ戻して保存した値を上書きしない。
     */
    private fun settleDetection() {
        device()?.takeIf { it.isNotBlank() }?.let(store::write)
    }

    /** 読み込み（または保存の応答）が、応答を失った最初の検出の反映を示した。案内を 1 回示す。 */
    private fun confirmPendingFirst() {
        val applied = pendingFirst ?: return
        val current = zone.value ?: return
        // 読み直しを待つ間の値はサーバーより古いかもしれない。
        if (settling?.value == true || !current.automatic || current.name != applied) return
        pendingFirst = null
        if (unsure == applied) {
            unsure = null
            retry?.cancel()
            cooling = false
            retryAfterRead = false
            store.write(applied)
            // 送り直しの応答を待つ間に確かめた。その応答も失ったら、反映済みとする（[confirmUnsure] と同じ）。
            if (sending) confirmedWhileSending = applied
        }
        if (!stopped) onFirst(applied)
    }

    /**
     * 応答を失った検出値を、保存の後に採ったゾーン（読み直し・保存の応答）が自動で同じ値を示したら、反映済みとして前回の
     * 検出値に残し、送り直さない（後で別の端末が保存したゾーンを上書きしない）。保存の前から示していた値では確かめない。
     */
    private fun confirmUnsure() {
        val current = zone.value ?: return
        if (settling?.value == true || !current.automatic) return
        // 送っている値そのものを、送り始めた後に採ったゾーンが示した。この送信の応答を失っても反映済みとし、終わるまで
        // 保つ（後の読み直しが別の端末のゾーンを示しても消さない。送り直しの間に端末の値が変わり、[unsure] と違う値を
        // 送っているときも同じ）。
        val shownSent = inFlight?.takeIf { sending && it == current.name && takes() > sendMark }
        if (shownSent != null) {
            confirmedWhileSending = shownSent
            store.write(shownSent)
        }
        val sent = unsure ?: return
        if (current.name != sent || takes() <= unsureMark) return
        unsure = null
        retry?.cancel()
        cooling = false
        retryAfterRead = false
        store.write(sent)
        if (sending) confirmedWhileSending = sent
    }
    private var retry: Job? = null
    private var watch: Job? = null
    private var settle: Job? = null

    val isStopped: Boolean get() = stopped

    /** 本人の設定が分かったとき・変わったとき（自動への切り替えなど）にも確かめる。 */
    fun start() {
        if (started || stopped) return
        started = true
        watch = scope.launch {
            zone.collect {
                if (it?.automatic == false) seenManual++
                seenTakes++
                // 手動になったら、待っている送り直しもやめる。
                forgetIfTurnedManual()
                confirmPendingFirst()
                confirmUnsure()
                if (it?.automatic == true) check()
            }
        }
        settling?.let { flow ->
            settle = scope.launch {
                // 読み直しの待ちが終わったら、端末の値を確かめる。
                flow.collect {
                    if (it) return@collect
                    confirmPendingFirst()
                    confirmUnsure()
                    // 待ってから送り直す確認が読み直しを待っていたら、その送り直しとして確かめる（ほかの契機には持ち越さない）。
                    retrying = retryAfterRead
                    retryAfterRead = false
                    try { check() } finally { retrying = false }
                }
            }
        }
    }

    fun stop() {
        stopped = true
        watch?.cancel()
        settle?.cancel()
        retry?.cancel()
    }

    /** 端末のタイムゾーンを読み直し、必要なら送る。 */
    fun check() {
        if (stopped) return
        forgetIfTurnedManual()
        if (!online()) return
        if (sending) {
            recheck = true
            return
        }
        // 示しているタイムゾーン（自動・手動を含む）がサーバーより古いかもしれない。読み直しを待つ（失敗していれば、
        // 送り直しの待ちの間も、示している値が手動でも読み直す）。
        if (settling?.value == true) {
            if (retrying) retryAfterRead = true
            return readAgain()
        }
        // 読み直しの後の確認でなければ、待っていた送り直しの印を持ち越さない。
        retryAfterRead = false
        // 同じゾーンを採り直したときは収集が動かないので、ここでも確かめる。
        confirmUnsure()
        val current = zone.value ?: return
        if (!current.automatic) return
        if (cooling) return
        // 送れなかった検出の送り直しは前面でだけ（読み直しの後・オンラインへの復帰の確認でも、背面なら前面に戻るまで待つ）。
        if (unsure != null && !foreground()) return
        // 端末が値を返さなければ、最後の有効な値を保つ。
        val detected = device()?.takeIf { it.isNotBlank() } ?: return
        when (if (unsure != null) ZoneAction.Send else zoneAction(detected, store.read(), current)) {
            ZoneAction.Skip -> return
            ZoneAction.Keep -> return store.write(detected)
            ZoneAction.Send -> Unit
        }
        sending = true
        confirmedWhileSending = null
        inFlight = detected
        sendMark = takes()
        if (current.name == null) pendingFirst = detected
        val turns = knownTurns
        val again = retrying
        scope.launch {
            try {
                val saved = save(detected, null)
                if (stopped) return@launch
                unsure = null
                store.write(detected)
                // 読み込み（または在席の処理がこの応答を採ったこと）でまだ示していなければ示す。
                val notice = pendingFirst == detected
                pendingFirst = null
                // 手動の応答（別の端末が先に手で選んだ）は、公開した検出ではないので示さない。
                if (notice && saved?.automatic == true && saved.name == detected) onFirst(detected)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (stopped) return@launch
                if (failure is ApiException && failure.status == 400) {
                    // サーバーが知らない名前。端末の設定が変わるまで送らない。
                    unsure = null
                    pendingFirst = null
                    store.write(detected)
                } else if (zone.value?.automatic != true || turns != turns()) {
                    // 送る間に一度でも手動になっていれば（その後に自動へ戻っていても）、送り直さず、端末の今の値を
                    // 前回の検出値として残す（端末の値が次に変わるまで送らない）。
                    unsure = null
                    pendingFirst = null
                    settleDetection()
                } else if (confirmedWhileSending == detected) {
                    // 送る間に、後の読み直しが自動で同じゾーンを示した。この応答を失っても反映済みとする（前回の検出値は
                    // 確かめたときに残した）。
                    unsure = null
                } else {
                    unsure = detected
                    unsureMark = takes()
                    cooling = true
                    retry?.cancel()
                    retry = scope.launch {
                        delay(TIME_ZONE_RETRY_MS)
                        cooling = false
                        // 送り直すのは 1 回だけ。それも失敗したら予約せず、次の確認（前面・オンラインへの復帰、端末の
                        // 変更、設定を開いたときなど）で送る。
                        if (again || !foreground()) return@launch
                        retrying = true
                        try { check() } finally { retrying = false }
                    }
                }
            } finally {
                sending = false
                confirmedWhileSending = null
                inFlight = null
            }
            // 送る間に端末の値が変わっていれば（ACTION_TIMEZONE_CHANGED など）、送り終えたところで確かめる。
            if (recheck) {
                recheck = false
                check()
            }
        }
    }

    /**
     * 設定での切り替え。[name] が null なら自動にして、端末の今の値を送る（読めなければ今の値のまま自動にする）。
     * 名前なら手動にして、その名前を保つ。失敗は呼び出し元が示す（[stop] の後は示さない）。
     */
    suspend fun choose(name: String?): OwnZone? {
        val detected = if (name == null) device()?.takeIf { it.isNotBlank() } else null
        val value = name ?: detected ?: zone.value?.name ?: return null
        val saved = save(value, name == null)
        unsure = null
        if (detected != null && !stopped) store.write(detected)
        return saved
    }
}

/** 相手の現地時刻の、言語によらない部分。 */
data class ZoneClock(
    /** `UTC+09:00`、`UTC-03:30`、`UTC+05:45`、`UTC+00:00`。 */
    val offset: String,
    /** 閲覧者の端末と同じ日付か。違えば日付も添える。 */
    val sameDay: Boolean,
)

/**
 * [now] の瞬間を [zone]（相手の IANA 名）で読む。夏時間・日付変更線・45 分のずれは端末の tzdb がその瞬間について
 * 決める。端末が知らない名前なら null（識別子だけを示す）。
 */
fun zoneClock(now: Long, zone: String, viewer: TimeZone = TimeZone.currentSystemDefault()): ZoneClock? {
    val tz = try {
        TimeZone.of(zone)
    } catch (_: Exception) {
        return null
    }
    val instant = kotlinx.datetime.Instant.fromEpochMilliseconds(now)
    val seconds = tz.offsetAt(instant).totalSeconds
    val sign = if (seconds < 0) "-" else "+"
    val minutes = seconds.absoluteValue / 60
    val offset = "UTC$sign${(minutes / 60).toString().padStart(2, '0')}:${(minutes % 60).toString().padStart(2, '0')}"
    return ZoneClock(offset, instant.toLocalDateTime(tz).date == instant.toLocalDateTime(viewer).date)
}

/** 次の分の始まりまでのミリ秒（表示する時刻が変わるとき）。 */
fun untilNextMinute(now: Long): Long = 60_000L - (now % 60_000L + 60_000L) % 60_000L
