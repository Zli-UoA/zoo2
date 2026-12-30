package zoo

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.update
import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.TimeZone
import kotlinx.datetime.atStartOfDayIn
import kotlinx.datetime.plus
import kotlinx.datetime.toLocalDateTime
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** ステータスの保存（PATCH）を待つ時間。応答がなければ失敗を示し、入力を残す（docs/request-design.md）。 */
const val USER_STATUS_SAVE_TIMEOUT_MS = 15_000L

/** status_text と status_emoji のそれぞれの上限（Unicode スカラー数。サーバーと同じ）。 */
const val USER_STATUS_MAX_LENGTH = 100

/** users の status_* 列（docs/user-status.md）。[expiresAt] はエポックミリ秒、無期限は null。 */
data class UserStatus(val emoji: String = "", val text: String = "", val expiresAt: Long? = null) {
    val isEmpty: Boolean get() = emoji.isEmpty() && text.isEmpty()

    /** 期限を過ぎたステータスは、サーバーの清掃を待たずに空として読む。 */
    fun activeAt(now: Long): UserStatus = if (isEmpty || expiresAt != null && expiresAt <= now) Empty else this

    /** PATCH /api/users/me/profile の本文。3 項目を必ず一緒に送る（解除は空文字と null）。 */
    fun payload(): JsonObject = buildJsonObject {
        put("status_text", text)
        put("status_emoji", emoji)
        put("status_expires_at", expiresAt?.let { kotlinx.datetime.Instant.fromEpochMilliseconds(it).toString() })
    }

    companion object {
        val Empty = UserStatus()
    }
}

private val shortOffset = Regex("[+-]\\d{2}$")
private val compactOffset = Regex("([+-]\\d{2})(\\d{2})$")
private val fullOffset = Regex("(?:[Zz]|[+-]\\d{2}:\\d{2})$")

/** Electric の `2026-12-27 03:15:00+00` と RFC3339 の両方を読む。読めなければ null。 */
fun statusInstantMillis(raw: String?): Long? {
    var value = raw?.trim()?.takeIf { it.isNotEmpty() }?.replace(' ', 'T') ?: return null
    value = when {
        fullOffset.containsMatchIn(value) -> value
        compactOffset.containsMatchIn(value) -> value.replace(compactOffset, "$1:$2")
        shortOffset.containsMatchIn(value) -> "$value:00"
        else -> value + "Z"
    }
    return try {
        kotlinx.datetime.Instant.parse(value).toEpochMilliseconds()
    } catch (_: IllegalArgumentException) {
        null
    }
}

/** 端末の制御文字を除き、改行とタブは空白にする（TUI と同じ）。 */
fun cleanStatusText(value: String): String = buildString(value.length) {
    for (ch in value) when {
        ch == '\n' || ch == '\r' || ch == '\t' -> append(' ')
        ch.isISOControl() -> Unit
        else -> append(ch)
    }
}

/** users の行、または本人のプロフィール応答から、保存値をそのまま読む（期限の判定はしない）。 */
fun Row.userStatus(): UserStatus {
    val emoji = text("status_emoji")
    val text = text("status_text")
    if (emoji.isEmpty() && text.isEmpty()) return UserStatus.Empty
    return UserStatus(cleanStatusText(emoji).trim(), cleanStatusText(text), statusInstantMillis(text("status_expires_at")))
}

/** 表示中のステータスと、次に消える時刻。 */
class UserStatuses(private val byId: Map<String, UserStatus>, val nextExpiry: Long?) {
    operator fun get(userId: String): UserStatus? = byId[userId]
    val size: Int get() = byId.size

    companion object {
        val Empty = UserStatuses(emptyMap(), null)
    }
}

/** 名簿の各行を [now] 時点で読む。保存直後の本人の値（[saved]）は、名簿に届くまで名簿より優先する。 */
fun liveUserStatuses(rows: List<Row>, now: Long, selfId: String = "", saved: UserStatus? = null): UserStatuses {
    val statuses = HashMap<String, UserStatus>()
    var next: Long? = null
    fun add(id: String, status: UserStatus) {
        val live = status.activeAt(now)
        if (live.isEmpty) return
        statuses[id] = live
        live.expiresAt?.let { at -> next = next?.let { minOf(it, at) } ?: at }
    }
    for (row in rows) {
        if (row.text("status_text").isEmpty() && row.text("status_emoji").isEmpty()) continue
        val id = row.text("id")
        if (id.isEmpty() || saved != null && id == selfId) continue
        add(id, row.userStatus())
    }
    if (saved != null && selfId.isNotEmpty()) add(selfId, saved)
    return UserStatuses(statuses, next)
}

