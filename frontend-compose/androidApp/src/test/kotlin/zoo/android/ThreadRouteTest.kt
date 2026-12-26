package zoo.android

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import zoo.PageScope

class ThreadRouteTest {
    @Test
    fun returningToAnOlderSearchHitDoesNotPreviewTheLiveConversation() {
        assertFalse(canPreviewLiveConversation(PageScope.Main, fromUnreadWindow = false))
        assertFalse(canPreviewLiveConversation(PageScope.Replies("root"), fromUnreadWindow = false))
        assertFalse(canPreviewLiveConversation(null, fromUnreadWindow = true))
        assertTrue(canPreviewLiveConversation(null, fromUnreadWindow = false))
    }

    /** 一覧・リンクから開いたスレッド（`?thread=`）を閉じたら、履歴の現在位置をチャンネル本体に置き換える（戻ったときに開き直さない）。 */
    @Test
    fun closingAThreadOpenedFromTheListReplacesItsRoute() {
        assertTrue(closingThreadLeavesRoute("/channels/room?thread=t1&open=1", "t1", focusParent = null))
        // 返信の通知（`message` の親がスレッド）も、これまでどおり置き換える。
        assertTrue(closingThreadLeavesRoute("/channels/room?message=m1&open=1", "t1", focusParent = "t1"))
        // 経路が指していないスレッド（本文の「返信」から開いたもの）は、履歴を変えない。
        assertFalse(closingThreadLeavesRoute("/channels/room", "t1", focusParent = null))
        assertFalse(closingThreadLeavesRoute("/channels/room?thread=t2&open=1", "t1", focusParent = null))
    }
}
