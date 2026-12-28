package zoo

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.coroutines.EmptyCoroutineContext

/** セッションの全ウィンドウで同じ購読・索引を使う。再接続中に古い名簿の一部を更新しない。 */
internal class WorkspaceDirectories(
    channels: SyncedTable, members: SyncedTable, users: SyncedTable, platform: Platform, scope: CoroutineScope,
) {
    private val complete = MutableStateFlow(WorkspaceDirectory.Empty)
    private val rooms = MutableStateFlow(WorkspaceDirectory.Empty)
    val catalog = complete.asStateFlow()
    val conversations = rooms.asStateFlow()

    private class Rows(val channels: List<Row>, val members: List<Row>, val users: List<Row> = emptyList())

    private val job = scope.launch(start = CoroutineStart.UNDISPATCHED) {
        var all: DisplayFrame<Rows>? = null
        var active: DisplayFrame<Rows>? = null
        var aliases: DisplayFrame<List<Row>>? = null
        val channelInputs = channels.displaySources
        val membershipInputs = members.displaySources
        val peopleInputs = users.displaySources
        combine(channelInputs, membershipInputs, peopleInputs, ::Triple).collect { (listed, joined, people) ->
            val roster = listed.and(joined) { c, m -> Rows(c, m) }
            val together = roster.and(people) { group, names -> Rows(group.channels, group.members, names) }
            val next = together.select(all)
            val available = roster.select(active)
            // 参加資格が未着なら以前の組を保つ。会話では別の利用者の表示名の取得を待たない。
            val nextAliases = people.select(aliases)
            val labels = nextAliases?.value.orEmpty()
            val (catalog, conversation) = withContext(platform.dataDispatcher ?: EmptyCoroutineContext) {
                fun prepare(rows: Rows?, denied: Boolean, previous: WorkspaceDirectory, names: List<Row>? = rows?.users): WorkspaceDirectory {
                    if (denied) return WorkspaceDirectory.Denied
                    if (rows == null || names == null) return WorkspaceDirectory.Empty
                    fun matches(old: WorkspaceDirectory) = old.ready && old.matches(rows.channels, rows.members, names)
                    return complete.value.takeIf(::matches) ?: rooms.value.takeIf(::matches)
                        ?: WorkspaceDirectory(rows.channels, rows.members, names, previous = previous)
                }
                val full = prepare(next?.value, together.denied, complete.value)
                val open = available?.value
                val conversation = if (open != null && full.ready && full.matches(open.channels, open.members, labels))
                    full else prepare(open, roster.denied, rooms.value, labels)
                full to conversation
            }
            if (!together.valid() || listed !== channelInputs.value || joined !== membershipInputs.value ||
                people !== peopleInputs.value) return@collect
            all = next
            active = available
            aliases = nextAliases
            complete.value = catalog
            rooms.value = conversation
        }
    }

    fun close() = job.cancel()
}
