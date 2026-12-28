package zoo.android

import androidx.compose.runtime.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import zoo.Environment
import zoo.PendingPin
import zoo.Row
import zoo.Session
import zoo.android.ui.*

/** 同じ URL に戻った場合も、先に表示していた画面の操作や完了通知を使わない。 */
data class ListVisit(
    val id: String, val overlay: String?, val revision: Int, val channel: String?, val thread: String?,
)

fun WindowNavigation.listVisit() =
    ListVisit(navigation.visitId, overlay, feedScreenRevision, navigation.channelId, navigation.thread)

/** 窓に既存の所有者があるデータだけを取り出す。コールバックの実行は Main に限る。 */
class ListData<out Search>(
    val search: Search,
    val links: SearchPreviewLinks,
    val pins: () -> Pair<List<String>, List<PendingPin>>,
    val people: () -> List<Row>,
    val pendingDms: () -> Map<String, Set<String>>,
    val pendingRows: () -> List<Row>,
)

interface ListWindow : WindowNavigation {
    val previewsOpen: Boolean
    val workspaceEmojiIndex: Map<String, String>
    fun performListAction(action: AndroidUiAction, screen: AndroidScreen, channel: Row?)
}

class ListHost<out Window : ListWindow, out Search>(
    val session: Session, val platform: ScreenPlatform, val state: Window,
    val data: ListData<Search>, val env: Environment, val visible: Boolean,
) {
    val visit = state.listVisit()
    val repo get() = session.repo
    val me get() = session.config.userId

    fun current(target: ListVisit) = visible && state.navigation.visible && platform.env.visible &&
        state.listVisit() == target && !state.previewsOpen

    fun perform(action: AndroidUiAction, screen: AndroidScreen, channel: Row? = null) =
        state.performListAction(action, screen, channel)
}

sealed interface ListConfirmation {
    data class Remove(val id: String) : ListConfirmation
    data class Leave(val target: Pair<String, String?>) : ListConfirmation
    data class Encrypt(val value: DmConfirmation) : ListConfirmation
    data class Archive(val id: String, val operation: String) : ListConfirmation
}

sealed interface ListIntent {
    class Action(val value: AndroidUiAction, val source: AndroidScreen) : ListIntent
    class Confirm(val value: ListConfirmation) : ListIntent
}

class ListPage<out S : AndroidScreen?>(val screen: S, val dispatch: (ListIntent) -> Unit)

class ListRead(val run: suspend () -> Unit)

data class ListPageState<T>(
    val visit: ListVisit,
    val visible: Boolean,
    val input: ListProjection<T>?,
    val prepared: PreparedList<T>?,
    val reads: Set<ListRead>,
)

private class TargetedIntent(val visit: ListVisit, val value: ListIntent)
private val listDispatcher = Dispatchers.Default.limitedParallelism(2)

/**
 * 入力と行を別にする。IME の更新や絞り込みの選択は待たせず、確定した行だけを Store から描く。
 * 変換要求を取り消しても書き込みには影響しない。非表示時には最後の表示だけを戻るプレビューに残す。
 */
@Composable
fun <T> rememberListRows(
    host: ListHost<*, *>, visible: Boolean, input: ListProjection<T>?, subscriptions: Set<ListRead> = emptySet(),
    initial: PreparedList<T>? = null,
    act: (ListPageState<T>, ListIntent) -> Unit,
): Pair<PreparedList<T>?, (ListIntent) -> Unit> {
    var prepared by remember(host.state) { mutableStateOf(initial) }
    val prepare = remember(host.state, input) {
        input?.let {
            ListRead {
                val rows = withContext(listDispatcher) { it.prepare() }
                currentCoroutineContext().ensureActive()
                prepared = PreparedList(it, rows)
            }
        }
    }
    val reads = when {
        !visible -> emptySet()
        prepare == null || prepared?.input === input -> subscriptions
        else -> subscriptions + prepare
    }
    val page = ListPageState(host.visit, visible, input, prepared, reads)
    val store = rememberScreenStore<ListPageState<T>, TargetedIntent, ListRead>(
        host.state, page, { it.reads }, { it.run() },
    ) { current, intent ->
        if (current.visible && intent.visit == current.visit && host.current(intent.visit)) act(current, intent.value)
    }
    val current by store.state.collectChannelState()
    val visit = host.visit
    val dispatch: (ListIntent) -> Unit = remember(store, visit) {
        { intent -> store.dispatch(TargetedIntent(visit, intent)) }
    }
    return current.prepared to dispatch
}
