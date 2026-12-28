package zoo

import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/** 一覧の順序を決めるピンと名簿。絞り込み中は、その条件を決める既読位置か参加スレッドも同時に替える。 */
class SidebarRows(
    val directory: WorkspaceDirectory,
    val pins: List<String>,
    val unread: Map<String, ChannelReadPosition>? = null,
    val joined: List<JoinedThread>? = null,
)

class SidebarPages(val all: SidebarRows?, val unread: SidebarRows?, val joined: SidebarRows?)

/** 複数の窓で同じ確定結果を使う。端末の控えや通知バッジには一覧を待たせない。 */
internal class SidebarDisplay(
    scope: CoroutineScope, directories: StateFlow<DisplaySources<WorkspaceDirectory>>, pins: ChannelPins,
    positions: ChannelReadPositions, threads: JoinedThreads,
) {
    private val pages = MutableStateFlow(SidebarPages(null, null, null))
    val state = pages.asStateFlow()

    private val job = scope.launch {
        var all: DisplayFrame<SidebarRows>? = null
        var unread: DisplayFrame<SidebarRows>? = null
        var joined: DisplayFrame<SidebarRows>? = null
        val filters = snapshotFlow { Triple(pins.sources(), positions.sources(), threads.sources()) }
        combine(directories, filters, ::Pair).collect { (directory, sources) ->
            if (!directory.valid()) return@collect
            val (order, read, subscriptions) = sources
            // 保存済みの並びがなければ通常の一覧から開始する。GET の失敗で最初の画面を塞がない。
            val byRoom = when {
                order.denied -> directory.map { SidebarRows(it, emptyList()) }
                order.saved == null && order.current == null -> {
                    // ピン未取得は空の確定ではない。保存済みの一覧がなければ届いた名簿だけを先に表示する。
                    val available = directory.saved ?: directory.current
                    DisplaySources(saved = available?.let { SidebarRows(it, emptyList()) }, denied = directory.denied)
                }
                else -> directory.and(DisplaySources(order.saved.orEmpty(), order.current)) { catalog, ids ->
                    SidebarRows(catalog, ids)
                }
            }
            if (order.denied) {
                all = null
                unread = null
                joined = null
            }
            all = byRoom.select(all)
            unread = byRoom.and(read) { list, values ->
                SidebarRows(list.directory, list.pins, unread = values)
            }.select(unread)
            joined = byRoom.and(subscriptions) { list, values ->
                SidebarRows(list.directory, list.pins, joined = values)
            }.select(joined)
            pages.value = SidebarPages(all?.value, unread?.value, joined?.value)
        }
    }

    fun close() = job.cancel()
}
