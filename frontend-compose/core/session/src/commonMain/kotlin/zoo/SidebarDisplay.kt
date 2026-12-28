package zoo

import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/** 一覧の順序を決めるピンと名簿。絞り込み中は、その条件を決める既読位置か参加スレッドも同時に替える。 */
class SidebarRows(
    val directory: WorkspaceDirectory,
    val pins: List<String>,
    val unread: Map<String, ChannelReadPosition>? = null,
    val joined: List<JoinedThread>? = null,
    val topics: List<ThemeTopicDefinition> = emptyList(),
)

class SidebarPages(val all: SidebarRows? = null, val unread: SidebarRows? = null, val joined: SidebarRows? = null)

/** 複数の窓で同じ確定結果を使う。端末の控えや通知バッジには一覧を待たせない。 */
internal class SidebarDisplay(
    scope: CoroutineScope, directories: StateFlow<DisplaySources<WorkspaceDirectory>>, pins: ChannelPins,
    positions: ChannelReadPositions, threads: JoinedThreads,
) {
    private class Inputs(
        val rooms: DisplaySources<SidebarRows>, val read: DisplaySources<Map<String, ChannelReadPosition>>,
        val subscriptions: DisplaySources<List<JoinedThread>>, val reset: Boolean,
    )
    private val inputs = MutableStateFlow<Inputs?>(null)

    // 既存の一覧は名簿と並びがそろうまで保持する。名簿の控えがない初回に限り、
    // 並びの取得に失敗したら通常の順で開く。古いピンやフォルダを新しい名簿に重ねない。
    private fun <T : Any> DisplaySources<T>.ordering(default: T, firstDirectory: Boolean) = DisplaySources(
        saved = if (denied) default else saved ?: default,
        current = if (denied) default else current ?: default.takeIf { failed && firstDirectory },
        valid = valid,
    )

    private val job = scope.launch {
        val filters = snapshotFlow { Triple(pins.sources(), positions.sources(), threads.sources()) }
        combine(directories, filters, ::Pair).collect { (directory, sources) ->
            if (!directory.valid()) return@collect
            val (order, read, subscriptions) = sources
            val byRoom = directory.and(order.ordering(emptyList(), directory.saved == null)) { catalog, ids ->
                SidebarRows(catalog, ids)
            }
            inputs.value = Inputs(byRoom, read, subscriptions, order.denied)
        }
    }

    /** フォルダの定義は保存を許さない応答だけ窓ごとに異なる。全タブで同じ購読を使う。 */
    fun pages(topics: Flow<DisplaySources<TopicRegistry>>): Flow<SidebarPages> = flow {
        var all: DisplayFrame<SidebarRows>? = null
        var unread: DisplayFrame<SidebarRows>? = null
        var joined: DisplayFrame<SidebarRows>? = null
        combine(inputs.filterNotNull(), topics, ::Pair).collect { (source, folders) ->
            if (!source.rooms.valid() || !folders.valid()) return@collect
            val groups = folders.ordering(TopicRegistry(emptyList()), source.rooms.saved == null)
            val byRoom = source.rooms.and(groups) { list, group ->
                SidebarRows(list.directory, list.pins, topics = group.topics)
            }
            if (source.reset || folders.denied) {
                all = null
                unread = null
                joined = null
            }
            all = byRoom.select(all)
            unread = byRoom.and(source.read) { list, values ->
                SidebarRows(list.directory, list.pins, unread = values, topics = list.topics)
            }.select(unread)
            joined = byRoom.and(source.subscriptions) { list, values ->
                SidebarRows(list.directory, list.pins, joined = values, topics = list.topics)
            }.select(joined)
            emit(SidebarPages(all?.value, unread?.value, joined?.value))
        }
    }

    fun close() = job.cancel()
}
