package zoo.android

import zoo.Row
import zoo.Session
import zoo.android.ui.AdminPage
import zoo.android.ui.ThemeTopic

internal class RoleRoster(val roles: Session.Roles, val users: List<Row>)
internal data class AdminPerson(val id: String, val name: String, val username: String)
internal data class AdminChannel(val id: String, val name: String)
internal data class AdminApp(
    val id: String, val name: String, val description: String, val revision: String, val status: String,
    val canManage: Boolean, val standard: Boolean, val transport: String, val eventUrl: String?,
    val redirects: List<String>, val scopes: List<String>, val workspaceCommands: Boolean,
)
internal data class Integration(
    val id: String, val name: String, val enabled: Boolean, val configured: Boolean, val worker: String,
    val due: String?, val capped: Boolean,
)
internal data class SlackSource(
    val id: String, val name: String, val suggested: String, val messages: String, val members: String,
    val isPrivate: Boolean, val deleted: String?, val hidden: Boolean, val fixed: AdminChannel?,
    val importedAt: String, val importKind: String,
) {
    val canCreate get() = deleted == null && !hidden && fixed == null
}
internal data class SlackJob(
    val id: String, val name: String, val status: String, val created: String, val source: Boolean,
    val error: String, val progress: Map<String, Pair<String, String>>, val canFetch: Boolean,
    val userCount: String, val channels: List<SlackSource>,
) {
    val canCancel get() = status == "failed" || source && (status == "uploading" || status == "ready")
    val canMap get() = source && status == "ready"
}
internal data class SlackTargets(
    val all: List<AdminChannel> = emptyList(), val privateChannels: List<AdminChannel> = emptyList(),
) {
    fun forSource(source: SlackSource) = when {
        source.deleted != null || source.hidden -> emptyList()
        source.fixed != null -> listOf(source.fixed)
        source.isPrivate -> privateChannels
        else -> all
    }
}

internal sealed interface AdminDocument {
    data class Defaults(val channels: List<AdminChannel>, val selected: Set<String>) : AdminDocument
    data class Timeline(val pattern: String, val canManage: Boolean) : AdminDocument
    data class Posting(val enabled: Boolean) : AdminDocument
    data class Apps(val apps: List<AdminApp>) : AdminDocument
    data class Integrations(val items: List<Integration>) : AdminDocument
    data class Slack(val jobs: List<SlackJob>) : AdminDocument
}

internal data class TopicDraft(val base: List<ThemeTopic>, val rows: List<ThemeTopic>) {
    val valid get() = rows.map { it.prefix }.distinct().size == rows.size && rows.all {
        it.prefix.isNotBlank() && it.prefix.length <= 80 && it.name.isNotBlank() && it.name.trim().length <= 80
    }
}

internal data class AdminState(
    val page: AdminPage,
    val data: AdminDocument? = null,
    val loading: Boolean = false,
    val writing: Boolean = false,
    val failure: String? = null,
    val revision: Int = 0,
    val selected: Set<String>? = null,
    val pattern: String? = null,
    val topics: TopicDraft? = null,
    val selectedApp: AdminApp? = null,
    val selectedImport: String? = null,
    val drafts: Map<String, Mapping> = emptyMap(),
    val people: List<AdminPerson> = emptyList(),
    val roles: Session.Roles? = null,
    val targets: SlackTargets = SlackTargets(),
    val transfer: SlackJob? = null,
) {
    val mapping get() = (data as? AdminDocument.Slack)?.jobs?.find { it.id == selectedImport && it.canMap }

    /** 再取得で編集元が変わった場合、別の一覧への操作を引き継がない。 */
    fun loaded(document: AdminDocument?): AdminState {
        val next = copy(data = document, loading = false)
        return when (document) {
            is AdminDocument.Defaults -> if (data != document) next.copy(selected = null) else next
            is AdminDocument.Timeline -> if (data != document) next.copy(pattern = null) else next
            is AdminDocument.Apps -> if (selectedApp in document.apps) next else next.copy(selectedApp = null)
            is AdminDocument.Slack -> if (next.mapping != mapping) next.copy(selectedImport = null, drafts = emptyMap()) else next
            else -> next
        }
    }
}

internal sealed interface AdminIntent {
    data object Refresh : AdminIntent
    data object Discard : AdminIntent
    data object Save : AdminIntent
    data class Role(val id: String, val grant: Boolean) : AdminIntent
    data class CheckChannel(val id: String, val checked: Boolean) : AdminIntent
    data class Pattern(val text: String) : AdminIntent
    data class Posting(val enabled: Boolean) : AdminIntent
    data class Topics(val base: List<ThemeTopic>, val rows: List<ThemeTopic>) : AdminIntent
    data class ShowApp(val app: AdminApp) : AdminIntent
    data class App(val selected: AdminApp, val install: Boolean) : AdminIntent
    data class ShowMapping(val job: SlackJob?) : AdminIntent
    data class EditMapping(val source: String, val mapping: Mapping) : AdminIntent
    data object CreateAll : AdminIntent
    data object SkipAll : AdminIntent
    data class ArchiveAll(val archive: Boolean) : AdminIntent
    data class FetchFiles(val job: SlackJob) : AdminIntent
    data class Cancel(val job: SlackJob) : AdminIntent
    data object StartImport : AdminIntent
    data object ChooseExport : AdminIntent
    data class Upload(val uri: String) : AdminIntent
}

