package zoo.android.ui

import androidx.compose.runtime.compositionLocalOf

val LocalNavigationTabs = compositionLocalOf { NavigationTabs() }

/** 表示設定は遷移を制限しない。 */
data class NavigationTabs(
    val order: List<TopPage> = TopPage.entries - TopPage.Settings,
    val hidden: Set<TopPage> = emptySet(),
    val start: TopPage = TopPage.Home,
) {
    fun visible() = order.filterNot { it in hidden } + TopPage.Settings

    private fun shortcuts() = order.filter { it in hidden }

    fun hiddenGroup(label: (String) -> String) =
        SettingsGroup(label("androidTabs.hidden"), shortcuts().map {
            SettingsEntry.Destination("open-tab:${it.name}", label(it.translationKey))
        })

    fun shortcut(id: String) =
        shortcuts().find { "open-tab:${it.name}" == id }

    fun initial(): TopPage {
        val pages = visible()
        return start.takeIf { it in pages } ?: pages.first()
    }

    fun move(page: TopPage, offset: Int): NavigationTabs {
        val index = order.indexOf(page)
        val destination = index + offset
        if (index < 0 || destination !in order.indices || destination == index) return this
        return copy(order = order.toMutableList().apply {
            removeAt(index)
            add(destination, page)
        })
    }

    fun toggle(page: TopPage): NavigationTabs {
        if (page !in order) return this
        val updated = copy(hidden = if (page in hidden) hidden - page else hidden + page)
        return if (page == start && page in updated.hidden) updated.copy(start = updated.initial())
        else updated
    }

    companion object {
        fun restore(order: String?, hidden: Set<String>, start: String?): NavigationTabs {
            val movable = TopPage.entries - TopPage.Settings
            val byName = movable.associateBy { it.name }
            val tabs = NavigationTabs(
                order = (order.orEmpty().split(',').mapNotNull(byName::get) + movable).distinct(),
                hidden = hidden.mapNotNull(byName::get).toSet(),
            )
            if (start == null) return tabs
            val selected = TopPage.entries.find { it.name == start } ?: tabs.visible().first()
            return tabs.copy(start = selected)
        }
    }
}
