package zoo.android

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.saveable.listSaver
import zoo.android.ui.CollapsingHeaderState

/** Retain the account's viewport for each Home timeline across Activity recreation. */
internal class HomeScrollState {
    private var account = ""
    private val headers = mutableMapOf<String, CollapsingHeaderState>()
    private val viewports = mutableMapOf<String, LazyListState>()

    fun open(account: String, timeline: String): LazyListState {
        if (this.account != account) {
            clear()
            this.account = account
        }
        return viewports.getOrPut(timeline) { LazyListState() }
    }

    fun header(account: String, timeline: String): CollapsingHeaderState {
        open(account, timeline)
        return headers.getOrPut(timeline) { CollapsingHeaderState() }
    }

    fun clear() {
        account = ""
        viewports.clear()
        headers.clear()
    }

    companion object {
        private const val HEADER_STATE_VERSION = 2

        val Saver = listSaver<HomeScrollState, Any>(
            save = { state ->
                buildList {
                    add(state.account)
                    add(HEADER_STATE_VERSION)
                    for ((timeline, scroll) in state.viewports) {
                        add(timeline)
                        add(scroll.firstVisibleItemIndex)
                        add(scroll.firstVisibleItemScrollOffset)
                        add(state.headers[timeline]?.height ?: 0)
                        add(state.headers[timeline]?.visible ?: true)
                    }
                }
            },
            restore = { saved ->
                HomeScrollState().apply {
                    account = saved.first() as String
                    val includesHeader = saved.getOrNull(1) == HEADER_STATE_VERSION
                    for (entry in saved.drop(if (includesHeader) 2 else 1).chunked(if (includesHeader) 5 else 3)) {
                        val (timeline, index, offset) = entry
                        viewports[timeline as String] = LazyListState(index as Int, offset as Int)
                        if (includesHeader) headers[timeline] = CollapsingHeaderState().apply {
                            height = entry[3] as Int
                            visible = entry[4] as Boolean
                        }
                    }
                }
            },
        )
    }
}
