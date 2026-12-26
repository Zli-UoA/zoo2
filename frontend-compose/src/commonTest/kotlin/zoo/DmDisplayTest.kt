package zoo

import kotlin.test.*

class DmDisplayTest {
    @Test fun directMessageBeforeMembershipSyncNeverUsesTheInternalNameOrUserId() {
        fun title(peer: Row) = dmDisplay("edm:me:peer", "me", mapOf("peer" to peer), "ja",
            { if (it == "dms.untitled") "ダイレクトメッセージ" else it }) { emptyList() }.title

        assertEquals("ダイレクトメッセージ", title(obj("user_id" to "peer")))
        assertEquals("はる", title(obj("display_name" to "はる", "user_name" to "haru")))
    }
}
