package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import zoo.android.ui.ChannelItem
import zoo.android.ui.ChannelListEntry
import zoo.android.ui.ChannelThreadItem
import zoo.android.ui.ThemeTopic
import zoo.android.ui.themeTopicFolders

class ThemeTopicFoldersTest {
    @Test fun longestRegisteredPrefixWinsWithoutChangingChannelItems() {
        val channels = listOf("開発-api", "開発", "開発-api-client", "開発-", "開発_資料", "開発-web", "Design-system", "unused-a", "開発-api-")
            .map { ChannelItem(it, it) }.toMutableList()
        channels[0] = channels[0].copy(unread = true, threads = listOf(ChannelThreadItem("t", "Release", 2)))
        val development = ThemeTopic("開発", "開発部")
        val api = ThemeTopic("開発-api", "API")
        assertEquals(listOf(
            ChannelListEntry.Folder(development, listOf(channels[0], channels[3], channels[5])),
            ChannelListEntry.Channel(channels[1]),
            ChannelListEntry.Folder(api, listOf(channels[2], channels[8])),
            *listOf(4, 6, 7).map { ChannelListEntry.Channel(channels[it]) }.toTypedArray(),
        ), themeTopicFolders(channels, listOf(development, api, ThemeTopic("design", "Design"))))
        assertEquals(channels.map { ChannelListEntry.Channel(it) }, themeTopicFolders(channels, emptyList()))
    }
}
