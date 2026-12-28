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

internal fun StartupChannels.canOpenNotification(path: String): Boolean {
    if (!path.startsWith("/channels/")) return false
    val server = folders.account.server
    val target = (parseContentAppLink(endpoint(server, path), server) as? ContentAppLink.Channel)?.target ?: return false
    return target.channelId in initialIndex.channels
}

internal fun StartupChannels.reader(language: String, translator: AppTranslator) =
    StartupCacheReader(this, language) { name, args -> translator.t(name, *args.toList().toTypedArray()) }

internal class StartupCacheReader(
    private val startup: StartupChannels,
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
        else StartupIndex(saved.sections(account, language, notifications.mentions, includeSelfDmRow = true, translate = ::label))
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

    override suspend fun post(target: StartupDestination, home: StartupHomeSource?): AndroidScreen? =
        withContext(startupDisplayDispatcher) {
            val id = requireNotNull(target.post)
            val rows = cache.post(id).ifEmpty {
                home?.display?.home?.posts.orEmpty().filter { it.nested("post").ifEmpty { it }.text("id") == id }
            }
            val prepared = entries(rows, home).map {
                it.copy(readOnlyPost = true, editable = false, canReact = false, canRepost = false, canQuoteRenote = false)
            }
            val root = prepared.firstOrNull { it.id == id } ?: return@withContext null
            AndroidScreen.Post(root, prepared.filter { it !== root }, InputState(), online = false, parent = target.page)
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
