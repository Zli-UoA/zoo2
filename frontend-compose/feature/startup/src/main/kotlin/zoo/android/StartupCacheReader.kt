package zoo.android

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.withContext
import zoo.Row
import zoo.android.ui.AndroidScreen
import zoo.android.ui.InputState
import zoo.android.ui.TimelineItem
import zoo.android.ui.translatedTimelineMediaName
import zoo.endpoint
import zoo.nested
import zoo.text

internal fun StartupDisplaySource.canOpenNotification(path: String): Boolean {
    if (!path.startsWith("/channels/")) return false
    val server = folders.account.server
    val target = (parseContentAppLink(endpoint(server, path), server) as? ContentAppLink.Channel)?.target ?: return false
    return target.channelId in initialIndex.channels
}

fun StartupDisplaySource.reader(language: String, translator: AppTranslator) =
    StartupCacheReader(this, language) { name, args -> translator.t(name, *args.toList().toTypedArray()) }

class StartupCacheReader(
    private val startup: StartupDisplaySource,
    private val language: String,
    private val translate: (String, Map<String, String>) -> String,
) : StartupReader {
    private val account = startup.folders.account
    private val saved = startup.saved
    private val cache = startup.cache
    private fun label(name: String) = translate(name, emptyMap())

    override suspend fun inbox(): StartupInbox = withContext(startupDisplayDispatcher) {
        val notifications = cache.notifications(language, saved.users.values, startup::canOpenNotification, translate)
        val index = if (notifications.mentions.isEmpty() && startup.initialLanguage == language) startup.initialIndex
        else StartupIndex(saved.sections(account, language, notifications.mentions, includeSelfDmRow = true, translate = ::label),
            startup.folders.topics)
        StartupInbox(notifications, index)
    }

    private fun entries(rows: List<Row>, home: StartupHomeSource?): List<TimelineItem> {
        if (rows.isEmpty()) return emptyList()
        val mapper = TimelineEntryMapper(account.server, account.userId,
            androidTimestampFormatter("HH:mm", language), androidTimestampFormatter("yyyy/MM/dd", language),
            instanceColors = home?.display?.instanceColors.orEmpty(),
            mediaName = { translatedTimelineMediaName(it, ::label) })
        val interactions = postInteractionIndex(rows)
        return rows.map { mapper.entry(it, saved.users, parentDisplay = interactions::get) }
            .distinctBy(TimelineItem::entryKey)
    }

    override suspend fun timeline(home: StartupHomeSource) = withContext(startupDisplayDispatcher) {
        StartupTimeline(home, entries(home.display.home?.posts.orEmpty(), home))
    }

    private fun homePost(id: String, home: StartupHomeSource?, detail: TimelineItem?): TimelineItem? {
        val displayed = home?.display?.displayed(language)
        if (!displayed.isNullOrEmpty()) return displayed.displayedPost(id, detail)
        val rows = home?.display?.home?.posts ?: return detail
        val matching = rows.filter { row ->
            val post = row.nested("post").ifEmpty { row }
            post.text("id") == id || post.text("parent_id") == id
        }
        // 親の公開状態と削除をホームと同じ変換で確認する。
        return entries(matching, home).displayedPost(id).withSavedDetail(detail)
    }

    override suspend fun post(target: StartupDestination, home: StartupHomeSource?): AndroidScreen? =
        withContext(startupDisplayDispatcher) {
            val id = requireNotNull(target.post)
            val prepared = entries(cache.post(id), home)
            val detail = prepared.firstOrNull { it.id == id }
            val root = homePost(id, home, detail)?.startupPost() ?: return@withContext null
            val replies = prepared.filterNot { it.id == id }.map { it.startupPost() }
            AndroidScreen.Post(root, replies, InputState(), online = false, parent = target.page)
        }

    override suspend fun conversation(target: StartupDestination, viewport: CoroutineScope): AndroidScreen? =
        withContext(startupDisplayDispatcher) {
            val id = requireNotNull(target.channel)
            val selected = if (startup.initialLanguage == language) startup.initialIndex.channels[id]
            else saved.selectedChannel(account, id, language, ::label)
            val row = startup.rowsById[id] ?: return@withContext null
            if (selected == null) return@withContext null
            cache.openConversation(row, selected.title, saved.users, language,
                target.thread, target.focus.takeIf { target.thread == null || target.thread == target.linkedThread },
                target.linkedThread, viewport, saved, ::label)
        }
}
