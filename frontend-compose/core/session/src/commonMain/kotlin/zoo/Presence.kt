package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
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
/** 新しく表示した相手を、ほかの変化とまとめてから照会するまでの時間。 */
private const val PRESENCE_BATCH_MS = 300L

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
    /** 照会のチャンネルを指定しなかった相手について、共有しているチャンネル（ゲストの照会に要る）。 */
    private val sharedChannel: (String) -> String? = { null },
) {
    private val ownState = MutableStateFlow(OwnPresence())
    val own: StateFlow<OwnPresence> = ownState.asStateFlow()
    private val othersState = MutableStateFlow<Map<String, Presence>>(emptyMap())
    /** 表示中の相手の在席。照会していない相手、失敗・上限外の相手は含めない。 */
    val others: StateFlow<Map<String, Presence>> = othersState.asStateFlow()

    private var started = false
    private var stopped = false
    private var online = true
    private var visible = false
    private var interactive = true

    private var lastActivity: Long? = null
    private var lastSent: Long? = null
    private var inflight: CompletableDeferred<Unit>? = null
    /** 最後の heartbeat の応答だけを表示に使う。 */
    private var beatSeq = 0
    /** 保存した本人のプロフィールごとに進め、それより前の応答で上書きしない。 */
    private var ownGen = 0
    /** 受理された heartbeat ごとに進め、それより前に読んだプロフィールの在席を使わない。 */
    private var beatsAccepted = 0
    private var heartbeatLoop: Job? = null
    private var dndTimer: Job? = null

    private class Target(var channelId: String?, var refs: Int, var at: Long)
    private val targets = LinkedHashMap<String, Target>()
    private var queryTimer: Job? = null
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
        scope.launch { loadOwn() }
        scheduleQuery(0, wake = true)
    }

    /** ログアウト・アカウントの切り替え。以後は送らず、照会もしない。 */
    fun stop() {
        if (stopped) return
        stopped = true
        heartbeatLoop?.cancel()
        queryTimer?.cancel()
        dndTimer?.cancel()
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
        if (!interactive && wasInteractive) {
            // 画面オフでは送らない。サーバーのリースで離席になる。画面オンだけでは操作に数えない。
            heartbeatLoop?.cancel()
            heartbeatLoop = null
            forgetOwnPresence()
        } else if (interactive && !wasInteractive) {
            armHeartbeat()
            // リースが残っているうちに戻ったら、30秒待たずに確かめる（間隔とリースの判定は heartbeat が行う）。
            scope.launch { heartbeat(Beat.Periodic) }
        }
        if (online && !wasOnline) {
            scope.launch { heartbeat(Beat.Periodic) }
            // 起動時に読めなかった本人の設定（通知の一時停止など）を読み直す。
            if (!ownState.value.loaded) scope.launch { loadOwn() }
            scheduleQuery(0, wake = true)
        }
        if (visible && !wasVisible) {
            // 前面に戻したのは zoo を開く操作。別の端末での手動設定や通知の一時停止も読み直す。
            recordActivity()
            expireDnd()
            scope.launch { loadOwn() }
            scheduleQuery(0, wake = true)
        } else if (!visible && wasVisible) {
            // 相手の照会だけを止める。本人の送信は続ける。
            queryTimer?.cancel()
            queryTimer = null
        }
    }

    /**
     * zoo での本人の操作（タップ、キー、スクロール、前面に戻す）。無操作・失効の後の最初の操作と、開いたときは直ちに送り、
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
        if (stopped || !started) return false
        val at = now()
        val activity = lastActivity
        if (mode != Beat.Force) {
            if (!interactive || !presenceShouldSend(at, activity, lastSent)) {
                forgetOwnPresence()
                return false
            }
            if (inflight != null) return false
            // 定期の送信は30秒に 1 回まで。無操作・失効からの操作と開いたときは直ちに送る。
            val sent = lastSent
            if (mode == Beat.Periodic && sent != null && at - sent < PRESENCE_HEARTBEAT_MS) return false
        }
        val remaining = presenceRemainingSeconds(at, activity)
        if (!online || remaining <= 0) {
            forgetIfLapsed(at)
            return false
        }
        val seq = ++beatSeq
        val gen = ownGen
        // 次の定期の送信は、この送信から数える。
        if (heartbeatLoop != null) armHeartbeat()
        val done = CompletableDeferred<Unit>()
        inflight = done
        return try {
            val result = request("/api/presence/heartbeat", "POST", buildJsonObject { put("remaining_seconds", remaining) })
            if (stopped) return false
            lastSent = maxOf(lastSent ?: at, at)
            beatsAccepted++
            val presence = if (seq == beatSeq && gen == ownGen) Presence.parse((result as? JsonObject)?.text("presence")) else null
            // heartbeat が離席を返すのは、手動で離席にしているとき（どの端末でも）だけ。
            if (presence != null) ownState.update { it.copy(presence = presence, manualAway = presence == Presence.Away) }
            true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // サーバーのリースは自然に切れる。次の30秒で送り直す。
            forgetIfLapsed(now())
            false
        } finally {
            if (inflight === done) inflight = null
            done.complete(Unit)
        }
    }

    /** この端末が送れなくなった。別の端末が動いている場合があるので、自分のランプは古い値でなく不明にする。 */
    private fun forgetOwnPresence() {
        ownState.update { if (it.manualAway || it.presence == null) it else it.copy(presence = null) }
    }

    /** リースを過ぎても送れない（または一度も送れていない）なら、自分の在席は不明にする。 */
    private fun forgetIfLapsed(at: Long) {
        val sent = lastSent
        if (sent == null || at - sent > PRESENCE_LEASE_MS) forgetOwnPresence()
    }

    /** 本人のプロフィールを読み、手動設定・通知の一時停止・在席を反映する。 */
    suspend fun loadOwn() {
        if (stopped) return
        val gen = ownGen
        val beats = beatsAccepted
        try {
            val profile = request("/api/users/me/profile", "GET", null) as? JsonObject ?: return
            // 読む間に受理された heartbeat の在席のほうが新しい。
            if (!stopped && gen == ownGen) applyProfile(profile, keepPresence = beats != beatsAccepted)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // 最後に分かった値を使い続ける。次に前面へ戻したときに読み直す。
        }
    }

    /** 保存の応答（本人のプロフィール）を採用する。ステータスの保存の応答もここに渡す。 */
    fun adoptProfile(profile: JsonObject) {
        if (stopped) return
        ownGen++
        applyProfile(profile, keepPresence = false)
    }

    private fun applyProfile(profile: JsonObject, keepPresence: Boolean) {
        val manualAway = profile.text("presence_override") == "away"
        val presence = Presence.parse(profile.text("presence"))
        ownState.update {
            OwnPresence(
                presence = if (manualAway) Presence.Away else if (keepPresence) it.presence else presence,
                manualAway = manualAway,
                dndUntil = statusInstantMillis(profile.text("dnd_until")),
                loaded = true,
            )
        }
        expireDnd()
    }

    /** 通知の一時停止の期限で「オン」に戻す。スリープで待機が遅れることがあるので、前面に戻したときにも確かめる。 */
    private fun expireDnd() {
        dndTimer?.cancel()
        dndTimer = null
        val until = ownState.value.dndUntil ?: return
        val left = until - now()
        if (left <= 0) {
            ownState.update { if (it.dndUntil == until) it.copy(dndUntil = null) else it }
            return
        }
        dndTimer = scope.launch {
            delay(left)
            expireDnd()
        }
    }

    private suspend fun patchOwn(body: JsonObject) {
        val profile = profileWrite.withLock { request("/api/users/me/profile", "PATCH", body) } as? JsonObject
            ?: error("Unexpected profile response")
        adoptProfile(profile)
    }

    /**
     * 手動の離席、または自動判定に戻す。自動に戻したときはこの操作から60分を数え直し、この端末から直ちに送る。
     * その送信が失敗したら false（自動の設定は保存済み）。保存に失敗したら例外。
     */
    suspend fun setManualAway(away: Boolean): Boolean {
        patchOwn(buildJsonObject { put("presence", if (away) "away" else "auto") })
        if (away) return true
        lastActivity = now()
        return heartbeat(Beat.Force)
    }

    /** [until]（エポックミリ秒）まで通知を一時停止する。null で再開する。在席とステータスは変えない。 */
    suspend fun pauseNotifications(until: Long?) {
        patchOwn(buildJsonObject {
            put("dnd_until", until?.let { kotlinx.datetime.Instant.fromEpochMilliseconds(it).toString() })
        })
    }

    /**
     * [userId] を表示している間、その在席を照会の対象にする。返した関数で表示をやめる。[channelId] は相手を表示している
     * チャンネル（ゲストの照会に要る）。
     */
    fun retain(userId: String, channelId: String? = null): () -> Unit {
        if (stopped || userId.isEmpty() || userId == selfId) return {}
        val target = targets[userId]
        if (target != null) {
            target.refs++
            target.at = now()
            if (channelId != null) target.channelId = channelId
        } else {
            targets[userId] = Target(channelId, 1, now())
            scheduleQuery(PRESENCE_BATCH_MS)
        }
        var released = false
        return release@{
            if (released) return@release
            released = true
            val current = targets[userId] ?: return@release
            current.refs--
            if (current.refs <= 0) {
                targets.remove(userId)
                othersState.update { it - userId }
            }
        }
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
            if (queryTimer === coroutineContext[Job]) queryTimer = null
            query()
        }
        queryTimer = timer
        timer.start()
    }

    private suspend fun query() {
        if (stopped || !visible || !online || targets.isEmpty()) return
        val sorted = targets.entries.sortedByDescending { it.value.at }
        val chosen = sorted.take(PRESENCE_MAX_TARGETS).map { it.key to (it.value.channelId ?: sharedChannel(it.key)) }
        // 上限を超えた相手は、要求を大きくせず不明にする。
        val extra = sorted.drop(PRESENCE_MAX_TARGETS).map { it.key }.toSet()
        if (extra.isNotEmpty()) othersState.update { it - extra }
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
            val result = request("/api/presence/query", "POST", body) as? JsonObject
            if (stopped) return
            val seen = (result?.get("users") as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
                .associate { it.text("user_id") to Presence.parse(it.text("presence")) }
            othersState.update { current ->
                val updated = current.toMutableMap()
                for ((id) in chosen) {
                    val presence = seen[id]
                    // 照会中に表示をやめた相手は不明のままにする。存在しない・閲覧できない相手も不明。
                    if (presence != null && id in targets) updated[id] = presence else updated.remove(id)
                }
                updated
            }
            backoff = 0
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (stopped) return
            // 失敗の後は古い値より不明のほうがよい。
            val ids = chosen.map { it.first }.toSet()
            othersState.update { it - ids }
            backoff = minOf(PRESENCE_MAX_BACKOFF_MS, if (backoff > 0) backoff * 2 else PRESENCE_QUERY_MS)
            next = backoff
        } finally {
            querying = false
        }
        val again = dirty && (backoff == 0L || dirtyWake)
        scheduleQuery(if (again) 0 else next, dirtyWake)
    }
}

/**
 * ゲストの照会に添える、[me] と [userId] が共に参加している未削除のチャンネル。削除済みのチャンネル（channels の
 * `deleted_at`）と閲覧できないチャンネルはサーバーが受け付けないので選ばない。
 */
fun sharedChannel(userId: String, me: String, members: List<Row>, channels: List<Row>, denied: Set<String>): String? {
    val live = channels.asSequence().filterNot { it.present("deleted_at") }.map { it.text("id") }
        .filter { it !in denied }.toSet()
    val current = members.filterNot { it.present("deleted_at") }.filter { it.text("channel_id") in live }
    val mine = current.filter { it.text("user_id") == me }.map { it.text("channel_id") }.toSet()
    return current.firstOrNull { it.text("user_id") == userId && it.text("channel_id") in mine }?.text("channel_id")
}