/** サーバーが返した本人のステータスと、その版（`profile_rev`。返さない旧サーバーでは null）。 */
data class OwnUserStatus(val status: UserStatus, val rev: Long?) {
    /** [now] の時点で期限を過ぎていれば空にする（版は保つ）。編集の初期値に使い、失効した内容を下書きに戻さない。 */
    fun activeAt(now: Long): OwnUserStatus = copy(status = status.activeAt(now))
}

/**
 * 本人のステータスの編集に使う状態。編集の可否と初期値を同じ値から決め、空の値で開かないようにする。
 * [current] は名簿の本人の行と保存の応答から決めた値（分かるまで null）、[saving] は応答を待っている保存があるか。
 */
data class OwnUserStatusState(
    val current: OwnUserStatus? = null,
    val saving: Boolean = false,
    val synced: Boolean = false,
    /** 名簿に本人がいないときの `GET /api/users/me/profile` に失敗した。[UserStatusClock.retry] で読み直す。 */
    val loadFailed: Boolean = false,
) {
    /**
     * 本人の値を今の接続か API で受け取り（[synced]）、その版（`profile_rev`）が分かり、先の保存の応答を待って
     * いないときだけ編集を開く。版がないと `base_rev` なしで保存し、別の端末で先に保存した値を 409 なしで
     * 上書きしてしまう。端末のキャッシュの行は版がないことがあるので表示にだけ使う。
     */
    val editable: Boolean get() = current?.rev != null && synced && !saving
}

/** users の行、または本人のプロフィール応答の `profile_rev`。Shape は文字列、API は数値で届く。 */
fun Row.profileRev(): Long? = (get("profile_rev") as? JsonPrimitive)?.contentOrNull?.toLongOrNull()

fun Row.ownUserStatus(): OwnUserStatus = OwnUserStatus(userStatus(), profileRev())

/**
 * 保存されているプロフィールが、編集で読み込んだ版（`base_rev`）より新しかった（409 `profile_conflict`）。[current] はサーバーの現在値。
 * 別の端末の保存か、応答を待てなかった自分の保存が確定したものかは区別できない。
 */
class UserStatusConflict(val current: OwnUserStatus) : Exception("profile_conflict")

/** 409 `profile_conflict` の応答なら、本文の現在のプロフィール。 */
fun ApiException.profileConflict(): OwnUserStatus? {
    if (status != 409 || (body?.get("error") as? JsonPrimitive)?.contentOrNull != "profile_conflict") return null
    return (body["profile"] as? JsonObject)?.ownUserStatus()
}

/**
 * 名簿にまだ届いていない保存の応答（版の順）と、最初の保存の前の名簿の自分の値（名簿にいなければ null）。
 * 応答は PATCH が返した版で区別し、値の一致や取得の順では判定しない（docs/user-status.md）。
 */
internal class PendingStatuses(val before: UserStatus?, val saved: List<OwnUserStatus>) {
    /** 本人の表示に使う値（最後の応答）。 */
    val latest: OwnUserStatus get() = saved.last()

    /** 最後の応答より古い版（先に届いた 409 の現在値より古い応答など）は足さない。 */
    fun appending(status: OwnUserStatus): PendingStatuses {
        val last = latest.rev
        return if (status.rev != null && last != null && status.rev <= last) this else PendingStatuses(before, saved + status)
    }

