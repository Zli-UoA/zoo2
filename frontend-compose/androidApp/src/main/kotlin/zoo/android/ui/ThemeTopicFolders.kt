package zoo.android.ui

import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import zoo.obj
import zoo.rows
import zoo.text

internal data class ThemeTopic(val prefix: String, val name: String)

/**
 * `GET /api/workspace/theme-topics` の応答（`{"topics": [...]}`）と、その端末内の控えを読む。
 * 形が違えば `null`（直前の一覧を使い続ける）。空の接頭辞・名前は使わない。
 */
internal fun themeTopicsFrom(response: JsonElement): List<ThemeTopic>? =
    ((response as? JsonObject)?.get("topics") as? JsonArray)?.rows()?.mapNotNull { row ->
        val prefix = row.text("prefix")
        val name = row.text("name")
        if (prefix.isNotEmpty() && name.isNotEmpty()) ThemeTopic(prefix, name) else null
    }

/** 最後に取得できたテーマトピックの控えのキー。アカウントのキャッシュ（`accountCacheDirectory`）に置く。 */
internal fun themeTopicCacheKey(apiBaseUrl: String, userId: String) = "zoo-compose:theme-topics:v1:$apiBaseUrl:$userId"

/** フォルダの開閉を保存する `SharedPreferences`（`preferences`）のキー。 */
internal fun themeTopicFolderPreferenceKey(apiBaseUrl: String, userId: String) = "$apiBaseUrl:$userId:theme-topic-folders:v1"

/** 控えは応答と同じ形で保存し、読むときも [themeTopicsFrom] を使う。 */
internal fun encodeThemeTopics(topics: List<ThemeTopic>): String =
    obj("topics" to JsonArray(topics.map { obj("prefix" to it.prefix, "name" to it.name) })).toString()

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
    val longestFirst = topics.sortedByDescending { it.prefix.length }
    val folders = mutableMapOf<String, MutableList<ChannelItem>>()
    return buildList {
        for (channel in channels) {
            val topic = longestFirst.firstOrNull { channel.title.startsWith(it.prefix) }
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
