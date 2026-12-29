package zoo.android.ui

import android.content.ClipData
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch

@Composable
internal fun EntryActionSheet(
    entry: TimelineItem, colors: AndroidColors,
    dismiss: () -> Unit, openThread: (() -> Unit)?,
    translate: (() -> Unit)? = null,
    originX: Float? = null,
    action: (EntryOperation, String) -> Unit,
) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    SelectionSheet(colors, dismiss, skipPartial = false, originX = originX) { finish ->
        fun act(operation: EntryOperation) = finish {
            // 別のシートや確認ダイアログを開くとき、前の窓と暗幕を二重に残さない。
            if (operation == EntryOperation.Forward || operation == EntryOperation.Delete || operation == EntryOperation.React) {
                dismiss()
            }
            action(operation, "")
        }
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 16.dp)) {
            Text(entry.body, Modifier.padding(horizontal = 16.dp), color = colors.secondary, fontSize = entryTextSize, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.height(12.dp))
            if (openThread != null) {
                SheetAction(UiIcon.Bubble, androidLabel("threads.open", "スレッドを開く"), colors) { finish(openThread) }
            }
            if (translate != null) {
                SheetAction(UiIcon.Translate, androidLabel("translation.translateMessage", "翻訳"), colors) { finish(translate) }
            }
            if (entry.canForward && entry.delivery == null) {
                SheetAction(UiIcon.Forward, androidLabel("messages.forward", "メッセージを転送…"), colors) {
                    act(EntryOperation.Forward)
                }
            }
            if (entry.editable) {
                SheetAction(UiIcon.Format, androidLabel("messages.edit", "編集"), colors) { act(EntryOperation.Edit) }
                SheetAction(UiIcon.Delete, androidLabel("messages.delete", "削除"), colors) { act(EntryOperation.Delete) }
            }
            if (entry.canReact) SheetAction(UiIcon.Emoji, androidLabel("home.react", "リアクション"), colors, entry.operationStatus[EntryOperation.React] != EntryOperationStatus.Sending) { act(EntryOperation.React) }
            if (entry.canRepost) SheetAction(UiIcon.Repost, if (entry.reposted == true) androidLabel("home.undoRepost", "リノートを取り消す") else androidLabel("home.repost", "リノート"), colors, entry.operationStatus[EntryOperation.Repost] != EntryOperationStatus.Sending) {
                act(EntryOperation.Repost)
            }
            if (entry.canQuoteRenote) SheetAction(UiIcon.QuoteRenote, androidLabel("android.post.quoteRenote", "引用リノート"), colors) { act(EntryOperation.QuoteRenote) }
            SheetAction(UiIcon.Copy, androidLabel("home.copyContent", "本文をコピー"), colors) {
                finish {
                    scope.launch(start = CoroutineStart.UNDISPATCHED) {
                        clipboard.setClipEntry(ClipEntry(ClipData.newPlainText(null, entry.body)))
                    }
                }
            }
        }
    }
}

@Composable
private fun SheetAction(icon: UiIcon, title: String, colors: AndroidColors, enabled: Boolean = true, click: () -> Unit) {
    LabeledRow(title, null, colors, Modifier.clickable(enabled = enabled, role = Role.Button, onClick = click),
        titleWeight = AndroidWeights.emphasis, leading = { UiGlyph(icon, colors.foreground, AndroidControlSize.inlineIcon) })
}


@Composable
internal fun RenoteSheet(entry: TimelineItem, colors: AndroidColors, dismiss: () -> Unit,
    originX: Float? = null, choose: (EntryOperation) -> Unit) {
    SelectionSheet(colors, dismiss, skipPartial = false, originX = originX) { finish ->
        Column(Modifier.fillMaxWidth().padding(bottom = 12.dp)) {
            SheetAction(UiIcon.Repost, if (entry.reposted == true) androidLabel("home.undoRepost", "リノートを取り消す") else androidLabel("home.repost", "リノート"), colors) { finish { choose(EntryOperation.Repost) } }
            SheetAction(UiIcon.QuoteRenote, androidLabel("android.post.quoteRenote", "引用リノート"), colors) { finish { choose(EntryOperation.QuoteRenote) } }
        }
    }
}

@Composable
fun DeleteEntryDialog(
    colors: AndroidColors, body: String, status: EntryOperationStatus?, cancel: () -> Unit, delete: () -> Unit,
) {
    val sending = status == EntryOperationStatus.Sending
    ZooDialog(
        colors, destructive = true, onDismissRequest = { if (!sending) cancel() },
        title = { Text(androidLabel("android.entry.deleteConfirmTitle", "削除しますか？")) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(PopupDesign.actionGap)) {
                Text(body, maxLines = 3, overflow = TextOverflow.Ellipsis)
                when (status) {
                    EntryOperationStatus.Sending -> Text(androidLabel("moderation.deleting", "削除中…"))
                    EntryOperationStatus.Offline -> Text(androidLabel("android.entry.deleteOffline", "接続してから再試行してください"))
                    EntryOperationStatus.Denied -> Text(androidLabel("android.entry.deleteDenied", "この投稿を削除する権限がありません"))
                    EntryOperationStatus.Failed -> Text(androidLabel("android.entry.deleteFailed", "削除できませんでした。再試行できます"))
                    null -> Unit
                }
            }
        },
        confirmButton = {
            DialogAction(androidLabel("messages.delete", "削除"), UiIcon.Delete, enabled = !sending, click = delete)
        },
        dismissButton = {
            DialogAction(androidLabel("common.cancel", "キャンセル"), UiIcon.Close, enabled = !sending, click = cancel)
        },
    )
}