internal sealed interface AdminWrite {
    data class Role(val id: String, val grant: Boolean) : AdminWrite
    data class Defaults(val ids: Set<String>) : AdminWrite
    data class Timeline(val pattern: String) : AdminWrite
    data class Posting(val enabled: Boolean) : AdminWrite
    data class Topics(val draft: TopicDraft) : AdminWrite
    data class App(val app: AdminApp, val install: Boolean) : AdminWrite
    data class Start(val job: SlackJob, val mappings: Map<String, Mapping>, val targets: SlackTargets) : AdminWrite
    data class Slack(val id: String, val fetchFiles: Boolean) : AdminWrite
}

internal fun AdminState.edit(intent: AdminIntent): AdminState = when (intent) {
    AdminIntent.Refresh -> copy(failure = null, revision = revision + 1)
    AdminIntent.Discard -> copy(selected = null, pattern = null, topics = null)
    is AdminIntent.Pattern -> if ((data as? AdminDocument.Timeline)?.canManage == true) copy(pattern = intent.text) else this
    is AdminIntent.CheckChannel -> {
        val defaults = data as? AdminDocument.Defaults
        if (defaults == null || defaults.channels.none { it.id == intent.id }) this else {
            val current = selected ?: defaults.selected
            when {
                !intent.checked -> copy(selected = current - intent.id)
                current.size < 100 -> copy(selected = current + intent.id)
                else -> this
            }
        }
    }
    is AdminIntent.Topics -> if (page == AdminPage.Topics)
        copy(topics = TopicDraft(topics?.base ?: intent.base, intent.rows)) else this
    is AdminIntent.ShowApp -> if (data is AdminDocument.Apps && intent.app in data.apps)
        copy(selectedApp = intent.app.takeUnless { it == selectedApp }) else this
    is AdminIntent.ShowMapping -> if (intent.job == null || intent.job.canMap && hasJob(intent.job))
        copy(selectedImport = intent.job?.id, drafts = emptyMap()) else this
    is AdminIntent.EditMapping -> {
        val source = mapping?.channels?.find { it.id == intent.source }
        val draft = intent.mapping
        when {
            source == null -> this
            draft == Mapping() -> copy(drafts = drafts - source.id)
            draft.name != null && !source.canCreate -> this
            draft.target != null && targets.forSource(source).none { it.id == draft.target } -> this
            else -> copy(drafts = drafts + (source.id to draft))
        }
    }
    AdminIntent.CreateAll -> copy(drafts = drafts.toMutableMap().apply {
        mapping?.channels?.forEach {
            if (it.canCreate && this[it.id]?.name == null) put(it.id, Mapping(name = it.suggested))
        }
    })
    AdminIntent.SkipAll -> copy(drafts = emptyMap())
    is AdminIntent.ArchiveAll -> copy(drafts = drafts.mapValues { (_, draft) ->
        if (draft.name != null) draft.copy(archive = intent.archive) else draft
    })
    else -> this
}

private fun AdminState.hasJob(job: SlackJob) = job in (data as? AdminDocument.Slack)?.jobs.orEmpty()

internal fun AdminState.write(intent: AdminIntent): AdminWrite? = when (intent) {
    is AdminIntent.Role -> if (page == AdminPage.Roles && people.any { it.id == intent.id })
        AdminWrite.Role(intent.id, intent.grant) else null
    is AdminIntent.Posting -> if (data is AdminDocument.Posting && data.enabled != intent.enabled)
        AdminWrite.Posting(intent.enabled) else null
    AdminIntent.Save -> when {
        data is AdminDocument.Defaults && selected != null && selected != data.selected && selected.size <= 100 ->
            AdminWrite.Defaults(selected)
        data is AdminDocument.Timeline && data.canManage && pattern != null && pattern != data.pattern && pattern.length <= 200 ->
            AdminWrite.Timeline(pattern)
        page == AdminPage.Topics && topics != null && topics.valid && topics.rows != topics.base -> AdminWrite.Topics(topics)
        else -> null
    }
    is AdminIntent.App -> with(intent.selected) {
        if (data is AdminDocument.Apps && this == selectedApp && this in data.apps && canManage &&
            (if (intent.install) status == "pending" else status != "disabled")) AdminWrite.App(this, intent.install) else null
    }
    is AdminIntent.Cancel -> if (hasJob(intent.job) && intent.job.canCancel) AdminWrite.Slack(intent.job.id, false) else null
    is AdminIntent.FetchFiles -> if (hasJob(intent.job) && intent.job.canFetch) AdminWrite.Slack(intent.job.id, true) else null
    AdminIntent.StartImport -> mapping?.takeIf { drafts.isNotEmpty() }?.let { AdminWrite.Start(it, drafts, targets) }
    else -> null
}
