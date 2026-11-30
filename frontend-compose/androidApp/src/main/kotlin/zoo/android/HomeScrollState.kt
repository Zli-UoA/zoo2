package zoo.android

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.saveable.listSaver

/** Keep one viewport per Activity, scoped to the account and the selected timeline. */
internal class HomeScrollState {
    private var account = ""
    private var timeline = ""
    private var scroll = LazyListState()

    fun open(account: String, timeline: String): LazyListState {
        if (this.account != account || this.timeline != timeline) {
            this.account = account
            this.timeline = timeline
            scroll = LazyListState()
        }
        return scroll
    }

    fun clear() {
        account = ""
        timeline = ""
        scroll = LazyListState()
    }

    companion object {
        val Saver = listSaver<HomeScrollState, Any>(
            save = { listOf(it.account, it.timeline, it.scroll.firstVisibleItemIndex, it.scroll.firstVisibleItemScrollOffset) },
            restore = {
                HomeScrollState().apply {
                    account = it[0] as String
                    timeline = it[1] as String
                    scroll = LazyListState(it[2] as Int, it[3] as Int)
                }
            },
        )
    }
}
