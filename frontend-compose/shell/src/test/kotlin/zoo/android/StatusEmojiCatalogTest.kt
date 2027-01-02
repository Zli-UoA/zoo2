package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import zoo.android.ui.AndroidScreen
import zoo.android.ui.ChannelItem
import zoo.android.ui.ChannelListFilter
import zoo.android.ui.ChannelSection
import zoo.android.ui.ChannelSectionKind
import zoo.android.ui.shownChannelSections
import zoo.android.ui.InputState
import zoo.android.ui.TimelineItem
import zoo.liveUserStatuses
import zoo.obj

class StatusEmojiCatalogTest {
    private val statuses = liveUserStatuses(listOf(
        obj("id" to "nagi", "status_emoji" to ":party:", "status_text" to "展示の準備", "status_expires_at" to null),
    ), 0L)

    private fun needs(screens: List<AndroidScreen?>, editor: List<String>, index: Map<String, String> = emptyMap()) =
        needsStatusEmojiCatalog(shownStatusEmoji(screens, null, editor, statuses), index)

    @Test
    fun onlyStatusesShownOnTheScreenNeedTheCustomEmojiCatalog() {
        // 名簿の誰かが未取得の :party: を使っていても、ステータスを出さない設定では一覧を読まない。
        assertFalse(needs(listOf(AndroidScreen.Settings(emptyList()), null), emptyList()))
        val conversation = AndroidScreen.Conversation("dev", "開発", "",
            listOf(TimelineItem("m1", "なぎ", "資料を置きました。", "11:59", authorId = "nagi")), InputState())
        assertTrue(needs(listOf(conversation, null), emptyList()))
        assertFalse(needs(listOf(conversation, null), emptyList(), mapOf(":party:" to "https://zoo.test/party.png")))
        // 編集中の下書きの絵文字も画像にする。
        assertTrue(needs(listOf(AndroidScreen.Settings(emptyList())), listOf(":party:")))
        // 409 で受け取った今の値（競合時のカード）の絵文字も、下書きに写す前から画像にする。
        assertTrue(needs(listOf(AndroidScreen.Settings(emptyList())), listOf("", ":party:")))
        assertFalse(needs(listOf(AndroidScreen.Settings(emptyList())), listOf("🍱", "🚃")))
    }

    @Test
    fun theDetailEmojiReadForSomeoneOutsideTheRosterNeedsTheCatalog() {
        // 名簿にいない相手を個別に読んだステータスは名簿の値にないので、詳細に示す絵文字として渡す。
        val none = zoo.UserStatuses.Empty
        assertTrue(needsStatusEmojiCatalog(shownStatusEmoji(listOf(AndroidScreen.Settings(emptyList())), ":party:", emptyList(), none), emptyMap()))
        assertFalse(needsStatusEmojiCatalog(shownStatusEmoji(listOf(AndroidScreen.Settings(emptyList())), null, emptyList(), none), emptyMap()))
    }

    @Test
    fun hiddenDmsInTheChannelListDoNotNeedTheCatalog() {
        val channels = AndroidScreen.Channels(listOf(
            ChannelSection("チャンネル", listOf(ChannelItem("dev", "開発"))),
            ChannelSection("DM", listOf(ChannelItem("dm", "なぎ", direct = true, peerId = "nagi")), ChannelSectionKind.DirectMessages),
        ))
        fun needsWith(filter: ChannelListFilter, collapsed: List<String>, threadCollapsed: List<String> = emptyList()) =
            needsStatusEmojiCatalog(shownStatusEmoji(listOf(channels), null, emptyList(), statuses) {
                shownChannelSections(it, filter, collapsed, threadCollapsed)
            }, emptyMap())
        // 一覧に出ている DM の相手は数える。
        assertTrue(needsWith(ChannelListFilter.All, emptyList()))
        // 「参加中のスレッド」は DM を除くので、DM の相手のステータスでは一覧を読まない。
        assertFalse(needsWith(ChannelListFilter.JoinedThreads, emptyList()))
        // DM の区分を折りたたんだ間も読まない。
        assertFalse(needsWith(ChannelListFilter.All, listOf(ChannelSectionKind.DirectMessages.name)))
        // 絞り込みごとの開閉は別に持つ（スレッドの絞り込みの開閉は通常の一覧に持ち越さない）。
        assertTrue(needsWith(ChannelListFilter.All, emptyList(), listOf(ChannelSectionKind.DirectMessages.name)))
    }

    @Test
    fun aHiddenSideListDoesNotCount() {
        val dms = AndroidScreen.Channels(listOf(
            ChannelSection("DM", listOf(ChannelItem("dm", "なぎ", direct = true, peerId = "nagi")), ChannelSectionKind.DirectMessages),
        ))
        val conversation = AndroidScreen.Conversation("dev", "開発", "", emptyList(), InputState())
        val pane = ChannelListPane()
        fun needs() = needsStatusEmojiCatalog(shownStatusEmoji(statusEmojiScreens(conversation, dms, pane), null, emptyList(), statuses), emptyMap())
        // レールの展開や横幅の不足で会話の横の一覧が隠れている間は、最後の行が残っていても数えない。
        assertFalse(needs())
        // AndroidScreens が一覧を描いている間だけ数える。
        val release = pane.retain()
        assertTrue(needs())
        release()
        assertFalse(needs())
    }

    @Test
    fun accountEmojiInAShownStatusUsesTheSharedAccountList() {
        val shown = shownStatusEmoji(listOf(AndroidScreen.Settings(emptyList())), null, listOf(":@nagi:"), statuses)
        assertTrue(needsStatusAccountProfiles(shown))
        assertFalse(needsStatusEmojiCatalog(shown, emptyMap()))
        assertFalse(needsStatusAccountProfiles(listOf("🍱", ":party:")))
    }

    @Test
    fun aMemberOutsideTheLoadedRosterIsNotShownAsUnset() {
        // 名簿に行があれば、その値（なければ未設定）を示す。プロフィールは読まない。
        assertEquals(MemberStatusSource.Roster, memberStatusSource(listed = true, synced = false, failed = false))
        assertEquals(MemberStatusSource.Roster, memberStatusSource(listed = true, synced = true, failed = false))
        // 名簿が今の接続で追いつく前に行がなければ、「未設定」とせず待つ。同期に失敗していれば再読み込みを示す。
        assertEquals(MemberStatusSource.Waiting, memberStatusSource(listed = false, synced = false, failed = false))
        assertEquals(MemberStatusSource.RosterFailed, memberStatusSource(listed = false, synced = false, failed = true))
        // 追いついた名簿にもいない（ゲストから見た、共通のチャンネルがない相手など）なら、プロフィールを読む。
        assertEquals(MemberStatusSource.Profile, memberStatusSource(listed = false, synced = true, failed = true))
    }

    @Test
    fun accountEmojiCanBeFoundInThePickerByNameAndDisplayName() {
        // ステータスの絵文字シートは、共有のアカウント一覧からアカウント絵文字を選択肢に入れる。@名でも表示名でも見つかる。
        val choices = accountEmojiChoices(listOf(
            obj("username" to "nagi", "display_name" to "凪", "avatar_url" to "https://avatar.test/nagi.png"),
            obj("username" to "tsumugi", "display_name" to "つむぎ", "avatar_url" to null),
        ), "アカウント")
        assertEquals(listOf(":@nagi:"), zoo.android.ui.rankEmojiChoices(choices, "nagi").map { it.value })
        assertEquals(listOf(":@tsumugi:"), zoo.android.ui.rankEmojiChoices(choices, "つむぎ").map { it.value })
    }
}
