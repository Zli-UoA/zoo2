package zoo.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import zoo.PageScope
import zoo.linkedThread

class ThreadRouteTest {
    @Test fun anotherMessageNotificationInTheSameChannelLeavesThePreviouslyOpenedThread() {
        val navigation = NavigationHistory("/channels/room?message=old&thread=old")
        navigation.openNotification("/channels/room?message=next")
        assertNull(navigation.thread)
        navigation.thread = "inline"
        navigation.openNotification("/channels/room?message=next")
        assertNull(navigation.thread)
        navigation.openNotification("/channels/room?message=reply&thread=parent")
        assertEquals("parent", navigation.thread)
    }

    @Test
    fun returningToAnOlderSearchHitDoesNotPreviewTheLiveConversation() {
        assertFalse(canPreviewLiveConversation(PageScope.Main, fromUnreadWindow = false))
        assertFalse(canPreviewLiveConversation(PageScope.Replies("root"), fromUnreadWindow = false))
        assertFalse(canPreviewLiveConversation(null, fromUnreadWindow = true))
        assertTrue(canPreviewLiveConversation(null, fromUnreadWindow = false))
    }

    @Test
    fun explicitThreadLinkKeepsItsFocusBeforeTheTargetArrives() {
        val navigation = NavigationHistory("/channels/room")
        val parentLink = "/channels/room?message=root&thread=root&open=1"
        navigation.openNotification(parentLink)
        assertEquals("root", navigation.thread)
        assertEquals("root", threadFocusMessage(focusMessageId(parentLink), navigation.thread,
            linkedThread(parentLink), parent = "", showingFocus = false))

        val replyLink = "/channels/room?message=reply&thread=root&open=2"
        navigation.navigate(replyLink)
        assertEquals("reply", threadFocusMessage(focusMessageId(replyLink), navigation.thread,
            linkedThread(replyLink), parent = null, showingFocus = false))

        assertTrue(showCachedRepliesForThreadLink(navigation.thread, linkedThread(replyLink),
            focusMessageId(replyLink), "reply", emptyList()))
        assertFalse(showCachedRepliesForThreadLink(navigation.thread, "another-root",
            focusMessageId(replyLink), "reply", emptyList()))

        // The same parent message in the channel route does not focus a manually opened thread.
        assertNull(threadFocusMessage("root", "root", linkedThread("/channels/room?message=root"),
            parent = "", showingFocus = false))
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
