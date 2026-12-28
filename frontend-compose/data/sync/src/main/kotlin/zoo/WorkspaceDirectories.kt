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
    private val displays = MutableStateFlow(DisplaySources<WorkspaceDirectory>())
    val sources = displays.asStateFlow()
    val catalog = complete.asStateFlow()
    val conversations = rooms.asStateFlow()

    private class Rows(val channels: List<Row>, val members: List<Row>, val users: List<Row> = emptyList())

    private val job = scope.launch(start = CoroutineStart.UNDISPATCHED) {
        var all: DisplayFrame<Rows>? = null
        var lastConnection: WorkspaceDirectory? = null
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
            val (catalog, conversation, snapshots) = withContext(platform.dataDispatcher ?: EmptyCoroutineContext) {
                fun prepare(rows: Rows?, denied: Boolean, previous: WorkspaceDirectory, names: List<Row>? = rows?.users): WorkspaceDirectory {
                    if (denied) return WorkspaceDirectory.Denied
                    if (rows == null || names == null) return WorkspaceDirectory.Empty
                    fun matches(old: WorkspaceDirectory) = old.ready && old.matches(rows.channels, rows.members, names)
                    return complete.value.takeIf(::matches) ?: rooms.value.takeIf(::matches)
                        ?: displays.value.saved?.takeIf(::matches)
                        ?: WorkspaceDirectory(rows.channels, rows.members, names, previous = previous)
                }
                val full = prepare(next?.value, together.denied, complete.value)
                val open = available?.value
                val conversation = if (open != null && full.ready && full.matches(open.channels, open.members, labels))
                    full else prepare(open, roster.denied, rooms.value, labels)
                // ピンの並びや未読位置が先着しても、古い名簿に新しい順序を重ねない。
                // 表示名の控えが欠けても、参加とチャンネルの控えだけで通常の一覧は作れる。
                val saved = together.saved ?: roster.saved
                val prior = when {
                    together.denied -> null
                    // 再接続中に開いた別窓も、最後にそろった名簿を使う。最初の控えの参加情報には戻さない。
                    together.current == null && all?.origin == DisplayOrigin.Current -> full
                    lastConnection != null -> lastConnection
                    saved == null -> null
                    full.matches(saved.channels, saved.members, saved.users) && full.ready -> full
                    else -> prepare(saved, false, displays.value.saved ?: WorkspaceDirectory.Empty)
                }
                val now = full.takeIf { together.current != null && it.ready }
                Triple(full, conversation, DisplaySources(prior, now, together.denied, valid = together.valid))
            }
            if (!together.valid() || listed !== channelInputs.value || joined !== membershipInputs.value ||
                people !== peopleInputs.value) return@collect
            if (together.denied) lastConnection = null
            else if (together.current == null && all?.origin == DisplayOrigin.Current) lastConnection = catalog
            all = next
            active = available
            aliases = nextAliases
            displays.value = snapshots
            complete.value = catalog
            rooms.value = conversation
        }
    }

    fun close() = job.cancel()
}
