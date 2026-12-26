package zoo.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.unit.Dp

// 同じ入力欄やボタンを通常の画面に置くときは、シート用の枠を付けない。
private val LocalSheetControlBorder = staticCompositionLocalOf<BorderStroke?> { null }

@Composable
internal fun Modifier.sheetControlBorder(shape: Shape): Modifier =
    LocalSheetControlBorder.current?.let { border(it, shape) } ?: this

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ActionSheet(colors: AndroidColors, dismiss: () -> Unit, modifier: Modifier = Modifier,
    skipPartial: Boolean = false, maxWidth: Dp = BottomSheetDefaults.SheetMaxWidth,
    handleModifier: Modifier = Modifier, containerColor: Color = colors.sheetSurface,
    content: @Composable ColumnScope.() -> Unit) {
    ModalBottomSheet(onDismissRequest = dismiss, modifier = modifier,
        shape = PopupDesign.sheetShape, scrimColor = PopupDesign.scrim(colors),
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = skipPartial), sheetMaxWidth = maxWidth,
        containerColor = containerColor, contentColor = colors.foreground,
        dragHandle = { BottomSheetDefaults.DragHandle(handleModifier, color = colors.secondary) },
    ) {
        CompositionLocalProvider(LocalSheetControlBorder provides PopupDesign.sheetControlBorder(colors)) {
            content()
        }
    }
}
