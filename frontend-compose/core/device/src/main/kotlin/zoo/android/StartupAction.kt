package zoo.android

import java.util.UUID
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.EntryDelivery
import zoo.android.ui.TimelineItem

sealed interface StartupAction {
    data class Screen(val revision: Long, val action: AndroidUiAction) : StartupAction
    /** [reusesId] は、[id] が入力欄に戻した送信の元の ID（内容が同じまま送り直す）であること。 */
    data class Send(
        val channelId: String, val text: String, val id: String = UUID.randomUUID().toString(), val reusesId: Boolean = false,
    ) : StartupAction {
        fun timelineItem(author: String) = TimelineItem(id, author, text, "", delivery = EntryDelivery.Sending)
    }
    data class Reaction(
        val action: AndroidUiAction.ActOnEntry,
        val post: Boolean,
    ) : StartupAction
}
