package zoo.android

import zoo.android.ui.AndroidUiAction
import zoo.android.ui.EntryOperation
import zoo.android.ui.InputTool

internal sealed interface StartupAction {
    data class Screen(val revision: Long, val action: AndroidUiAction) : StartupAction
    data class Send(val channelId: String, val text: String) : StartupAction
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
    AndroidUiAction.SubmitSearch, is AndroidUiAction.SelectSearchType,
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
