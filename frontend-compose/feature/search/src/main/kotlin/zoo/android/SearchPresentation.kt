package zoo.android

import zoo.*
import zoo.android.ui.*

/** 同じ名簿を検索候補、絞り込み、ヒットの宛先で共有する。索引と並び順は Default で初めて作る。 */
internal class SearchCatalog(
    private val channels: List<Row>,
    private val members: List<Row>,
    private val people: List<Row>,
    private val denied: Set<String>,
    val encrypted: Set<String>,
    private val access: Any?,
    val account: ShareAccount,
    val locale: String,
    val label: (String) -> String,
) {
    fun current(repo: SessionRepository) = if (access == null) people === repo.users.displayRows.value
        else access === repo.directory.value.access && denied === repo.channelsWithoutAccess.value

    val users by lazy { people.associateBy { it.text("id") } }
    private val memberIds by lazy {
        members.filterNot { it.present("deleted_at") }.groupBy({ it.text("channel_id") }, { it.text("user_id") })
    }
    private val accessible by lazy {
        val guest = users[account.userId]?.flag("is_guest") != false
        channels.filter { channel ->
            val id = channel.text("id")
            id !in denied && searchChannelVisible(channel, account.userId in memberIds[id].orEmpty(), guest,
                id in encrypted || channel.indicatesEncryption())
        }
    }
    val byId by lazy { accessible.associateBy { it.text("id") } }
    private val searchableChannels by lazy { visibleChannels(accessible).filterNot { it.isDmChannel() } }
    private val peopleByName by lazy { users.values.sortedBy { author(it).lowercase() } }
    val filterPeople by lazy {
        peopleByName.sortedBy { it.text("id") != account.userId }.map { user ->
            val name = author(user)
            SearchFilterOption(user.text("id"),
                if (user.text("id") == account.userId) label("globalSearch.filters.me").replace("{{name}}", name) else name,
                user.text("user_name").takeIf(String::isNotBlank)?.let { "@$it" })
        }
    }
    val filterChannels by lazy {
        searchableChannels.map { channel ->
            SearchFilterOption(channel.text("id"), channel.text("channel_name"),
                mark = if (channel.flag("is_private")) SearchFilterMark.PrivateChannel else SearchFilterMark.Channel)
        }
    }

    fun dmTitle(channel: Row, pending: Map<String, Set<String>>): String {
        val id = channel.text("id")
        return dmDisplay(channel.text("channel_name"), account.userId, users, locale, label) {
            pending[id] ?: memberIds[id].orEmpty()
        }.title
    }

    fun candidates(term: String, directory: SearchDirectory?, type: GlobalSearchType): List<SearchCandidate> {
        if (term.isBlank() || directory == null && type != GlobalSearchType.All) return emptyList()
        val limit = if (directory == null) 3 else 20
        return buildList {
            val name = term.removePrefix("#")
            if (directory != SearchDirectory.Users && !term.startsWith('@') && name.isNotBlank()) {
                searchableChannels.asSequence()
                    .filter { it.text("channel_name").contains(name, ignoreCase = true) }
                    .sortedBy { !it.text("channel_name").equals(name, ignoreCase = true) }
                    .take(limit).forEach {
                        add(SearchCandidate(it.text("id"), SearchDirectory.Channels, it.text("channel_name"),
                            privateChannel = it.flag("is_private")))
                    }
            }
            val person = term.removePrefix("@")
            if (directory != SearchDirectory.Channels && !term.startsWith('#') && person.isNotBlank()) {
                peopleByName.asSequence().filter { !it.flag("is_deactivated") && it.dmUserName() != null }
                    .filter { author(it).contains(person, true) || it.text("user_name").contains(person, true) }
                    .sortedBy { !it.text("user_name").equals(person, true) && !author(it).equals(person, true) }
                    .take(limit).forEach {
                        add(SearchCandidate(it.text("id"), SearchDirectory.Users, author(it),
                            it.text("user_name").takeIf(String::isNotBlank)?.let { handle -> "@$handle" }))
                    }
            }
        }
    }
}

