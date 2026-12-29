package zoo

import kotlinx.coroutines.flow.StateFlow

/** アカウントごとに一つのセッションが共有する表と、その寿命を管理する操作。 */
interface SessionRepository {
    val config: Config
    val platform: Platform
    val encryptedChannels: EncryptedChannelHistory
    val api: RequestApi
    val channels: SyncedTable
    val users: SyncedTable
    val members: SyncedTable
    /** チャンネル一覧・検索・共有先。表示名までそろった名簿。 */
    val directory: StateFlow<WorkspaceDirectory>
    val directorySources: StateFlow<DisplaySources<WorkspaceDirectory>>
    /** 会話の入室先。参加者名は補足で、チャンネルと参加がそろえば本文を開ける。 */
    val conversationDirectory: StateFlow<WorkspaceDirectory>
    val notificationSettings: SyncedTable
    val notifications: SyncedTable
    val channelsWithoutAccess: StateFlow<Set<String>>
    val linkedMessages: LinkedMessages
    var navigationCacheLimit: Int
    var onSidebarChannelsChanged: (Set<String>) -> Unit

    fun observeEncryption(id: String)
    fun cachedMessages(channelId: String): List<Row>
    fun hasLoadedCiphertext(channelId: String): Boolean
    fun table(name: String, channelId: String = ""): SyncedTable
    fun sidebarChannelExcluded(id: String): Boolean
    fun membershipJoinedAt(id: String): String?
    suspend fun forgetChannelMembership(id: String, priorJoinedAt: String?)
    suspend fun confirmChannels(current: Set<String>, restore: suspend (Set<String>) -> Unit = {}): Set<String>
    suspend fun invalidateChannel(channelId: String)
    suspend fun invalidateChannels(ids: Set<String>)
    fun retainChannel(channelId: String): () -> Unit
    fun messages(channelId: String): SyncedTable
    fun canPrefetchChannel(channelId: String, unreadSince: Long? = null): Boolean
    suspend fun prefetchChannel(
        channelId: String,
        unreadSince: Long? = null,
        keepInMemory: Boolean = true,
        activeChannel: () -> String?,
    )
    fun refresh(reconnect: Boolean = false, activeChannelId: String? = null)
    fun close()
}
