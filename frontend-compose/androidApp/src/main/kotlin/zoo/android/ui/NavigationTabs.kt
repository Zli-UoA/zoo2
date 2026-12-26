package zoo.android.ui

import androidx.compose.runtime.staticCompositionLocalOf

internal val LocalNavigationTabs = staticCompositionLocalOf { NavigationTabs() }

/** 表示設定は遷移を制限しない。ホーム機能の無効化だけは別に扱う。 */
internal data class NavigationTabs(
    val order: List<TopPage> = TopPage.entries - TopPage.Settings,
    val hidden: Set<TopPage> = emptySet(),
    val start: TopPage = TopPage.Home,
) {
    fun editable(homeVisible: Boolean) = order.filter { homeVisible || it != TopPage.Home }

    fun visible(homeVisible: Boolean) = editable(homeVisible).filterNot { it in hidden } + TopPage.Settings

    private fun shortcuts(homeVisible: Boolean) = editable(homeVisible).filter { it in hidden }

    fun hiddenGroup(homeVisible: Boolean, label: (String) -> String) =
        SettingsGroup(label("androidTabs.hidden"), shortcuts(homeVisible).map {
            SettingsEntry.Destination("open-tab:${it.name}", label(it.translationKey))
        })

    fun shortcut(id: String, homeVisible: Boolean) =
        shortcuts(homeVisible).find { "open-tab:${it.name}" == id }

    fun initial(homeVisible: Boolean): TopPage {
        val pages = visible(homeVisible)
        return start.takeIf { it in pages } ?: pages.first()
    }

    fun move(page: TopPage, offset: Int, homeVisible: Boolean): NavigationTabs {
        val pages = editable(homeVisible)
        if (page !in pages) return this
        val other = pages.getOrNull(pages.indexOf(page) + offset) ?: return this
        return copy(order = order.map { when (it) {
            page -> other
            other -> page
            else -> it
        } })
    }

    fun toggle(page: TopPage, homeVisible: Boolean): NavigationTabs {
        if (page !in editable(homeVisible)) return this
        val updated = copy(hidden = if (page in hidden) hidden - page else hidden + page)
        // 「ホームを表示」がオフの間も、ほかのタブの変更でホームの起動設定を失わない。
        return if (page == start && page in updated.hidden) updated.copy(start = updated.initial(homeVisible))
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
            val selected = TopPage.entries.find { it.name == start } ?: tabs.visible(homeVisible = true).first()
            return tabs.copy(start = selected)
        }
    }
}
