package zoo.android

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.flow.first
import zoo.android.ui.CollapsingHeaderState
import zoo.android.ui.TimelineItem

/** Retain the account's viewport for each Home timeline across Activity recreation. */
class HomeScrollState {
    private var account = ""
    private val headers = mutableMapOf<String, CollapsingHeaderState>()
    private val viewports = mutableMapOf<String, LazyListState>()
    private data class Anchor(val first: String, val offset: Int, val next: String, val nextOffset: Int)
    private val restored = mutableMapOf<String, Anchor>()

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

    @Composable
    fun CancelRestoreOnScroll(account: String, timeline: String, scroll: LazyListState) {
        LaunchedEffect(account, timeline, scroll) {
            if (timeline !in restored) return@LaunchedEffect
            snapshotFlow { scroll.isScrollInProgress }.first { it }
            if (this@HomeScrollState.account == account && viewports[timeline] === scroll) {
                restored.remove(timeline)
            }
        }
    }

    // 空の読み込み画面や戻るプレビューでは消費しない。行が削除された場合は次の行を元の高さに置く。
    fun restoreAnchor(account: String, timeline: String, posts: List<TimelineItem>, header: Boolean) {
        if (this.account != account || posts.isEmpty()) return
        val anchor = restored[timeline] ?: return
        val scroll = viewports[timeline] ?: return
        if (scroll.isScrollInProgress) {
            restored.remove(timeline)
            return
        }
        val first = posts.indexOfFirst { it.entryKey == anchor.first }
        val index = if (first >= 0) first else posts.indexOfFirst { it.entryKey == anchor.next }
        if (index < 0) return
        restored.remove(timeline)
        scroll.requestScrollToItem(index + if (header) 1 else 0, if (first >= 0) anchor.offset else anchor.nextOffset)
    }

    private fun anchor(timeline: String, scroll: LazyListState): Anchor? {
        restored[timeline]?.let { return it }
        val index = scroll.firstVisibleItemIndex
        if (index == 0 && scroll.firstVisibleItemScrollOffset == 0) return null
        val rows = scroll.layoutInfo.visibleItemsInfo
        val first = rows.indexOfFirst { it.index == index }
        if (first < 0) return null
        val next = rows.getOrNull(first + 1)
        return Anchor(rows[first].key as? String ?: "", scroll.firstVisibleItemScrollOffset,
            next?.key as? String ?: "", -(next?.offset ?: 0))
    }

    fun clear() {
        account = ""
        viewports.clear()
        headers.clear()
        restored.clear()
    }

    companion object {
        private const val HEADER_STATE_VERSION = 2
        private const val ANCHOR_VERSION = 3

        val Saver = listSaver<HomeScrollState, Any>(
            save = { state ->
                buildList {
                    add(state.account)
                    add(ANCHOR_VERSION)
                    for ((timeline, scroll) in state.viewports) {
                        add(timeline)
                        add(scroll.firstVisibleItemIndex)
                        val anchor = state.anchor(timeline, scroll)
                        add(anchor?.offset ?: scroll.firstVisibleItemScrollOffset)
                        add(state.headers[timeline]?.height ?: 0)
                        add(state.headers[timeline]?.visible ?: true)
                        add(anchor?.first.orEmpty())
                        add(anchor?.next.orEmpty())
                        add(anchor?.nextOffset ?: 0)
                    }
                }
            },
            restore = { saved ->
                HomeScrollState().apply {
                    account = saved.first() as String
                    val version = saved.getOrNull(1) as? Int ?: 1
                    val width = when (version) {
                        ANCHOR_VERSION -> 8
                        HEADER_STATE_VERSION -> 5
                        else -> 3
                    }
                    for (entry in saved.drop(if (version >= HEADER_STATE_VERSION) 2 else 1).chunked(width)) {
                        val (timeline, index, offset) = entry
                        viewports[timeline as String] = LazyListState(index as Int, offset as Int)
                        if (version >= HEADER_STATE_VERSION) headers[timeline] = CollapsingHeaderState().apply {
                            height = entry[3] as Int
                            visible = entry[4] as Boolean
                        }
                        if (version == ANCHOR_VERSION && entry[5] != "") {
                            restored[timeline] = Anchor(entry[5] as String, offset, entry[6] as String, entry[7] as Int)
                        }
                    }
                }
            },
        )
    }
}
