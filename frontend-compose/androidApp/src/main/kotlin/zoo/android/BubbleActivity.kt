package zoo.android

import android.os.Build
import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import zoo.android.ui.contentArrival
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.*
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.combine
import zoo.android.ui.*
import zoo.Row
import zoo.text
import zoo.present

private const val HASHTAG_CHANNEL = "zoo.android.hashtagChannel"

internal fun ConversationTarget.canOpenBubble(
    channels: List<Row>,
    members: List<Row>,
    userId: String,
    fromHashtag: Boolean,
): Boolean {
    val row = channels.firstOrNull { it.text("id") == channel && !it.present("deleted_at") } ?: return false
    val joined = members.any { it.text("channel_id") == channel && it.text("user_id") == userId }
    return if (fromHashtag) row.canOpenHashtag(joined) else joined
}

private class BubbleGrant(val running: RunningSession, val channels: List<Row>, val members: List<Row>)

/** The OS can recreate a bubble after process death, independently of MainActivity. */
class BubbleActivity : ConversationHostActivity() {
    private var detach: (() -> Unit)? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val source = ConversationTarget.from(this, intent)
        val linked = intent.getStringExtra(HASHTAG_CHANNEL)
        if (Build.VERSION.SDK_INT < 30 || source == null || (linked != null && !isCanonicalUuid(linked))) {
            finish()
            return
        }
        val target = if (linked == null) source else source.copy(channel = linked)
        enableEdgeToEdge()
        val sessions = (application as ZooApplication).sessions
        val navigation = target.navigation()
        val screen = ActivityActions(this, ::chooseFiles, ::requestRecentPhotos, { false }, ::saveFile,
            { throw CancellationException() }, { throw CancellationException() })
        screen.navigation = navigation
        val access = object : BubbleAccess<BubbleGrant> {
            private fun sameSource() = ConversationTarget.from(this@BubbleActivity, intent) == source

            override fun canRetain(session: BubbleGrant): Boolean {
                val running = session.running
                return sessions.active.value === running && !running.ended.isCompleted &&
                    target.channel !in running.session.repo.channelsWithoutAccess.value && sameSource()
            }

            override fun current(session: BubbleGrant): Boolean {
                val repo = session.running.session.repo
                return canRetain(session) && repo.channels.connectionRows.value === session.channels &&
                    repo.members.connectionRows.value === session.members
            }

            override suspend fun observe(emit: (BubbleGrant?) -> Unit) {
                try {
                    observeBubbleSession({ emit(null) }) {
                        val running = sessions.restore().second.await()
                        if (running == null || !sameSource()) return@observeBubbleSession emit(null)
                        val repo = running.session.repo
                        combine(repo.channels.connectionRows, repo.members.connectionRows, sessions.active,
                            repo.channelsWithoutAccess) { channels, members, active, denied ->
                            if (active !== running || target.channel in denied) null
                            else channels to members
                        }.collectLatest { snapshot ->
                            if (snapshot == null || !sameSource()) return@collectLatest emit(null)
                            val channels = snapshot.first ?: return@collectLatest
                            val members = snapshot.second ?: return@collectLatest
                            val allowed = withContext(Dispatchers.Default) {
                                target.canOpenBubble(channels, members, running.session.config.userId, linked != null)
                            }
                            if (repo.channels.connectionRows.value !== channels ||
                                repo.members.connectionRows.value !== members) return@collectLatest
                            emit(if (allowed) BubbleGrant(running, channels, members) else null)
                        }
                    }
                } catch (cancelled: CancellationException) {
                    currentCoroutineContext().ensureActive()
                    // The shared login ended while this window was still waiting for it.
                    emit(null)
                }
            }

            override fun open(channel: String) {
                if (isCanonicalUuid(channel)) {
                    startActivity(source.intent(this@BubbleActivity).putExtra(HASHTAG_CHANNEL, channel))
                }
            }
            override fun finish() = this@BubbleActivity.finish()
        }
        val store = BubbleStore(lifecycleScope, access)
        val network = NetworkLifecycleObserver()
        lifecycle.addObserver(network)
        sessions.attach(screen, calls = false)
        val unbind = network.bind(network.reconnectRevision) { visible, returning, resumed ->
            navigation.visible = visible
            sessions.update(screen, visible, returning, resumed)
            store.dispatch(BubbleIntent.Visibility(visible))
        }
        detach = {
            store.close()
            unbind()
            sessions.detach(screen)
        }
        val prefs = getSharedPreferences("preferences", MODE_PRIVATE)
        val translator = AppTranslator(this)
        setContent {
            val systemDark = isSystemInDarkTheme()
            val state by store.state.collectAsState()
            val visit = state.visit
            val back = { store.dispatch(BubbleIntent.Back(visit)) }
            // 再接続で参加者の応答を待つ間も、同じログインの入力欄と添付は破棄しない。
            val current = store.sessionForDisplay(state)?.running
            val reducedMotion = windowReducedMotion()
            Box(Modifier.fillMaxSize().contentArrival(current != null, enabled = !reducedMotion)) {
            if (current == null) {
                CompositionLocalProvider(
                    LocalConversationWindow provides true,
                    LocalReducedMotion provides reducedMotion,
                    LocalAndroidTranslation provides { key, args -> translator.t(key, *args) },
                ) {
                    AndroidScreens(AndroidScreen.OpeningConversation(target.id, "Zoo", true),
                        androidDark(androidTheme(prefs), systemDark), navigation.visible,
                        dispatch = { if (it == AndroidUiAction.Back) back() },
                        language = androidLanguage(prefs, deviceLanguageTags(this@BubbleActivity))) { _, _ -> }
                }
                return@Box
            }
            val session = current.session
            LaunchedEffect(current, systemDark) {
                current.platform.systemDark(systemDark)
                session.update(current.platform.env)
            }
            CompositionLocalProvider(
                LocalConversationWindow provides true,
                LocalReducedMotion provides reducedMotion,
                LocalActivityActions provides screen,
                LocalAndroidTranslation provides { key, args -> session.t(key, *args) },
                LocalEmbedPolicy provides rememberEmbedPolicy(session.previews.embedPolicy, session.config.apiBaseUrl),
            ) {
                ConnectedScreens(session, current.platform, current.phone.controller, current.registry,
                    reducedMotion = reducedMotion,
                    shortcut = ShareShortcut(::recordConversation),
                    enableNotifications = {}, background = back, navigation = navigation,
                    // 通知のバブルは元の会話に固定し、リンク先の閲覧可否は新しい画面で確認する。
                    openBubbleChannel = { id -> store.dispatch(BubbleIntent.Open(visit, id)) },
                    homeScroll = remember { HomeScrollState() }, shareList = remember { ShareDestinationListState() })
            }
            }
        }
    }

    override fun onDestroy() {
        cancelFileRequests()
        detach?.invoke()
        super.onDestroy()
    }
}

internal suspend fun observeBubbleSession(finish: () -> Unit, observe: suspend () -> Unit) {
    try {
        observe()
    } catch (cancelled: CancellationException) {
        // Configuration changes dispose the composition while the bubble stays open.
        throw cancelled
    } catch (_: Exception) {
        finish()
    }
}
