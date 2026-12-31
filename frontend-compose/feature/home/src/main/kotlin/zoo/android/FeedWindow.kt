package zoo.android

import androidx.compose.ui.text.TextRange
import zoo.*
import zoo.android.ui.*

interface FeedNavigation : WindowNavigation {
    fun advanceFeedScreen()
    fun closeFeedMedia()
    fun clearFeedConfirmation()
    fun request(block: suspend () -> Unit)
}

/** 画面ごとのフィードに、別画面の表示・操作をつなぐ。 */
interface FeedWindow : FeedNavigation {
    val feed: FeedController
    val bubble: BubbleController
    val inbox: InboxContent
    val workspaceEmojiIndex: Map<String, String>
    val editing: AndroidUiAction.ActOnEntry?
    val editingPost: Boolean
    val editDraft: String
    val editSelection: TextRange?
    val photosOpen: Boolean
    val recent: List<RecentPhoto>
    val inputMenu: InputTool?
    val saving: Boolean
    val forwardingId: String?
    val previewsOpen: Boolean
    val mediaOpen: Boolean
    var confirmingEntry: AndroidUiAction.ActOnEntry?
    fun confirmDelete(post: Boolean)
    fun rememberEntry(entry: PreparedEntry)
}
