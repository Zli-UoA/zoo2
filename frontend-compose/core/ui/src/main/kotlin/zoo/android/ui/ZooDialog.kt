package zoo.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.ProvideTextStyle
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider

class DialogActions(private val colors: AndroidColors, private val style: TextActionStyle) {
    @Composable
    fun DialogAction(title: String, icon: UiIcon, enabled: Boolean = true, click: () -> Unit) {
        TextAction(title, colors, enabled, style, icon = icon, click = click)
    }
}

/** Keeps cancel before confirm and wraps without clipping either action. */
@Composable
fun ConfirmationActions(
    center: Boolean = false,
    content: @Composable FlowRowScope.() -> Unit,
) {
    FlowRow(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(
            TextActionDesign.groupGap,
            if (center) Alignment.CenterHorizontally else Alignment.End,
        ),
        verticalArrangement = Arrangement.spacedBy(TextActionDesign.groupGap),
        content = content,
    )
}

@Composable
fun DialogScrim(colors: AndroidColors) {
    val window = (LocalView.current.parent as? DialogWindowProvider)?.window
    val dim = PopupDesign.scrim(colors).alpha
    SideEffect { if (window != null && window.attributes.dimAmount != dim) window.setDimAmount(dim) }
}

@Composable
fun ZooDialogSurface(
    colors: AndroidColors,
    onDismissRequest: () -> Unit,
    properties: DialogProperties = DialogProperties(usePlatformDefaultWidth = false),
    content: @Composable () -> Unit,
) {
    Dialog(onDismissRequest, properties) {
        DialogScrim(colors)
        Surface(
            modifier = Modifier.widthIn(max = PopupDesign.maxWidth).fillMaxWidth(PopupDesign.widthFraction),
            shape = PopupDesign.shape, border = PopupDesign.border(colors),
            color = colors.background, contentColor = colors.foreground, content = content,
        )
    }
}

@Composable
fun ZooDialog(
    colors: AndroidColors,
    onDismissRequest: () -> Unit,
    title: (@Composable () -> Unit)? = null,
    text: (@Composable () -> Unit)? = null,
    destructive: Boolean = false,
    dismissButton: (@Composable DialogActions.() -> Unit)? = null,
    confirmButton: @Composable DialogActions.() -> Unit,
) {
    ZooDialogSurface(colors, onDismissRequest) {
        // 横向きや大きな文字でも、折り返した操作までスクロールできるようにする。
        Column(Modifier.verticalScroll(rememberScrollState()).padding(PopupDesign.inset),
            verticalArrangement = Arrangement.spacedBy(PopupDesign.gap)) {
            if (title != null) Box(Modifier.semantics { heading() }) {
                ProvideTextStyle(LocalTextStyle.current.copy(fontSize = PopupDesign.titleSize,
                    lineHeight = entryLineHeight, fontWeight = AndroidWeights.emphasis), title)
            }
            if (text != null) CompositionLocalProvider(LocalContentColor provides colors.secondary) {
                ProvideTextStyle(LocalTextStyle.current.copy(fontSize = entryTextSize,
                    lineHeight = entryLineHeight, fontWeight = AndroidWeights.body), text)
            }
            ConfirmationActions(center = dismissButton == null) {
                dismissButton?.invoke(DialogActions(colors, TextActionStyle.Neutral))
                confirmButton(DialogActions(colors, if (destructive) TextActionStyle.Destructive else TextActionStyle.Primary))
            }
        }
    }
}
