package zoo.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.unit.Dp
import kotlinx.coroutines.launch

// 同じ入力欄やボタンを通常の画面に置くときは、シート用の枠を付けない。
private val LocalSheetControlBorder = staticCompositionLocalOf<BorderStroke?> { null }

@Composable
internal fun Modifier.sheetControlBorder(shape: Shape): Modifier =
    LocalSheetControlBorder.current?.let { border(it, shape) } ?: this

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ActionSheet(colors: AndroidColors, dismiss: () -> Unit, modifier: Modifier = Modifier,
    skipPartial: Boolean = false, maxWidth: Dp = BottomSheetDefaults.SheetMaxWidth,
    handleModifier: Modifier = Modifier, containerColor: Color = colors.sheetSurface,
    keepOpenOnDismiss: Boolean = false,
    content: @Composable ColumnScope.() -> Unit) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = skipPartial)
    val scope = rememberCoroutineScope()
    SheetContent(colors, {
        dismiss()
        if (keepOpenOnDismiss && !state.isVisible) scope.launch { state.show() }
    }, modifier, maxWidth, handleModifier, containerColor, state, content)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SheetContent(
    colors: AndroidColors, dismiss: () -> Unit, modifier: Modifier, maxWidth: Dp,
    handleModifier: Modifier, containerColor: Color, sheetState: SheetState,
    content: @Composable ColumnScope.() -> Unit,
) {
    ModalBottomSheet(onDismissRequest = dismiss, modifier = modifier,
        shape = PopupDesign.sheetShape, scrimColor = PopupDesign.scrim(colors),
        sheetState = sheetState, sheetMaxWidth = maxWidth,
        containerColor = containerColor, contentColor = colors.foreground,
        dragHandle = { BottomSheetDefaults.DragHandle(handleModifier, color = colors.secondary) },
    ) {
        CompositionLocalProvider(LocalSheetControlBorder provides PopupDesign.sheetControlBorder(colors)) {
            content()
        }
    }
}

/** 選択した行をすぐ反映し、シートが下がりきってから取り除く。閉じる途中の連打では選び直さない。 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SelectionSheet(
    colors: AndroidColors, dismiss: () -> Unit, modifier: Modifier = Modifier, maxWidth: Dp = BottomSheetDefaults.SheetMaxWidth,
    skipPartial: Boolean = true, handleModifier: Modifier = Modifier,
    content: @Composable ColumnScope.(finish: (action: () -> Unit) -> Unit) -> Unit,
) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = skipPartial)
    val scope = rememberCoroutineScope()
    var closing by remember { mutableStateOf(false) }
    val reduced = LocalReducedMotion.current
    SheetContent(colors, { if (!closing) dismiss() }, modifier, maxWidth, handleModifier, colors.sheetSurface, state) {
        content { action ->
            if (!closing) {
                closing = true
                action()
                if (reduced) dismiss() else scope.launch {
                    try {
                        state.hide()
                    } finally {
                        if (!state.isVisible) dismiss() else closing = false
                    }
                }
            }
        }
    }
}
