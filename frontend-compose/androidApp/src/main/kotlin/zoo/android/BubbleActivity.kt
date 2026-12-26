package zoo.android

import android.os.Build
import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.*
import androidx.compose.foundation.isSystemInDarkTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.combine
import zoo.android.ui.*
import zoo.Row
import zoo.text

private const val HASHTAG_CHANNEL = "zoo.android.hashtagChannel"

internal fun ConversationTarget.canOpenBubble(
    channels: List<Row>,
    members: List<Row>,
    userId: String,
    fromHashtag: Boolean,
): Boolean {
    val row = channels.firstOrNull { it.text("id") == channel } ?: return false
    val joined = members.any { it.text("channel_id") == channel && it.text("user_id") == userId }
    return if (fromHashtag) row.canOpenHashtag(joined) else joined
}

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
        val network = NetworkLifecycleObserver()
        lifecycle.addObserver(network)
        sessions.attach(screen, calls = false)
        val unbind = network.bind(network.reconnectRevision) { visible, returning, resumed ->
            navigation.visible = visible
            sessions.update(screen, visible, returning, resumed)
        }
        detach = {
            unbind()
            sessions.detach(screen)
        }
        val prefs = getSharedPreferences("preferences", MODE_PRIVATE)
        val translator = AppTranslator(this)
        setContent {
            val systemDark = isSystemInDarkTheme()
            var ready by remember { mutableStateOf<RunningSession?>(null) }
            LaunchedEffect(target) {
                observeBubbleSession(::finish) {
                    val running = sessions.restore().second.await() ?: return@observeBubbleSession finish()
                    if (ConversationTarget.from(this@BubbleActivity, intent) != source) return@observeBubbleSession finish()
                    val repo = running.session.repo
                    combine(repo.channels.connectionRows, repo.members.connectionRows, sessions.active) { channels, members, active ->
                        when {
                            active !== running -> false
                            channels == null || members == null -> null
                            else -> target.canOpenBubble(channels, members, running.session.config.userId, linked != null)
                        }
                    }.collect { allowed ->
                        if (allowed == false) {
                            ready = null
                            finish()
                        } else if (allowed == true) ready = running
                    }
                }
            }
            val current = ready
            if (current == null) {
                CompositionLocalProvider(
                    LocalConversationWindow provides true,
                    LocalAndroidTranslation provides { key, args -> translator.t(key, *args) },
                ) {
                    AndroidScreens(AndroidScreen.OpeningConversation(target.id, "Zoo", true),
                        androidDark(androidTheme(prefs), systemDark), navigation.visible,
                        dispatch = { if (it == AndroidUiAction.Back) finish() },
                        language = androidLanguage(prefs, deviceLanguageTags(this))) { _, _ -> }
                }
                return@setContent
            }
            val session = current.session
            LaunchedEffect(current, systemDark) {
                current.platform.systemDark(systemDark)
                session.update(current.platform.env)
            }
            CompositionLocalProvider(
                LocalConversationWindow provides true,
                LocalActivityActions provides screen,
                LocalAndroidTranslation provides { key, args -> session.t(key, *args) },
                LocalEmbedPolicy provides rememberEmbedPolicy(session.previews.embedPolicy, session.config.apiBaseUrl),
            ) {
                ConnectedScreens(session, current.platform, current.phone.controller, current.registry,
                    enableNotifications = {}, background = ::finish, navigation = navigation,
                    // 通知のバブルは元の会話に固定し、リンク先の閲覧可否は新しい画面で確認する。
                    openBubbleChannel = { id -> startActivity(source.intent(this@BubbleActivity).putExtra(HASHTAG_CHANNEL, id)) },
                    homeScroll = remember { HomeScrollState() }, shareList = remember { ShareDestinationListState() })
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
