package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier

@Composable
fun ForwardConfirmation(
    destination: ChannelItem, preview: ChannelLinkView, comment: String, colors: AndroidColors,
    busy: Boolean, failed: Boolean, length: Int, canSend: Boolean,
    change: (String) -> Unit, back: () -> Unit, submit: () -> Unit,
) {
    ActionSheet(colors, { if (!busy) back() }, skipPartial = true) {
        Column(Modifier.fillMaxWidth().imePadding().verticalScroll(rememberScrollState()).padding(AndroidControlSize.textInset),
            verticalArrangement = Arrangement.spacedBy(AndroidControlSize.textVerticalInset)) {
            TextAction(destination.title, colors, enabled = !busy, style = TextActionStyle.Neutral,
                icon = UiIcon.Back, click = back)
            ChannelLinkCardContent(preview, colors, open = null)
            LabeledField(androidLabel("messages.forwardCommentPlaceholder", "コメントを追加（任意）"),
                comment, colors, singleLine = false, enabled = !busy, change = change)
            zoo.warmMentionAtEnd(comment)?.let { warm ->
                TextAction(androidLabel("mentions.warm", "温かいメンション"), colors, enabled = !busy,
                    style = TextActionStyle.Plain, icon = UiIcon.BellOff) { change(warm) }
            }
            if (length > 40_000) Text("$length / 40000", color = colors.unread)
            if (failed) Text(androidLabel("common.writeError", "送信できませんでした"), color = colors.unread)
            TextAction(if (busy) androidLabel("messages.forwarding", "転送中…") else androidLabel("messages.forwardSubmit", "転送する"),
                colors, enabled = !busy && canSend, icon = UiIcon.Forward, modifier = Modifier.align(Alignment.CenterHorizontally), click = submit)
        }
    }
}
