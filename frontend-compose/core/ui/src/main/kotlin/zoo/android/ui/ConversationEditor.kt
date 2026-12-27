package zoo.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import kotlinx.coroutines.flow.first

/** 待機中も下書きと選択範囲は ConversationInput が保持する。 */
internal class ConversationEditor(
    val waiting: Boolean,
    val focusOnPlacement: Modifier,
    val beginEditing: () -> Unit,
)

@Composable
internal fun rememberConversationEditor(
    state: InputState,
    conversationStyle: Boolean,
    interactive: Boolean,
    focusRequester: FocusRequester,
    value: TextFieldValue,
    focused: Boolean,
): ConversationEditor {
    var requestFocus by remember(state.draftKey, conversationStyle, state.focusRequest) {
        mutableStateOf(state.focusRequest != 0)
    }
    val direct = !conversationStyle || state.live || state.hasAttachments || state.files.isNotEmpty()
    // 初回の明示的な返信も、タップで生成した欄も、実際の入力ノードが配置されてからフォーカスする。
    val focusOnPlacement = if (interactive && requestFocus) {
        // BasicTextField はフォーカスを受け取ると IME を要求する。展開の完了は待たない。
        Modifier.onGloballyPositioned {
            if (requestFocus && focusRequester.requestFocus()) {
                requestFocus = false
            }
        }
    } else Modifier
    if (interactive && conversationStyle && focused) {
        val ime = WindowInsets.ime
        val density = LocalDensity.current
        val focus = LocalFocusManager.current
        val current by rememberUpdatedState(value)
        // ハードウェアキーボードだけで入力中は閉じない。変換や選択も中断しない。
        LaunchedEffect(state.draftKey, ime, density) {
            val visible = snapshotFlow { ime.getBottom(density) > 0 }
            while (true) {
                visible.first { it }
                visible.first { !it }
                if (current.composition == null && current.selection.collapsed) {
                    focus.clearFocus()
                    break
                }
            }
        }
    }
    return ConversationEditor(!direct && !requestFocus && !focused && value.composition == null, focusOnPlacement) {
        requestFocus = true
    }
}

internal fun Modifier.startConversationEditing(
    editor: ConversationEditor, value: TextFieldValue, interactive: Boolean,
    focusRequester: FocusRequester, change: (TextFieldValue) -> Unit,
): Modifier {
    if (!interactive) return semantics { editableText = value.annotatedString }
    return focusRequester(focusRequester)
        .onFocusChanged { if (it.isFocused) editor.beginEditing() }
        .semantics {
            requestFocus {
                editor.beginEditing()
                true
            }
            isEditable = true
            editableText = value.annotatedString
            textSelectionRange = value.selection
            setText {
                change(TextFieldValue(it, TextRange(it.length)))
                editor.beginEditing()
                true
            }
            insertTextAtCursor {
                val range = value.selection
                val updated = value.text.replaceRange(range.min, range.max, it.text)
                change(TextFieldValue(updated, TextRange(range.min + it.length)))
                editor.beginEditing()
                true
            }
            setSelection { start, end, _ ->
                if (start !in 0..value.text.length || end !in 0..value.text.length) false
                else {
                    change(value.copy(selection = TextRange(start, end)))
                    editor.beginEditing()
                    true
                }
            }
        }
        .clickable(onClick = editor.beginEditing)
}
