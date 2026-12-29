package zoo.android

import android.graphics.Bitmap
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.core.view.drawToBitmap
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.*
import io.ktor.http.*
import java.io.File
import kotlin.test.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import zoo.*
import zoo.android.ui.*

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "ja-rJP-w360dp-h760dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class AdminSettingsTest {
    @get:Rule val ui = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java)
    private val activity get() = controller.get()
    private val requests = java.util.concurrent.CopyOnWriteArrayList<String>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    private var blockRead: CompletableDeferred<Unit>? = null
    private var finishUpload = CompletableDeferred<Unit>()
    private var failPut = false
    private var conflictOnInstall = false
    private var failAdminRead = false
    private var denyAdminRead = false
    private var roleBody = """{"user_ids":["me","alice"],"protected_user_ids":["alice"]}"""
    private var appStatus = HttpStatusCode.OK
    private var appBody: String? = null
    private val started = CompletableDeferred<Unit>()
    private val http = HttpClient(MockEngine { request ->
        val key = "${request.method.value} ${request.url.encodedPath}"
        requests.add(key)
        if (key == "GET /api/apps") {
            if (appStatus != HttpStatusCode.OK) return@MockEngine respondError(appStatus)
            appBody?.let { return@MockEngine respond(it) }
        }
        if (denyAdminRead && key == "GET /api/users/admins") return@MockEngine respondError(HttpStatusCode.Forbidden)
        if (failAdminRead && key == "GET /api/users/admins") return@MockEngine respondError(HttpStatusCode.ServiceUnavailable)
        blockRead?.let {
            started.complete(Unit)
            it.await()
        }
        val body = when (key) {
            "GET /api/users/admins" -> roleBody
            "PATCH /api/users/me/admin" -> """{"is_admin":false}"""
            "GET /api/workspace/default-channels" -> """{"channel_ids":["1"],"channels":[{"id":"1","channel_name":"general"},{"id":"2","channel_name":"dev"}]}"""
            "PATCH /api/workspace/default-channels" -> {
                assertEquals("""{"channel_ids":["2"]}""", request.body.toByteArray().decodeToString())
                """{"channel_ids":["2"],"channels":[{"id":"2","channel_name":"renamed"}]}"""
            }
            "GET /api/workspace/app-settings" -> """{"unjoined_posts_enabled":true}"""
            "PATCH /api/workspace/app-settings" -> {
                assertEquals("""{"unjoined_posts_enabled":false}""", request.body.toByteArray().decodeToString())
                """{"unjoined_posts_enabled":false}"""
            }
            "PUT /api/home/settings" -> {
                assertEquals("""{"ltl_channel_pattern":"^group-"}""", request.body.toByteArray().decodeToString())
                "{}"
            }
            "POST /api/admin/slack-imports/archive/start" -> {
                assertEquals("""{"mappings":[{"slack_channel_id":"C1","action":"existing","channel_id":"destination"}]}""",
                    request.body.toByteArray().decodeToString())
                "{}"
            }
            "GET /api/home/settings" -> """{"can_manage":true,"ltl_channel_pattern":"^public-.*$"}"""
            "GET /api/integrations/status" -> """[{"id":"slack","name":"Slack","enabled":true,"configured":true,"worker_mode":"dedicated","queue":{"due":2,"capped":false}}]"""
            "POST /api/admin/slack-imports" -> """{"upload_url":"https://storage.test/export","upload_headers":{"content-type":"application/zip"},"import":{"id":"new","file_name":"new.zip","status":"uploading","created_at":"2026-12-02"}}"""
            "PUT /export" -> {
                assertEquals("zip", request.body.toByteArray().decodeToString())
                finishUpload.await()
                if (failPut) return@MockEngine respondError(HttpStatusCode.BadGateway)
                ""
            }
            "DELETE /api/admin/slack-imports/archive" -> return@MockEngine respondError(HttpStatusCode.Conflict)
            "DELETE /api/admin/slack-imports/new" -> """{"status":"cancelled"}"""
            "POST /api/admin/slack-imports/new/uploaded" -> "{}"
            "GET /api/admin/slack-imports" -> """{"imports":[{"id":"archive","file_name":"workspace.zip","status":"ready","created_at":"2026-12-01","analysis":{"user_count":2,"channels":[{"slack_channel_id":"C1","name":"dev","suggested_name":"dev","message_count":15,"members":2}]}}]}"""
            "GET /api/apps" -> """[{"id":"calendar","name":"Calendar","status":"pending","description":"予定を通知します","can_manage":true,"revision":7,"manifest":{"transport":"http","event_url":"https://calendar.test/events","redirect_uris":["https://calendar.test/auth","https://calendar.test/mobile"],"scopes":["messages:write.unjoined"]}}]"""
            "POST /api/apps/calendar/actions/install" -> {
                if (conflictOnInstall) return@MockEngine respondError(HttpStatusCode.Conflict)
                assertEquals("""{"revision":7}""", request.body.toByteArray().decodeToString())
                "{}"
            }
            "GET /api/workspace/theme-topics" -> """{"topics":[]}"""
            "PATCH /api/workspace/theme-topics" -> """{"topics":[{"prefix":"dev-","name":"開発"}]}"""
            else -> error(key)
        }
        respond(body, headers = headersOf(HttpHeaders.ContentType, "application/json"))
    })
    private lateinit var platform: AndroidPlatform
    private lateinit var app: Session
    private lateinit var registry: ThemeTopicRegistry

    @BeforeTest fun setup() {
        controller.setup()
        val config = zoo.Config("https://admin.test", "/api/shapes", "me", true)
        platform = testAndroidPlatform(activity, http, config)
        platform.online(true)
        val transport = object : Platform by platform {
            override suspend fun headers() = emptyMap<String, String>()
        }
        app = Session(Repository(config, transport, http, scope, synchronize = false), scope, platform.env)
        registry = ThemeTopicRegistry(scope, app.api, platform.folders, MutableStateFlow(0L))
    }

    @AfterTest fun close() {
        controller.pause().stop().destroy()
        scope.cancel()
        http.close()
    }

    private fun page(page: AdminPage) = AdminSettings(page, app, platform, registry, scope)

    @Test fun demotionBlocksStaleFormsAndProtectedUsersCannotBeRemoved() = runBlocking {
        val apps = page(AdminPage.Apps)
        assertTrue(app.refreshAdmins())
        apps.load()
        val selected = (apps.state.value.data as AdminDocument.Apps).apps.single()
        apps.dispatch(AdminIntent.ShowApp(selected))
        assertEquals(selected, apps.state.value.selectedApp)
        assertFailsWith<IllegalStateException> { app.changeAdmin("alice", false) }
        val managersOnly = obj("id" to "staff", "posting_policy" to "managers")
        assertTrue(app.forwardDestination(managersOnly, emptySet()))
        app.changeAdmin("me", false)
        assertFalse(app.forwardDestination(managersOnly, emptySet()))
        assertFalse(app.canAdminister)
        apps.dispatch(AdminIntent.App(selected, install = true))
        page(AdminPage.Integrations).load()
        assertEquals(listOf("GET /api/users/admins", "GET /api/apps", "PATCH /api/users/me/admin"), requests.toList())
    }

    @Test fun temporaryAdminReadFailurePreservesRolesButDenialRevokesBootstrapPermissions() = runBlocking {
        assertTrue(app.refreshAdmins())
        failAdminRead = true
        assertFalse(app.refreshAdmins())
        assertTrue(app.canAdminister)
        assertEquals(setOf("alice"), app.protectedAdmins)
        denyAdminRead = true
        assertFalse(app.refreshAdmins())
        assertFalse(app.canAdminister)
        assertTrue(app.admins.orEmpty().isEmpty() && app.protectedAdmins.isEmpty())
        page(AdminPage.Integrations).load()
        assertFalse("GET /api/integrations/status" in requests)
    }

    @Test fun rolePanelNeverCombinesNewPermissionsWithPreviousNamesOrTheOtherWayAround() {
        val model = page(AdminPage.Roles)
        fun names(name: String) = listOf(obj("id" to "alice", "display_name" to name, "user_name" to "alice"))
        val old = names("前回")
        val fresh = names("今回")
        var users by mutableStateOf(DisplaySources(current = old))
        runBlocking { assertTrue(app.refreshAdmins()) }
        val frames = java.util.concurrent.CopyOnWriteArrayList<Pair<String, Boolean>>()
        activity.setContent {
            val panel = rememberAdminPanel(model, app, true, platform, users, emptyList(), null, false)
            val data = panel.state
            val frame = data.people.singleOrNull()?.name.orEmpty() to ("alice" in data.roles?.admins.orEmpty())
            SideEffect {
                if ((frames.isNotEmpty() || frame.first.isNotEmpty()) && frames.lastOrNull() != frame) frames.add(frame)
            }
        }
        ui.waitUntil(5_000) { ui.waitForIdle(); frames.isNotEmpty() }
        ui.runOnIdle {
            app.update(app.env, reconnect = true)
            users = DisplaySources(saved = old)
        }
        roleBody = """{"user_ids":["me"],"protected_user_ids":[]}"""
        runBlocking { assertTrue(app.refreshAdmins()) }
        ui.waitForIdle()
        assertEquals(listOf("前回" to true), frames.toList())
        ui.runOnIdle { users = DisplaySources(saved = old, current = fresh) }
        ui.waitUntil(5_000) { ui.waitForIdle(); frames.lastOrNull() == "今回" to false }
        ui.runOnIdle {
            app.update(app.env, reconnect = true)
            users = DisplaySources(saved = fresh, current = emptyList())
        }
        failAdminRead = true
        runBlocking { assertFalse(app.refreshAdmins()) }
        ui.waitForIdle()
        assertEquals(listOf("前回" to true, "今回" to false), frames.toList())
        failAdminRead = false
        runBlocking { assertTrue(app.refreshAdmins()) }
        ui.waitUntil(5_000) { ui.waitForIdle(); frames.lastOrNull()?.first == "" }
        assertEquals(listOf("前回" to true, "今回" to false, "" to false), frames.toList())
    }

    @Test fun resumedSettingsRetryMissingRolesAndHiddenWindowSkipsDetailReads() {
        failAdminRead = true
        runBlocking { assertFalse(app.refreshAdmins()) }
        failAdminRead = false
        val state = object : SettingsWindow {
            override val navigation = NavigationHistory()
            override val feedScreenRevision = 0
            override var overlay: String? = null
            override var query = ""
            override fun navigateTab(page: TopPage) = error("No tab selection expected")
        }
        var visible by mutableStateOf(false)
        activity.setContent {
            ObserveAdminRole(app, state, "/settings", app.env.copy(visible = visible))
            SessionTranslation(app) {
                AdminRoute(AdminPage.Integrations, app, visible, platform, registry, null, emptyList(), emptyList(), {}) {}
            }
        }
        ui.waitForIdle()
        assertTrue(app.env.visible)
        assertNull(app.admins)
        assertEquals(1, requests.count { it == "GET /api/users/admins" })
        assertFalse("GET /api/integrations/status" in requests)
        ui.runOnIdle { visible = true }
        ui.waitUntil(5000) {
            ui.waitForIdle()
            app.admins != null && "GET /api/integrations/status" in requests
        }
        assertEquals(2, requests.count { it == "GET /api/users/admins" })
        assertTrue(app.canAdminister)
    }

    @Test fun startingNewUploadClearsPreviousActionErrorDuringAndAfterTransfer() = runBlocking {
        val model = page(AdminPage.Slack)
        model.load()
        val job = (model.state.value.data as AdminDocument.Slack).jobs.single()
        model.dispatch(AdminIntent.Cancel(job))
        withTimeout(5000) { model.state.first { !it.writing } }
        assertTrue("DELETE /api/admin/slack-imports/archive" in requests)
        assertEquals("common.errors.conflict", platform.slackUpload.error.value)
        platform.slackUpload.start(app) { finishUpload.await() }
        assertTrue(platform.slackUpload.running)
        assertNull(model.state.value.failure)
        assertNull(platform.slackUpload.error.value)
        finishUpload.complete(Unit)
        assertFalse(platform.slackUpload.running)
        page(AdminPage.Slack).load()
        assertNull(platform.slackUpload.error.value)
    }

    @Test fun reopenedUploadShowsHistoryAndSupportsRefreshCancellationAndRetry() {
        val uri = android.net.Uri.parse("content://documents/workspace.zip")
        val resolver = org.robolectric.Shadows.shadowOf(activity.contentResolver)
        resolver.setCursor(uri, org.robolectric.fakes.RoboCursor().apply {
            setResults(arrayOf(arrayOf<Any>("workspace.zip", 3L)))
        })
        resolver.registerInputStreamSupplier(uri) { "zip".byteInputStream() }
        var open by mutableStateOf(true)
        activity.setContent {
            if (open) SessionTranslation(app) {
                AdminRoute(AdminPage.Slack, app, true, platform, registry, null, emptyList(), emptyList(), {}) {}
            }
        }
        fun waitForRequest(key: String, count: Int = 1) {
            try {
                ui.waitUntil(5_000) {
                    ui.waitForIdle()
                    requests.count { it == key } == count
                }
            } catch (timeout: ComposeTimeoutException) {
                throw AssertionError("Expected $key ($count). Requests so far: $requests", timeout)
            }
        }
        val chooseFileLabel = app.t("slackImport.chooseFile")
        val enabledFilePicker = ui.onNode(hasText(chooseFileLabel) and isEnabled() and hasClickAction())
        fun uploadSelectedFile(failing: Boolean = false) {
            // 履歴の再読み込みや取り消しが終わり、画面でファイルを選べるようになってから選択結果を渡す。
            ui.waitUntil(5_000) { enabledFilePicker.isDisplayed() }
            ui.runOnIdle {
                failPut = failing
                platform.uploadSlackExport(app, uri)
            }
        }
        val history = "GET /api/admin/slack-imports"
        waitForRequest(history)
        uploadSelectedFile()
        waitForRequest("PUT /export")
        ui.runOnIdle { open = false }
        ui.waitForIdle()
        ui.runOnIdle { open = true }
        waitForRequest(history, 2)
        // リクエストを受け付けても、履歴の行が画面に反映されるまでは時間差がある。
        ui.waitUntil(5_000) { ui.onNodeWithText("workspace.zip").isDisplayed() }
        ui.onNodeWithText(app.t("slackImport.uploading")).assertIsDisplayed()
        ui.onNodeWithText("new.zip").assertIsDisplayed()
        ui.onNodeWithText(chooseFileLabel).assertIsNotEnabled()
        ui.onNodeWithText(app.t("slackImport.title")).assertIsNotEnabled()
        ui.onNodeWithContentDescription(app.t("attachments.retry")).performClick()
        waitForRequest(history, 3)
        val label = app.t("slackImport.cancel")
        // 再読み込みが終わるまで、アップロードの取り消しは無効。
        val cancelUpload = ui.onNode(hasText(label) and isEnabled() and hasClickAction())
        ui.waitUntil(5_000) { cancelUpload.isDisplayed() }
        cancelUpload.performClick()
        ui.onNode(hasText(label) and hasClickAction() and hasAnyAncestor(isDialog())).performClick()
        waitForRequest("DELETE /api/admin/slack-imports/new")
        ui.waitUntil(5000) { !platform.slackUpload.running }
        waitForRequest(history, 4)
        ui.onNodeWithText("new.zip").assertDoesNotExist()
        ui.onNodeWithText("workspace.zip").assertIsDisplayed()
        assertFalse(requests.any { it.endsWith("/uploaded") })
        ui.onNodeWithText(app.t("common.writeError")).assertDoesNotExist()
        finishUpload = CompletableDeferred<Unit>()
        uploadSelectedFile()
        waitForRequest("PUT /export", 2)
        ui.runOnIdle { open = false }
        ui.waitForIdle()
        finishUpload.complete(Unit)
        waitForRequest("POST /api/admin/slack-imports/new/uploaded")
        ui.waitUntil(5000) { !platform.slackUpload.running }
        assertEquals(4, requests.count { it == history })
        ui.runOnIdle { open = true }
        waitForRequest(history, 5)
        uploadSelectedFile(failing = true)
        waitForRequest(history, 6)
        ui.onNodeWithText(app.t("common.writeError")).assertIsDisplayed()
        assertEquals(1, requests.count { it.endsWith("/uploaded") })
    }

    @Test fun incompleteAdminResponsesKeepTheDocumentButDenialDropsEveryOpenCopy() = runBlocking {
        val left = page(AdminPage.Apps)
        val right = page(AdminPage.Apps)
        left.load()
        right.load()
        val document = left.state.value.data as AdminDocument.Apps
        val selected = document.apps.single()
        left.dispatch(AdminIntent.ShowApp(selected))
        right.dispatch(AdminIntent.ShowApp(selected))
        appStatus = HttpStatusCode.ServiceUnavailable
        left.load()
        assertEquals(document, left.state.value.data)
        appStatus = HttpStatusCode.OK
        appBody = "{}"
        left.load()
        assertEquals(document, left.state.value.data)
        appStatus = HttpStatusCode.Forbidden
        left.load()
        assertTrue(app.canAdminister)
        for (model in listOf(left, right)) {
            assertNull(model.state.value.data)
            assertNull(model.state.value.selectedApp)
            model.dispatch(AdminIntent.App(selected, install = true))
        }
        assertFalse(requests.any { it.startsWith("POST") })
        appStatus = HttpStatusCode.OK
        appBody = "[]"
        left.load()
        assertEquals(AdminDocument.Apps(emptyList()), left.state.value.data)
        assertNull(right.state.value.data)
    }

    @Test fun approvingAnAppKeepsTheListUntilTheFollowUpIsReady() = runBlocking {
        val model = page(AdminPage.Apps)
        model.load()
        val document = model.state.value.data as AdminDocument.Apps
        val selected = document.apps.single()
        model.dispatch(AdminIntent.ShowApp(selected))
        model.dispatch(AdminIntent.App(selected, install = true))
        val approved = withTimeout(5000) { model.state.first { !it.writing && it.revision > 0 } }
        assertEquals(document, approved.data)
        assertNull(approved.selectedApp)
        model.dispatch(AdminIntent.ShowApp(selected))
        model.dispatch(AdminIntent.App(selected, install = true))
        assertFalse(model.state.value.writing)
        assertEquals(1, requests.count { it.startsWith("POST") })
        appBody = "[]"
        model.load()
        assertEquals(AdminDocument.Apps(emptyList()), model.state.value.data)
    }

    @Test fun conflictRefreshesAdminListAndRetainsError() {
        conflictOnInstall = true
        activity.setContent {
            SessionTranslation(app) {
                AdminRoute(AdminPage.Apps, app, true, platform, registry, null, emptyList(), emptyList(), {}) {}
            }
        }
        ui.waitUntil(5000) { ui.onAllNodesWithText("Calendar").fetchSemanticsNodes().isNotEmpty() }
        ui.onNodeWithText("Calendar").performClick()
        ui.onNodeWithText(app.t("appConsole.install.approve", "revision" to "7")).performScrollTo().performClick()
        ui.waitUntil(5000) {
            ui.waitForIdle()
            requests.count { it == "GET /api/apps" } == 2
        }
        ui.onNodeWithText(app.t("common.errors.conflict")).assertIsDisplayed()
        assertEquals(listOf("GET /api/apps", "POST /api/apps/calendar/actions/install", "GET /api/apps"), requests.toList())
    }

    @Test fun manualRefreshDoesNotRepeatWhenSharedObserversResume() = runBlocking {
        assertTrue(app.refreshAdmins())
        for (entry in listOf(AdminPage.Roles, AdminPage.Topics)) {
            val model = page(entry)
            model.dispatch(AdminIntent.Refresh)
            model.load()
            model.load()
        }
        assertEquals(listOf("GET /api/users/admins", "GET /api/users/admins", "GET /api/workspace/theme-topics"), requests.toList())
    }

    @Test fun slowReadIsNotDuplicatedAndAnInactivePageDoesNotRead() = runBlocking {
        val model = page(AdminPage.Integrations)
        val gate = CompletableDeferred<Unit>()
        blockRead = gate
        val first = launch { model.load() }
        withTimeout(5000) { started.await() }
        model.load()
        assertEquals(1, requests.size)
        app.env = app.env.copy(visible = false)
        first.cancelAndJoin()
        gate.complete(Unit)
        model.load()
        assertNull(model.state.value.data)
        assertEquals(1, requests.size)
        app.env = app.env.copy(visible = true)
        model.load()
        assertEquals("Slack", (model.state.value.data as AdminDocument.Integrations).items.single().name)
        assertEquals(2, requests.size)
    }

    @Test fun reentryCanFinishBeforeACancelledReadReturns() = runBlocking {
        val blocked = CompletableDeferred<Unit>()
        val access = object : AdminAccess {
            var reads = 0
            override suspend fun read(page: AdminPage, manual: Boolean): AdminDocument {
                if (++reads == 1) {
                    withContext(NonCancellable) { blocked.await() }
                    return AdminDocument.Posting(false)
                }
                return AdminDocument.Posting(true)
            }
            override suspend fun write(change: AdminWrite) = error("unexpected write")
        }
        val model = AdminSettings(AdminPage.Posting, app, platform, registry, scope, access)
        val old = launch(start = CoroutineStart.UNDISPATCHED) { model.load() }
        old.cancel()
        try {
            model.load()
            assertEquals(AdminDocument.Posting(true), model.state.value.data)
            assertFalse(model.state.value.loading)
        } finally {
            blocked.complete(Unit)
            old.join()
        }
        assertEquals(AdminDocument.Posting(true), model.state.value.data)
        assertNull(model.state.value.failure)
    }

    @Test fun defaultChannelsWriteOnceAndReplaceDraftWithServerResponse() = runBlocking {
        val model = page(AdminPage.Defaults)
        model.load()
        model.dispatch(AdminIntent.CheckChannel("missing", true))
        model.dispatch(AdminIntent.CheckChannel("1", false))
        model.dispatch(AdminIntent.CheckChannel("2", true))
        val gate = CompletableDeferred<Unit>()
        blockRead = gate
        model.dispatch(AdminIntent.Save)
        withTimeout(5000) { started.await() }
        model.dispatch(AdminIntent.Save)
        model.dispatch(AdminIntent.CheckChannel("1", true))
        assertEquals(setOf("2"), model.state.value.selected)
        gate.complete(Unit)
        val saved = withTimeout(5000) { model.state.first { !it.writing } }
        assertNull(saved.selected)
        assertEquals(AdminDocument.Defaults(listOf(AdminChannel("2", "renamed")), setOf("2")), saved.data)
        assertEquals(listOf("GET /api/workspace/default-channels", "PATCH /api/workspace/default-channels"), requests.toList())
    }

    @Test fun timelineAndPostingUpdateOnlyTheirOwnResources() = runBlocking {
        val posting = page(AdminPage.Posting)
        val timeline = page(AdminPage.Timeline)
        posting.load()
        timeline.load()
        posting.dispatch(AdminIntent.Pattern("ignored"))
        posting.dispatch(AdminIntent.Save)
        timeline.dispatch(AdminIntent.Posting(false))
        timeline.dispatch(AdminIntent.Pattern("^group-"))
        timeline.dispatch(AdminIntent.Save)
        val saved = withTimeout(5000) { timeline.state.first { !it.writing } }
        assertNull(saved.pattern)
        assertEquals(AdminDocument.Timeline("^group-", true), saved.data)
        posting.dispatch(AdminIntent.Posting(false))
        assertEquals(AdminDocument.Posting(false), withTimeout(5000) { posting.state.first { !it.writing } }.data)
        assertEquals(listOf("GET /api/workspace/app-settings", "GET /api/home/settings", "PUT /api/home/settings",
            "PATCH /api/workspace/app-settings"), requests.toList())
    }

    @Test fun slackStartRejectsDisappearedTargetsAndSubmitsOnlyTheCurrentMapping() = runBlocking {
        val model = page(AdminPage.Slack)
        model.load()
        val job = (model.state.value.data as AdminDocument.Slack).jobs.single()
        model.dispatch(AdminIntent.ShowMapping(job))
        model.channels(listOf(obj("id" to "old")))
        model.dispatch(AdminIntent.EditMapping("C1", Mapping(target = "old")))
        model.channels(listOf(obj("id" to "destination")))
        model.dispatch(AdminIntent.StartImport)
        withTimeout(5000) { model.state.first { !it.writing } }
        assertEquals(listOf("GET /api/admin/slack-imports"), requests.toList())
        model.dispatch(AdminIntent.EditMapping("C1", Mapping(target = "destination")))
        model.dispatch(AdminIntent.StartImport)
        val done = withTimeout(5000) { model.state.first { !it.writing } }
        assertNull(done.mapping)
        assertTrue(done.drafts.isEmpty())
        assertEquals(listOf("GET /api/admin/slack-imports", "POST /api/admin/slack-imports/archive/start"), requests.toList())
    }

    @Test fun topicSavePublishesTheServerResponseWithoutAnotherRead() = runBlocking {
        registry.save(obj("topics" to JsonArray(listOf(obj("prefix" to "dev-", "name" to " 開発 ")))))
        assertEquals(listOf(ThemeTopic("dev-", "開発")), platform.folders.topics)
        assertEquals(listOf("PATCH /api/workspace/theme-topics"), requests.toList())
    }

    @Test fun refreshedTopicsBlockStaleReplacementUntilDraftIsDiscarded() {
        var topics by mutableStateOf(TopicRegistry(listOf(ThemeTopic("dev-", "開発"))))
        activity.setContent {
            SessionTranslation(app) {
                AdminRoute(AdminPage.Topics, app, true, platform, registry, topics, emptyList(), emptyList(), {}) {}
            }
        }
        ui.onNodeWithText("開発").performTextReplacement("技術")
        val save = ui.onNodeWithText(app.t("common.save"))
        save.assertIsEnabled()
        ui.runOnIdle { topics = TopicRegistry(topics.topics + ThemeTopic("art-", "美術")) }
        save.assertIsNotEnabled()
        ui.onNodeWithText(app.t("common.errors.conflict")).assertIsDisplayed()
        ui.onNodeWithText(app.t("common.cancel")).performClick()
        ui.onNodeWithText("美術").assertExists()
        ui.onNodeWithText("開発").assertExists()
    }

    @Test fun settingsScreensAndRevisionBoundApproval() {
        val users = listOf(obj("id" to "me", "display_name" to "はる", "user_name" to "haru"),
            obj("id" to "alice", "display_name" to "あかり", "user_name" to "akari"),
            obj("id" to "bob", "display_name" to "ゆい", "user_name" to "yui"))
        var page by mutableStateOf(AdminPage.Roles)
        val channels = listOf(obj("id" to "1", "channel_name" to "general"), obj("id" to "2", "channel_name" to "team"))
        activity.setContent {
            SessionTranslation(app) {
                AdminRoute(page, app, true, platform, registry, TopicRegistry(listOf(ThemeTopic("dev-", "開発"))),
                    users, channels, {}) {}
            }
        }
        val pages = AdminPage.entries.filterNot { it == AdminPage.SharedSip || it == AdminPage.Apps } + AdminPage.Apps
        for (entry in pages) {
            for (night in listOf(false, true)) {
                ui.runOnIdle {
                    page = entry
                    app.env = app.env.copy(dark = night)
                }
                val label = when (entry) {
                    AdminPage.Roles -> "はる · @haru"
                    AdminPage.Defaults -> "#general"
                    AdminPage.Topics -> "開発"
                    AdminPage.Timeline -> app.t("home.ruleHint")
                    AdminPage.Posting -> app.t("appPostingSettings.toggle")
                    AdminPage.Slack -> "workspace.zip"
                    AdminPage.Integrations -> "Slack"
                    AdminPage.Apps -> "Calendar"
                    AdminPage.SharedSip -> error("Dedicated screen")
                }
                ui.waitUntil(5_000) { ui.onAllNodesWithText(label).fetchSemanticsNodes().isNotEmpty() }
                if (entry == AdminPage.Apps) {
                    if (!night) ui.onNodeWithText("Calendar").performClick()
                    ui.onNodeWithText(app.t("apps.transport") + " · http").assertExists()
                    for (path in listOf("events", "auth", "mobile")) {
                        ui.onNodeWithText("https://calendar.test/$path").assertExists()
                    }
                }
                ui.onNodeWithText(app.t("settings.scopeWorkspace")).assertIsDisplayed()
                capture(entry.id + if (night) "-dark" else "-light")
                if (entry == AdminPage.Slack) {
                    ui.onNodeWithText(app.t("slackImport.title")).performClick()
                    ui.onNodeWithText(app.t("slackImport.actionSkip")).assertIsSelected()
                    capture(entry.id + if (night) "-mapping-dark" else "-mapping-light")
                    val existing = ui.onNodeWithText(app.t("slackImport.actionExisting"))
                    existing.performScrollTo().performClick()
                    ui.waitUntil(5_000) { ui.onAllNodesWithText("#team").fetchSemanticsNodes().isNotEmpty() }
                    ui.onNodeWithText("#team").performScrollTo().performClick()
                    ui.onNodeWithText(app.t("common.cancel")).assertIsDisplayed()
                    capture(entry.id + if (night) "-actions-dark" else "-actions-light")
                    existing.performScrollTo().performClick()
                    ui.onNodeWithText("#team").assertIsSelected()
                    val create = ui.onNodeWithText(app.t("slackImport.actionCreate"))
                    create.performScrollTo().performClick()
                    ui.onNode(hasSetTextAction()).performTextReplacement("new-team")
                    val archive = ui.onNodeWithText(app.t("slackImport.archive"))
                    archive.performScrollTo().performClick()
                    create.performScrollTo().performClick()
                    archive.assertIsOn()
                    ui.onNodeWithText("new-team").assertExists()
                    if (night) ui.runOnUiThread { activity.onBackPressedDispatcher.onBackPressed() }
                    else ui.onNodeWithContentDescription(app.t("home.back")).performClick()
                    ui.onNodeWithText(app.t("slackImport.history")).assertIsDisplayed()
                    // 次の配色も、取り込み先の設定で畳んだ見出しを展開してから撮影する。
                    if (!night) ui.onRoot().performTouchInput { swipeDown() }
                }
            }
        }
        ui.onNodeWithText(app.t("appConsole.install.approve", "revision" to "7")).performScrollTo().performClick()
        ui.waitUntil(5000) {
            ui.waitForIdle()
            requests.count { it == "GET /api/apps" } == 2
        }
        ui.onNodeWithText(app.t("common.writeError")).assertDoesNotExist()
        assertEquals(listOf("GET /api/apps", "POST /api/apps/calendar/actions/install", "GET /api/apps"),
            requests.filter { "/api/apps" in it })
    }

    private fun capture(name: String) = ui.runOnIdle {
        val bitmap = activity.findViewById<View>(android.R.id.content).drawToBitmap()
        val directory = File(System.getProperty("zoo.uiScreenshotDir") ?: "build/reports/ui").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
    }

    @Test fun slackImportPreservesPrivateVisibilityAndFixedDestinations() {
        val source = obj("slack_channel_id" to "C1", "is_private" to true)
        val channels = listOf(obj("id" to "public"), obj("id" to "private", "is_private" to true),
            obj("id" to "encrypted", "is_private" to true, "encrypted" to true))
        val targets = slackTargets(channels)
        fun export(row: Row) = obj("status" to "ready", "analysis" to obj("channels" to JsonArray(listOf(row)))).slackJob()
        val job = export(source)
        assertEquals(listOf("private"), targets.forSource(job.channels.single()).map { it.id })
        val start = AdminWrite.Start(job, mapOf("C1" to Mapping(name = "dev", archive = true)), targets)
        assertEquals(obj("slack_channel_id" to "C1", "action" to "create", "name" to "dev",
            "is_private" to true, "archive" to true), start.body().array("mappings").single())
        assertFailsWith<IllegalArgumentException> {
            start.copy(mappings = mapOf("C1" to Mapping(target = "public"))).body()
        }
        val fixed = export(JsonObject(source + obj("existing_channel" to obj("id" to "original", "name" to "dev"))))
        assertFalse(fixed.channels.single().canCreate)
        assertEquals("original", targets.forSource(fixed.channels.single()).single().id)
        assertFailsWith<IllegalArgumentException> { start.copy(job = fixed).body() }
    }
}
