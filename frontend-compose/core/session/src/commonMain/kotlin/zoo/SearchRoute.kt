package zoo

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.datetime.atStartOfDayIn
import kotlinx.datetime.offsetAt
import kotlinx.datetime.plus
import kotlinx.datetime.toLocalDateTime

/** `All` (the default) searches messages and files together. */
enum class GlobalSearchType(val value: String, val labelKey: String) {
    All("all", "globalSearch.kinds.all"),
    Messages("messages", "globalSearch.kinds.messages"),
    Files("files", "globalSearch.kinds.files");

    companion object {
        fun from(value: String?): GlobalSearchType = entries.find { it.value == value } ?: All
    }
}

/** Senders and channels in one filter, like the server's `MAX_FILTER_IDS` (more is a 400). */
const val MAX_SEARCH_FILTER_IDS = 20

/**
 * Web's `SearchFilters`: results from any of [from] (user ids) and any of [channels],
 * [noBots] leaves out bot (app) posts, [mine] keeps the conversations the user takes part in (their
 * channels and DMs, the threads they joined or were mentioned in). [after] and [before] are days of the
 * device's calendar (`YYYY-MM-DD`); [after] is included and [before] is not (the API's `after`/`before`).
 */
data class GlobalSearchFilters(
    val from: List<String> = emptyList(),
    val channels: List<String> = emptyList(),
    val mine: Boolean = false,
    val noBots: Boolean = false,
    val after: String? = null,
    val before: String? = null,
) {
    val active: Boolean get() = from.isNotEmpty() || channels.isNotEmpty() || mine || noBots || after != null || before != null

    /** Without blanks and repeats, at most [MAX_SEARCH_FILTER_IDS] each (Web's `splitIds`); real days only. */
    fun normalized(): GlobalSearchFilters = copy(
        from = from.cleanIds(), channels = channels.cleanIds(),
        after = after?.takeIf(::isSearchDay), before = before?.takeIf(::isSearchDay),
    )
}

/** The choices of the period (Web's `SEARCH_PERIODS`); [Custom] picks the first and the last day. */
enum class SearchPeriod(val key: String, val days: Int?) {
    Anytime("anytime", null), Last7("last7", 7), Last30("last30", 30), Last365("last365", 365), Custom("custom", null),
}

/** A real day of the calendar (`YYYY-MM-DD`), not `2026-02-30` (Web's `isSearchDay`). */
fun isSearchDay(value: String): Boolean =
    Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(value) &&
        runCatching { kotlinx.datetime.LocalDate.parse(value).toString() == value }.getOrDefault(false)

/** [day] moved by [days] days on the calendar. */
fun shiftSearchDay(day: String, days: Int): String =
    kotlinx.datetime.LocalDate.parse(day).plus(days, kotlinx.datetime.DateTimeUnit.DAY).toString()

/** The first day of "the last N days", counting [today] (Web's `periodAfter`). */
fun searchPeriodAfter(period: SearchPeriod, today: String): String? =
    period.days?.let { shiftSearchDay(today, -(it - 1)) }

/** Which choice the filters are (Web's `periodOf`). */
fun searchPeriodOf(filters: GlobalSearchFilters, today: String): SearchPeriod {
    if (filters.after == null && filters.before == null) return SearchPeriod.Anytime
    if (filters.before == null) {
        SearchPeriod.entries.firstOrNull { it.days != null && filters.after == searchPeriodAfter(it, today) }?.let { return it }
    }
    return SearchPeriod.Custom
}

/** Today on the device's calendar (`YYYY-MM-DD`). */
fun searchToday(zone: kotlinx.datetime.TimeZone = kotlinx.datetime.TimeZone.currentSystemDefault()): String =
    kotlinx.datetime.Clock.System.now().toLocalDateTime(zone).date.toString()

/**
 * The start of [day] in [zone] with its offset (`2026-11-22T00:00:00+09:00`, Web's `localMidnight`): the API cuts
 * at that instant, so posts from 0–9 o'clock JST do not fall on the previous day. A day without midnight (daylight
 * saving) starts at its first time.
 */
