package zoo.android

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.encodedPath
import io.ktor.http.headersOf
import kotlin.test.*
import kotlinx.coroutines.*
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import zoo.*
import zoo.android.phone.AndroidPhoneHost
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP")
class ListBindingTest {
    @get:Rule val ui = createEmptyComposeRule()

    private inner class Window(
        private val synchronize: Boolean = false, realFolders: Boolean = false, savedDirectory: Boolean = true,
        private val unavailable: String? = null,
        private val onDisplay: Window.(AndroidScreen.Channels) -> Unit = {},
    ) : AutoCloseable {
        private val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val sent = CompletableDeferred<Unit>()
        val reply = CompletableDeferred<Unit>()
        val directory = CompletableDeferred<Unit>()
        val order = CompletableDeferred<Unit>()
        private val topics = CompletableDeferred<Unit>()
        private val http = HttpClient(MockEngine { request ->
            val path = request.url.encodedPath
            if (path == "/api/workspace/theme-topics") {
                topics.await()
                if (unavailable == "folders") return@MockEngine respond("{}", io.ktor.http.HttpStatusCode.ServiceUnavailable)
                return@MockEngine respond("""{"topics":[]}""")
            }
            if (synchronize && path == "/api/channel-pins") {
                order.await()
                if (unavailable == "pins") return@MockEngine respond("{}", io.ktor.http.HttpStatusCode.ServiceUnavailable)
                return@MockEngine respond("""{"version":2,"pins":[]}""")
            }
            if (synchronize && path.startsWith("/api/shapes/")) {
                if (request.url.parameters["live"] == "true" || request.url.parameters["live_sse"] == "true") awaitCancellation()
                directory.await()
                val rows = when (path.substringAfterLast('/')) {
                    "channels" -> listOf(obj("id" to "c", "channel_name" to "開発部"), channels.last())
                    "channel_users" -> members
                    "users" -> users
                    else -> awaitCancellation()
                }
                val updates = rows.joinToString(",") { """{"key":"${it.text("id")}","value":$it,"headers":{"operation":"insert"}}""" }
                return@MockEngine respond("""[$updates,{"headers":{"control":"up-to-date"}}]""", headers = headersOf(
                    "electric-handle" to listOf("first"), "electric-offset" to listOf("1_0"),
                    "electric-cursor" to listOf("1"), "electric-schema" to listOf("{}"),
                    "content-type" to listOf("application/json"),
                ))
            }
            if (request.url.encodedPath == "/api/threads/root") {
                val old = sent.complete(Unit)
                if (old) reply.await()
                val participant = if (old) "old" else "current"
                return@MockEngine respond(
                    """{"data":{"id":"root","channel_id":"c","participants":[{"id":"$participant","user_name":"$participant"}]}}""",
                    headers = headersOf("content-type", "application/json"))
            }
            if (request.url.encodedPath != "/api/channels" || request.method.value != "POST") awaitCancellation()
            sent.complete(Unit)
            reply.await()
            respond("""{"data":{"id":"created"}}""", headers = headersOf("content-type", "application/json"))
        })
        private val config = zoo.Config("https://list.test", "/api/shapes", "me", false, txidMode = "none")
        private val platform = testAndroidPlatform(activity.get(), http, config).apply { online(true) }
        private val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
            override suspend fun readCache(key: String) = if (savedDirectory) platform.readCache(key) else null
            override val startupPins = ChannelPinState(listOf("c"), 1).takeIf { synchronize }
        }
        private val channels = listOf(obj("id" to "c", "channel_name" to "開発"),
            obj("id" to "other", "channel_name" to "広報"))
        private val users = listOf(obj("id" to "me", "user_name" to "me"),
            obj("id" to "peer", "user_name" to "alice"), obj("id" to "bot", "user_name" to "robot",
                "is_bot" to true, "bot_dm_enabled" to true))
        private val members = listOf(obj("id" to "m", "channel_id" to "c", "user_id" to "me"),
            obj("id" to "m2", "channel_id" to "other", "user_id" to "me"))
        val repo = Repository(config, transport, http, scope, synchronize = synchronize,
            initialChannels = if (savedDirectory) channels else emptyList(),
            initialUsers = if (savedDirectory) users else emptyList(),
            initialMembers = if (savedDirectory) members else emptyList())
        private val session = Session(repo, scope, platform.env,
            initialReadPositions = mapOf("c" to ChannelReadPosition(1L, true)),
            initialJoinedThreads = listOf(JoinedThread("root", "c", "進捗", 3)))
        private val phone = AndroidPhoneHost(activity.get(), session, http) {}
        val navigation = NavigationHistory("/")
        val state = ConnectedScreenState(session, platform, phone.controller, navigation = navigation)
        val filter = mutableStateOf(ChannelListFilter.All)
        private val data = ListData(SearchControls(state.search.results), SearchPreviewLinks(),
            { emptyList() }, { emptyMap() }, { emptyList() })
        lateinit var binding: ListBinding
        private val savedTopics = TopicRegistry(listOf(ThemeTopic("開", "前のフォルダ")))
        private val foldersReady = DisplaySources(savedTopics, savedTopics)
        val topicsCleared get() = platform.folders.registry.value?.topics?.isEmpty() == true
        fun clearTopics() { topics.complete(Unit) }

