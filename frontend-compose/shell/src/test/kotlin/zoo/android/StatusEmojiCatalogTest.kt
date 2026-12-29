package zoo.android

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import zoo.android.ui.AndroidScreen
import zoo.android.ui.InputState
import zoo.android.ui.TimelineItem
import zoo.liveUserStatuses
import zoo.obj

class StatusEmojiCatalogTest {
    private val statuses = liveUserStatuses(listOf(
        obj("id" to "nagi", "status_emoji" to ":party:", "status_text" to "展示の準備", "status_expires_at" to null),
    ), 0L)

    @Test
    fun onlyStatusesShownOnTheScreenNeedTheCustomEmojiCatalog() {
        // 名簿の誰かが未取得の :party: を使っていても、ステータスを出さない設定では一覧を読まない。
        assertFalse(needsStatusEmojiCatalog(listOf(AndroidScreen.Settings(emptyList()), null), null, null, statuses, emptyMap()))
        val conversation = AndroidScreen.Conversation("dev", "開発", "",
            listOf(TimelineItem("m1", "なぎ", "資料を置きました。", "11:59", authorId = "nagi")), InputState())
        assertTrue(needsStatusEmojiCatalog(listOf(conversation, null), null, null, statuses, emptyMap()))
        assertFalse(needsStatusEmojiCatalog(listOf(conversation, null), null, null, statuses, mapOf(":party:" to "https://zoo.test/party.png")))
        // 編集中の下書きの絵文字も画像にする。
        assertTrue(needsStatusEmojiCatalog(listOf(AndroidScreen.Settings(emptyList())), null, ":party:", statuses, emptyMap()))
    }
}
