package zoo.android.ui

import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

internal data class ThemeTopic(val prefix: String, val name: String)

internal class ThemeTopicFolderState(private val preferences: SharedPreferences, private val key: String) {
    private var collapsed by mutableStateOf(preferences.getStringSet(key, null).orEmpty().toSet())

    fun isOpen(prefix: String): Boolean = prefix !in collapsed

    fun setOpen(prefix: String, open: Boolean) {
        collapsed = if (open) collapsed - prefix else collapsed + prefix
        preferences.edit().putStringSet(key, collapsed).apply()
    }
}

internal sealed interface ChannelListEntry {
    data class Channel(val channel: ChannelItem) : ChannelListEntry
    data class Folder(val topic: ThemeTopic, val channels: List<ChannelItem>) : ChannelListEntry
}

internal fun themeTopicFolders(channels: List<ChannelItem>, topics: List<ThemeTopic>): List<ChannelListEntry> {
    val topicsByPrefix = topics.associateBy(ThemeTopic::prefix)
    val folders = mutableMapOf<String, MutableList<ChannelItem>>()
    return buildList {
        for (channel in channels) {
            // Search from the right so the longest registered prefix wins.
            val name = channel.title
            var boundary = name.lastIndexOf('-', name.length - 2)
            var topic: ThemeTopic? = null
            while (boundary > 0) {
                topic = topicsByPrefix[name.substring(0, boundary)]
                if (topic != null) break
                boundary = name.lastIndexOf('-', boundary - 1)
            }
            if (topic == null) {
                add(ChannelListEntry.Channel(channel))
            } else {
                folders.getOrPut(topic.prefix) {
                    mutableListOf<ChannelItem>().also { add(ChannelListEntry.Folder(topic, it)) }
                }.add(channel)
            }
        }
    }
}
