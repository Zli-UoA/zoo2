package zoo.android

import io.ktor.http.encodeURLParameter
import zoo.*
import zoo.android.ui.*

/** 検索結果から開ける投稿・画像・ユーザーを、タップした時点の参加情報で判定する。 */
class SearchWindow(
    private val app: Session,
    private val navigation: NavigationHistory,
    searchScope: kotlinx.coroutines.CoroutineScope,
) : SearchPreviewAccess {
    val results = GlobalSearchController(app, searchScope, initiallyVisible = false)
    val controls = SearchControls(results)
    val links = SearchPreviewLinks()

    private val mediaName: (TimelineMediaKind) -> String = { kind -> translatedTimelineMediaName(kind) { app.t(it) } }

    fun forgetSearchPreviews(rows: List<Row>) {
        rows.forEach { row ->
            if (row.present("deleted_at") || row.present("ciphertext")) {
                links.remove(row.text("channel_id"), row.text("id"))
                if (row.present("deleted_at")) results.removeDeletedMessage(row.text("channel_id"), row.text("id"))
            }
        }
    }

    fun openSearchCandidate(action: AndroidUiAction.OpenSearchCandidate, openProfile: (Row) -> Unit) {
        when (action.directory) {
            SearchDirectory.Channels -> {
                val channel = currentSearchChannel(action.id)?.takeUnless { it.isDmChannel() } ?: return
                controls.rememberSearch(returning = true)
                navigation.navigate("/channels/${channel.text("id").encodeURLParameter()}")
            }
            SearchDirectory.Users -> {
                val user = app.repo.users.displayRows.value.firstOrNull {
                    it.text("id") == action.id && isSearchUser(it)
                } ?: return
                controls.rememberSearch()
                openProfile(user)
            }
        }
    }

    fun openSearchResult(action: AndroidUiAction.OpenSearchResult) {
        val search = results
        search.items.firstOrNull { globalSearchKey(it, search.type) == action.key }
            ?.takeIf { currentSearchChannel(it.text("channel_id")) != null }
            // `open` makes each tap a new request: the conversation keeps the last opened target and
            // would otherwise stay where it was scrolled when the same result is opened again.
            ?.let {
                controls.rememberSearch()
                navigation.navigate(globalSearchDestination(it, search.type) + "&open=${kotlin.time.Clock.System.now().toEpochMilliseconds()}")
            }
    }

    private fun searchMemberChannels(members: List<Row>): Set<String> =
        members.asSequence().filter { it.text("user_id") == app.config.userId && !it.present("deleted_at") }
            .map { it.text("channel_id") }.toSet()

    private fun isSearchGuest(user: Row?): Boolean = user == null || user.flag("is_guest")

    private fun isSearchUser(user: Row): Boolean =
        !user.flag("is_deactivated") && user.dmUserName() != null

    private fun currentSearchChannel(id: String): Row? {
        if (id in app.repo.channelsWithoutAccess.value) return null
        val members = searchMemberChannels(app.repo.members.rows.value)
        val guest = isSearchGuest(app.repo.users.displayRows.value.firstOrNull { it.text("id") == app.config.userId })
        return app.repo.channels.rows.value.firstOrNull { it.text("id") == id }
            ?.takeIf { searchChannelVisible(it, id in members, guest, app.isEncryptedChannel(id)) }
    }

    override fun canKeepMediaPreview(selection: TimelineMediaSelection): Boolean {
        val target = selection.searchTarget ?: return true
        val channel = currentSearchChannel(target.channelId) ?: return false
        if (channel.flag("is_nsfw") && !selection.selected.sensitive) return false
        val message = target.messageId?.let { app.repo.linkedMessages.peek(target.channelId, it) }
        return message == null || !searchParentUnavailable(message)
    }

    override fun unavailable(selection: TimelineMediaSelection, message: LinkedMessageState): Boolean {
        if (!searchParentUnavailable(message)) return false
        val target = selection.searchTarget ?: return false
        val parent = message.row
        if (parent is LinkedRow.Missing || (parent is LinkedRow.Found && parent.row.present("deleted_at"))) {
            target.messageId?.let { results.removeDeletedMessage(target.channelId, it) }
        }
        return true
    }

    private fun searchParentUnavailable(message: LinkedMessageState): Boolean =
        message.hasCiphertext || message.accessRejected || when (val parent = message.row) {
            LinkedRow.Missing -> true
            is LinkedRow.Found -> parent.row.present("deleted_at") || parent.row.present("ciphertext")
            LinkedRow.Loading, LinkedRow.Failed -> false
        }

    fun openSearchMedia(action: AndroidUiAction.OpenSearchMedia, open: (TimelineMediaSelection) -> Unit) {
        val search = results
        val row = search.items.firstOrNull {
            isGlobalSearchFile(it, search.type) && globalSearchKey(it, search.type) == action.key
        } ?: return
        val id = row.text("channel_id")
        val parent = row.text("message_id").takeIf { it.isNotBlank() } ?: return
        val media = currentSearchChannel(id)?.let { searchImage(row, it) } ?: return
        if (media.sensitive && !action.revealedSensitive) return
        val selection = TimelineMediaSelection(listOf(media), 0, ChannelLinkTarget(id, parent))
        if (canKeepMediaPreview(selection)) {
            controls.rememberSearch()
            open(selection)
        }
    }

    private fun searchImage(row: Row, channel: Row): TimelineMedia? =
        timelineAttachmentMedia(row, mediaName)?.takeIf { it.kind == TimelineMediaKind.Image }
            ?.let { it.copy(sensitive = it.sensitive || channel.flag("is_nsfw")) }
}
