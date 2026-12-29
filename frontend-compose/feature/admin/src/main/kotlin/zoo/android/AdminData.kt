package zoo.android

import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.*
import zoo.*
import zoo.android.ui.AdminPage

internal fun Row.slackJob(): SlackJob {
    val analysis = nested("analysis")
    return SlackJob(
        text("id"), text("file_name"), text("status"), text("created_at"), !present("source_id"), text("error"),
        listOf("messages", "files").associateWith { text("processed_$it") to text("total_$it") },
        text("status") == "completed" && listOf("pending_files", "failed_files", "skipped_files").any {
            (text(it).toLongOrNull() ?: 0) > 0
        },
        analysis.text("user_count"), analysis.array("channels").rows().map { source ->
            val fixed = source.nested("existing_channel")
            SlackSource(
                source.text("slack_channel_id"), source.text("name"), source.text("suggested_name"),
                source.text("message_count"), source.text("members"), source.flag("is_private"),
                source.text("deleted_channel").takeIf { source.present("deleted_channel") }, source.flag("existing_hidden"),
                fixed.takeIf { it.isNotEmpty() }?.let { AdminChannel(it.text("id"), it.text("name")) },
                fixed.text("imported_at"), fixed.text("import_kind"),
            )
        },
    )
}

/** Slack の各変換元についてチャンネルを全件走査せず、可視性別に共有する。 */
internal fun slackTargets(channels: List<Row>): SlackTargets {
    val all = mutableListOf<AdminChannel>()
    val privateChannels = mutableListOf<AdminChannel>()
    for (row in channels) {
        if (row.flag("is_dm") || row.flag("encrypted") || row.present("deleted_at")) continue
        val channel = AdminChannel(row.text("id"), row.text("channel_name"))
        all.add(channel)
        if (row.flag("is_private")) privateChannels.add(channel)
    }
    return SlackTargets(all, privateChannels)
}

private fun AdminRead.document(data: JsonElement): AdminDocument = when (this) {
    AdminRead.Defaults -> {
        val channels = data.jsonObject.getValue("channels").confirmedRows().map { AdminChannel(it.text("id"), it.text("channel_name")) }
        val ids = data.jsonObject.getValue("channel_ids").jsonArray.map { it.jsonPrimitive.content }.toSet()
        AdminDocument.Defaults(channels, ids.intersect(channels.map { it.id }.toSet()))
    }
    AdminRead.Timeline -> AdminDocument.Timeline(
        data.jsonObject.getValue("ltl_channel_pattern").jsonPrimitive.also { require(it.isString) }.content,
        data.jsonObject.getValue("can_manage").jsonPrimitive.boolean,
    )
    AdminRead.Posting -> AdminDocument.Posting(data.jsonObject.getValue("unjoined_posts_enabled").jsonPrimitive.boolean)
    AdminRead.Apps -> AdminDocument.Apps(data.confirmedRows().map { row ->
        val manifest = row.nested("manifest")
        AdminApp(
            row.text("id"), row.text("name"), row.text("description"), row.text("revision"), row.text("status"),
            row.flag("can_manage"), row.present("system_key"), manifest.text("transport"),
            manifest.text("event_url").takeIf { manifest.present("event_url") },
            manifest.array("redirect_uris").map { it.jsonPrimitive.content }, manifest.array("scopes").map { it.jsonPrimitive.content },
            manifest.text("command_availability") == "workspace",
        )
    })
    AdminRead.Integrations -> AdminDocument.Integrations(data.confirmedRows().map { row ->
        val queue = row.nested("queue")
        Integration(row.text("id"), row.text("name"), row.flag("enabled"), row.flag("configured"),
            row.text("worker_mode"), queue.takeIf { it.isNotEmpty() }?.text("due"), queue.flag("capped"))
    })
    AdminRead.Slack -> AdminDocument.Slack(data.jsonObject.getValue("imports").confirmedRows().map { it.slackJob() })
}