internal data class SearchSelection(
    val term: String, val query: String, val type: GlobalSearchType, val directory: SearchDirectory?,
    val filters: GlobalSearchFilters,
)

internal fun SearchControls.selection() = SearchSelection(text.trim(), search.query, search.type, directory, search.filters)

internal class SearchRows(
    val candidates: List<SearchCandidate>,
    val results: List<SearchResultItem>,
    val people: List<SearchFilterOption>,
    val channels: List<SearchFilterOption>,
)

internal class SearchInput(
    val selection: SearchSelection,
    val catalog: SearchCatalog,
    val page: GlobalSearchController.Page?,
    private val accessRevision: Long,
    val links: SearchLinkSnapshot,
    private val workspace: Map<String, String>,
    private val pending: Map<String, Set<String>>,
    private val now: String,
) : ListProjection<SearchRows> {
    private val items get() = page?.items.orEmpty()

    fun matches(controls: SearchControls, repo: SessionRepository): Boolean =
        selection == controls.selection() && catalog.current(repo) &&
            accessRevision == controls.search.accessRevision

    override fun prepare(): SearchRows {
        val directory = selection.directory
        val choices = catalog.candidates(selection.term, directory, selection.type)
        if (directory != null) return SearchRows(choices, emptyList(), emptyList(), emptyList())
        val hits = if (selection.query == selection.term && items.isNotEmpty()) results() else emptyList()
        return SearchRows(choices, hits, catalog.filterPeople, catalog.filterChannels)
    }

    private fun results(): List<SearchResultItem> {
        val type = selection.type
        val base = catalog.account.server
        val day = androidTimestampFormatter("yyyy/MM/dd", catalog.locale)
        val time = androidTimestampFormatter("HH:mm", catalog.locale)
        val year = day(now).substringBefore('/')
        val resolve = links.resolve()
        val destinations = mutableMapOf<String, String>()
        return items.mapNotNull { row ->
            val id = row.text("channel_id")
            val channel = catalog.byId[id] ?: return@mapNotNull null
            val file = isGlobalSearchFile(row, type)
            val dm = channel.isDmChannel() || row.isDmChannel()
            val searchAuthor = row.nested("author")
            val user = catalog.users[row.text("user_id")] ?: searchAuthor
            val createdAt = row.text("created_at")
            val date = day(createdAt).let { if (it.substringBefore('/') == year) it.substringAfter('/') else it }
            val body = if (file) row.text("file_name") else row.text("snippet")
            val emoji = if (file) emptyMap() else timelineBodyEmojis(base, row, row, body, false, workspace)
            val media = if (file) timelineAttachmentMedia(row) { translatedTimelineMediaName(it, catalog.label) }
                ?.takeIf { it.kind == TimelineMediaKind.Image }
                ?.let { it.copy(sensitive = it.sensitive || channel.flag("is_nsfw")) } else null
            val link = if (file || row.text("kind") == "note") null else resolve(row)
            SearchResultItem(
                key = globalSearchKey(row, type),
                author = user.dmUserName() ?: searchAuthor.dmUserName() ?: catalog.label("sync.user"),
                body = body,
                time = listOf(date, time(createdAt)).filter(String::isNotBlank).joinToString(" "),
                destination = if (dm) destinations.getOrPut(id) { catalog.dmTitle(channel, pending) } else row.text("channel_name"),
                dm = dm,
                inThread = row.text("parent_id").isNotEmpty(),
                file = file,
                fileSize = if (file) attachmentSize(row.text("file_size")) else null,
                emoji = emoji,
                needsWorkspaceEmoji = !file && hasMissingWorkspaceEmoji(body, emoji),
                avatar = timelineAvatarUrl(base, user, searchAuthor),
                media = media,
                linkCard = link?.let { summalyCard(it.url, it.preview, emptySet()) },
            )
        }
    }
}
