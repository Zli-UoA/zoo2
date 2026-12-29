package zoo.android.ui

import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

typealias ThemeTopic = zoo.ThemeTopicDefinition

/** フォルダの開閉を保存する `SharedPreferences`（`preferences`）のキー。 */
fun themeTopicFolderPreferenceKey(apiBaseUrl: String, userId: String) = "$apiBaseUrl:$userId:theme-topic-folders:v1"

class ThemeTopicFolderState(private val preferences: SharedPreferences, private val key: String) {
    private var collapsed by mutableStateOf(preferences.getStringSet(key, null).orEmpty().toSet())

    fun isOpen(prefix: String): Boolean = prefix !in collapsed

    fun setOpen(prefix: String, open: Boolean) {
        collapsed = if (open) collapsed - prefix else collapsed + prefix
        preferences.edit().putStringSet(key, collapsed).apply()
    }
}

sealed interface ChannelListEntry {
    data class Channel(val channel: ChannelItem) : ChannelListEntry
    data class Folder(val topic: ThemeTopic, val channels: List<ChannelItem>) : ChannelListEntry
}

/** 接頭辞と全チャンネルの照合は一覧を準備するときに済ませ、画面では選択したタブで絞る。 */
class ChannelFolders(private val channels: List<ChannelItem>, topics: List<ThemeTopic>) {
    private val all = themeTopicFolders(channels, topics)

    fun visible(rows: List<ChannelItem>): List<ChannelListEntry> {
        if (rows === channels) return all
        val visible = rows.mapTo(hashSetOf()) { it.id }
        return all.mapNotNull { entry ->
            when (entry) {
                is ChannelListEntry.Channel -> entry.takeIf { it.channel.id in visible }
                is ChannelListEntry.Folder -> {
                    val children = entry.channels.filter { it.id in visible }
                    if (children.isEmpty()) null else ChannelListEntry.Folder(entry.topic, children)
                }
            }
        }
    }
}

fun List<ChannelSection>.withFolders(topics: List<ThemeTopic>) = if (topics.isEmpty()) this else map { section ->
    if (section.kind != ChannelSectionKind.Joined) section
    else section.copy(folders = ChannelFolders(section.channels, topics))
}

fun themeTopicFolders(
    channels: List<ChannelItem>, topics: List<ThemeTopic>, visible: List<ChannelItem> = channels,
): List<ChannelListEntry> {
    val visibleIds = if (visible === channels) null else visible.mapTo(hashSetOf()) { it.id }
    val longestFirst = topics.sortedByDescending { it.prefix.length }
    val folders = mutableMapOf<String, MutableList<ChannelItem>>()
    return buildList {
        for (channel in channels) {
            val topic = longestFirst.firstOrNull { channel.title.startsWith(it.prefix) }
            if (topic == null) {
                if (visibleIds == null || channel.id in visibleIds) add(ChannelListEntry.Channel(channel))
            } else {
                val children = folders.getOrPut(topic.prefix) {
                    mutableListOf<ChannelItem>().also { add(ChannelListEntry.Folder(topic, it)) }
                }
                if (visibleIds == null || channel.id in visibleIds) children.add(channel)
            }
        }
        removeAll { it is ChannelListEntry.Folder && it.channels.isEmpty() }
    }
}
