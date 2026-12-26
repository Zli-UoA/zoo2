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
import zoo.text

/** The OS can recreate a bubble after process death, independently of MainActivity. */
class BubbleActivity : ConversationHostActivity() {
    private var detach: (() -> Unit)? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val target = ConversationTarget.from(this, intent)
        if (Build.VERSION.SDK_INT < 30 || target == null) {
            finish()
            return
        }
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
                try {
                    val running = sessions.restore().second.await() ?: return@LaunchedEffect
                    if (ConversationTarget.from(this@BubbleActivity, intent) != target) return@LaunchedEffect
                    val repo = running.session.repo
                    combine(repo.channels.connectionRows, repo.members.connectionRows, sessions.active) { channels, members, active ->
                        when {
                            active !== running -> false
                            channels == null || members == null -> null
                            else -> channels.any { it.text("id") == target.channel } && members.any {
                                it.text("channel_id") == target.channel && it.text("user_id") == running.session.config.userId
                            }
                        }
                    }.collect { joined ->
                        if (joined == false) {
                            ready = null
                            finish()
                        } else if (joined == true) ready = running
                    }
                } catch (_: Exception) {
                    // A failed or superseded restore must never open a login form in a bubble.
                } finally {
                    finish()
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
