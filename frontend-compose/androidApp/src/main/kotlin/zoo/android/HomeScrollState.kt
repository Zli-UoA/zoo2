package zoo.android

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.saveable.listSaver

/** Retain the account's viewport for each Home timeline across Activity recreation. */
internal class HomeScrollState {
    private var account = ""
    private val viewports = mutableMapOf<String, LazyListState>()

    fun open(account: String, timeline: String): LazyListState {
        if (this.account != account) {
            viewports.clear()
            this.account = account
        }
        return viewports.getOrPut(timeline) { LazyListState() }
    }

    fun clear() {
        account = ""
        viewports.clear()
    }

    companion object {
        val Saver = listSaver<HomeScrollState, Any>(
            save = { state ->
                buildList {
                    add(state.account)
                    for ((timeline, scroll) in state.viewports) {
                        add(timeline)
                        add(scroll.firstVisibleItemIndex)
                        add(scroll.firstVisibleItemScrollOffset)
                    }
                }
            },
            restore = { saved ->
                HomeScrollState().apply {
                    account = saved.first() as String
                    for ((timeline, index, offset) in saved.drop(1).chunked(3)) {
                        viewports[timeline as String] = LazyListState(index as Int, offset as Int)
                    }
                }
            },
        )
    }
}
