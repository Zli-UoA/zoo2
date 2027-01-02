package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** 実効の在席（docs/user-status.md）。未取得・通信失敗は null（ランプを出さない）。 */
enum class Presence {
    Active, Away;

    companion object {
        fun parse(value: String?): Presence? = when (value) {
            "active" -> Active
            "away" -> Away
            else -> null
        }
    }
}

/** 本人の在席・手動設定・通知の一時停止。 */
data class OwnPresence(
    /** 実効の在席。この端末の送信が止まったとき（無操作・失効・画面オフ）は、別の端末があり得るので null。 */
    val presence: Presence? = null,
    /** 「ログイン状態を離席中に変更」（presence_override）。全端末で、本人が「アクティブに変更」を選ぶまで続く。 */
    val manualAway: Boolean = false,
    /** 通知の一時停止の期限（エポックミリ秒）。 */
    val dndUntil: Long? = null,
    /** 本人のプロフィールを読めたか（手動設定と通知の一時停止の現在値が分かったか）。 */
    val loaded: Boolean = false,
    /**
     * 最新の通知の一時停止を、期限の前に再開して終えた時刻（エポックミリ秒。サーバーの `dnd_resumed_at`）。どの端末での
     * 再開でもサーバーの時刻で、新しい停止を始めると null に戻り、期限で終わった停止では変わらない。
     */
    val dndResumedAt: Long? = null,
    /**
     * 期限に達して「オン」にしたが、終わりをサーバーで確かめていない停止の期限。サーバーは自分の時計で期限前の
     * `dnd_until` だけを返すので、`dnd_until` を含む応答はその期限より前に読んだもので、ほかの端末で期限より前に
     * 再開したか（`dnd_resumed_at`）は分からない。`dnd_until` を含まない応答（読み込み・保存の応答・409 の現在値）を
     * 受け取ったら確かめ済みとして消す。端末のタイマーで達したときも、期限前に読んだ応答が期限後に届いたときも残す。
     */
    val expiredUnconfirmed: Long? = null,
    /**
     * 通知の一時停止・再開を保存している、または保存の結果が分からず（応答がない・失敗）、その後の読み込みで確かめていない。
     * サーバーではもう変わっているかもしれないので、新着を通知するかの判断を保留する。
     */
    val pauseUnsettled: Boolean = false,
    /**
     * 名簿 Shape で見た本人の版に、採用した設定（読み込み・保存の応答・409 の現在値）の版が追いついていない。
     * 名簿の版の設定はまだ読んでいない（読み直している）ので、新着の判断を保留する。
     */
    val behindRoster: Boolean = false,
    /**
     * まだ読めていない本人のプロフィールの、最後の読み込みが失敗した（読み直しを始めると false に戻る）。読み込み中と
     * 区別し、タイムゾーンのない旧サーバー（読めても値がない）とも区別する。
     */
    val loadFailed: Boolean = false,
    /**
     * 切断した後、今の接続で本人の設定を確かめていない（名簿 Shape が今の接続で本人の版を示すか、切断の後に始めた
     * 本人の設定の読み込みが答えるまで）。切断の間にほかの端末で停止していても、切断前の設定では分からないので、
     * 新着の判断を保留する（通知の同期が名簿より先に終わることがある）。
     */
    val reconnectUnconfirmed: Boolean = false,
) {
    fun notificationsPaused(now: Long): Boolean = dndUntil != null && dndUntil > now
}

/** 操作がこの時間ないと離席にする。 */
const val PRESENCE_IDLE_MS = 60 * 60_000L
/** 1 回の heartbeat でサーバーがアクティブとみなす最長の時間。 */
const val PRESENCE_LEASE_MS = 90_000L
const val PRESENCE_HEARTBEAT_MS = 30_000L
const val PRESENCE_QUERY_MS = 30_000L
/** 照会する相手が変わったときの追加の照会は、前回からこの時間をあける。 */
const val PRESENCE_MIN_QUERY_GAP_MS = 5_000L
const val PRESENCE_MAX_TARGETS = 100
const val PRESENCE_MAX_BACKOFF_MS = 5 * 60_000L
/** 本人のプロフィールの読み込み（GET）の応答をこれ以上待たず、失敗として扱う。 */
const val PRESENCE_PROFILE_READ_TIMEOUT_MS = 15_000L
/**
 * 結果の分からない通知の一時停止の保存、または再接続の後の未確認が新着を保留している間、本人の設定の読み込みに失敗したら、
 * この間隔で読み直す。
 */
const val PRESENCE_HELD_READ_RETRY_MS = 30_000L
/** 照会の応答をこれ以上待たず、失敗として扱う（共通の HTTP の上限 120 秒より短い）。 */
const val PRESENCE_QUERY_TIMEOUT_MS = 15_000L
/** heartbeat の応答をこれ以上待たず、失敗として扱う。応答のない送信が後の送信や「アクティブに変更」を止めないようにする。 */
const val PRESENCE_HEARTBEAT_TIMEOUT_MS = 15_000L

/** HTTP の要求を始める直前に、画面オフ・切断・終了が分かった（heartbeat を送らない）。 */
private class HeartbeatSkipped : Exception("heartbeat skipped")

/** 要求を始める直前に、無操作の残り秒数が本文より減っていた（数え直して作り直す）。 */
private class HeartbeatStale : Exception("heartbeat remaining changed")
/** 新しく表示した相手を、ほかの変化とまとめてから照会するまでの時間。 */
private const val PRESENCE_BATCH_MS = 300L

/**
 * 手動の離席・通知の一時停止の保存で、別の変更（他の端末、ステータスの保存）が先に保存されていた（409 `profile_conflict`）。
 * サーバーの現在値は本人の値として受け取り済み。
 */
class OwnProfileConflict : Exception("profile_conflict")

/** 本人の設定を読めず、版（`base_rev`）なしで保存してしまわないよう、手動の離席・通知の一時停止を保存しなかった。 */
class OwnProfileUnavailable : Exception("own profile unavailable")

/** 409 `profile_conflict` の応答なら、本文の現在のプロフィール。 */
fun ApiException.conflictProfile(): JsonObject? {
    if (status != 409 || (body?.get("error") as? JsonPrimitive)?.contentOrNull != "profile_conflict") return null
    return body["profile"] as? JsonObject
}

/** 無操作の上限までの残り秒数（サーバーの 1..3600）。すでに無操作なら 0。 */
fun presenceRemainingSeconds(now: Long, lastActivity: Long?): Int {
    if (lastActivity == null) return 0
    val left = (lastActivity + PRESENCE_IDLE_MS - now + 999) / 1000
    return left.coerceIn(0, 3600).toInt()
}

/**
 * いま heartbeat を送ってよいか。リースが切れた後（スリープ、OS による停止、長い通信断）は、切れた後の操作だけが
 * 送信を再開する。端末が起きただけでは、スリープ直前に操作していてもアクティブにしない（Web・TUI と同じ）。
 */
fun presenceShouldSend(now: Long, lastActivity: Long?, lastSent: Long?): Boolean {
    if (presenceRemainingSeconds(now, lastActivity) <= 0) return false
    if (lastSent == null || now - lastSent <= PRESENCE_LEASE_MS) return true
    return lastActivity != null && lastActivity > lastSent + PRESENCE_LEASE_MS
}

/**
 * アカウントで 1 つの在席の処理。本人の heartbeat と、画面に出ている相手の在席の一括照会を受け持つ。
 *
 * - 送信は、Session が動いていて端末の画面がオン（[update] の interactive）でオンラインの間、最終操作から60分未満なら
 *   30秒ごと。アプリが背面でも送るが、OS が処理を止めればサーバーのリース（90秒）で離席になる。
 * - 照会は、アプリが前面（visible）でオンラインの間だけ、表示中の相手（最大100人、最近表示した順）を30秒ごとに 1 回で読む。
 *
 * [Session] の scope（Android では Main）の 1 本のスレッドから使う。
 */
