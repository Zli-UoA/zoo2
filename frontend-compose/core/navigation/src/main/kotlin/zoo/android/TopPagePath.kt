package zoo.android

import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

fun TopPage.path(search: GlobalSearchRoute? = null): String = when (this) {
    TopPage.Home -> "/home"
    TopPage.Channels -> "/"
    TopPage.Search -> globalSearchPath(search?.query.orEmpty(), search?.type ?: GlobalSearchType.All, search?.filters ?: GlobalSearchFilters())
    TopPage.Notifications -> "/notifications"
    TopPage.Bubble -> "/bubble"
    TopPage.Settings -> "/settings"
}

fun topPage(path: String): TopPage = when (path.substringBefore('?').substringBefore('#')) {
    "/home" -> TopPage.Home
    "/search" -> TopPage.Search
    "/notifications" -> TopPage.Notifications
    "/bubble" -> TopPage.Bubble
    "/settings" -> TopPage.Settings
    else -> TopPage.Channels
}
