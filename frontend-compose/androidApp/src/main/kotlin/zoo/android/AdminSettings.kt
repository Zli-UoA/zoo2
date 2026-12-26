package zoo.android

import androidx.compose.runtime.*
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import zoo.*
import zoo.android.ui.AdminPage

internal const val slackImports = "/api/admin/slack-imports"

internal sealed class AdminRead(val path: String) {
    data object Defaults : AdminRead("/api/workspace/default-channels")
    data object Posting : AdminRead("/api/workspace/app-settings")
    data object Timeline : AdminRead("/api/home/settings")
    data object Apps : AdminRead("/api/apps")
    data object Slack : AdminRead(slackImports)
    data object Integrations : AdminRead("/api/integrations/status")
}

internal data class AdminDisplay(val value: JsonElement) : ReadProjection

internal object AdminResource : ReadResource<AdminRead, AdminDisplay>(
    "admin-settings",
    object : ReadCodec<AdminDisplay> {
        override val version = 1
        override fun decode(value: JsonElement) = AdminDisplay(value)
        override fun encode(display: AdminDisplay): String = error("Admin settings are never persisted")
    },
    CachePolicy.Excluded("管理権限の失効後に一覧や App の構成を復元しない"),
) {
    override fun path(params: AdminRead) = params.path
}

/** AndroidPlatform と同じログインセッションで共有し、Activity や表示中の下書きは保持しない。 */
internal class SlackUpload {
    var running by mutableStateOf(false)
        private set
    var completed by mutableIntStateOf(0)
        private set
    var failure by mutableStateOf<String?>(null)
        private set

    var current by mutableStateOf<Row?>(null)
        private set
    var cancelling by mutableStateOf(false)
        private set
    private var transfer: Job? = null

    fun cancel(app: Session, id: String) {
        val job = transfer ?: return
        if (current?.text("id") != id || cancelling || !app.canAdminister) return
        cancelling = true
        app.scope.launch {
            try {
                app.api.request("$slackImports/${id.encodeURLParameter()}", "DELETE")
                job.cancel()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = adminError(error, AdminPage.Slack)
                if ((error as? ApiException)?.status == 403) app.refreshAdmins()
                completed++
            } finally {
                cancelling = false
            }
        }
    }

    fun start(app: Session, send: suspend ((Row) -> Unit) -> Unit) {
        if (running || cancelling || !app.canAdminister) return
        running = true
        failure = null
        app.scope.launch {
            try {
                transfer = coroutineContext.job
                send { current = it }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = adminError(error, AdminPage.Slack)
                if ((error as? ApiException)?.status == 403) app.refreshAdmins()
            } finally {
                current = null
                transfer = null
                running = false
                completed++
            }
        }
    }

    fun dismissFailure() { failure = null }
}

private fun adminError(error: Exception, page: AdminPage) = when ((error as? ApiException)?.status) {
    403 -> "common.errors.forbidden"
    409 -> "common.errors.conflict"
    400 -> if (page == AdminPage.Topics) "themeTopics.invalid" else "common.errors.badRequest"
    else -> "common.writeError"
}

/** 管理画面単位の表示。読み取りはアカウントで共有し、行ごとの取得や常設接続は作らない。 */
internal class AdminSettings(
    val page: AdminPage,
    val app: Session,
    private val platform: AndroidPlatform,
    private val registry: ThemeTopicRegistry,
    private val scope: CoroutineScope,
) {
    private val resource = when (page) {
        AdminPage.Defaults -> AdminRead.Defaults
        AdminPage.Timeline -> AdminRead.Timeline
        AdminPage.Posting -> AdminRead.Posting
        AdminPage.Apps -> AdminRead.Apps
        AdminPage.Slack -> AdminRead.Slack
        AdminPage.Integrations -> AdminRead.Integrations
        else -> null
    }
    var data by mutableStateOf<JsonElement?>(null)
        private set
    var selectedImport by mutableStateOf<String?>(null)
    val mapping get() = data?.jsonObject?.array("imports")?.rows()?.find {
        it.text("id") == selectedImport && it.text("status") == "ready"
    }

    var loading by mutableStateOf(false)
        private set
    var writing by mutableStateOf(false)
        private set
    var failure by mutableStateOf<String?>(null)
        private set
    var revision by mutableIntStateOf(0)
        private set
    val upload = platform.slackUpload.takeIf { page == AdminPage.Slack }
    private val readable get() = app.canAdminister && app.env.online && app.env.visible && !loading && !writing
    val canRefresh get() = readable && !(page == AdminPage.Topics && registry.saving.value)
    val enabled get() = canRefresh && upload?.running != true && upload?.cancelling != true
    val busy get() = !enabled
    private var consumedRevision = 0
    private var refreshPending = false

    private suspend fun read(target: AdminRead): JsonElement {
        check(app.canAdminister)
        val entry = withContext(Dispatchers.IO) { platform.folders.store.entry(AdminResource, target) }
        val result = entry.refresh(app.api) ?: error("Read failed")
        currentCoroutineContext().ensureActive()
        check(app.canAdminister)
        return result.display.value
    }

    suspend fun load() {
        if (writing) {
            refreshPending = true
            return
        }
        if (!readable) return
        // 復帰時の権限・テーマは監視側で取得する。手動更新は中断時も再実行しない。
        val requested = revision != consumedRevision
        consumedRevision = revision
        loading = true
        if (failure == "apps.actionError") failure = null
        try {
            when (page) {
                AdminPage.Roles -> if (app.admins == null || requested) check(app.refreshAdmins())
                AdminPage.Topics -> if (requested) registry.reload()
                else -> resource?.let { data = read(it) }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            failure = "apps.actionError"
            if (resource != null) app.refreshAdmins()
        } finally {
            loading = false
        }
    }

    fun refresh() {
        failure = null
        upload?.dismissFailure()
        if (writing) refreshPending = true else if (!loading) revision++
    }

    fun execute(block: suspend () -> Unit) {
        if (busy) return
        upload?.dismissFailure()
        writing = true
        failure = null
        scope.launch {
            try {
                check(app.canAdminister)
                block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = adminError(error, page)
                refreshPending = true
                if ((error as? ApiException)?.status == 403) app.refreshAdmins()
            } finally {
                writing = false
                if (refreshPending) {
                    refreshPending = false
                    revision++
                }
            }
        }
    }

    fun save(body: Row, saved: () -> Unit = {}) = execute {
        when (page) {
            AdminPage.Topics -> registry.save(body)
            AdminPage.Defaults, AdminPage.Posting, AdminPage.Timeline -> {
                val timeline = page == AdminPage.Timeline
                val response = app.api.request(checkNotNull(resource).path, if (timeline) "PUT" else "PATCH", body)
                data = if (timeline) JsonObject(data!!.jsonObject + body) else response
            }
            else -> error("Unsupported form")
        }
        saved()
        app.toast = app.t("activitypubSettings.saved")
    }

    fun appAction(selected: Row, action: String) = execute {
        check(page == AdminPage.Apps && selected in data!!.rows() && selected.flag("can_manage") && action in setOf("disable", "install"))
        val path = "/api/apps/${selected.text("id").encodeURLParameter()}"
        val body = if (action == "install") {
            check(selected.text("status") == "pending")
            obj("revision" to selected.getValue("revision").jsonPrimitive.long)
        } else null
        app.api.request("$path/actions/$action", "POST", body)
        // 再取得の前に、承認済みのリビジョンをもう一度操作できないようにする。
        data = null
        refresh()
    }
}
