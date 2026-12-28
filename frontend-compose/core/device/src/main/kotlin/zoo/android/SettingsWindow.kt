package zoo.android

import zoo.android.ui.TopPage

/** 設定を操作したときと同じ画面かを、非同期処理の完了時にも確認する。 */
interface WindowNavigation {
    val navigation: NavigationHistory
    val feedScreenRevision: Int
    var overlay: String?
    var query: String
}

interface SettingsWindow : WindowNavigation {
    fun navigateTab(page: TopPage)
}

/** 同じ設定を開き直したときも、退出する画面に残った操作とは区別する。 */
data class SettingsVisit(val window: String, val revision: Int, val page: String?) {
    constructor(state: SettingsWindow) : this(state.navigation.visitId, state.feedScreenRevision, state.overlay)

    fun current(state: SettingsWindow) = window == state.navigation.visitId &&
        revision == state.feedScreenRevision && page == state.overlay && state.navigation.visible
}
