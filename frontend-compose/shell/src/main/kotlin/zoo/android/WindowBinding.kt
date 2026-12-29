package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import zoo.Environment
import zoo.Session
import zoo.android.ui.AndroidUiAction
import zoo.mvi.ScreenStore
import zoo.shell.Destination
import zoo.shell.Window
import zoo.shell.WindowRead

private suspend fun readWindow(session: Session, state: ConnectedScreenState, read: WindowRead) {
    try {
        when (read) {
            WindowRead.SavedPins -> state.channelWindow.loadCachedPins()
            WindowRead.PostSettings -> state.composer.restorePostSettings()
            is WindowRead.Pins -> state.channelWindow.refreshPins()
            is WindowRead.Thread -> state.channelWindow.loadThread(read.thread)
            is WindowRead.People -> {
                delay(300)
                state.feed.searchPeople(read.term)
            }
            WindowRead.Bubble -> state.bubble.run()
            is WindowRead.Notifications -> session.activityPubNotifications.ensureLoaded()
            is WindowRead.Search -> {
                // 検索対象は最大 12 か月。入力が止まってから検索する。
                delay(350)
                if (state.search.controls.text == read.term && state.search.results.query != read.term.trim()) {
                    state.search.results.search(read.term)
                }
            }
        }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failure: Exception) {
        when (read) {
            is WindowRead.Pins -> Unit // 保存済みの順序を保つ
            is WindowRead.Thread, is WindowRead.People -> session.toast = session.t("common.errors.network")
            else -> throw failure
        }
    }
}

internal class WindowAction(
    val target: Destination, val action: AndroidUiAction, val perform: (AndroidUiAction) -> Unit,
)

@Composable
internal fun rememberWindow(
    session: Session, state: ConnectedScreenState, env: Environment, route: String,
    denied: Boolean, call: String?, searchVisible: Boolean, contentVisible: Boolean,
): WindowBinding {
    val navigation = state.navigation
    val target = Destination(navigation.visitId, route, state.overlay, navigation.channelId, navigation.thread,
        state.feedScreenRevision, call)
    val window = Window(target, env.visible, env.online, denied, contentVisible = contentVisible, connection = session.networkRevision,
        peopleQuery = if (state.overlay == "people") state.query else "",
        searchQuery = if (searchVisible && state.search.controls.text.trim() != state.search.results.query) state.search.controls.text else null)
    val store = rememberScreenStore<Window, WindowAction, WindowRead>(state, window, Window::subscriptions,
        { readWindow(session, state, it) }) { current, command ->
        // 画面切り替えのアニメーション中は、直前の画面から遅れて届く操作を受け付けない。
        val destination = command.target
        if (current.visible && session.env.visible && navigation.visible && current.target == destination &&
            navigation.visitId == destination.visit && navigation.thread == destination.thread &&
            navigation.channelId == destination.channel && state.overlay == destination.overlay &&
            state.feedScreenRevision == destination.feedRevision) {
            command.perform(command.action)
        }
    }
    return remember(store, target) { WindowBinding(store, target) }
}

internal class WindowBinding(
    private val store: ScreenStore<Window, WindowAction, WindowRead>,
    private val target: Destination,
) {
    @Composable
    fun dispatcher(perform: (AndroidUiAction) -> Unit): (AndroidUiAction) -> Unit {
        val latest by rememberUpdatedState(perform)
        return remember(this) { { action -> store.dispatch(WindowAction(target, action, latest)) } }
    }
}
