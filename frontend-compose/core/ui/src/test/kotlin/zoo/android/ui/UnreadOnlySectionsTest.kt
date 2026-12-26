package zoo.android.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class UnreadOnlySectionsTest {
    @Test
    fun keepsOnlyUnreadConversationsInEverySection() {
        val sections = listOf(
            ChannelSection("ピン留め", listOf(ChannelItem("ops", "運営", unreadMentions = 1), ChannelItem("news", "お知らせ")),
                ChannelSectionKind.Pinned),
            ChannelSection("参加中", listOf(ChannelItem("dev", "開発", unread = true), ChannelItem("chat", "雑談"))),
            ChannelSection("ダイレクトメッセージ", listOf(
                ChannelItem(SelfDmPendingId, "はる（自分）", isUserName = true, direct = true),
                ChannelItem("dm", "みずき", unread = true, isUserName = true, direct = true),
                ChannelItem("read-dm", "ゆい", isUserName = true, direct = true),
            ), ChannelSectionKind.DirectMessages),
        )
        val filtered = unreadOnlySections(sections, emptySet())
        assertEquals(listOf(listOf("ops"), listOf("dev"), listOf("dm")), filtered.map { section -> section.channels.map { it.id } })
        // 未読がない区分は見出しごと出さない。
        val readOnly = listOf(sections[0].copy(channels = listOf(ChannelItem("news", "お知らせ"))), sections[1])
        assertEquals(listOf(ChannelSectionKind.Joined), unreadOnlySections(readOnly, emptySet()).map { it.kind })
        // 横に並べて開いている会話は、読んだあとも残す。
        assertEquals(listOf("dev", "chat"), unreadOnlySections(listOf(sections[1]), setOf("chat")).single().channels.map { it.id })
    }
}
