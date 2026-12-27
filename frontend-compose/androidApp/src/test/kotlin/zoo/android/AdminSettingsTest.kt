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
    private val started = CompletableDeferred<Unit>()
    private val http = HttpClient(MockEngine { request ->
        val key = "${request.method.value} ${request.url.encodedPath}"
        requests.add(key)
        if (failAdminRead && key == "GET /api/users/admins") return@MockEngine respondError(HttpStatusCode.ServiceUnavailable)
        blockRead?.let {
            started.complete(Unit)
            it.await()
        }
        val body = when (key) {
            "GET /api/sip/lines" -> """{"enabled":true,"lines":[{"id":"office","name":"受付","shared":true,"can_manage":true,"can_connect":true,"member_ids":["me"]},{"id":"personal","name":"個人","shared":false,"can_manage":true,"can_connect":true}]}"""
            "GET /api/users/admins" -> """{"user_ids":["me","alice"],"protected_user_ids":["alice"]}"""
            "PATCH /api/users/me/admin" -> """{"is_admin":false}"""
            "GET /api/workspace/default-channels" -> """{"channel_ids":["1"],"channels":[{"id":"1","channel_name":"general"},{"id":"2","channel_name":"dev"}]}"""
            "GET /api/workspace/app-settings" -> """{"unjoined_posts_enabled":true}"""
            "GET /api/home/settings" -> """{"can_manage":true,"ltl_channel_pattern":"^public-.*$"}"""
            "GET /api/integrations/status" -> """[{"id":"slack","name":"Slack","enabled":true,"configured":true,"worker_mode":"dedicated","queue":{"due":2,"capped":false}}]"""
            "POST /api/admin/slack-imports" -> """{"upload_url":"https://storage.test/export","upload_headers":{"content-type":"application/zip"},"import":{"id":"new","file_name":"new.zip","status":"uploading","created_at":"2026-12-02"}}"""
            "PUT /export" -> {
                assertEquals("zip", request.body.toByteArray().decodeToString())
                finishUpload.await()
                if (failPut) return@MockEngine respondError(HttpStatusCode.BadGateway)
                ""
            }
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
        assertFailsWith<IllegalStateException> { app.changeAdmin("alice", false) }
        val managersOnly = obj("id" to "staff", "posting_policy" to "managers")
        assertTrue(app.forwardDestination(managersOnly, emptySet()))
        app.changeAdmin("me", false)
        assertFalse(app.forwardDestination(managersOnly, emptySet()))
        assertFalse(app.canAdminister)
        apps.appAction(apps.data!!.rows().single(), "install")
        page(AdminPage.Integrations).load()
        assertEquals(listOf("GET /api/users/admins", "GET /api/apps", "PATCH /api/users/me/admin"), requests.toList())
    }

    @Test fun resumedSettingsRetryMissingRolesAndHiddenWindowSkipsDetailReads() {
        val phone = zoo.android.phone.AndroidPhoneHost(activity, app, http) {}
        failAdminRead = true
        runBlocking { assertFalse(app.refreshAdmins()) }
        failAdminRead = false
        val state = ConnectedScreenState(app, platform, phone.controller)
        var visible by mutableStateOf(false)
        try {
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
        } finally {
            phone.close()
        }
    }

    @Test fun startingNewUploadClearsPreviousActionErrorDuringAndAfterTransfer() = runBlocking {
        val model = page(AdminPage.Slack)
        model.execute { throw ApiException(409) }
        assertEquals("common.errors.conflict", model.failure)
        platform.slackUpload.start(app) { finishUpload.await() }
        assertTrue(platform.slackUpload.running)
        assertNull(model.failure)
        finishUpload.complete(Unit)
        assertFalse(platform.slackUpload.running)
        model.load()
        assertNull(model.failure)
    }

    @Test fun reopenedUploadShowsHistoryAndSupportsRefreshCancellationAndRetry() {
        val file = File(activity.cacheDir, "preview-files/workspace.zip")
        file.parentFile!!.mkdirs()
        file.writeText("zip")
        val uri = androidx.core.content.FileProvider.getUriForFile(activity, activity.packageName + ".preview-files", file)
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
            model.refresh()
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
        assertNull(model.data)
        assertEquals(1, requests.size)
        app.env = app.env.copy(visible = true)
        model.load()
        assertEquals("Slack", model.data!!.rows().single().text("name"))
        assertEquals(2, requests.size)
    }

    @Test fun topicSavePublishesTheServerResponseWithoutAnotherRead() = runBlocking {
        registry.save(obj("topics" to JsonArray(listOf(obj("prefix" to "dev-", "name" to " 開発 ")))))
        assertEquals(listOf(ThemeTopic("dev-", "開発")), platform.folders.topics)
        assertEquals(listOf("PATCH /api/workspace/theme-topics"), requests.toList())
    }

    @Test fun refreshedTopicsBlockStaleReplacementUntilDraftIsDiscarded() {
        val model = page(AdminPage.Topics)
        var topics by mutableStateOf(TopicRegistry(listOf(ThemeTopic("dev-", "開発"))))
        activity.setContent {
            SessionTranslation(app) {
                AndroidShell(null, false, {}, "ja", section = TopPage.Settings) { colors ->
                    AdminContent(model, colors, topics, false, emptyList(), {}) {}
                }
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

    @Test fun sharedLineIsUsableInCallsButEditableOnlyInAdministration() {
        val phone = zoo.android.phone.AndroidPhoneHost(activity, app, http) {}
        var shared by mutableStateOf(false)
        val users = listOf(obj("id" to "me", "display_name" to "はる"), obj("id" to "alice", "display_name" to "あかり"))
        try {
            activity.setContent {
                key(shared) {
                    SessionTranslation(app) {
                        SipRoute(app, phone.controller, users, {}, shared) {}
                    }
                }
            }
            ui.waitUntil(5000) { phone.controller.lines.isNotEmpty() && !phone.controller.loading }
            ui.onNodeWithText("受付").assertExists()
            ui.onNodeWithText("個人").assertExists()
            ui.onAllNodesWithText(app.t("sip.edit")).assertCountEquals(1)
            ui.runOnIdle { shared = true }
            ui.waitUntil(5000) { !phone.controller.loading }
            ui.onNodeWithText("個人").assertDoesNotExist()
            ui.onNodeWithText(app.t("sip.connect")).assertDoesNotExist()
            ui.onNodeWithText(app.t("sip.edit")).performClick()
            ui.onNodeWithText("はる").performScrollTo().assertIsOn()
            ui.onNodeWithText("あかり").assertIsOff()
            capture("admin-shared-sip-light")
            ui.runOnIdle { app.env = app.env.copy(dark = true) }
            capture("admin-shared-sip-dark")
        } finally {
            phone.close()
        }
    }

    @Test fun settingsScreensAndRevisionBoundApproval() {
        val users = listOf(obj("id" to "me", "display_name" to "はる", "user_name" to "haru"),
            obj("id" to "alice", "display_name" to "あかり", "user_name" to "akari"),
            obj("id" to "bob", "display_name" to "ゆい", "user_name" to "yui"))
        var model by mutableStateOf(page(AdminPage.Roles))
        var dark by mutableStateOf(false)
        runBlocking { model.load() }
        activity.setContent {
            key(model, dark) {
                SessionTranslation(app) {
                    AndroidShell(null, dark, {}, "ja", section = TopPage.Settings) { colors ->
                        AdminContent(model, colors, TopicRegistry(listOf(ThemeTopic("dev-", "開発"))), false, users, {}) {
                            SlackImportPanel(model, colors, platform, listOf(
                                obj("id" to "1", "channel_name" to "general"), obj("id" to "2", "channel_name" to "team")))
                        }
                    }
                }
            }
        }
        val pages = AdminPage.entries.filterNot { it == AdminPage.SharedSip || it == AdminPage.Apps } + AdminPage.Apps
        for (entry in pages) {
            val next = page(entry)
            runBlocking { next.load() }
            assertNull(next.failure, entry.id)
            for (night in listOf(false, true)) {
                ui.runOnIdle { model = next; dark = night }
                if (entry == AdminPage.Apps) {
                    ui.onNodeWithText("Calendar").performClick()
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
                    ui.onNodeWithText("#team").performScrollTo().performClick()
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
                }
            }
        }
        ui.onNodeWithText(app.t("appConsole.install.approve", "revision" to "7")).performScrollTo().performClick()
        ui.waitUntil(5000) { !model.writing }
        assertNull(model.failure)
        assertEquals(listOf("GET /api/apps", "POST /api/apps/calendar/actions/install"), requests.filter { "/api/apps" in it })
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
        assertEquals(listOf("private"), slackTargets(source, channels).map { it.text("id") })
        assertEquals(obj("slack_channel_id" to "C1", "action" to "create", "name" to "dev",
            "is_private" to true, "archive" to true), Mapping(name = "dev", archive = true).body(source))
        val fixed = JsonObject(source + obj("existing_channel" to obj("id" to "original", "name" to "dev")))
        assertFalse(fixed.canCreateTarget())
        assertEquals("original", slackTargets(fixed, channels).single().text("id"))
    }
}