class PresenceHub(
    val selfId: String,
    private val scope: CoroutineScope,
    private val request: suspend (path: String, method: String, body: JsonElement?) -> JsonElement,
    private val now: () -> Long,
    /** 本人のプロフィールの PATCH を 1 件ずつにする（ステータスの保存と共有）。 */
    private val profileWrite: Mutex = Mutex(),
    /**
     * 相手の照会に添えるチャンネルの選び方（ゲストの照会に要る。ゲスト以外は null を返す）。照会を組み立てるときと答えを
     * 反映するときに 1 回ずつ呼び、今の所属から作った選び方を、その回のすべての相手に使う。選び方は、候補（固定中の
     * チャンネル、表示箇所の新しい順）のうち、今も相手と共有しているものを選び、なければ共有している別のチャンネルを返す。
     */
    private val channelLookup: () -> (userId: String, candidates: List<String>) -> String? =
        { { _, candidates -> candidates.firstOrNull() } },
    /**
     * 名簿 Shape から分かった本人のプロフィールの最新の版（`profile_rev`）。古い読み込みの応答を捨てる判定にだけ使い、
     * 保存の `base_rev` には使わない。
     */
    private val knownRev: () -> Long? = { null },
    /** 手動の離席・通知の一時停止の保存の応答と、409 で受け取った現在値（ステータスの表示にも渡す）。 */
    private val onProfile: (JsonObject) -> Unit = {},
    /** 本人のプロフィールの読み込み（GET）を採用したとき（ステータスの編集の初期値の候補にも渡す）。 */
    private val onRead: (JsonObject) -> Unit = {},
    /**
     * heartbeat の送信。[beforeSend] は認証ヘッダーの取得の後、HTTP の要求を始める直前に呼ぶ（[RequestApi.request] の
     * `beforeSend`）。投げたら送らない。null なら [request] の前に呼ぶ。
     */
    private val heartbeatSend: (suspend (body: JsonObject, beforeSend: suspend () -> Unit) -> JsonElement)? = null,
) {
    private val ownState = MutableStateFlow(OwnPresence())
    val own: StateFlow<OwnPresence> = ownState.asStateFlow()
    private val othersState = MutableStateFlow<Map<String, Presence>>(emptyMap())
    /** 表示中の相手の在席。照会していない相手、失敗・上限外の相手は含めない。 */
    val others: StateFlow<Map<String, Presence>> = othersState.asStateFlow()
    private val zoneState = MutableStateFlow<OwnZone?>(null)
    /**
     * 本人のタイムゾーンの設定（docs/user-status.md）。本人のプロフィールを読むまでと、旧サーバーでは null。
     * タイムゾーンの保存は版（`profile_rev`）を進めないので、版ではなく [zoneGen] で古い読み込みの値を捨てる。
     */
    val zone: StateFlow<OwnZone?> = zoneState.asStateFlow()
    /**
     * 本人のタイムゾーンが手動になった回数（自動・未取得から手動に変わるたびに進める）。[zone] の収集は続けて変わった
     * 値をまとめることがあるので、端末の検出はこれで手動になったことを漏らさず知る（[DeviceZoneSync]）。
     */
    var manualZoneTurns = 0
        private set

    private val zoneSettlingState = MutableStateFlow(false)
    /**
     * 応答のタイムゾーンを採らずに（どちらが後に確定したか分からない）、本人のプロフィールを読み直す間。[zone] はサーバーより
     * 古いかもしれないので、端末の検出はこの間、端末の値と比べず、検出値として残さない（docs/user-status.md）。最後の読み直しが
     * 応答したとき、または重なりのない保存の応答がタイムゾーンを示したとき（本人の読み込みの応答を待っていれば、その読み込みが
     * 答えたとき）に終わる。その読み込みが知っている版より古ければもう 1 回読み、読み直しが失敗したら [retryOwn] で読む。
     */
    val zoneSettling: StateFlow<Boolean> = zoneSettlingState.asStateFlow()

    /** 応答を待っている本人のプロフィールの保存の数（待つのをやめた後に応答を採る保存は、その応答まで数える）。 */
    private var savesInFlight = 0
    /** 応答を待つ保存が重なった。全部の応答が届くまで、どの応答のタイムゾーンも採らない。 */
    private var savesOverlapped = false
    /** 全部の保存の応答が届いたら、本人のプロフィールを読み直す。 */
    private var readAfterSaves = false

    /**
     * 本人のプロフィールの保存を送る直前に呼び、送る直前の [zoneMark] を返す。応答（届かなければ待つのをやめたとき）の後に
     * [saveFinished] を呼ぶ。ほかの保存が応答を待っている間に送った保存は重なりとし、全部の応答の後に読み直す。
     */
    fun saveStarted(): Int {
        if (savesInFlight > 0) savesOverlapped = true
        savesInFlight++
        return zoneGen
    }

    fun saveFinished() {
        savesInFlight = maxOf(0, savesInFlight - 1)
        if (savesInFlight > 0) return
        savesOverlapped = false
        if (readAfterSaves && !stopped) {
            readAfterSaves = false
            // 保存の応答より前に読み始めた読み込みのタイムゾーンも採らず、全部の応答の後に読み始めた値を使う。
            zoneGen++
            refreshOwn(fresh = true)
        }
    }

    /** 採らなかったタイムゾーンを、全部の保存の応答の後に読み直す。それまでは端末の値と比べない（[zoneSettling]）。 */
    private fun rereadZoneAfterSaves() {
        if (stopped) return
        // 応答を待っている保存が、自分の送った後のタイムゾーンとして採らないようにする。
        zoneGen++
        zoneSettlingState.value = true
        readAfterSaves = true
        if (savesInFlight == 0) saveFinished()
    }

    /**
     * 採った本人のプロフィールにタイムゾーンの設定がない（サーバーが旧版に戻った）。設定を未対応に戻し、設定の行を
     * 出さず、端末の検出も送らない。
     */
    private fun dropZoneOfAnOlderServer() {
        if (zoneState.value == null) return
        zoneGen++
        zoneState.value = null
    }

    /** 保存の応答・読み込みからタイムゾーンを採った回数（同じ値でも進める）。[DeviceZoneSync] が、保存の後に採った値かを知る。 */
    var zoneTakes = 0
        private set

    private fun showZone(value: OwnZone) {
        if (!value.automatic && zoneState.value?.automatic != false) manualZoneTurns++
        zoneTakes++
        zoneState.value = value
    }
    /**
     * 保存の応答・読み込みからタイムゾーンを採るたびに進める。それより前に読み始めた読み込みの値で戻さず、それより前に
     * 送った保存の応答のタイムゾーンも採らずに読み直す（タイムゾーンの保存は版を進めないので、応答の届く順では後に
     * 確定した値が分からない）。
     */
    private var zoneGen = 0

    /** 保存を送る直前に取り、応答を [adoptProfile] に渡す（送る間にタイムゾーンが変わったかを知る）。 */
    fun zoneMark(): Int = zoneGen

    private var started = false
    private var stopped = false
    private var online = true
    private var visible = false
    private var interactive = true

    /** 画面オフ・切断で送信を止めるたびに進め、それをまたいだ heartbeat の応答でランプを戻さない。 */
    private var pauseGen = 0
    private var lastActivity: Long? = null
    private var lastSent: Long? = null
    private var inflight: CompletableDeferred<Unit>? = null
    /** 最後の heartbeat の応答だけを表示に使う。 */
    private var beatSeq = 0
    /** 保存した本人のプロフィールごとに進め、それより前の応答で上書きしない。 */
    private var ownGen = 0
    /** 在席に反映した heartbeat の応答ごとに進め、それより前に読んだプロフィールの在席を使わない。 */
    private var beatsAccepted = 0
    private var heartbeatLoop: Job? = null
    /** heartbeat が失敗してから、次の heartbeat が届くまで（接続が切れている）。この間は相手を照会しない。 */
    private var linkDown = false
    private var dndTimer: Job? = null
    /** 最後に受け取った本人のプロフィールの版。これより古い応答は採用しない。 */
    private var ownRev: Long? = null
    /** 本人のプロフィールの読み込み（アカウントで 1 本）。読み込み中の再読込の要求は、終わった後の 1 回にまとめる。 */
    private var ownLoad: Job? = null
    private var reloadOwn = false
    /** 直前の [readOwn] の応答が、知っている版（保存の応答の版を含む）より古かった。 */
    private var ownReadStale = false
    /** この処理が持つ本人の設定の版（読み込み・保存の応答・409 の現在値で採用した版）。表示と `base_rev` の版と同じ。 */
    val settingsRev: Long? get() = ownRev
    /**
     * 名簿 Shape の本人の行の版。この処理が持つ設定の版より新しければ、本人のプロフィールを 1 回読む（名簿には手動の
     * 離席と通知の一時停止がない）。読み込み中ならその後の 1 回にまとめ、同じ版では読み直さない。
     */
    fun noticeRev(rev: Long?) {
        if (stopped || rev == null) return
        // 名簿で見た最大の版を、読み込み中・読み込みの前も覚える。これより古い応答は採用せず、追いつくまで保留する。
        rosterRev = maxOf(rosterRev ?: rev, rev)
        markBehind()
        val known = ownRev
        // 最初の読み込みの前・最中（版がまだ分からない）も、その応答の後にもう 1 回読む。
        if (known == null && ownState.value.loaded) return
        if (known != null && rev <= known || rev == noticedRev) return
        noticedRev = rev
        refreshOwn(fresh = true)
    }
    private var noticedRev: Long? = null
    /** 名簿 Shape で見た本人の最大の版。 */
    private var rosterRev: Long? = null

    private fun markBehind() {
        val roster = rosterRev
        val behind = roster != null && ownRev.let { it == null || it < roster }
        ownState.update { if (it.behindRoster == behind) it else it.copy(behindRoster = behind) }
    }

    /** 最後に採用した本人のプロフィール（読み込み・保存の応答・409 の現在値）。 */
    private var lastProfile: JsonObject? = null

    /**
     * 表示中の相手。[channels] は表示箇所ごとの登録（チャンネルなしは null）。[pinned] はゲストの照会に使っている
     * チャンネルで、その登録が外れるまで、後から開いた表示箇所のチャンネルに替えない。
     */
    private class Target(var at: Long) {
        val channels = mutableListOf<String?>()
        var pinned: String? = null
        /** 画面に見えているランプ（開いているプロフィールを含む）。1 つでもあれば先に照会する。 */
        val shownBy = mutableSetOf<Any>()
        /**
         * 照会に添えたのに相手が答えから外れたチャンネル（サーバーでは共有していない。退出したメンバーの古い発言など）。
         * 次の照会は、表示箇所のほかのチャンネルで読む。すべてで外れたら、外れたのが最も前のチャンネルで次の定期の照会を
         * 行う（外れた順に並べる）。答えたチャンネルと、登録がすべて外れたチャンネルは忘れる。
         */
        val unshared = LinkedHashSet<String>()
    }
    /** 直前の照会に入れた相手。 */
    private var lastQueried: Set<String> = emptySet()
    private val targets = LinkedHashMap<String, Target>()
    private var queryTimer: Job? = null
    /** 進行中の照会。非表示・切断で取り消し、[queryEpoch] を進めてその間にまたがった結果を捨てる。 */
    private var queryJob: Job? = null
    private var queryEpoch = 0
    private var queryAt = 0L
    private var querying = false
    private var dirty = false
    private var dirtyWake = false
    private var lastQuery: Long? = null
    private var backoff = 0L

    /** Session の開始時に 1 回。前面で始まったら、開いたことを操作として直ちに送る。 */
    fun start(online: Boolean, visible: Boolean, interactive: Boolean) {
        if (started || stopped) return
        started = true
        this.online = online
        this.visible = visible
        this.interactive = interactive
        if (interactive) armHeartbeat()
        if (visible) recordActivity()
        refreshOwn()
        scheduleQuery(0, wake = true)
    }

    /** ログアウト・アカウントの切り替えで止めた。その後の保存の失敗は利用者に示さない。 */
    val isStopped: Boolean get() = stopped

    /** ログアウト・アカウントの切り替え。以後は送らず、照会もしない。 */
    fun stop() {
        if (stopped) return
        stopped = true
        heartbeatLoop?.cancel()
        cancelQuery()
        dndTimer?.cancel()
        ownLoad?.cancel()
        heldReadTimer?.cancel()
        heldReadTimer = null
        targets.clear()
        othersState.value = emptyMap()
    }

    /** オンライン、アプリの前面（照会する画面が見えている）、端末の画面がオン。 */
    fun update(online: Boolean, visible: Boolean, interactive: Boolean) {
        if (!started || stopped) return
        val wasOnline = this.online
        val wasVisible = this.visible
        val wasInteractive = this.interactive
        this.online = online
        this.visible = visible
        this.interactive = interactive
        // 画面が消えたときに zoo が前面だった（画面オフで背面になった）か。ロックを解除して前面に戻っただけでは、zoo を
        // 開く操作に数えない（デスクトップの復帰通知と同じ）。画面オンの間に背面にしたら（ほかのアプリへの切り替え）、
        // 次に前面にしたのは開く操作。
        if (!interactive && (wasInteractive && (wasVisible || visible) || !visible && wasVisible)) hiddenWithScreen = true
        else if (interactive && !visible && wasVisible) hiddenWithScreen = false
        if (!interactive && wasInteractive) {
            // 画面オフでは送らない。サーバーのリースで離席になる。画面オンだけでは操作に数えない。
            heartbeatLoop?.cancel()
            heartbeatLoop = null
            pauseGen++
            forgetOwnPresence()
        } else if (interactive && !wasInteractive) {
            armHeartbeat()
            // リースが残っているうちに戻ったら、30秒待たずに確かめる（間隔とリースの判定は heartbeat が行う）。
            scope.launch { heartbeat(Beat.Periodic) }
        }
        if (!online && wasOnline) {
            // 今の接続で本人の設定を確かめるまで、新着の判断を保留する。この後に始めた読み込みの答えで確かめる。
            connectionMark = readStarts
            ownState.update { if (it.reconnectUnconfirmed) it else it.copy(reconnectUnconfirmed = true) }
            // 切断中の送信の応答でランプを戻さない。進行中の照会も取り消し、相手のランプも消す（切断中は確かめられない。
            // オンラインに戻ったら直ちに照会し直す）。
            pauseGen++
            cancelQuery()
            othersState.value = emptyMap()
        }
        if (online && !wasOnline) {
            scope.launch { heartbeat(Beat.Periodic) }
            // オンラインに戻ったと知らされたら、heartbeat を待たずに照会してよい（失敗すれば照会の後退に任せる）。
            linkDown = false
            // 起動時に読めなかった本人の設定（通知の一時停止など）を読み直す。
            // 名簿で見た版の設定を読めていない（切断で読み直しに失敗した）ときも読み直す。同じ名簿の版は再び知らされない。
            // 結果の分からない通知の一時停止の保存を、まだ読み込みで確かめていないときも読み直す。
            // 名簿に本人の行がなく、ほかの端末の保存を版で知れないときも読み直す。
            // 切断の間のほかの端末の変更を確かめる（名簿が先に今の接続で本人の版を示せば、その時点で保留を解く）。
            // タイムゾーンの読み直しを待っている（切断で読み直しに失敗した）ときも読み直す。
            if (ownStale()) refreshOwn(fresh = true)
            scheduleQuery(0, wake = true)
        }
        if (visible && !wasVisible) {
            // 前面に戻したのは zoo を開く操作（画面オフの前から前面だった zoo がロックの解除で戻ったときは除く）。
            // 別の端末での手動設定や通知の一時停止も読み直す。
            val reopened = !hiddenWithScreen
            hiddenWithScreen = false
            if (reopened) recordActivity()
            expireDnd()
            refreshOwn(fresh = true)
            scheduleQuery(0, wake = true)
        } else if (!visible && wasVisible) {
            // 相手の照会だけを止める（進行中の照会も取り消す）。本人の送信は続ける。
            cancelQuery()
        }
    }

    /** 画面オフで zoo が背面になった。次に前面に戻っても、zoo を開く操作に数えない（[update]）。 */
    private var hiddenWithScreen = false

    /**
     * zoo での本人の操作（タップ、キー、スクロール、ほかのアプリから前面に戻す）。無操作・失効の後の最初の操作と、開いたときは直ちに送り、
     * それ以外は30秒ごとの送信に任せる。
     */
    fun recordActivity() {
        if (!started || stopped) return
        val at = now()
        val resumed = !presenceShouldSend(at, lastActivity, lastSent)
        val opened = lastActivity == null
        lastActivity = at
        if (resumed || opened) scope.launch { heartbeat(Beat.Immediate) }
    }

    private enum class Beat { Periodic, Immediate, Force }

    private fun armHeartbeat() {
        heartbeatLoop?.cancel()
        heartbeatLoop = scope.launch {
            while (true) {
                delay(PRESENCE_HEARTBEAT_MS)
                // 送信をこの繰り返しの外で行い、次の送信で繰り返しを作り直しても要求を取り消さない。
                scope.launch { heartbeat(Beat.Periodic) }
            }
        }
    }

    /** 送るべきなら 1 件送る。[Beat.Force]（アクティブに変更）は送信中の要求の後に必ず送る。受理されたかを返す。 */
    private suspend fun heartbeat(mode: Beat): Boolean {
        // 送信中の要求の応答はこの操作より前の状態なので、その後に送り直す。
        if (mode == Beat.Force) while (true) (inflight ?: break).await()
        // 待つ間に画面が消えたら送らない（アクティブに変更でも、画面オフの端末からは送らない）。
        if (stopped || !started || !interactive) return false
        val at = now()
        val activity = lastActivity
        if (mode != Beat.Force) {
            // 前の成功からのリースで止めるのは定期の送信だけ。本人の操作から始めた送信（無操作・失効からの操作、開いたとき、
            // 送信中に求めて後で送るもの）は、無操作60分だけを確かめる。
            val expired = if (mode == Beat.Periodic) !presenceShouldSend(at, activity, lastSent)
                else presenceRemainingSeconds(at, activity) <= 0
            if (!interactive || expired) {
                forgetOwnPresence()
                return false
            }
            if (inflight != null) {
                // 送信中に即時の送信が必要になった（無操作・失効からの操作、開いたとき）。1件だけ覚え、送信中の要求が
                // 終わってから送る（その後に始めた送信が報告済みなら送らない）。
                if (mode == Beat.Immediate) immediateAfter = maxOf(immediateAfter ?: at, at)
                return false
            }
            // 定期の送信は30秒に 1 回まで。無操作・失効からの操作と開いたときは直ちに送る。
            val sent = lastSent
            if (mode == Beat.Periodic && sent != null && at - sent < PRESENCE_HEARTBEAT_MS) return false
        }
        val remaining = presenceRemainingSeconds(at, activity)
        if (!online || remaining <= 0) {
            forgetIfLapsed(at)
            return false
        }
        // 実際に送った残り秒数（数え直したら減る）と、その要求の送信直前の確認（`beforeSend`）を通った時刻。応答は、
        // その時刻からこの秒数とリースの短いほうの間だけ有効（認証ヘッダーを待った時間を数えない）。
        var sentSeconds = remaining
        var sentAt = at
        val seq = ++beatSeq
        val gen = ownGen
        val pause = pauseGen
        // 次の定期の送信は、この送信から数える。
        if (heartbeatLoop != null) armHeartbeat()
        val done = CompletableDeferred<Unit>()
        inflight = done
        // 認証ヘッダーを待つ間に画面が消えたり切断したりしたら、要求を始めない（サーバーのリースを延ばさない）。
        return try {
            val result = awaitWithin(scope, PRESENCE_HEARTBEAT_TIMEOUT_MS) { sendHeartbeat(remaining, pause, byUser = mode != Beat.Periodic) { seconds, checkedAt ->
                sentSeconds = seconds
                sentAt = checkedAt
                // 次の定期の送信は、実際に要求を始めた時刻（認証を待った後）から30秒で数え直す。
                if (heartbeatLoop != null) armHeartbeat()
            } }
                ?: error("Presence heartbeat timed out")
            if (stopped) return false
            // リースはサーバーが受け取った時刻から数える。認証を待った時間を引かず、要求を始める直前の時刻にする。
            lastSent = maxOf(lastSent ?: sentAt, sentAt)
            if (linkDown) {
                // 接続が戻った。待たずに相手を照会し直す。
                linkDown = false
                scheduleQuery(0, wake = true)
            }
            // 送った後に画面オフ・切断があった、または送信からリースを過ぎて届いた応答では、ランプを戻さない。
            // 応答待ちは15秒までで、送るたびに30秒の繰り返しを作り直すので、無操作で送るのをやめた後に応答は届かない。
            // 送った残り秒数を過ぎた応答も使わない（その後の操作で延びたのは端末の無操作期限だけで、サーバーの延長は
            // 切れている。その後に読んだ自動の離席をアクティブで上書きしない）。
            val valid = minOf(sentSeconds * 1_000L, PRESENCE_LEASE_MS)
            val current = pause == pauseGen && interactive && online && now() - sentAt <= valid
            val answer = (result as? JsonObject)?.takeIf { current && seq == beatSeq && gen == ownGen }
            // `presence` が離席なのは、手動で離席にしているとき（どの端末でも）だけ。ランプは書き込んだ時点の実効値
            // （`effective_presence`。自動の離席を含む）で、ない旧サーバーでは `presence` を使う。
            // `effective_presence` だけの離席は自動の離席で、「アクティブに変更」は出さない。
            val manual = answer?.text("presence")?.let(Presence::parse)
            val lamp = answer?.text("effective_presence")?.let(Presence::parse) ?: manual
            if (manual != null && lamp != null) {
                // 在席に反映した応答だけを数える（読む間にこれが進んだ読み込みは、在席と手動の設定を戻さない）。
                // 期限を過ぎて捨てた応答では進めず、その後に読んだ自動の離席を使う。
                beatsAccepted++
                ownState.update { it.copy(presence = lamp, manualAway = manual == Presence.Away) }
            }
            true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: HeartbeatSkipped) {
            // 送る直前に止めた。リースが切れていれば自分のランプを不明にする。
            forgetIfLapsed(now())
            false
        } catch (_: Exception) {
            // サーバーのリースは自然に切れる。次の30秒で送り直す。
            forgetIfLapsed(now())
            if (!stopped && !linkDown) {
                // 接続が切れている。次の heartbeat が届くまで相手を照会せず、確かめられないランプも消す。
                linkDown = true
                cancelQuery()
                othersState.value = emptyMap()
            }
            false
        } finally {
            if (inflight === done) inflight = null
            done.complete(Unit)
            immediateAfter?.let { requested ->
                immediateAfter = null
                // 求められた後に始めた送信が報告済みなら送らない。
                if (!stopped && lastSent.let { it == null || it < requested }) scope.launch { heartbeat(Beat.Immediate) }
            }
        }
    }

    /** 送信中に求められた即時の送信の時刻。送信中の要求が終わった後に 1 回だけ送る。 */
    private var immediateAfter: Long? = null

    /**
     * heartbeat を 1 件送る。認証ヘッダーの取得の後、要求を始める直前（`beforeSend`）に画面・回線・休止と無操作の残りを
     * 確かめる。待つ間に60分を過ぎていたら送らない。定期の送信は、待つ間にリースが切れていても送らない（[byUser] の
     * 本人の操作から始めた送信は送る）。残り秒数が減っていたら、その要求は始めず、数え直した値で作り直す
     * （本文は `beforeSend` の前に変換されるため）。
     */
    private suspend fun sendHeartbeat(remaining: Int, pause: Int, byUser: Boolean, sent: (seconds: Int, at: Long) -> Unit): JsonElement {
        var seconds = remaining
        repeat(3) {
            val sending = seconds
            val body = buildJsonObject { put("remaining_seconds", sending) }
            val check: suspend () -> Unit = {
                if (stopped || !started || !interactive || !online || pause != pauseGen) throw HeartbeatSkipped()
                // 認証を待つ間にリースが切れていたら、その後の本人の操作がない限り送らない（画面オンだけでは再開しない）。
                // 本人の操作から始めた送信（アクティブに変更、無操作・失効からの操作、開いたとき）は、前の成功からの
                // リースでは止めない。
                if (!byUser && !presenceShouldSend(now(), lastActivity, lastSent)) throw HeartbeatSkipped()
                val left = presenceRemainingSeconds(now(), lastActivity)
                if (left <= 0) throw HeartbeatSkipped()
                if (left < sending) {
                    seconds = left
                    throw HeartbeatStale()
                }
                // この要求を始める。送る残り秒数と、確かめた時刻を応答の有効期限に使う。
                sent(sending, now())
            }
            try {
                val send = heartbeatSend
                return if (send != null) send(body, check) else {
                    check()
                    request("/api/presence/heartbeat", "POST", body)
                }
            } catch (_: HeartbeatStale) {
                // 数え直した残り秒数で作り直す。
            }
        }
        throw HeartbeatSkipped()
    }

    /** この端末が送れなくなった。別の端末が動いている場合があるので、自分のランプは古い値でなく不明にする。 */
    private fun forgetOwnPresence() {
        val current = ownState.value
        // 手動の離席中は離席を示し続けるが、不明にしたことは数える。その前に始めた読み込みが手動の離席を終えていても、
        // 読み込みの在席（失効前のアクティブ）でも終わった手動の離席でもなく不明にする。
        if (current.manualAway) {
            lampsCleared++
            return
        }
        if (current.presence == null) return
        // 不明にしたことを数え、それより前に始めた読み込みの在席（失効前のアクティブ）で戻さない。
        lampsCleared++
        ownState.update { if (it.manualAway || it.presence == null) it else it.copy(presence = null) }
    }

    /** リースの失効・画面オフ・送信の停止で本人のランプを不明にした回数。 */
    private var lampsCleared = 0

    /** リースを過ぎても送れない（または一度も送れていない）なら、自分の在席は不明にする。 */
    private fun forgetIfLapsed(at: Long) {
        val sent = lastSent
        if (sent == null || at - sent > PRESENCE_LEASE_MS) forgetOwnPresence()
    }

    /**
     * 本人のプロフィールを読み、手動設定・通知の一時停止・在席を反映する（読み終わるまで待つ）。読み込み中なら同じ読み込みを
     * 待つ。[fresh]（前面・オンラインへの復帰）は、読み込み中ならそれが終わった後にもう 1 回だけ読む。
     */
    suspend fun loadOwn(fresh: Boolean = false) {
        refreshOwn(fresh)?.join()
    }

    /**
     * 本人のプロフィール（ステータスの値と版を含む）。採用済みならそれを返し、まだなら同じ 1 本の読み込みを待つ
     * （ほかの部品が別に GET しない）。[reload]（利用者の再試行）では読み直す。読めなければ例外。
     */
    suspend fun ownProfile(reload: Boolean = false): JsonObject {
        if (!reload) lastProfile?.let { return it }
        loadOwn(fresh = reload)
        return lastProfile ?: error("Own profile is unavailable")
    }

    /**
     * 本人の設定のメニュー（設定のアカウント・通知の一時停止のシート）を開いた。まだ読めていない、名簿で見た新しい版の
     * 読み込みに失敗した（設定は分かっていても古い）、結果の分からない通知の一時停止の保存を確かめていないときだけ読み直す。
     * 読み込み中なら、その読み込みが終わった時点で同じ条件を確かめ、まだ当てはまれば 1 回だけ読み直す（読み込み中の
     * 要求は、切断中に始めて失敗する読み込みや、読む間のほかの端末の保存を見逃すことがある）。
     */
    fun retryOwn() {
        if (stopped) return
        ownLoad?.takeIf { it.isActive }?.let { running ->
            // 設定のアカウントを開いて始めた読み込みは、同じ訪問で求めた読み直しも兼ねる（1 回だけ）。
            if (running === settingsLoad) settingsLoad = null else retryAfterRead = true
            return
        }
        if (ownStale()) refreshOwn(fresh = true)
    }

    /**
     * 本人の設定が古いかもしれない（[retryOwn] の条件）。全部の保存の応答の後に読み直すのを待っている間は、先に読まない
     * （その読み直しが失敗したら読む）。[zoneAnswered] なら、今の読み込みが答えてタイムゾーンの読み直しの待ちを終える。
     */
    private fun ownStale(zoneAnswered: Boolean = false): Boolean {
        val own = ownState.value
        val zoneUnread = zoneSettlingState.value && !readAfterSaves && !zoneAnswered
        return !own.loaded || own.behindRoster || pauseUnknownSince != null || ownUnlisted || own.reconnectUnconfirmed ||
            zoneUnread
    }

    /** 切断したときの読み込みの通し番号。これより後に始めた読み込みが答えたら、今の接続で確かめた。 */
    private var connectionMark = 0

    /**
     * 名簿 Shape が今の接続でサーバーに追いついた（再接続で取り直した後、同期を終えた）。[rev] は本人の行の版（行がなければ
     * null）。切断の後なら、この版で本人の設定を確かめる（新しい版なら [noticeRev] で読み直し、追いつくまで
     * [OwnPresence.behindRoster] で保留する）。本人の行がなければ、名簿では確かめられないので読み込みを待つ。
     */
    fun rosterSynced(rev: Long?) {
        if (stopped || !online || !ownState.value.reconnectUnconfirmed || rev == null) return
        noticeRev(rev)
        ownState.update { it.copy(reconnectUnconfirmed = false) }
    }

    /** 読み込み中に [retryOwn] が求められた。その読み込みの後で [ownStale] を確かめる。 */
    private var retryAfterRead = false

    /**
     * 名簿 Shape に本人の行がない（参加チャンネルがない）。ほかの端末の保存を版で知れないので、設定を読めた後もメニューを
     * 開いたとき・オンラインに戻ったときに読み直す。
     */
    var ownUnlisted = false

    /**
     * 名簿 Shape の今の接続で同期した行（[rows]。同期前は null）を見て、本人の行がないかを [ownUnlisted] に知らせ続ける。
     * 同期前は「ない」とみなさない。
     */
    fun followOwnListing(scope: CoroutineScope, rows: Flow<List<Row>?>): Job = scope.launch {
        rows.map { current -> current != null && current.none { it.text("id") == selfId } }
            .distinctUntilChanged().collect { ownUnlisted = it }
    }

    /**
     * 設定のアカウント（タイムゾーンを含む本人の設定）を開いた。ほかの端末でのタイムゾーンだけの変更は版を進めず、
     * 名簿からは分からないので 1 回読む。読み込み中（[retryOwn] が同時に始めたものを含む）ならそれを使い、重ねて読まない。
     */
    fun openOwnSettings() {
        if (stopped || ownLoad?.isActive == true) return
        settingsLoad = refreshOwn()
    }
    /** [openOwnSettings] が始めた読み込み。同時に求めた [retryOwn] は、この読み込みの後に読み直さない。 */
    private var settingsLoad: Job? = null

    private fun refreshOwn(fresh: Boolean = false): Job? {
        if (stopped) return null
        ownLoad?.let { running ->
            if (running.isActive) {
                if (fresh) reloadOwn = true
                return running
            }
        }
        reloadOwn = false
        ownState.update { if (it.loadFailed) it.copy(loadFailed = false) else it }
        // Main.immediate では launch の中身がすぐに動くので、記録してから始める。
        val job = scope.launch(start = CoroutineStart.LAZY) {
            var answered: Boolean
            var staleReread = false
            do {
                reloadOwn = false
                answered = readOwn()
                // 待っている間の読み込みが、保存の応答の版より古い値を返した（保存の前に答えた）。もう 1 回だけ読む。
                if (!answered && ownReadStale && !staleReread && zoneSettlingState.value && !readAfterSaves && !stopped) {
                    staleReread = true
                    reloadOwn = true
                }
                // 読む間にメニューを開いた。この読み込みの後でも古ければ、もう 1 回読む（答えた読み込みは、タイムゾーンの
                // 読み直しの待ちを終えるので、その待ちでは読み直さない）。
                if (retryAfterRead) {
                    retryAfterRead = false
                    if (!stopped && ownStale(zoneAnswered = answered)) reloadOwn = true
                }
            } while (reloadOwn && !stopped)
            // 最後の読み直しが応答したら、示しているタイムゾーンが分かっている最新の値（読み直しの待ちを終える）。
            // 繰り返しの最後の確かめと同じ流れで終えるので、その後の読み直しの依頼は新しい読み込みを始める。
            // 全部の保存の応答の後の読み直しを待っている間は終えない。
            if (answered && !stopped && !readAfterSaves) zoneSettlingState.value = false
            // まだ読めていないまま、この読み込みも答えなかった（設定の行に失敗と再試行を示す）。
            if (!answered && !stopped) ownState.update { if (it.loaded || it.loadFailed) it else it.copy(loadFailed = true) }
        }
        ownLoad = job
        job.start()
        return job
    }

    /** サーバーが答えたか（失敗・期限切れなら false）。 */
    private suspend fun readOwn(): Boolean {
        val gen = ownGen
        val beats = beatsAccepted
        val cleared = lampsCleared
        val zones = zoneGen
        val started = ++readStarts
        ownReadStale = false
        try {
            // 応答のない読み込みで、待っている読み直しや保存の前の読み込みを止めない（期限を過ぎたら失敗とし、
            // 待っている読み直しへ進む）。
            val profile = awaitWithin(scope, PRESENCE_PROFILE_READ_TIMEOUT_MS) { request("/api/users/me/profile", "GET", null) }
                as? JsonObject
            if (profile == null) {
                retryHeldRead()
                return false
            }
            if (stopped) return false
            // 読み込みが答えたので、保留中の読み直しの予約は要らない（後の保留は、その失敗で予約し直す）。
            heldReadTimer?.cancel()
            heldReadTimer = null
            // 切断の後に始めた読み込みが答えた。今の接続で本人の設定を確かめた（版の古い応答は採用しないが、その版より
            // 新しい設定は behindRoster・採用済みの版で分かっている）。設定を反映してから保留を解く。
            val confirmsConnection = started > connectionMark
            // 読む間にタイムゾーンを保存していれば、その応答のほうが新しい（タイムゾーンの保存では版が進まない）。
            // 版が分かれば版で、分からなければ読む間に保存がなかったかで、古い読み込みが新しい値を戻さないようにする。
            val rev = profile.profileRev()
            // 知っている版より古い応答のタイムゾーンも使わない（待っている読み直しが新しい値を読む）。
            if (rev == null || !olderThanKnown(rev)) profile.ownZone()?.let {
                if (readAfterSaves) {
                    // 重なった保存の応答を待っている。この読み込みのタイムゾーンは採らず、全部の応答の後に読み直す。
                } else if (zones == zoneGen) {
                    // 応答を待っている保存は、そのタイムゾーンを採らずに読み直す（読み込みは 1 本ずつ）。
                    zoneGen++
                    showZone(it)
                } else if (!stopped) {
                    // 読む間に保存の応答のタイムゾーンを反映した。この応答が保存の前後どちらの値かは分からないので、
                    // タイムゾーンを採らずに、この読み込みの後にもう 1 回読む。応答を待っている保存も、この読み込みと
                    // 重なったので、その応答のタイムゾーンを採らない。
                    zoneGen++
                    zoneSettlingState.value = true
                    reloadOwn = true
                }
            } ?: dropZoneOfAnOlderServer()
            val adopted = if (rev != null) !olderThanKnown(rev) else gen == ownGen
            if (adopted) {
                // 読む間に受理された heartbeat の在席と手動の設定のほうが新しい。
                applyProfile(profile, keepPresence = beats != beatsAccepted, lampCleared = cleared != lampsCleared)
                onRead(profile)
            }
            // 結果の分からない保存の後に読み始めた値を採用したか、それより新しい版の設定を持っていれば、サーバーの設定を
            // 確かめた。設定を反映してから保留を解く。
            val confirmed = adopted || rev != null && ownRev.let { it != null && rev <= it }
            pauseUnknownSince?.let { since -> if (started > since && confirmed) pauseUnknownSince = null }
            markPauseUnsettled()
            if (confirmsConnection) ownState.update { if (it.reconnectUnconfirmed) it.copy(reconnectUnconfirmed = false) else it }
            // 知っている版より古い応答は、示しているタイムゾーンを確かめていない（読み直しの待ちを終えない）。
            ownReadStale = rev != null && olderThanKnown(rev)
            return !ownReadStale
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 最後に分かった値を使い続ける。次に前面へ戻したときに読み直す。
            retryHeldRead()
            return false
        }
    }

    /**
     * 結果の分からない通知の一時停止の保存、または再接続の後の未確認（[holdsRead]）が新着を保留している間に、本人の設定の
     * 読み込みが失敗した（応答がない場合を含む）。
     * オンラインの通知なしに接続が戻ることもあるので、前面・オンラインへの復帰やメニューを待たずに
     * [PRESENCE_HELD_READ_RETRY_MS] ごとに読み直す。どの読み込みでも答えが届いたら予約を取り消す。
     */
    private fun retryHeldRead() {
        if (stopped || !holdsRead() || heldReadTimer?.isActive == true) return
        heldReadTimer = scope.launch {
            delay(PRESENCE_HELD_READ_RETRY_MS)
            heldReadTimer = null
            if (!stopped && holdsRead()) refreshOwn(fresh = true)
        }
    }

    /**
     * 読み込みの答えを待って新着を保留している。結果の分からない停止の保存か、再接続の後に今の接続で設定を確かめていない
     * （オンラインの間だけ。切断中は戻ったときに読む）。
     */
    private fun holdsRead(): Boolean = pauseUnknownSince != null || online && ownState.value.reconnectUnconfirmed
    private var heldReadTimer: Job? = null

    /** 本人のプロフィールの最新の版（この処理が受け取った版と、名簿・ステータスの保存から分かった版の新しいほう）。 */
    private fun latestRev(): Long? {
        return listOfNotNull(knownRev(), ownRev, rosterRev).maxOrNull()
    }

    private fun olderThanKnown(rev: Long): Boolean = latestRev()?.let { rev < it } ?: false

    /** 保存を送る前に呼び、その応答を [adoptProfile] に渡すときの [since] にする（受理した heartbeat の数）。 */
    fun saveMark(): Int = beatsAccepted

    /**
     * 保存の応答（本人のプロフィール）を採用する。ステータスの保存の応答と 409 の現在値もここに渡す。[since]（送る前の
     * [saveMark]）の後に heartbeat を受理していれば、在席はそちらが新しいので応答の在席で戻さない（手動の設定が新しい版で
     * 変わったときは応答を使う）。手動の離席を変える保存（[setManualAway]）は渡さない。
     */
    fun adoptProfile(
        profile: JsonObject, since: Int? = null, keepPresence: Boolean = false, lampCleared: Boolean = false,
        zoneOnly: Boolean = false,
        /** 保存を送る直前の [zoneMark]。保存の応答なら渡す。 */
        sentZone: Int? = null,
    ): Boolean {
        if (stopped) return false
        // 知っている版より古い応答は、タイムゾーンを含めて使わない。
        val rev = profile.profileRev()
        if (rev != null && olderThanKnown(rev)) return false
        profile.ownZone()?.let {
            if (sentZone != null && (sentZone != zoneGen || savesOverlapped)) {
                // 送る間にほかの読み込み・保存でタイムゾーンが変わったか、ほかの保存と重なった。どちらが後に確定したかは
                // 分からないので、採らずに全部の応答の後に読み直す。
                rereadZoneAfterSaves()
            } else {
                zoneGen++
                showZone(it)
                // 重なりのない保存の応答が示したタイムゾーンは、分かっている最新の値。ただし本人の読み込みの応答を
                // 待っている間は、その読み込みが答えるまで待つ（保存の前後どちらの値かを読み込みの側で確かめる）。
                if (sentZone != null) zoneSettlingState.value = ownLoad?.isActive == true
            }
        } ?: dropZoneOfAnOlderServer()
        // タイムゾーンだけの保存は在席を変えないので、送信中の heartbeat の応答を無効にしない（新しい版が手動の設定を
        // 変えていれば applyProfile が無効にする）。
        if (!zoneOnly) ownGen++
        val unknown = !ownState.value.loaded
        val shownRev = ownRev
        applyProfile(profile, keepPresence = keepPresence || since != null && since != beatsAccepted, lampCleared = lampCleared)
        // 最初の読み込みの前（手動の設定がまだ分からない）に、保存の応答の新しい版で手動の離席を知った。その前に送った
        // heartbeat は手動の離席を知らずに答えるので、応答を使わない（Web と同じ）。
        if (zoneOnly && unknown && ownState.value.manualAway && rev != null && (shownRev == null || rev > shownRev)) ownGen++
        return true
    }


    /**
     * [keepPresence] は読む間に heartbeat の応答を反映した（在席と手動の設定はそちらが新しい）。[lampCleared] は読む間に
     * 本人のランプを不明にした（失効前に読んだ在席で戻さない。手動の離席は読み込みのとおりに示し、手動の離席中に不明にして
     * 読み込みが手動の離席を終えたら不明にする）。
     */
    private fun applyProfile(profile: JsonObject, keepPresence: Boolean, lampCleared: Boolean = false) {
        lastProfile = profile
        val shownRev = ownRev
        val rev = profile.profileRev()
        rev?.let { ownRev = maxOf(ownRev ?: it, it) }
        val manualAway = profile.text("presence_override") == "away"
        val presence = Presence.parse(profile.text("presence"))
        // 表示している設定より新しい版で手動の設定が違えば（ほかの端末での手動の離席・解除）、読む間の heartbeat の応答より
        // 読み込みの手動の設定を使う。手動の設定が同じなら、heartbeat の自動の在席を守る。
        val newer = rev != null && (shownRev == null || rev > shownRev)
        // この端末が在席を送っていない（背面だけで動き、操作から60分を過ぎた・まだ操作がない、画面オフ、オフライン）なら、
        // 本人のランプは読み込み・保存の応答・409 の現在値の在席で点けず不明にする（手動の離席は離席を示す。手動の設定・
        // 通知の一時停止・版は反映する）。
        val reporting = online && interactive && presenceShouldSend(now(), lastActivity, lastSent)
        val before = ownState.value
        ownState.update {
            val keep = keepPresence && !(newer && it.manualAway != manualAway)
            OwnPresence(
                presence = when {
                    keep -> it.presence
                    manualAway -> Presence.Away
                    // 読む間に不明にした。手動の離席が示していた離席は、終わったので不明にする。
                    lampCleared -> if (it.manualAway) null else it.presence
                    !reporting -> null
                    else -> presence
                },
                manualAway = if (keep) it.manualAway else manualAway,
                dndUntil = statusInstantMillis(profile.text("dnd_until")),
                dndResumedAt = statusInstantMillis(profile.text("dnd_resumed_at")),
                loaded = true,
                pauseUnsettled = it.pauseUnsettled,
                behindRoster = it.behindRoster,
                reconnectUnconfirmed = it.reconnectUnconfirmed,
            )
        }
        // 新しい版が手動の設定を変えた（ほかの端末での保存）。その前に送った heartbeat は古い設定で答えるので、応答を使わない。
        // 最初の読み込みでも、表示していた手動の設定と違えば同じ（起動時に送った heartbeat の応答が、読み込みの設定を戻さない）。
        if (newer && before.manualAway != manualAway) ownGen++
        markBehind()
        expireDnd()
    }

    /** 通知の一時停止の期限で「オン」に戻す。スリープで待機が遅れることがあるので、前面に戻したときにも確かめる。 */
    private fun expireDnd() {
        dndTimer?.cancel()
        dndTimer = null
        val until = ownState.value.dndUntil ?: return
        val left = until - now()
        if (left <= 0) {
            ownState.update { if (it.dndUntil == until) it.copy(dndUntil = null, expiredUnconfirmed = until) else it }
            return
        }
        dndTimer = scope.launch {
            delay(left)
            expireDnd()
        }
    }

    /**
     * 本人のプロフィールを保存する。表示している設定の版（この処理が読んだ・保存した版）を `base_rev` に送り、別の変更が先に保存されていれば（409）、
     * 返った現在値を受け取って [OwnProfileConflict] を投げる。[USER_STATUS_SAVE_TIMEOUT_MS] で応答がなければ失敗とする
     * （届いたかは分からないので、次の保存も最後に分かった版を送り、届いていれば 409 になる）。
     */
    private suspend fun patchOwn(
        body: JsonObject, baseRev: Long? = null,
        /** 送る直前から応答までに受理した heartbeat の在席を、応答（409・待つのをやめた後の応答を含む）の在席で戻さない。 */
        keepPresence: Boolean = false,
        /**
         * 15秒で待つのをやめたときに呼ぶ。送る直前の [zoneMark] と [saveMark]（[keepPresence] のときだけ）を渡し、遅れて
         * 届いた結果を受け取る処理を返す。
         */
        onLate: ((sentZone: Int, since: Int?) -> (Result<JsonElement>) -> Unit)? = null,
    ): Boolean {
        // [keepPresence] なら、送る直前（先の保存の待ちの後）から応答までに受理した heartbeat の在席を、応答の在席で戻さない。
        var since: Int? = null
        // 最初の保存の前に本人の設定を読み、その版を base_rev に送る。読めなければ保存しない。
        if (!ownState.value.loaded) {
            loadOwn()
            if (!ownState.value.loaded) throw OwnProfileUnavailable()
        }
        return profileWrite.withLock {
            // 先の保存（ステータスを含む）の応答を待ってから、その版を送る。
            // 表示している在席・通知の設定を読んだ（保存した）ときの版を送る。名簿 Shape で先に知った新しい版は使わない
            // （別の変更が先に保存されていれば、古い画面からの保存は 409 になり、今の値を受け取る）。
            // [baseRev]（メニューを開いたときの版）があればそれを送り、開いた後のほかの端末の変更を 409 で知る。
            val payload = JsonObject(body + listOfNotNull((baseRev ?: ownRev)?.let { "base_rev" to JsonPrimitive(it) }))
            since = if (keepPresence) saveMark() else null
            val mark = since
            val sentZone = saveStarted()
            // 待つのをやめた後も応答を採る保存は、その応答まで数える。
            var late = false
            try {
                val answer = try {
                    awaitWithin(scope, USER_STATUS_SAVE_TIMEOUT_MS, cancelLate = false, onLate?.let { take ->
                        {
                            late = true
                            val finished = take(sentZone, mark)
                            ({ result: Result<JsonElement> ->
                                finished(result)
                                saveFinished()
                            })
                        }
                    }) {
                        request("/api/users/me/profile", "PATCH", payload)
                    }
                        ?: error("Profile save timed out")
                } catch (failure: ApiException) {
                    val current = failure.conflictProfile() ?: throw failure
                    if (adoptProfile(current, sentZone = sentZone, since = mark)) onProfile(current)
                    throw OwnProfileConflict()
                }
                val profile = answer as? JsonObject ?: error("Unexpected profile response")
                // 応答は鍵を持ったまま採る（次の保存が、この保存の後の版とタイムゾーンから始まるように）。
                // 応答より新しい版を先に受け取っていれば（読み込み・名簿・ほかの保存）、応答を表示にも副作用にも使わない。
                if (!adoptProfile(profile, sentZone = sentZone, since = mark)) return@withLock false
                onProfile(profile)
                true
            } finally {
                if (!late) saveFinished()
            }
        }
    }

    /**
     * 本人のタイムゾーンを保存する（docs/user-status.md）。[automatic] を付けると自動・手動を名前と一緒に切り替え、
     * 付けなければ端末の検出で、サーバーは自動のときだけ反映する（手動の値を遅れて届いた検出で上書きしない）。
     * 版の対象ではないので `base_rev` は送らない。ほかの保存と 1 件ずつにし、[USER_STATUS_SAVE_TIMEOUT_MS] で応答が
     * なければ失敗とする。未知の名前と固定オフセットは 400（[ApiException]）。結果の分からない失敗（応答がない・
     * 通信の失敗）の後は本人のプロフィールを読み直す（タイムゾーンの保存は版を進めないので、名簿からは分からない）。
     * 止めた後の応答は使わない（null）。
     */
    suspend fun saveZone(name: String, automatic: Boolean? = null): OwnZone? {
        val body = buildJsonObject {
            put("time_zone", name)
            automatic?.let { put("time_zone_automatic", it) }
        }
        return profileWrite.withLock {
            val beats = beatsAccepted
            val cleared = lampsCleared
            val sentZone = saveStarted()
            try {
                val profile = try {
                    // トークンの更新が遅くても15秒で失敗とする。版を送らない保存なので、期限後には送らない（後の手動の選択を
                    // 上書きしない）。
                    awaitWithin(scope, USER_STATUS_SAVE_TIMEOUT_MS, cancelLate = true) { request("/api/users/me/profile", "PATCH", body) }
                        as? JsonObject ?: error("Time zone save timed out")
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    if (!stopped && !(failure is ApiException && failure.status in 400..499)) {
                        // 届いたかが分からない。読み直すまで、示しているタイムゾーンを確かな値として比べず、その前に
                        // 読み始めた読み込みのタイムゾーンも採らない。
                        rereadZoneAfterSaves()
                    }
                    throw failure
                }
                if (stopped) return@withLock null
                // 応答は鍵を持ったまま採る（次の保存が、この保存の後のタイムゾーンから始まるように）。
                // 手動の離席・通知の一時停止・ステータスとその版も同じ応答から受け取る。ほかの端末の変更で版が進んでいれば、
                // その手動の離席も受け取る。保存中に受理された heartbeat の在席と、画面オフ・失効で不明にしたランプは戻さない。
                val lampCleared = cleared != lampsCleared || !interactive || !online
                if (adoptProfile(profile, keepPresence = beats != beatsAccepted, lampCleared = lampCleared, zoneOnly = true,
                        sentZone = sentZone)) {
                    onProfile(profile)
                }
                profile.ownZone()
            } finally {
                // 待つのをやめた保存は取り消したので、応答を採らない。
                saveFinished()
            }
        }
    }

    /**
     * 手動の離席、または自動判定に戻す。自動に戻したときはこの操作から60分を数え直し、この端末から直ちに送る。
     * その送信が失敗したら false（自動の設定は保存済み）。保存に失敗したら例外。
     */
    suspend fun setManualAway(away: Boolean, baseRev: Long? = null): Boolean {
        // [baseRev] は行・メニューを描いたときの版。描いた後のほかの端末の変更は 409 で知る。
        val adopted = patchOwn(buildJsonObject { put("presence", if (away) "away" else "auto") }, baseRev)
        // 古い版の応答（その後に別の変更を受け取った）では、自動に戻した後の送信もしない。
        if (away || !adopted) return true
        lastActivity = now()
        return heartbeat(Beat.Force)
    }

    /**
     * [until]（エポックミリ秒）まで通知を一時停止する。null で再開する。在席とステータスは変えない。
     * 保存中は新着の判断を保留し（[OwnPresence.pauseUnsettled]）、結果が分からなければ（応答がない・失敗）本人の設定を
     * 読み直して、読めるまで保留を続ける。応答（409 の現在値を含む）を受け取れば、その値で判断する。
     */
    suspend fun pauseNotifications(until: Long?, baseRev: Long? = null) {
        pauseSaves++
        markPauseUnsettled()
        var unknown = false
        try {
            // 保存の間に受理した heartbeat の在席を、応答（409・待つのをやめた後の応答を含む）の在席で戻さない。
            patchOwn(buildJsonObject {
                put("dnd_until", until?.let { kotlinx.datetime.Instant.fromEpochMilliseconds(it).toString() })
            }, baseRev, keepPresence = true) { sentZone, beats ->
                // 15秒で待つのをやめても、要求は最後まで送る。その結果が分かるまで保留を続ける（その前に読んだ設定は、まだ
                // 届いていない保存の前の値かもしれない）。
                latePauses++
                val mark = readStarts
                markPauseUnsettled()
                ({ result -> settleLatePause(result, mark, sentZone, beats) })
            }
        } catch (cancelled: CancellationException) {
            unknown = true
            throw cancelled
        } catch (failure: OwnProfileConflict) {
            throw failure
        } catch (failure: OwnProfileUnavailable) {
            // 送っていない。
            throw failure
        } catch (failure: Exception) {
            unknown = true
            throw failure
        } finally {
            pauseSaves--
            if (unknown) {
                // この後に始めた読み込みで確かめるまで保留する。
                pauseUnknownSince = readStarts
                refreshOwn(fresh = true)
            }
            markPauseUnsettled()
        }
    }

    /** 15秒で待つのをやめた後も動いている、通知の一時停止・再開の保存。 */
    private var latePauses = 0

    /**
     * 待つのをやめた保存の結果が届いた。応答（409 の現在値を含む）が分かれば採用して保留を解き、失敗なら、その後に始めた
     * 読み込みで設定を確かめるまで保留する。[mark] は待つのをやめたときに保留の起点にした読み込みの通し番号。
     * [sentZone] は保存を送る直前の [zoneMark]（待つ間にほかの読み込み・保存でタイムゾーンが変わっていれば、応答のゾーンを
     * 採らずに読み直す）。
     */
    private fun settleLatePause(result: Result<JsonElement>, mark: Int, sentZone: Int, beats: Int?) {
        latePauses--
        if (stopped) return
        val answer = result.getOrNull() as? JsonObject
            ?: (result.exceptionOrNull() as? ApiException)?.conflictProfile()
        if (answer != null) {
            if (adoptProfile(answer, sentZone = sentZone, since = beats)) onProfile(answer)
            if (pauseUnknownSince == mark) pauseUnknownSince = null
        } else {
            pauseUnknownSince = readStarts
            refreshOwn(fresh = true)
        }
        markPauseUnsettled()
    }

    /** 進行中の通知の一時停止・再開の保存。 */
    private var pauseSaves = 0
    /** 結果の分からない保存があったときの読み込みの通し番号。これより後に始めた読み込みを採用したら確かめ済みにする。 */
    private var pauseUnknownSince: Int? = null
    /** 始めた本人のプロフィールの読み込みの通し番号。 */
    private var readStarts = 0

    private fun markPauseUnsettled() {
        val unsettled = pauseSaves > 0 || latePauses > 0 || pauseUnknownSince != null
        ownState.update { if (it.pauseUnsettled == unsettled) it else it.copy(pauseUnsettled = unsettled) }
    }

    /**
     * [userId] を表示している間、その在席を照会の対象にする。返した関数で表示をやめる。[channelId] は相手を表示している
     * チャンネル（ゲストの照会に要る）。
     */
    fun retain(userId: String, channelId: String? = null): () -> Unit {
        if (stopped || userId.isEmpty() || userId == selfId) return {}
        val target = targets[userId]
        if (target != null) {
            target.at = now()
        } else {
            targets[userId] = Target(now())
            scheduleQuery(PRESENCE_BATCH_MS)
        }
        val registered = targets.getValue(userId)
        registered.channels += channelId
        var released = false
        return release@{
            if (released) return@release
            released = true
            val current = targets[userId]
            if (current !== registered) return@release
            current.channels.remove(channelId)
            if (channelId != null && channelId !in current.channels) current.unshared.remove(channelId)
            if (current.channels.isEmpty()) {
                targets.remove(userId)
                othersState.update { it - userId }
            } else if (channelId != null && channelId == current.pinned && channelId !in current.channels) {
                // 照会に使っていたチャンネルの表示箇所が閉じた。残りの登録から選び直して読み直す。
                current.pinned = null
                scheduleQuery(PRESENCE_BATCH_MS)
            }
        }
    }

    /**
     * [userId] のランプ [lamp]（表示箇所ごとの鍵）が画面に見えているか。見えている相手は上限を超えるときに先に照会し、見えてきた
     * 相手が直前の照会に入っていなければ読む（追加の照会は5秒に1回まで）。
     */
    fun shown(userId: String, lamp: Any, visible: Boolean) {
        if (stopped) return
        val target = targets[userId] ?: return
        if (!visible) {
            target.shownBy.remove(lamp)
            return
        }
        if (target.shownBy.add(lamp) && target.shownBy.size == 1 && userId !in lastQueried) scheduleQuery(PRESENCE_BATCH_MS)
    }

    /**
     * [delay] 後（前回の照会から [PRESENCE_MIN_QUERY_GAP_MS] 以上あけて）に照会する。予定済みの照会が後なら早める。
     * [wake]（前面に戻した、オンラインに戻った）は失敗後の待機を打ち切る。新しい相手は待機を待つ。
     */
    private fun scheduleQuery(delay: Long, wake: Boolean = false) {
        if (stopped || !started) return
        if (querying) {
            // 遅い応答の後に、その間の変化をまとめて 1 回だけ読む。
            dirty = true
            dirtyWake = dirtyWake || wake
            return
        }
        if (!wake && backoff > 0 && queryTimer != null) return
        val current = now()
        val at = maxOf(current + delay, (lastQuery ?: Long.MIN_VALUE / 2) + PRESENCE_MIN_QUERY_GAP_MS)
        queryTimer?.let { timer ->
            if (queryAt <= at) return
            timer.cancel()
        }
        queryAt = at
        // Main.immediate では launch の中身がすぐに動くので、記録してから始める。
        val timer = scope.launch(start = CoroutineStart.LAZY) {
            delay(at - current)
            val self = coroutineContext[Job]
            if (queryTimer === self) queryTimer = null
            queryJob = self
            try {
                query()
            } finally {
                if (queryJob === self) queryJob = null
            }
        }
        queryTimer = timer
        timer.start()
    }

    /** 予定と進行中の照会を取り消す。進行中の照会の結果は捨てる。 */
    private fun cancelQuery() {
        queryEpoch++
        queryTimer?.cancel()
        queryTimer = null
        queryJob?.cancel()
        queryJob = null
        querying = false
        dirty = false
        dirtyWake = false
    }

    /**
     * ゲストの照会に添えるチャンネル。固定中のチャンネルを優先し、なければ表示箇所の新しい順に選ぶ。相手が答えから外れた
     * チャンネルは、ほかに候補があれば使わない。
     */
    private fun channelOf(userId: String, target: Target, channelFor: (String, List<String>) -> String?): String? =
        nextChannel(userId, target, channelFor).also { target.pinned = it }

    private fun nextChannel(userId: String, target: Target, channelFor: (String, List<String>) -> String?): String? {
        val candidates = (listOfNotNull(target.pinned) + target.channels.filterNotNull().asReversed()).distinct()
        // すべてで外れたら、外れたのが最も前のチャンネルから（相手が再び参加したチャンネルを見つける）。
        val usable = candidates.filter { it !in target.unshared }
            .ifEmpty { target.unshared.filter { it in candidates } }
        return channelFor(userId, usable.ifEmpty { candidates })
    }

    private suspend fun query() {
        // heartbeat が失敗してから次に届くまで（接続が切れている間）は、照会の期限が来ても対象が増えても照会しない。
        if (stopped || !visible || !online || linkDown || targets.isEmpty()) return
        val epoch = queryEpoch
        // 上限を超えるときは、画面に見えている相手を先にし、残りを新しく表示した順で埋める。
        val sorted = targets.entries.sortedWith(
            compareByDescending<Map.Entry<String, Target>> { it.value.shownBy.isNotEmpty() }.thenByDescending { it.value.at })
        // 今の所属から作った選び方を、この照会のすべての相手に使う（相手ごとに所属を走査しない）。
        val lookup = channelLookup()
        val chosen = sorted.take(PRESENCE_MAX_TARGETS).map { it.key to channelOf(it.key, it.value, lookup) }
        // 照会した登録。照会中に表示をすべて閉じて開き直した相手（新しい登録）には、この答えを使わない。
        val asked = sorted.take(PRESENCE_MAX_TARGETS).associate { it.key to it.value }
        // 上限を超えた相手は、要求を大きくせず不明にする。
        val extra = sorted.drop(PRESENCE_MAX_TARGETS).map { it.key }.toSet()
        if (extra.isNotEmpty()) othersState.update { it - extra }
        lastQueried = chosen.mapTo(HashSet()) { it.first }
        querying = true
        dirty = false
        dirtyWake = false
        lastQuery = now()
        var next = PRESENCE_QUERY_MS
        try {
            val body = buildJsonObject {
                put("users", buildJsonArray {
                    for ((id, channel) in chosen) add(buildJsonObject {
                        put("user_id", id)
                        if (channel != null) put("channel_id", channel)
                    })
                })
            }
            val result = awaitWithin(scope, PRESENCE_QUERY_TIMEOUT_MS) {
                request("/api/presence/query", "POST", body)
            } as? JsonObject ?: error("Presence query timed out or returned an unexpected response")
            // 非表示・切断・終了をまたいだ結果は捨てる。
            if (stopped || epoch != queryEpoch) return
            val seen = (result["users"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
                .associate { it.text("user_id") to Presence.parse(it.text("presence")) }
            // 照会中に同期で知ったチャンネルの削除・所属の解除・閲覧不可で、照会に使ったチャンネルを今は共有して
            // いない相手は、変更前の答えを使わずランプを消し、今のチャンネルで読み直す。
            // 反映の前に、今の所属と閲覧可否から選び方を 1 回作り直す（照会の後の変更を確かめる）。
            val sharing = channelLookup()
            val moved = chosen.filter { (id, channel) ->
                channel != null && targets[id]?.pinned == channel && sharing(id, listOf(channel)) != channel
            }.map { it.first }.toSet()
            for (id in moved) targets[id]?.pinned = null
            if (moved.isNotEmpty()) dirty = true
            othersState.update { current ->
                val updated = current.toMutableMap()
                for ((id, channel) in chosen) {
                    val target = targets[id]
                    if (target != null && target !== asked[id]) {
                        // 照会の前に始めた答えは、開き直した登録には古い。次の照会（5秒あけて）まで不明にする。
                        updated.remove(id)
                        dirty = true
                        continue
                    }
                    if (id in moved) {
                        updated.remove(id)
                        continue
                    }
                    // 照会中に使うチャンネルが変わった相手は、古いチャンネルの答えを捨てて読み直す。
                    if (target != null && target.pinned != channel) {
                        dirty = true
                        continue
                    }
                    val presence = seen[id]
                    // 添えたチャンネルで答えから外れた。表示箇所のほかのチャンネル（DM など）があれば、次はそれで早めに読む。
                    if (id in seen && channel != null && target != null) target.unshared.remove(channel)
                    if (id !in seen && channel != null && target != null) {
                        // 外れた順に並べ直す。
                        target.unshared.remove(channel)
                        target.unshared += channel
                        target.pinned = null
                        val next = nextChannel(id, target, sharing)
                        if (next != null && next != channel && next !in target.unshared) dirty = true
                    }
                    // 照会中に表示をやめた相手は不明のままにする。存在しない・閲覧できない相手も不明。
                    if (presence != null && target != null) updated[id] = presence else updated.remove(id)
                }
                updated
            }
            backoff = 0
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (stopped || epoch != queryEpoch) return
            // 失敗の後は古い値より不明のほうがよい。
            val ids = chosen.map { it.first }.toSet()
            othersState.update { it - ids }
            backoff = minOf(PRESENCE_MAX_BACKOFF_MS, if (backoff > 0) backoff * 2 else PRESENCE_QUERY_MS)
            next = backoff
        } finally {
            if (epoch == queryEpoch) querying = false
        }
        val again = dirty && (backoff == 0L || dirtyWake)
        scheduleQuery(if (again) 0 else next, dirtyWake)
    }
}

/**
 * ゲストの照会に添える、[me] と [userId] が共に参加している未削除のチャンネル。削除済みのチャンネル（channels の
 * `deleted_at`）と閲覧できないチャンネルはサーバーが受け付けないので選ばない。
 */
fun sharedChannel(
    userId: String, me: String, members: List<Row>, channels: List<Row>, denied: Set<String>,
    preferred: List<String> = emptyList(),
): String? = sharedChannels(me, members, channels, denied)(userId, preferred)

/**
 * [sharedChannel] の選び方を、所属を 1 回だけ走査して相手ごとの共有チャンネルにまとめて返す。照会や答えの反映で多くの
 * 相手を選ぶときに、相手ごとにチャンネルと所属の一覧を走査し直さない。
 */
fun sharedChannels(
    me: String, members: List<Row>, channels: List<Row>, denied: Set<String>,
): (userId: String, preferred: List<String>) -> String? {
    val live = HashSet<String>()
    for (channel in channels) {
        if (!channel.present("deleted_at")) channel.text("id").takeIf { it !in denied }?.let(live::add)
    }
    val current = members.filter { !it.present("deleted_at") && it.text("channel_id") in live }
    val mine = current.mapNotNullTo(HashSet()) { row -> row.text("channel_id").takeIf { row.text("user_id") == me } }
    // 相手ごとの共有チャンネル（所属の行の順）。
    val shared = HashMap<String, LinkedHashSet<String>>()
    for (row in current) {
        val channel = row.text("channel_id")
        if (channel in mine) shared.getOrPut(row.text("user_id")) { LinkedHashSet() } += channel
    }
    return { userId, preferred ->
        val with = shared[userId]
        // 表示箇所のチャンネル（固定中のものが先）を、今も共有していれば優先する。
        if (with == null) null else preferred.firstOrNull { it in with } ?: with.firstOrNull()
    }
}
