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
        val channels = listOf("z-api", "z", "z-api-client", "z-", "z_資料", "z-web", "Z-system", "unused-a", "zebra", "z_api")
            .map { ChannelItem(it, it) }.toMutableList()
        channels[0] = channels[0].copy(unread = true, threads = listOf(ChannelThreadItem("t", "Release", 2)))
        val hyphen = ThemeTopic("z-", "ハイフン")
        val underscore = ThemeTopic("z_", "アンダースコア")
        val generic = ThemeTopic("z", "共通")
        val api = ThemeTopic("z-api-", "API")
        assertEquals(listOf(
            ChannelListEntry.Folder(hyphen, listOf(channels[0], channels[3], channels[5])),
            ChannelListEntry.Folder(generic, listOf(channels[1], channels[8])),
            ChannelListEntry.Folder(api, listOf(channels[2])),
            ChannelListEntry.Folder(underscore, listOf(channels[4], channels[9])),
            ChannelListEntry.Channel(channels[6]),
            ChannelListEntry.Channel(channels[7]),
        ), themeTopicFolders(channels, listOf(generic, hyphen, underscore, api)))
        assertEquals(channels.map { ChannelListEntry.Channel(it) }, themeTopicFolders(channels, emptyList()))
    }
}