        init {
            val registry = if (realFolders) {
                runBlocking { platform.folders.registry.publish(savedTopics, reusable = true) }
                ThemeTopicRegistry(scope, session.api, platform.folders, kotlinx.coroutines.flow.MutableStateFlow(0L))
            } else null
            if (synchronize) scope.launch {
                try { state.channelWindow.refreshPins() }
                catch (failure: ApiException) { if (unavailable != "pins" || failure.status != 503) throw failure }
            }
            activity.get().setContent {
                val env = navigation.environment(platform.env)
                val folders = if (registry == null) foldersReady else rememberThemeTopics(registry, env)
                val lists = rememberListBinding(session, platform, state, data, env, env.visible, null,
                    folders, filter, emptyList(), emptyMap(), null, "", emptyList(), false, null, false, null, false)
                DisposableEffect(lists.retain) {
                    val release = lists.retain()
                    onDispose { release() }
                }
                SideEffect {
                    binding = lists
                    onDisplay(lists.channels)
                }
            }
            ui.waitForIdle()
        }

        fun act(action: AndroidUiAction) = ui.runOnIdle {
            assertTrue(binding.dispatch(action, binding.overlay ?: binding.channels))
        }

        fun renameChannel(id: String = "c") = scope.launch {
            repo.channels.write(session.api, "/api/channels/$id", "PATCH", row = obj("id" to id, "channel_name" to "開発部"))
        }

        fun archiveChannel() = scope.launch {
            repo.channels.write(session.api, "/api/channels/c", "PATCH",
                row = obj("id" to "c", "channel_name" to "開発", "archive_at" to "2026-01-01T00:00:00Z"))
        }

        fun awaitThread() = ui.waitUntil(5_000) {
            ui.waitForIdle()
            binding.channels.sections.any { it.channels.any { row -> row.threads.singleOrNull()?.id == "root" } }
        }

        fun openThread() = ui.runOnIdle {
            navigation.openChannelThread("c", "root")
            state.overlay = "thread-members"
            scope.launch { state.channelWindow.loadThread("root") }
        }

        fun awaitDirectory(predicate: (AndroidScreen.Directory) -> Boolean) {
            ui.waitUntil(5_000) {
                ui.waitForIdle()
                (binding.overlay as? AndroidScreen.Directory)?.let(predicate) == true
            }
        }