    /**
     * 名簿の自分の値が [row] のときに残す応答。版が分かるときは、[row] の版以下の応答（その保存とそれより前の保存）
     * を捨て、より新しい版の応答を残す。値が元に戻る保存（A→B→A）でも、古い行を最後の保存の反映とみなさない。
     * 残りがなければ null、何も捨てなければ同じインスタンスを返す。
     *
     * `profile_rev` を返さない旧サーバーでは、Web の `settleSaved` と同じく値で照合する。
     *
     * 本人の行がない（[row] が null。名簿から消えて GET の応答を待っている間など）ときは、反映を確かめられないので
     * 何も捨てない。保存の応答は、同じ版以上の値を受け取るまで残す。
     */
    fun settle(row: OwnUserStatus?): PendingStatuses? {
        if (row == null) return this
        val rev = row.rev
        if (rev != null && saved.all { it.rev != null }) {
            val rest = saved.filter { it.rev!! > rev }
            return when {
                rest.size == saved.size -> this
                rest.isEmpty() -> null
                else -> PendingStatuses(row.status, rest)
            }
        }
        val status = row.status
        val reached = saved.indexOfLast { it.status == status }
        if (reached < 0) return if (status == before) this else null
        val rest = saved.drop(reached + 1)
        return if (rest.isEmpty()) null else PendingStatuses(status, rest)
    }
}

