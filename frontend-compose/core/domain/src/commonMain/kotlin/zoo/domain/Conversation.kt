package zoo.domain

/** アカウントとウィンドウは呼び出し元が所有し、操作時にその中で訪問と宛先を照合する。 */
data class ConversationTarget(val visitId: String, val channelId: String, val threadId: String?)

/** 共有、転送、通常の投稿、スレッドの再開で同じ投稿制限を使う。 */
data class ChannelPolicy(
    val deleted: Boolean,
    val archived: Boolean,
    val encrypted: Boolean,
    val managersOnly: Boolean,
    val manager: Boolean,
) {
    val allowsPosting get() = !managersOnly || manager
    val allowsForwarding get() = !deleted && !encrypted
    fun canParticipate(member: Boolean) = member && !deleted && !archived
    fun canPost(member: Boolean) = canParticipate(member) && allowsPosting
}

/** 既読位置より古い端まで連続して取得できているか。保存済みの範囲だけでは既読を送らない。 */
data class ReadCoverage(val loaded: Boolean, val hasOlder: Boolean, val oldestMillis: Long?) {
    fun missingUnreadStart(hasUnread: Boolean, readAt: Long): Boolean =
        hasUnread && (!loaded || hasOlder && (oldestMillis == null || oldestMillis > readAt))
}

/** 時系列順の、同期で確定した親投稿だけを読み進める。 */
class UnreadBoundary(private val myId: String, private val readAt: Long?) {
    var firstUnread: String? = null
        private set
    var latestOther: Long? = null
        private set

    fun include(id: String, authorId: String, createdAt: Long, inPage: Boolean) {
        if (authorId == myId) return
        latestOther = maxOf(latestOther ?: createdAt, createdAt)
        if (inPage && firstUnread == null && readAt != null && createdAt > readAt) firstUnread = id
    }
}
