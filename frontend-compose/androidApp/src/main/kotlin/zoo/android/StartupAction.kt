package zoo.android

import java.util.UUID
import kotlinx.coroutines.CompletableDeferred
import zoo.android.ui.AndroidUiAction
import zoo.android.ui.EntryDelivery
import zoo.android.ui.EntryOperation
import zoo.android.ui.InputTool
import zoo.android.ui.TimelineItem

internal sealed interface StartupAction {
    data class Screen(val revision: Long, val action: AndroidUiAction) : StartupAction
    data class Send(val channelId: String, val text: String, val id: String = UUID.randomUUID().toString()) : StartupAction {
        fun timelineItem(author: String) = TimelineItem(id, author, text, "", delivery = EntryDelivery.Sending)
    }
    data class Reaction(
        val action: AndroidUiAction.ActOnEntry,
        val post: Boolean,
    ) : StartupAction
}

internal fun captureStartupAction(
    action: AndroidUiAction, navigationRevision: Long, channelId: String?, draft: String,
): StartupAction? = when {
    channelId != null && action == AndroidUiAction.UseInputTool(InputTool.Send) && draft.isNotBlank() ->
        StartupAction.Send(channelId, draft)
    action is AndroidUiAction.ActOnEntry && action.operation == EntryOperation.React &&
        action.value.isNotBlank() && action.removeReaction != null ->
        StartupAction.Reaction(action, post = channelId == null)
    action.canResumeAfterRestore() -> StartupAction.Screen(navigationRevision, action)
    else -> null
}

private fun AndroidUiAction.canResumeAfterRestore(): Boolean = when (this) {
    AndroidUiAction.ComposePost, AndroidUiAction.Browse, AndroidUiAction.CreateChannel, AndroidUiAction.CreateDm,
    is AndroidUiAction.OpenSetting, is AndroidUiAction.OpenChannelSettings,
    is AndroidUiAction.OpenPost, is AndroidUiAction.OpenProfile, is AndroidUiAction.ReplyToPost,
    is AndroidUiAction.OpenThread, is AndroidUiAction.SelectTimeline -> true
    is AndroidUiAction.ActOnEntry -> when (operation) {
        EntryOperation.Attachment, EntryOperation.AttachmentPreview, EntryOperation.Link, EntryOperation.Media,
        EntryOperation.Quote, EntryOperation.QuoteRenote -> true
        EntryOperation.React -> value.isBlank()
        else -> false
    }
    else -> false
}

/** Normal sends use their destination lock while waiting for older startup sends to finish. */
internal class StartupSendOrder(sends: List<StartupAction.Send>) {
    private class Pending(var count: Int, val finished: CompletableDeferred<Unit> = CompletableDeferred())
    private val pending = sends.groupingBy { it.channelId }.eachCount().mapValues { Pending(it.value) }

    suspend fun await(channelId: String) {
        pending[channelId]?.finished?.await()
    }

    fun complete(channelId: String) {
        val channel = checkNotNull(pending[channelId])
        channel.count--
        if (channel.count == 0) channel.finished.complete(Unit)
    }
}