        override fun close() {
            activity.pause().stop().destroy()
            state.close()
            phone.close()
            scope.cancel()
            http.close()
        }
    }

    @Test fun cachedSortingWithoutSavedRoomsCannotBlockOrResortTheFirstDirectory() {
        for (unavailable in listOf("pins", "folders")) {
            val shown = mutableListOf<AndroidScreen.Channels>()
            Window(synchronize = true, realFolders = true, savedDirectory = false, unavailable = unavailable) { screen ->
                if (screen.sections.any { section -> section.channels.any { it.id == "c" } }) shown += screen
            }.use { window ->
                window.directory.complete(Unit)
                ui.waitUntil(5_000) { ui.waitForIdle(); window.repo.directory.value.ready }
                ui.waitForIdle()
                assertTrue(shown.isEmpty())
                window.order.complete(Unit)
                window.clearTopics()
                ui.waitUntil(5_000) { ui.waitForIdle(); shown.isNotEmpty() }
                assertTrue(shown.all { screen ->
                    screen.themeTopics.isEmpty() &&
                        screen.sections.none { it.kind == ChannelSectionKind.Pinned && it.channels.isNotEmpty() }
                })
            }
        }
    }

    @Test fun foldersAndTheFinalChannelOrderAppearTogetherInEitherOrder() {
        for (topicsFirst in listOf(true, false)) {
            val frames = mutableListOf<Pair<String?, String?>>()
            Window(synchronize = true, realFolders = true) { screen ->
                val title = screen.sections.firstNotNullOfOrNull { group -> group.channels.find { it.id == "c" }?.title }
                frames += title to screen.themeTopics.singleOrNull()?.name
            }.use { window ->
                val before = "開発" to "前のフォルダ"
                val after = "開発部" to null
                ui.waitUntil(5_000) { ui.waitForIdle(); frames.lastOrNull() == before }
                if (topicsFirst) {
                    window.clearTopics()
                    ui.waitUntil(5_000) { ui.waitForIdle(); window.topicsCleared }
                }
                ui.waitForIdle()
                window.directory.complete(Unit)
                window.order.complete(Unit)
                ui.waitUntil(5_000) {
                    ui.waitForIdle()
                    window.repo.directory.value.byId["c"]?.text("channel_name") == "開発部" &&
                        window.state.channelWindow.pins.isEmpty()
                }
                if (!topicsFirst) ui.runOnIdle { window.clearTopics() }
                ui.waitUntil(5_000) { ui.waitForIdle(); frames.lastOrNull() == after }
                assertEquals(listOf(before, after), frames.dropWhile { it.first == null }.distinct())
            }
        }
    }

    @Test fun sidebarChangesTheRoomAndTheConfirmedEmptyPinOrderTogether() {
        for (orderFirst in listOf(true, false)) {
            val frames = mutableListOf<Pair<String?, Boolean>>()
            Window(synchronize = true) { screen ->
                val title = screen.sections.firstNotNullOfOrNull { group -> group.channels.find { it.id == "c" }?.title }
                val pinned = screen.sections.any { it.kind == ChannelSectionKind.Pinned && it.channels.any { row -> row.id == "c" } }
                frames += title to pinned
            }.use { window ->
                val old = "開発" to true
                val fresh = "開発部" to false
                ui.waitUntil(5_000) { ui.waitForIdle(); frames.lastOrNull() == old }
                if (orderFirst) {
                    window.order.complete(Unit)
                    ui.waitUntil(5_000) { ui.waitForIdle(); window.state.channelWindow.pins.isEmpty() }
                } else {
                    window.directory.complete(Unit)
                    ui.waitUntil(5_000) { ui.waitForIdle(); window.repo.directory.value.byId["c"]?.text("channel_name") == "開発部" }
                }
                ui.waitForIdle()
                window.directory.complete(Unit)
                window.order.complete(Unit)
                ui.waitUntil(5_000) { ui.waitForIdle(); frames.lastOrNull() == fresh }
                assertEquals(listOf(old, fresh), frames.dropWhile { it.first == null }.distinct())
            }
        }
    }

    @Test fun sidebarKeepsTheChannelVisibleWhilePreparingItsNewName() {
        val titles = mutableListOf<String?>()
        Window { screen ->
            titles += screen.sections.firstNotNullOfOrNull { section -> section.channels.find { it.id == "c" }?.title }
        }.use { window ->
            ui.waitUntil(5_000) { ui.waitForIdle(); titles.lastOrNull() == "開発" }
            ui.runOnIdle { window.renameChannel() }
            ui.waitUntil(5_000) { ui.waitForIdle(); titles.lastOrNull() == "開発部" }
            assertEquals(listOf("開発", "開発部"), titles.dropWhile { it == null }.distinct())
        }
    }

    @Test fun sidebarOpensAVisibleThreadWhileAnotherChannelIsBeingRenamed() {
        Window().use { window ->
            window.awaitThread()
            ui.mainClock.autoAdvance = false
            ui.runOnIdle { window.renameChannel("other") }
            ui.waitUntil(5_000) { window.repo.channels.displayRows.value.any { it.text("channel_name") == "開発部" } }
            window.act(AndroidUiAction.OpenChannelThread("c", "root"))
            assertEquals("root", window.navigation.thread)
        }
    }

    @Test fun sidebarDropsOnlyTheArchivedChannelBeforeReplacementRowsAreReady() {
        val frames = mutableListOf<List<String>>()
        Window { screen ->
            if (repo.channels.displayRows.value.any { it.text("id") == "c" && it.present("archive_at") }) {
                frames += screen.sections.flatMap { it.channels }.filterNot { it.direct }.map { it.id }
            }
        }.use { window ->
            window.awaitThread()
            ui.runOnIdle { window.archiveChannel() }
            ui.waitUntil(5_000) { ui.waitForIdle(); frames.lastOrNull() == listOf("other") }
            assertEquals(listOf(listOf("other")), frames.distinct())
        }
    }

    @Test fun sidebarRoutesTheSelectedThreadButRejectsHiddenAndRevokedRows() {
        Window().use { window ->
            window.awaitThread()
            val action = AndroidUiAction.OpenChannelThread("c", "root")
            ui.runOnIdle {
                val binding = window.binding
                binding.filter.value = ChannelListFilter.Unread
                assertEquals(ChannelListFilter.Unread, window.filter.value)
                binding.filter.value = ChannelListFilter.JoinedThreads
                assertEquals(ChannelListFilter.JoinedThreads, window.filter.value)
                window.navigation.visible = false
                binding.dispatch(action, binding.channels)
                assertNull(window.navigation.channelId)
            }
            ui.runOnIdle { window.navigation.visible = true }
            window.act(action)
            ui.runOnIdle {
                assertEquals("root", window.navigation.thread)
                window.navigation.back()
            }
            val previous = ui.runOnIdle { window.binding }
            runBlocking { window.repo.invalidateChannel("c") }
            ui.runOnIdle {
                assertFalse(window.binding.channels.sections.any { section -> section.channels.any { it.id == "c" } })
                previous.dispatch(action, previous.channels)
                assertNull(window.navigation.channelId)
            }
        }
    }

    @Test fun delayedCreationDoesNotDismissAnotherVisitToTheSameEditor() {
        Window().use { window ->
            window.act(AndroidUiAction.CreateChannel)
            window.act(AndroidUiAction.ChannelNameChanged("開発中"))
            val previous = ui.runOnIdle { window.binding }
            window.act(AndroidUiAction.SubmitChannel)
            ui.waitUntil(5_000) { window.sent.isCompleted }
            ui.runOnIdle { window.state.overlay = null }
            window.act(AndroidUiAction.CreateChannel)
            window.act(AndroidUiAction.ChannelNameChanged("開発中"))
            ui.runOnIdle {
                previous.dispatch(AndroidUiAction.ChannelNameChanged("古い操作"), checkNotNull(previous.overlay))
                window.reply.complete(Unit)
            }
            ui.waitUntil(5_000) { ui.waitForIdle(); !window.state.saving }
            ui.runOnIdle {
                val editor = assertIs<AndroidScreen.EditChannel>(window.binding.overlay)
                assertEquals("開発中", editor.name)
                assertTrue(editor.canSubmit)
                assertNull(editor.saveError)
            }
        }
    }

    @Test fun creationDoesNotDiscardTextEditedWhileWaitingForTheResponse() {
        Window().use { window ->
            window.act(AndroidUiAction.CreateChannel)
            window.act(AndroidUiAction.ChannelNameChanged("開発"))
            window.act(AndroidUiAction.SubmitChannel)
            ui.waitUntil(5_000) { window.sent.isCompleted }
            window.act(AndroidUiAction.ChannelDescriptionChanged("送信後の追記"))
            window.reply.complete(Unit)
            ui.waitUntil(5_000) { ui.waitForIdle(); !window.state.saving }
            ui.runOnIdle {
                val editor = assertIs<AndroidScreen.EditChannel>(window.binding.overlay)
                assertEquals("送信後の追記", editor.description)
                assertTrue(editor.canSubmit)
            }
        }
    }

    @Test fun aThreadIdFromAnotherRoomCannotReuseParticipantsOrRestoreThemAfterRevocation() {
        Window().use { window ->
            window.reply.complete(Unit)
            window.openThread()
            window.awaitDirectory { it.scopeId == "root" && it.results.singleOrNull()?.id == "old" }
            ui.runOnIdle {
                window.state.overlay = null
                window.navigation.back()
                window.navigation.openChannelThread("other", "root")
                assertTrue(window.state.channelWindow.threadDetails.isEmpty())
                window.navigation.back()
                window.navigation.openChannelThread("c", "root")
                assertEquals("root", window.state.channelWindow.threadDetails.text("id"))
            }
            runBlocking { window.repo.invalidateChannel("c") }
            ui.runOnIdle { assertTrue(window.state.channelWindow.threadDetails.isEmpty()) }
        }
    }

    @Test fun lateParticipantsCannotOverwriteAReopenedThreadWithTheSameId() {
        Window().use { window ->
            val old = window.openThread()
            ui.waitUntil(5_000) { window.sent.isCompleted }
            ui.runOnIdle {
                window.state.overlay = null
                window.navigation.back()
            }
            window.openThread()
            window.awaitDirectory { it.scopeId == "root" && it.results.singleOrNull()?.id == "current" }
            window.reply.complete(Unit)
            ui.waitUntil(5_000) { ui.waitForIdle(); old.isCompleted }
            ui.runOnIdle {
                assertEquals("current", window.state.channelWindow.threadDetails.array("participants").rows().single().text("id"))
                assertEquals("current", (window.binding.overlay as AndroidScreen.Directory).results.single().id)
            }
        }
    }

    @Test fun encryptedDirectoryExcludesBotsAndSelfAndIgnoresPreviousQueryResults() {
        Window().use { window ->
            window.act(AndroidUiAction.CreateDm)
            window.awaitDirectory { it.results.size == 3 }
            window.act(AndroidUiAction.Search("@alice"))
            window.awaitDirectory { it.results.singleOrNull()?.id == "peer" }
            window.act(AndroidUiAction.SelectResult("bot"))
            ui.runOnIdle { assertTrue(window.state.channelWindow.dmTargets.isEmpty()) }
            window.act(AndroidUiAction.SelectResult("peer"))
            window.awaitDirectory { it.canSubmit }
            window.act(AndroidUiAction.OpenSetting("encrypted-dm"))
            window.act(AndroidUiAction.Search(""))
            window.awaitDirectory { it.encryption == true && it.results.singleOrNull()?.selected == true }
            ui.runOnIdle { assertEquals(setOf("peer"), window.state.channelWindow.dmTargets) }
        }
    }
}
