package zoo

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.update
import kotlinx.datetime.DateTimeUnit
import kotlinx.datetime.TimeZone
import kotlinx.datetime.atStartOfDayIn
import kotlinx.datetime.plus
import kotlinx.datetime.toLocalDateTime
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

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

    /** 表示中の絵文字（カスタム絵文字の一覧を読む必要があるかの判定に使う）。 */
    val emojis: Set<String> by lazy { byId.values.mapNotNullTo(HashSet()) { it.emoji.takeIf(String::isNotEmpty) } }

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

/**
 * 名簿にまだ届いていない保存の応答（保存順）と、最初の保存の前の名簿の自分の値（名簿にいなければ null）。
 * Web の `settleSaved` と同じ規則で、名簿の自分の値に合わせて捨てる。
 */
internal class PendingStatuses(val before: UserStatus?, val saved: List<UserStatus>) {
    /** 本人の表示に使う値（最後の応答）。 */
    val latest: UserStatus get() = saved.last()

    fun appending(status: UserStatus) = PendingStatuses(before, saved + status)

    /**
     * 名簿の自分の値が [row] のときに残す応答。応答のどれかと同じなら、それと前の応答を捨てて後の応答を残す
     * （A→B→C と続けて保存して B が届いたら C を残す）。最後の応答が届くか、保存前の値ともどの応答とも違う値
     * （別の端末での変更や清掃）になったら null。保存前の値のままなら、そのまま（同じインスタンス）を返す。
     */
    fun settle(row: UserStatus?): PendingStatuses? {
        val reached = saved.indexOfLast { it == row }
        if (reached < 0) return if (row == before) this else null
        val rest = saved.drop(reached + 1)
        return if (rest.isEmpty()) null else PendingStatuses(row, rest)
    }
}

/**
 * アカウントで 1 つの期限タイマー。名簿・保存・復帰のたびに読み直し、最も近い期限に再評価する。
 * 端末のスリープ中は待機時間が進まないことがあるため、[resumes] が変わるたびにも読み直す。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class UserStatusClock(
    rows: Flow<List<Row>>,
    private val selfId: String,
    resumes: Flow<Any?>,
    scope: CoroutineScope,
    private val now: () -> Long = { kotlin.time.Clock.System.now().toEpochMilliseconds() },
) {
    private val saved = MutableStateFlow<PendingStatuses?>(null)

    /**
     * 保存の応答を、名簿に届くまで本人の表示に使う。続けて保存したときは最後の応答を使い、名簿の自分の値が
     * 最後の応答になるか、保存前の値ともどの応答とも違う値（別の端末での変更や清掃）になった時点で名簿に戻す
     * （Web と同じ）。[before] は、まだ名簿に届いていない保存がないときだけ使う。
     */
    fun saved(status: UserStatus, before: UserStatus?) {
        saved.update { it?.appending(status) ?: PendingStatuses(before, listOf(status)) }
    }

    val statuses: StateFlow<UserStatuses> = combine(rows, saved, resumes) { list, own, _ -> list to own }
        .transformLatest { (list, own) ->
            val settled = own?.settle(list.firstOrNull { it.text("id") == selfId }?.userStatus())
            if (own != null && settled !== own) saved.compareAndSet(own, settled)
            val pending = settled?.latest
            while (true) {
                val at = now()
                val current = liveUserStatuses(list, at, selfId, pending)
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
    Never("userStatus.never");

    fun expiresAt(now: Long, current: Long?, zone: TimeZone): Long? = when (this) {
        Keep -> current
        HalfHour -> now + 30 * 60_000L
        Hour -> now + 60 * 60_000L
        Today -> kotlinx.datetime.Instant.fromEpochMilliseconds(now).toLocalDateTime(zone).date
            .plus(1, DateTimeUnit.DAY).atStartOfDayIn(zone).toEpochMilliseconds()
        Never -> null
    }

    companion object {
        fun options(current: UserStatus): List<StatusExpiry> =
            if (current.expiresAt != null) entries else entries - Keep
    }
}

/** 編集中の値。保存できない入力でも消さずに保持する。 */
data class StatusDraft(val emoji: String, val text: String, val expiry: StatusExpiry) {
    val length: Int get() = text.codePointCount()
    val tooLong: Boolean get() = length > USER_STATUS_MAX_LENGTH || emoji.codePointCount() > USER_STATUS_MAX_LENGTH
    val hasStatus: Boolean get() = emoji.isNotEmpty() || text.isNotBlank()

    /** 保存する値。空なら解除（期限も null）。 */
    fun status(now: Long, current: UserStatus, zone: TimeZone): UserStatus =
        if (!hasStatus) UserStatus.Empty
        else UserStatus(emoji, cleanStatusText(text).trim(), expiry.expiresAt(now, current.expiresAt, zone))

    /** 長すぎる入力と、過去の期限（維持した期限が過ぎた場合など）は保存しない。 */
    fun canSave(now: Long, current: UserStatus, zone: TimeZone): Boolean {
        if (tooLong) return false
        val at = status(now, current, zone).expiresAt
        return at == null || at > now
    }

    companion object {
        fun from(current: UserStatus) =
            StatusDraft(current.emoji, current.text, if (current.expiresAt != null) StatusExpiry.Keep else StatusExpiry.Never)
    }
}
