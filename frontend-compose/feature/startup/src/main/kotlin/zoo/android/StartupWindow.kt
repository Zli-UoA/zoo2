package zoo.android

import android.app.Activity
import android.content.Context
import android.widget.Toast
import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import zoo.PreviewData
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.InputState
import zoo.android.ui.TopPage

fun Context.startupUnavailable(restoring: Boolean) {
    val label = if (restoring) "android.message.retryAfterConnect" else "android.message.retryAfterReconnect"
    Toast.makeText(this, appText(label), Toast.LENGTH_SHORT).show()
}

class StartupInputBinding(
    val store: StartupInputStore,
    val target: StartupInputTarget,
    val inputs: StartupInputs,
    val draft: InputState,
    val cachedLinkPreviews: Map<String, PreviewData?>,
    val restoreLinkPreview: suspend (String) -> Unit,
    val dispatch: (AndroidUiAction) -> Unit,
    val openPost: (String?) -> Unit,
)

/** ウィンドウごとに復元中の入力を保持し、同じログインの接続先に一度だけ渡す。 */
class StartupWindow<R : StartupConnection>(
    private val activity: Activity,
    private val sessions: StartupHost<R>,
    private val navigation: NavigationHistory,
    private val homeScroll: HomeScrollState,
    private val entries: ActivityEntryStore,
    private val retainedInputs: StartupWindowInputs,
    private val readSavedDraft: (ShareAccount, String) -> SavedStartupDraft,
    private val readSavedPreview: (ShareAccount, String) -> PreviewData?,
) {
    private var latestInputs: StartupInputStore? = null

    @Composable
    fun rememberSession(
        scope: CoroutineScope,
        networkLifecycle: NetworkLifecycleObserver,
        initialRestore: Deferred<Pair<RestoreProgress, Deferred<R?>>>,
        onReset: () -> Unit,
        onWaiting: (onReconnect: Boolean) -> Unit,
        onConnected: (R) -> Unit,
    ): StartupSessionStore<StartupSnapshot, R> {
        val sessionStore = remember(sessions) {
            val source = StartupSessionBinding(activity, sessions, networkLifecycle, initialRestore) { before, next ->
                val cached = next.cache
                val running = next.running
                val account = running?.session?.config?.let { ShareAccount(it.apiBaseUrl, it.userId) } ?: cached?.account
                val previousCache = before.cache
                val clear = (previousCache != null && previousCache.channels !== cached?.channels) ||
                    (before.running != null && running == null) ||
                    (before.phase != next.phase && (next.phase == StartupPhase.SigningIn ||
                        next.phase == StartupPhase.Waiting && !next.failure.retry))
                if (clear) {
                    if (before.running == null && latestInputs?.state?.value?.pending?.any { it is StartupAction.Send } == true) {
                        Toast.makeText(activity, activity.appText("android.message.pendingNotSent"),
                            Toast.LENGTH_LONG).show()
                    }
                    onReset()
                    retainedInputs.clearPending()
                    navigation.reset(topPage(navigation.current.path).path())
                    homeScroll.clear()
                    entries.dispatch(ActivityEntryIntent.Reset(keepRequest = before.running == null))
                }
                if (account != null) navigation.bindAccount(account)
                if (next.phase == StartupPhase.Waiting) onWaiting(next.failure.onReconnect)
                if (running != null && running !== before.running) {
                    if (topPage(navigation.current.path) == TopPage.Search && cached != null) {
                        latestInputs?.forAccount(cached.account)?.searchRoute?.let(navigation::replace)
                    }
                    onConnected(running)
                }
            }
            StartupSessionStore(scope, source)
        }
        DisposableEffect(sessionStore) { onDispose { sessionStore.close() } }
        return sessionStore
    }

    @Composable
    fun rememberInputs(
        scope: CoroutineScope, sessionStore: StartupSessionStore<StartupSnapshot, R>, sessionState: WindowSession<R>,
        entry: ActivityEntryState,
    ): StartupInputBinding {
        val startupChannels = sessionState.cache?.channels
        val startupAccount = sessionState.cache?.account
        val cachedLinkPreviews = remember(startupChannels) { mutableStateMapOf<String, PreviewData?>() }
        val previews = remember(startupChannels) {
            val account = startupAccount
            StartupLinkPreviews(cachedLinkPreviews) { url ->
                withContext(Dispatchers.IO) { readSavedPreview(requireNotNull(account), url) }
            }
        }
        val restoreLinkPreview = remember(previews, sessionState.visible, navigation.visitId) {
            val visit = navigation.visitId
            val restore: suspend (String) -> Unit = { url ->
                previews.restore(url) {
                    val latest = sessionStore.state.value
                    val cache = latest.cache
                    latest.visible && latest.running == null && navigation.visitId == visit &&
                        cache != null && cache.channels === startupChannels && sessions.acceptsStartupCache(cache.attempt)
                }
            }
            restore
        }
        val startupPage = topPage(navigation.current.path)
        val startupChannelId = navigation.channelId?.takeIf(String::isNotBlank)
        val inputTarget = StartupInputTarget(navigation.visitId, navigation.revision, startupPage, startupChannelId, navigation.thread)
        val inputStore = remember(startupChannels) {
            val snapshot = startupChannels
            val account = startupAccount
            val initial = sessionState.cache?.let { retainedInputs.forLogin(it.account, it.attempt.identity) } ?: StartupInputs()
            StartupInputStore(scope, account, object : StartupInputActions {
                override suspend fun readDraft(channel: String) = withContext(Dispatchers.IO) {
                    val owner = requireNotNull(account)
                    if (snapshot?.initialIndex?.channels?.containsKey(channel) != true)
                        return@withContext SavedStartupDraft("", null)
                    readSavedDraft(owner, channel)
                }

                override fun current(target: StartupInputTarget) =
                    sessionStore.state.value.running == null && sessionStore.state.value.visible &&
                        navigation.visible && navigation.visitId == target.visit &&
                        navigation.thread == target.thread && sessionStore.state.value.cache?.channels === snapshot &&
                        sessionStore.state.value.cache?.let { sessions.acceptsStartupCache(it.attempt) } != false

                override fun canQueue(channel: String) = !sessionStore.state.value.failure.onReconnect &&
                    snapshot?.initialIndex?.channels?.containsKey(channel) == true

                override fun navigate(action: AndroidUiAction) {
                    when (action) {
                        is AndroidUiAction.Navigate -> navigation.navigate(action.page.path())
                        is AndroidUiAction.OpenNotification -> if (account != null && snapshot?.canOpenNotification(action.path) == true) {
                            val phase = sessionStore.state.value.phase
                            entries.receive(LaunchRequest(account, action.path, phase),
                                navigation.startupLocation.takeIf { phase == StartupPhase.Waiting }, latestInputs)
                        }
                        is AndroidUiAction.OpenChannel -> if (snapshot?.initialIndex?.channels?.containsKey(action.id) == true) {
                            navigation.navigate("/channels/${action.id.encodeURLParameter()}")
                        }
                        is AndroidUiAction.OpenChannelThread -> if (snapshot?.initialIndex?.channels?.containsKey(action.channelId) == true) {
                            navigation.openChannelThread(action.channelId, action.threadId)
                        }
                        is AndroidUiAction.OpenThread -> if (navigation.channelId in snapshot?.initialIndex?.channels.orEmpty()) {
                            navigation.thread = action.id
                        }
                        AndroidUiAction.Back -> entries.backFromStartup(navigation, account)
                        else -> Unit
                    }
                }

                override fun unavailable() {
                    activity.startupUnavailable(sessionStore.state.value.phase == StartupPhase.Restoring)
                }
            }, initial)
        }
        DisposableEffect(inputStore) {
            val cache = sessionState.cache
            if (cache != null) retainedInputs.clearPending()
            onDispose {
                if (activity.isChangingConfigurations && cache != null && sessions.acceptsStartupCache(cache.attempt)) {
                    retainedInputs.retain(cache.account, cache.attempt.identity, inputStore.state.value)
                }
                inputStore.close()
            }
        }
        val accepting = sessionState.running == null && entry.opening(sessionState) == null &&
            navigation.visible && sessionState.visible
        SideEffect {
            latestInputs = inputStore
            inputStore.dispatch(StartupInputIntent.Display(inputTarget.takeIf { accepting }))
        }
        val inputs by key(inputStore) { inputStore.state.collectAsState() }
        val draft = when (startupPage) {
            TopPage.Channels -> (startupChannelId?.let(inputs::draft) ?: InputState())
                .copy(canSend = !sessionState.failure.onReconnect && startupChannelId in startupChannels?.initialIndex?.channels.orEmpty())
            TopPage.Bubble -> inputs.bubble
            else -> InputState()
        }
        val request = entry.request
        val dispatch: (AndroidUiAction) -> Unit = { action ->
            entries.dispatchFromCache(entry, inputStore, navigation, StartupInputIntent.Action(inputTarget, action))
        }
        return StartupInputBinding(inputStore, inputTarget, inputs, draft, cachedLinkPreviews, restoreLinkPreview, dispatch) { id ->
            val latest = sessionStore.state.value
            val cache = latest.cache
            if (startupAccount != null && latest.running == null && latest.visible &&
                cache != null && cache.channels === startupChannels && sessions.acceptsStartupCache(cache.attempt) &&
                navigation.visitId == inputTarget.visit && entries.state.value.revision == entry.revision) {
                if (id != null) inputStore.dispatch(StartupInputIntent.NewDestination(checkingNotification = false))
                entries.dispatch(ActivityEntryIntent.Post(request, startupAccount, id))
            }
        }
    }
}