/**
 * アカウントで 1 つの期限タイマー。名簿・保存・復帰のたびに読み直し、最も近い期限に再評価する。
 * 端末のスリープ中は待機時間が進まないことがあるため、[resumes] が変わるたびにも読み直す。
 *
 * 本人の値は、[synced]（今の接続でサーバーから受け取った行。まだなければ null）があればそこから、なければ
 * [rows]（端末のキャッシュを含む表示用の行）から読む。どちらにも本人の行がなく、[synced] もまだなければ不明とする。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class UserStatusClock(
    rows: Flow<List<Row>>,
    private val selfId: String,
    resumes: Flow<Any?>,
    scope: CoroutineScope,
    synced: Flow<List<Row>?> = flowOf(null),
    private val now: () -> Long = { kotlin.time.Clock.System.now().toEpochMilliseconds() },
    /** 今の接続で受け取った名簿に本人がいない（所属 0 件など）ときに、本人の値と版を読む（`GET /api/users/me/profile`）。 */
    fetch: (suspend () -> OwnUserStatus)? = null,
) {
    private val pending = MutableStateFlow<PendingStatuses?>(null)
    private val writes = MutableStateFlow(0)

    private data class Fetched(val value: OwnUserStatus? = null, val failed: Boolean = false)
    private val fetched = MutableStateFlow(Fetched())
    private val attempts = MutableStateFlow(0)

    init {
        // 名簿に本人がいない間だけ、1 回読む（名簿の変更のたびには読まない）。失敗したら [retry] まで読まない。
        if (fetch != null) scope.launch {
            combine(synced.map { rows -> rows != null && rows.none { it.text("id") == selfId } }.distinctUntilChanged(),
                attempts) { absent, _ -> absent }
                .collectLatest { absent ->
                    if (!absent) return@collectLatest fetched.update { Fetched() }
                    fetched.update { it.copy(failed = false) }
                    try {
                        val value = fetch()
                        // 版（profile_rev）がないか数値として読めない応答では編集を開けないので、読み込みの失敗として
                        // 示し、押したときに読み直す（「同期中…」のまま止めない）。
                        fetched.value = if (value.rev != null) Fetched(value) else Fetched(failed = true)
                    } catch (failure: CancellationException) {
                        throw failure
                    } catch (_: Exception) {
                        fetched.update { it.copy(failed = true) }
                    }
                }
        }
    }

    /** 本人の値の読み込みに失敗していれば、読み直す。 */
    fun retry() {
        if (fetched.value.failed) attempts.update { it + 1 }
    }

    /** 受け取った本人の行のうち最も新しい版。これより古い版の行は、遅れて届いたものとして無視する。 */
    @kotlin.concurrent.Volatile
    private var newestRow: OwnUserStatus? = null

    private fun newest(row: OwnUserStatus): OwnUserStatus {
        val known = newestRow
        if (row.rev != null && known?.rev != null && row.rev < known.rev) return known
        newestRow = row
        return row
    }

    private class Resolved(val rows: List<Row>, val own: OwnUserStatusState)

    /** 在席の処理が読んだ本人のプロフィール（版付き）。名簿の行より新しい版なら編集の初期値にする。 */
    private val readProfile = MutableStateFlow<OwnUserStatus?>(null)

    /** 本人のプロフィールの読み込み（GET）の値。版のない値は使わない。 */
    fun read(status: OwnUserStatus) {
        val rev = status.rev ?: return
        readProfile.update { known -> if (known?.rev != null && known.rev >= rev) known else status }
    }

    private val reads = combine(fetched, readProfile, ::Pair)

    private val resolved: StateFlow<Resolved> = combine(rows, synced, pending, writes, reads) { list, network, own, saving, (read, profile) ->
        val listed = (network ?: list).firstOrNull { it.text("id") == selfId }?.ownUserStatus()
        // 今の接続で受け取った名簿に本人がいなければ、API で読んだ値（版付き）を使う。
        val shape = (listed ?: read.value.takeIf { network != null })?.let(::newest)
        // 名簿の行と本人のプロフィールの読み込みのうち、版の新しいほう。同じ版なら、今の接続で受け取った名簿を使い、
        // 同期前（端末のキャッシュ）なら読み込みを使う（サーバーで確かめた値と版なので、名簿の同期を待たずに編集を開ける）。
        // 読み込みが、これまでに受け取った本人の行（名簿から消えた行を含む）より古い版なら使わない（名簿から本人が消えて
        // 再接続したときに、前に読んだ古い版へ戻して編集を開かない。読み直すまで未設定・同期中とする）。
        val known = newestRow
        val newer = profile?.takeIf { read ->
            read.rev != null && known?.rev.let { it == null || read.rev >= it } &&
                shape?.rev.let { it == null || read.rev > it || read.rev == it && network == null }
        }
        val row = newer ?: shape
        val settled = own?.settle(row)
        if (own != null && settled !== own) pending.compareAndSet(own, settled)
        // 読み終わるまでは未設定として表示する（版がないので編集は開かない）。
        val current = settled?.latest ?: row ?: if (network != null) OwnUserStatus(UserStatus.Empty, null) else null
        // 保存の応答、今の接続で受け取った行、API で読んだ値だけを、編集の初期値にできる。
        val synced = settled?.latest != null || network != null || newer != null
        Resolved(list, OwnUserStatusState(current, saving > 0, synced,
            // 自分の GET が失敗しても、その後に在席の処理が読んだ値（版付き）を採用していれば失敗として示さない。
            loadFailed = network != null && listed == null && settled?.latest == null && newer == null && read.failed))
    }.stateIn(scope, SharingStarted.Eagerly, Resolved(emptyList(), OwnUserStatusState()))

    /** 本人のステータスの編集の可否と初期値。 */
    val own: StateFlow<OwnUserStatusState> = resolved.map { it.own }
        .stateIn(scope, SharingStarted.Eagerly, OwnUserStatusState())

    /**
     * 保存の応答（409 で受け取った現在値を含む）を、名簿に同じ版以上の行が届くまで本人の表示と編集に使う。
     * [before] は、まだ名簿に届いていない保存がないときだけ使う（版のない旧サーバーの照合用）。
     */
    fun saved(status: OwnUserStatus, before: UserStatus?) {
        // すでに受け取った本人の行（GET を含む）の版以下の応答は、遅れて届いた古い値なので使わない（同じ版なら行を使う）。
        // 本人の行が名簿から消えている間も、その版より古い値に戻さない。
        val known = newestRow?.rev
        if (status.rev != null && known != null && status.rev <= known) return
        pending.update { it?.appending(status) ?: PendingStatuses(before, listOf(status)) }
    }

    /**
     * [status]（409 で受け取った現在値など）、まだ名簿に届いていない保存の応答、読み終えた本人の GET、すでに受け取った
     * 本人の行、[row]（今の本人の行）のうち、最も新しい版の値。同じ版なら後に挙げたもの（行）を優先する。版のない値は
     * 比べない。非同期に更新される [own] を待たずに、呼び出した時点で選ぶ（遅れて届いた応答より先に新しい行を受け取って
     * いても、古い応答を今の値にしない）。
     */
    fun newestKnown(status: OwnUserStatus, row: OwnUserStatus?): OwnUserStatus =
        listOfNotNull(pending.value?.latest, fetched.value.value, readProfile.value, newestRow, row).fold(status) { best, candidate ->
            val rev = candidate.rev ?: return@fold best
            if (best.rev == null || rev >= best.rev) candidate else best
        }

    /** [block] の間（順番待ちを含む）を保存中とし、応答を待ってから編集を開けるようにする。 */
    suspend fun <T> saving(block: suspend () -> T): T {
        writes.update { it + 1 }
        try {
            return block()
        } finally {
            writes.update { it - 1 }
        }
    }

    val statuses: StateFlow<UserStatuses> = combine(resolved, resumes) { value, _ -> value }
        .transformLatest { value ->
            val self = value.own.current?.status
            while (true) {
                val at = now()
                val current = liveUserStatuses(value.rows, at, selfId, self)
                emit(current)
                val next = current.nextExpiry ?: break
                delay((next - at).coerceAtLeast(1))
            }
        }
        .stateIn(scope, SharingStarted.WhileSubscribed(5_000), UserStatuses.Empty)
}

