package zoo.android

import androidx.compose.ui.text.TextRange
import androidx.compose.runtime.*
import zoo.*
import zoo.android.ui.*

/** フィードに必要な状態と、別画面の表示を伴う操作。 */
interface FeedWindow : WindowNavigation {
    val feedDisplayReady: Boolean
    val postRevision: Int
    val profileReloadRequest: Int
    val postReloadRequest: Int
    val profileAccountRetry: Int
    suspend fun restoreFeedDisplay()
    suspend fun observeProfileAccount()
    suspend fun observeActivePost()
    fun refreshActiveProfile(includeHead: Boolean = true)
    val home: HomeTimeline
    val bubble: BubbleController
    val inbox: InboxContent
    val workspaceEmojiIndex: Map<String, String>
    val profileTimeline: HomeTimeline?
    val profile: Row
    val profileAccountLoadFailed: Boolean
    val followState: FollowState?
    val followBusy: Boolean
    val followResponses: Map<String, FollowResponse>
    val editing: AndroidUiAction.ActOnEntry?
    val editingPost: Boolean
    val editDraft: String
    val editSelection: TextRange?
    val openedPostId: String?
    val postDetail: List<Row>
    val postPending: Boolean
    val postLoadFailed: Boolean
    val postChannelId: String?
    val postSettingsReady: Boolean
    val postVisibility: String
    var postDraft: String
    var postSelection: TextRange?
    val postFiles: AttachmentDrafts
    val photosOpen: Boolean
    val recent: List<RecentPhoto>
    val inputMenu: InputTool?
    val quoteDraft: TimelineItem?
    val replyDraft: String
    val replyFocusRequest: Int
    val replySelection: TextRange?
    val replyLastSend: String?
    val federatePost: Boolean
    val federationAvailable: Boolean
    val federationPending: Boolean
    val saving: Boolean
    val forwardingId: String?
    val previewsOpen: Boolean
    val mediaOpen: Boolean
    var confirmingEntry: AndroidUiAction.ActOnEntry?
    fun confirmDelete(post: Boolean)
    fun replyOptions(id: String): HomeReplyOptions?
    fun rememberEntry(entry: PreparedEntry)
    fun withOutgoing(key: String, entries: List<TimelineItem>, newestFirst: Boolean = false): List<TimelineItem>
    fun resumeHome()
    fun homeInvalidated(reason: HomeLive.Refresh)
}
