package zoo

import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/** 一覧・バッジ・ページ境界が共有する入力。通信や画面ごとの購読は増やさない。 */
class NotificationWindow internal constructor(
    val notices: List<Row>,
    val federated: List<Row>,
    val unread: Int,
    val cursor: String?,
    internal val access: Int,
    internal val deniedChannels: Set<String>,
    internal val people: List<Row>,
    val origin: DisplayOrigin,
)

/** 古い一方と今回の他方を混ぜない。控えが片側にしかない場合も、その控えは単独で表示できる。 */
internal class NotificationWindows(private val session: Session) {
    private val local = session.repo.notifications.displaySources
    private val remote = session.activityPubNotifications.displaySources
    private val people = session.repo.users.displaySources
    private val denied = session.repo.channelsWithoutAccess
    private val selected = MutableStateFlow<NotificationWindow?>(null)
    val state = selected.asStateFlow()

    private var frame: DisplayFrame<NotificationWindow>? = null
    private var confirmedPeople: DisplaySources<List<Row>>? = null
    private var confirmedChannels: DisplaySources<List<Row>>? = null
    private var confirmedActivity: DisplaySources<ActivityPubNotificationsState.Head>? = null

    fun confirmed(window: NotificationWindow): Boolean =
        window === selected.value && confirmedChannels === local.value && confirmedActivity === remote.value &&
            window.origin == DisplayOrigin.Current && confirmedPeople === people.value && people.value.valid() &&
            local.value.valid() && window.deniedChannels === denied.value &&
            window.access == session.activityPubNotifications.accessRevision

    private data class Inputs(
        val channels: DisplaySources<List<Row>>, val activity: DisplaySources<ActivityPubNotificationsState.Head>,
        val users: DisplaySources<List<Row>>, val blocked: Set<String>,
    )

    private val collection = session.scope.launch(start = CoroutineStart.UNDISPATCHED) {
        combine(local, remote, people, denied, ::Inputs).collect { (channels, activity, users, blocked) ->
            val previous = frame?.takeIf {
                it.value.access == session.activityPubNotifications.accessRevision && !channels.denied && !users.denied
            }
            val next = session.prepareDisplay {
                fun window(rows: List<Row>, head: ActivityPubNotificationsState.Head, names: List<Row>, origin: DisplayOrigin): NotificationWindow {
                    val visible = if (blocked.isEmpty()) rows else rows.filterNot { it.text("channel_id") in blocked }
                    return NotificationWindow(visible, head.items, head.unread, head.cursor, head.access, blocked, names, origin)
                }
                val currentChannels = if (channels.denied) DisplaySources(current = emptyList()) else channels
                val together = currentChannels.and(activity, ::Pair)
                val savedNames = users.saved.orEmpty()
                val saved = when {
                    together.saved != null -> window(together.saved.first, together.saved.second, savedNames, DisplayOrigin.Saved)
                    // 片側の今回の応答が控えを使い終えても、表示中の揃った組を部分的な控えに戻さない。
                    previous != null -> null
                    activity.saved != null -> window(emptyList(), activity.saved, savedNames, DisplayOrigin.Saved)
                    currentChannels.saved != null -> window(currentChannels.saved,
                        ActivityPubNotificationsState.Head(emptyList(), 0, null, session.activityPubNotifications.accessRevision),
                        savedNames, DisplayOrigin.Saved)
                    else -> null
                }
                val current = together.current?.let { (rows, head) ->
                    // ローカルの著者名も本文と同じ組で更新する。外部の通知だけなら名簿を待たない。
                    val needsNames = rows.isNotEmpty() || head.items.any { it.text("actor_id").startsWith("local:") }
                    val names = if (!needsNames || users.denied) emptyList() else users.current
                    names?.let { window(rows, head, it, DisplayOrigin.Current) }
                }
                val retained = previous?.let { old ->
                    if (old.value.deniedChannels === blocked) old else {
                        val value = old.value
                        val head = ActivityPubNotificationsState.Head(value.federated, value.unread, value.cursor, value.access)
                        DisplayFrame(window(value.notices, head, value.people, old.origin), old.origin)
                    }
                }
                DisplaySources(saved, current).select(retained)
            }
            if (!channels.valid() || !users.valid() || channels !== local.value || activity !== remote.value ||
                users !== people.value || blocked !== denied.value) return@collect
            confirmedPeople = users
            confirmedChannels = channels.takeIf { it.current != null }
            confirmedActivity = activity.takeIf { it.current != null }
            frame = next
            selected.value = next?.value
        }
    }

    fun close() = collection.cancel()
}
