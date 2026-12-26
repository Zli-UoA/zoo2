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

/**
 * 起動画面（接続の復元中）の入力欄に戻した送信。接続後の画面と同じく、本文を変えたら（全部消したときも）元の ID は使わず、
 * 変えずに送るときは元の ID を送信に持たせる（接続後に端末の記録が消えても引き継ぐ）。[values] の null は使わない印。
 */
internal class StartupRecoveredSends(private val read: (String) -> RecoveredSend?) {
    val values = androidx.compose.runtime.mutableStateMapOf<String, RecoveredSend?>()

    private fun current(channelId: String): RecoveredSend? = if (channelId in values) values[channelId] else read(channelId)

    fun edited(channelId: String, before: String, after: String) {
        if (before != after) values[channelId] = null
    }

    /** 送る本文と同じ内容の、戻した送信の元の ID。一度使ったら使わない。 */
    fun take(channelId: String, text: String): String? =
        current(channelId)?.takeIf { it.matches(text, emptyList(), emptySet()) }?.id.also { values[channelId] = null }
}

internal fun captureStartupAction(
    action: AndroidUiAction, navigationRevision: Long, channelId: String?, draft: String,
    recovered: StartupRecoveredSends? = null,
): StartupAction? = when {
    channelId != null && action == AndroidUiAction.UseInputTool(InputTool.Send) && draft.isNotBlank() ->
        recovered?.take(channelId, draft)?.let { StartupAction.Send(channelId, draft, id = it, reusesId = true) }
            ?: StartupAction.Send(channelId, draft)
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
    is AndroidUiAction.OpenThread, is AndroidUiAction.OpenChannelThread, is AndroidUiAction.SelectTimeline -> true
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