internal interface AdminAccess {
    val changes: StateFlow<ReadGeneration>? get() = null
    val version: Long get() = 0L
    suspend fun read(page: AdminPage, manual: Boolean): AdminDocument?
    suspend fun write(change: AdminWrite): AdminDocument?
}

internal class AdminData(
    private val app: Session, private val platform: ScreenPlatform, private val registry: ThemeTopicRegistry,
) : AdminAccess {
    private var entry: DisplayEntry<AdminDisplay>? = null
    override val changes get() = entry?.generation
    override var version = 0L
        private set
    private fun checkRole() = check(app.canAdminister && app.scope.isActive)

    override suspend fun read(page: AdminPage, manual: Boolean): AdminDocument? {
        checkRole()
        val resource = when (page) {
            AdminPage.Roles -> {
                if (manual || app.admins == null) check(app.refreshAdmins())
                return null
            }
            AdminPage.Topics -> {
                if (manual) registry.reload()
                return null
            }
            AdminPage.Defaults -> AdminRead.Defaults
            AdminPage.Timeline -> AdminRead.Timeline
            AdminPage.Posting -> AdminRead.Posting
            AdminPage.Apps -> AdminRead.Apps
            AdminPage.Slack -> AdminRead.Slack
            AdminPage.Integrations -> AdminRead.Integrations
            AdminPage.SharedSip -> return null
        }
        val entry = platform.folders.store.restored(AdminResource, resource)
        checkRole()
        this.entry = entry
        val (version, document) = entry.readLatest(app.api, ::checkRole, { app.networkRevision.toLong() }) { result ->
            withContext(Dispatchers.Default) { resource.document(result.value) }
        }
        this.version = version
        return document
    }

    override suspend fun write(change: AdminWrite): AdminDocument? {
        // 権限とテーマは既存の共有モデルが読み書きの順序を管理する。
        if (change is AdminWrite.Role || change is AdminWrite.Topics) return send(change)
        val (version, document) = checkNotNull(entry).change(version) { send(change) } ?: throw ApiException(409)
        this.version = version
        return document
    }

    private suspend fun send(change: AdminWrite): AdminDocument? {
        checkRole()
        when (change) {
            is AdminWrite.Role -> app.changeAdmin(change.id, change.grant)
            is AdminWrite.Topics -> {
                val body = withContext(Dispatchers.Default) {
                    obj("topics" to JsonArray(change.draft.rows.map { obj("prefix" to it.prefix, "name" to it.name.trim()) }))
                }
                registry.save(body) { app.canAdminister && registry.matches(change.draft.base) }
            }
            is AdminWrite.App -> {
                val action = if (change.install) "install" else "disable"
                val path = "/api/apps/${change.app.id.encodeURLParameter()}/actions/$action"
                app.api.request(path, "POST", if (change.install) obj("revision" to change.app.revision.toLong()) else null)
            }
            is AdminWrite.Slack -> {
                val path = "$slackImports/${change.id.encodeURLParameter()}"
                if (change.fetchFiles) app.api.request("$path/fetch-files", "POST") else app.api.request(path, "DELETE")
            }
            is AdminWrite.Start -> {
                val mappings = withContext(Dispatchers.Default) { change.body() }
                checkRole()
                app.api.request("$slackImports/${change.job.id.encodeURLParameter()}/start", "POST", mappings)
            }
            is AdminWrite.Timeline -> {
                app.api.request(AdminRead.Timeline.path, "PUT", obj("ltl_channel_pattern" to change.pattern))
                return AdminDocument.Timeline(change.pattern, true)
            }
            is AdminWrite.Defaults -> {
                val body = obj("channel_ids" to JsonArray(change.ids.map(::JsonPrimitive)))
                val response = app.api.request(AdminRead.Defaults.path, "PATCH", body)
                return withContext(Dispatchers.Default) { AdminRead.Defaults.document(response) }
            }
            is AdminWrite.Posting -> {
                val response = app.api.request(AdminRead.Posting.path, "PATCH", obj("unjoined_posts_enabled" to change.enabled))
                return AdminRead.Posting.document(response)
            }
        }
        currentCoroutineContext().ensureActive()
        return null
    }
}
