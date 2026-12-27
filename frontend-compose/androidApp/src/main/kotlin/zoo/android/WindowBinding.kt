package zoo.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import zoo.Environment
import zoo.Session
import zoo.android.ui.AndroidUiAction
import zoo.mvi.ScreenStore
import zoo.shell.Destination
import zoo.shell.Feed
import zoo.shell.FeedRead
import zoo.shell.Window
import zoo.shell.WindowRead
import zoo.text

/** 取得は構成を確定してから開始する。画面の差し替えで購読を閉じ、送信中の処理はセッションに残す。 */
@Composable
internal fun <S, A, R : Any> rememberScreenStore(
    key: Any, state: S, requests: (S) -> Set<R>, observe: suspend (R) -> Unit, act: (S, A) -> Unit,
): ScreenStore<S, A, R> {
    val owner = rememberCoroutineScope()
    val read by rememberUpdatedState(observe)
    val dispatch by rememberUpdatedState(act)
    val store = remember(key) {
        ScreenStore<S, A, R>(owner, state, requests, { read(it) }) { current, intent -> dispatch(current, intent) }
    }
    DisposableEffect(store) { onDispose { store.close() } }
    SideEffect { store.display(state) }
    return store
}

@Composable
internal fun ProfileEffects(state: ConnectedScreenState, env: Environment) {
    val profile = state.overlay == "profile"
    if (!profile && state.overlay != "post") return
    val owner = LocalLifecycleOwner.current
    val feed = Feed(state.feedScreenRevision, if (profile) state.profile.text("id") else state.openedPostId.orEmpty(),
        profile, env.visible, env.online, state.feedDisplayReady, state.postRevision,
        if (profile) state.profileReloadRequest else state.postReloadRequest, state.profileAccountRetry)
    rememberScreenStore<Feed, Nothing, FeedRead>(owner to state, feed, Feed::subscriptions, { read ->
        when (read) {
            is FeedRead.Restore -> state.restoreFeedDisplay()
            is FeedRead.Account -> owner.repeatOnLifecycle(Lifecycle.State.STARTED) { state.observeProfileAccount() }
            is FeedRead.Timeline -> owner.repeatOnLifecycle(Lifecycle.State.STARTED) {
                if (read.profile) state.refreshActiveProfile() else state.observeActivePost()
            }
        }
    }) { _, _ -> }
}

private suspend fun readWindow(session: Session, state: ConnectedScreenState, read: WindowRead) {
    try {
        when (read) {
            WindowRead.SavedPins -> state.loadCachedPins()
            WindowRead.PostSettings -> state.restorePostSettings()
            is WindowRead.Pins -> state.refreshPins()
            is WindowRead.Thread -> state.loadThread(read.thread)
            is WindowRead.People -> {
                delay(300)
                state.searchPeople(read.term)
            }
            is WindowRead.Profile -> state.loadPublicProfile()
            WindowRead.SearchPreferences -> session.searchPreferences.ensureLoaded()
            WindowRead.Bubble -> state.bubble.run()
            is WindowRead.Notifications -> session.activityPubNotifications.ensureLoaded()
            is WindowRead.Search -> {
                // 検索対象は最大 12 か月。入力が止まってから検索する。
                delay(350)
                if (state.searchText == read.term && state.globalSearch.query != read.term.trim()) {
                    state.globalSearch.search(read.term)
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
    denied: Boolean, call: String?, searchVisible: Boolean,
): WindowBinding {
    val navigation = state.navigation
    val target = Destination(navigation.visitId, route, state.overlay, navigation.channelId, navigation.thread,
        state.feedScreenRevision, call)
    val window = Window(target, env.visible, env.online, denied,
        peopleQuery = if (state.overlay == "people") state.query else "",
        publicProfileAttempt = state.publicProfileAttempt, hasPublicProfile = state.publicProfile != null,
        searchQuery = if (searchVisible && state.searchText.trim() != state.globalSearch.query) state.searchText else null)
    val store = rememberScreenStore<Window, WindowAction, WindowRead>(state, window, Window::subscriptions,
        { readWindow(session, state, it) }) { current, command ->
        // 画面切り替えのアニメーション中は、直前の画面から遅れて届く操作を受け付けない。
        if (current.visible && current.target == command.target && navigation.visitId == command.target.visit &&
            state.feedScreenRevision == command.target.feedRevision && navigation.thread == command.target.thread) {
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