/** 解除の期限の選択肢。[Keep] は現在の期限がある場合だけ出す。 */
enum class StatusExpiry(val key: String) {
    Keep("userStatus.keep"),
    HalfHour("userStatus.halfHour"),
    Hour("userStatus.hour"),
    Today("userStatus.today"),
    /** 端末の現地の日時を指定する（Web の「日時を指定」と同じ）。[StatusDraft.customAt] を使う。 */
    Custom("userStatus.custom"),
    Never("userStatus.never");

    /** [custom] は [Custom] で指定した日時。まだ指定していなければ null。 */
    fun expiresAt(now: Long, current: Long?, zone: TimeZone, custom: Long? = null): Long? = when (this) {
        Keep -> current
        HalfHour -> now + 30 * 60_000L
        Hour -> now + 60 * 60_000L
        Today -> kotlinx.datetime.Instant.fromEpochMilliseconds(now).toLocalDateTime(zone).date
            .plus(1, DateTimeUnit.DAY).atStartOfDayIn(zone).toEpochMilliseconds()
        Custom -> custom
        Never -> null
    }

    companion object {
        /** [Keep] は、編集を始めたときの期限が [now] でまだ来ていないときだけ出す。 */
        fun options(current: UserStatus, now: Long): List<StatusExpiry> =
            if (current.expiresAt != null && current.expiresAt > now) entries else entries - Keep
    }
}

/** 編集中の値。保存できない入力でも消さずに保持する。[customAt] は「日時を指定」で選んだ日時（未指定なら null）。 */
data class StatusDraft(val emoji: String, val text: String, val expiry: StatusExpiry, val customAt: Long? = null) {
    val length: Int get() = text.codePointCount()
    val tooLong: Boolean get() = length > USER_STATUS_MAX_LENGTH || emoji.codePointCount() > USER_STATUS_MAX_LENGTH
    val hasStatus: Boolean get() = emoji.isNotEmpty() || text.isNotBlank()

    /**
     * [now] の時点で使う期限の選択。維持する期限が過ぎると「現在の期限を維持」は選択肢から消えるので、
     * 一覧の最初の選択肢（30分後）として扱う（Web と同じ）。期限なしとはみなさない。
     */
    fun effectiveExpiry(now: Long, current: UserStatus): StatusExpiry =
        if (expiry == StatusExpiry.Keep && StatusExpiry.Keep !in StatusExpiry.options(current, now)) StatusExpiry.HalfHour else expiry

    /** 保存する値。空なら解除（期限も null）。 */
    fun status(now: Long, current: UserStatus, zone: TimeZone): UserStatus =
        if (!hasStatus) UserStatus.Empty
        else UserStatus(emoji, cleanStatusText(text).trim(), effectiveExpiry(now, current).expiresAt(now, current.expiresAt, zone, customAt))

    /** 長すぎる入力、過去の期限、日時を選んでいない「日時を指定」は保存しない。 */
    fun canSave(now: Long, current: UserStatus, zone: TimeZone): Boolean {
        if (tooLong) return false
        if (hasStatus && effectiveExpiry(now, current) == StatusExpiry.Custom && customAt == null) return false
        val at = status(now, current, zone).expiresAt
        return at == null || at > now
    }

    companion object {
        fun from(current: UserStatus) =
            StatusDraft(current.emoji, current.text, if (current.expiresAt != null) StatusExpiry.Keep else StatusExpiry.Never)
    }
}
