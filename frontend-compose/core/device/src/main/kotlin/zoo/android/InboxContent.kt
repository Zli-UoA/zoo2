package zoo.android

import androidx.compose.runtime.Composable
import zoo.Row
import zoo.android.ui.*

/** フィードから表示する通知に対する操作は、通知一覧が公開した項目に限る。 */
interface InboxContent {
    @Composable
    fun screen(notifications: List<Row>, responses: Map<String, FollowResponse>, visible: Boolean): AndroidScreen.Notifications
    fun accepts(action: AndroidUiAction): Boolean
    fun loadReactions(context: InboxReactionContext)
}