fun searchLocalMidnight(day: String, zone: kotlinx.datetime.TimeZone = kotlinx.datetime.TimeZone.currentSystemDefault()): String {
    if (day.length != 10) return day
    val date = kotlinx.datetime.LocalDate.parse(day)
    val start = date.atStartOfDayIn(zone)
    val local = start.toLocalDateTime(zone)
    val offset = zone.offsetAt(start).totalSeconds / 60
    val sign = if (offset < 0) "-" else "+"
    val abs = kotlin.math.abs(offset)
    fun two(value: Int) = value.toString().padStart(2, '0')
    return "${local.date}T${two(local.hour)}:${two(local.minute)}:00$sign${two(abs / 60)}:${two(abs % 60)}"
}

private fun List<String>.cleanIds(): List<String> =
    map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(MAX_SEARCH_FILTER_IDS)

/** `GET /api/search` for one page; the ids are comma-separated and match any (Web's `searchRequestPath`). */
fun globalSearchRequestPath(query: String, type: GlobalSearchType, filters: GlobalSearchFilters, cursor: String?): String =
    buildString {
        append("/api/search?type=${type.value}&limit=${SEARCH_PAGE_SIZE}&q=${query.encodeURLParameter()}")
        if (filters.from.isNotEmpty()) append("&user_id=${filters.from.joinToString(",").encodeURLParameter()}")
        if (filters.channels.isNotEmpty()) append("&channel_id=${filters.channels.joinToString(",").encodeURLParameter()}")
        if (filters.noBots) append("&exclude_bots=true")
        if (filters.mine) append("&involving_me=true")
        filters.after?.let { append("&after=${searchLocalMidnight(it).encodeURLParameter()}") }
        filters.before?.let { append("&before=${searchLocalMidnight(it).encodeURLParameter()}") }
        if (cursor != null) append("&cursor=${cursor.encodeURLParameter()}")
    }

/**
 * `/search?q=&type=&from=&in=&mine=&nobots=` for the current query (the same names as Web's route); the
 * screen replaces the history entry. Filters that are not set are left out.
 */
fun globalSearchPath(query: String, type: GlobalSearchType, filters: GlobalSearchFilters = GlobalSearchFilters()): String =
    buildString {
        append("/search?")
        if (query.isNotEmpty()) append("q=${query.encodeURLParameter()}&")
        append("type=${type.value}")
        if (filters.from.isNotEmpty()) append("&from=${filters.from.joinToString(",").encodeURLParameter()}")
        if (filters.channels.isNotEmpty()) append("&in=${filters.channels.joinToString(",").encodeURLParameter()}")
        if (filters.mine) append("&mine=1")
        if (filters.noBots) append("&nobots=1")
        filters.after?.let { append("&after=$it") }
        filters.before?.let { append("&before=$it") }
    }

data class GlobalSearchRoute(val query: String, val type: GlobalSearchType, val filters: GlobalSearchFilters = GlobalSearchFilters())

/** Where a result opens: the channel at its message (Chat opens the thread for replies). */
fun globalSearchDestination(row: Row, type: GlobalSearchType): String {
    val message = if (isGlobalSearchFile(row, type)) row.text("message_id") else row.text("id")
    return "/channels/${row.text("channel_id").encodeURLParameter()}?message=${message.encodeURLParameter()}"
}

/** The words, kind and filters in a `/search` path ([globalSearchPath]), or `null` for another route. */
fun globalSearchRoute(path: String): GlobalSearchRoute? {
    if (!isGlobalSearchPath(path)) return null
    val parameters = io.ktor.http.Url("https://zoo.invalid$path").parameters
    fun ids(name: String) = parameters[name].orEmpty().split(',')
    fun flag(name: String) = parameters[name] == "1"
    return GlobalSearchRoute(
        parameters["q"].orEmpty(),
        GlobalSearchType.from(parameters["type"]),
        GlobalSearchFilters(ids("from"), ids("in"), flag("mine"), flag("nobots"), parameters["after"], parameters["before"]).normalized(),
    )
}

internal fun isGlobalSearchPath(path: String): Boolean = path.substringBefore('?').substringBefore('#') == "/search"

/** A file result: `type=files`, or an `all` result the server marked `kind: "file"`. */
fun isGlobalSearchFile(row: Row, type: GlobalSearchType): Boolean =
    type == GlobalSearchType.Files || row.text("kind") == "file"

/** A list key unique across kinds: in `all`, a message and an attachment could share an id. */
fun globalSearchKey(row: Row, type: GlobalSearchType): String =
    (if (isGlobalSearchFile(row, type)) "file:" else "message:") + row.text("id")

const val SEARCH_PAGE_SIZE = 20
