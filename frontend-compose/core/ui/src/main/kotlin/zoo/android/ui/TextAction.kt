package zoo.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.ViewConfiguration
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight

enum class TextActionStyle { Primary, Destructive, Neutral, Outlined, Plain, CompactWhite }

@Composable
fun TextAction(
    title: String,
    colors: AndroidColors,
    enabled: Boolean = true,
    style: TextActionStyle = TextActionStyle.Primary,
    modifier: Modifier = Modifier,
    icon: UiIcon? = null,
    labelWeight: FontWeight = AndroidWeights.emphasis,
    click: () -> Unit,
) {
    val compact = style == TextActionStyle.CompactWhite
    val fill = when (style) {
        TextActionStyle.Primary -> if (enabled) colors.accent else colors.inputBoundary
        TextActionStyle.Destructive -> if (enabled) colors.destructive else colors.inputBoundary
        TextActionStyle.Neutral -> colors.inputSurface
        TextActionStyle.Outlined, TextActionStyle.Plain -> Color.Transparent
        TextActionStyle.CompactWhite -> if (enabled) Color.White else colors.inputSurface
    }
    val ink = when {
        !enabled -> colors.inputHint
        style == TextActionStyle.Destructive -> colors.background
        style == TextActionStyle.Primary || compact -> Color.Black
        else -> colors.foreground
    }
    val shape = if (compact) RoundedCornerShape(AndroidControlSize.compactTextCorner) else TextActionDesign.shape
    val outline = when {
        compact -> Modifier.border(1.dp, colors.inputBoundary, shape)
        style == TextActionStyle.Outlined -> Modifier.border(1.dp, colors.sheetControlBoundary, shape)
        style == TextActionStyle.Neutral -> Modifier.sheetControlBorder(shape)
        else -> Modifier
    }
    val target = if (compact) Modifier else Modifier.sizeIn(minWidth = AndroidControlSize.target, minHeight = AndroidControlSize.target)
    val horizontalInset = when {
        compact -> AndroidControlSize.compactTextInset
        style == TextActionStyle.Outlined -> TextActionDesign.outlinedInset
        icon != null -> TextActionDesign.iconInset
        else -> AndroidControlSize.textInset
    }
    val verticalInset = if (compact) AndroidControlSize.compactTextVerticalInset else AndroidControlSize.textVerticalInset
    var focused by remember { mutableStateOf(false) }
    val focusOutline = if (focused && enabled) Modifier.drawWithContent {
        drawContent()
        val outline = shape.createOutline(size, layoutDirection, this)
        val stroke = TextActionDesign.focusOutline.toPx()
        val outer = if (colors.dark) Color.White else Color.Black
        val inner = if (colors.dark) Color.Black else Color.White
        // The shape clips half of each stroke. Two colors keep the ring visible on light and dark fills.
        drawOutline(outline, inner, style = Stroke(stroke * 4))
        drawOutline(outline, outer, style = Stroke(stroke * 2))
    } else Modifier
    val action: @Composable () -> Unit = {
        Row(
            modifier.then(target)
                .clip(shape).background(fill).then(outline).then(focusOutline)
                .onFocusChanged { focused = it.isFocused }
                .clickable(enabled = enabled, role = Role.Button, onClick = click)
                .padding(horizontal = horizontalInset, vertical = verticalInset),
            horizontalArrangement = Arrangement.spacedBy(TextActionDesign.iconGap, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) UiGlyph(icon, ink, iconSize = AndroidControlSize.inlineIcon)
            Text(title, color = ink, fontSize = TextActionDesign.labelSize, fontWeight = labelWeight, textAlign = TextAlign.Center)
        }
    }
    if (compact) {
        val configuration = LocalViewConfiguration.current
        val compactConfiguration = remember(configuration) {
            object : ViewConfiguration by configuration {
                override val minimumTouchTargetSize = DpSize.Zero
            }
        }
        CompositionLocalProvider(LocalViewConfiguration provides compactConfiguration, content = action)
    } else action()
}

/** 同格の操作を同じ幅で並べる。どちらかのラベルが収まらなければ、順序を保って全幅で積む。 */
@Composable
fun EqualWidthActionGroup(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Layout(content, modifier.fillMaxWidth()) { actions, constraints ->
        val width = constraints.maxWidth
        val gap = TextActionDesign.groupGap.roundToPx()
        val half = ((width - gap) / 2).coerceAtLeast(0)
        val paired = actions.size == 2 && actions.all { it.maxIntrinsicWidth(Constraints.Infinity) <= half }
        val buttons = actions.map { it.measure(Constraints.fixedWidth(if (paired) half else width)) }
        val height = if (paired) buttons.maxOf { it.height }
            else buttons.sumOf { it.height } + gap * (buttons.size - 1).coerceAtLeast(0)
        layout(width, height) {
            var top = 0
            buttons.forEachIndexed { index, button ->
                button.placeRelative(if (paired && index == 1) width - half else 0, top)
                if (!paired) top += button.height + gap
            }
        }
    }
}
