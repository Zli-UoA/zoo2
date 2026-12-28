package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import zoo.SearchPeriod

/** A sender or channel to filter by (Web's `SearchFilterOption`). */
data class SearchFilterOption(
    val id: String,
    val label: String,
    /** Shown after the name, also matched (`@user_name`). */
    val detail: String? = null,
    val mark: SearchFilterMark = SearchFilterMark.Initial,
)

/** Senders show their initial, as the results do; channels `#`, or a lock when private (as Web). */
enum class SearchFilterMark { Initial, Channel, PrivateChannel }

/** The filters of the search screen and the choices for the two pickers. */
data class SearchFilterState(
    val people: List<SearchFilterOption> = emptyList(),
    val channels: List<SearchFilterOption> = emptyList(),
    val from: List<String> = emptyList(),
    val inChannels: List<String> = emptyList(),
    val mine: Boolean = false,
    val noBots: Boolean = false,
    val period: SearchPeriod = SearchPeriod.Anytime,
    /** The first day (`YYYY-MM-DD`, included). */
    val after: String? = null,
    /** The last day shown (`YYYY-MM-DD`, included; the API's `before` is the next day). */
    val endDay: String? = null,
    /** Today on the device's calendar, for the "last N days" choices. */
    val today: String = "",
) {
    val active: Boolean get() = from.isNotEmpty() || inChannels.isNotEmpty() || mine || noBots || period != SearchPeriod.Anytime
}

enum class SearchFilterField { From, In, Period }

enum class SearchFilterFlag { Mine, NoBots }
